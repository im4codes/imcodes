import net from 'node:net';
import {
  TCP_TUNNEL_DAEMON_MAGIC,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  isTcpTunnelAbortClose,
  packDaemonTcpTunnelCloseAbortFrame,
  packDaemonTcpTunnelCloseDrainedFrame,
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

type DaemonTcpStream = {
  streamId: number;
  port: number;
  link: TcpTunnelLink;
  socket: net.Socket;
  connected: boolean;
  closed: boolean;
  draining: boolean;
  localReadEnded: boolean;
  remoteWriteEnded: boolean;
  pausedByBackpressure: boolean;
  pausedByServer: boolean;
  connectTimer?: ReturnType<typeof setTimeout>;
  drainTimer?: ReturnType<typeof setTimeout>;
  drainDeadlineTimer?: ReturnType<typeof setTimeout>;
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
  if (stream.drainDeadlineTimer) {
    clearTimeout(stream.drainDeadlineTimer);
    stream.drainDeadlineTimer = undefined;
  }
}

function toBuffer(frame: Uint8Array): Buffer {
  return Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
}

function sendFrame(link: TcpTunnelLink, frame: Uint8Array): boolean {
  return link.trySendBinary(toBuffer(frame));
}

function abortStream(stream: DaemonTcpStream, notifyServer: boolean): void {
  if (stream.closed) return;
  stream.closed = true;
  stream.draining = false;
  clearStreamTimers(stream);
  const streams = activeTunnelsByLink.get(stream.link);
  if (streams?.get(stream.streamId) === stream) {
    streams.delete(stream.streamId);
  }
  if (notifyServer) {
    sendFrame(stream.link, packDaemonTcpTunnelCloseAbortFrame(stream.streamId));
  }
  try {
    stream.socket.destroy();
  } catch {
    // ignore
  }
}

function enterDrainingStateIfHalfClosed(stream: DaemonTcpStream): void {
  if (stream.closed || stream.draining) return;
  if (!stream.localReadEnded || !stream.remoteWriteEnded) return;
  // Keep the socket registered while socket.end() flushes queued writes to a slow local reader
  // so link disconnect, eviction/ABORT, stream caps, and bounded drain timeout still own it.
  stream.draining = true;
  if (stream.connectTimer) {
    clearTimeout(stream.connectTimer);
    stream.connectTimer = undefined;
  }
  if (stream.drainTimer) {
    clearTimeout(stream.drainTimer);
    stream.drainTimer = undefined;
  }
  const timer = setTimeout(() => {
    stream.drainDeadlineTimer = undefined;
    if (!stream.closed) {
      logger.debug({ streamId: stream.streamId, port: stream.port }, 'tcp-tunnel: half-close drain timeout');
      abortStream(stream, true);
    }
  }, TCP_TUNNEL_LIMITS.HALF_CLOSE_DRAIN_TIMEOUT_MS);
  try {
    (timer as { unref?: () => void }).unref?.();
  } catch {
    // ignore
  }
  stream.drainDeadlineTimer = timer;
}

function scheduleBackpressureResume(stream: DaemonTcpStream): void {
  if (stream.closed || stream.localReadEnded || stream.drainTimer) return;
  const timer = setTimeout(() => {
    stream.drainTimer = undefined;
    if (stream.closed || stream.localReadEnded) return;
    if (stream.link.getWsBufferedAmount() < BACKPRESSURE_RESUME_THRESHOLD) {
      stream.pausedByBackpressure = false;
      if (!stream.pausedByServer) {
        try {
          stream.socket.resume();
        } catch {
          // ignore destroyed socket
        }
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
  while (offset < chunk.length && !stream.closed && !stream.localReadEnded) {
    const end = Math.min(chunk.length, offset + TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES);
    const slice = chunk.subarray(offset, end);
    const frame = packDaemonTcpTunnelFrame(stream.streamId, TCP_TUNNEL_OP.DATA, slice);
    const sent = sendFrame(stream.link, frame);
    if (!sent) {
      abortStream(stream, false);
      return;
    }
    offset = end;
  }

  if (
    !stream.closed
    && !stream.localReadEnded
    && !stream.pausedByBackpressure
    && stream.link.getWsBufferedAmount() >= TCP_TUNNEL_LIMITS.MAX_WS_BUFFERED_BYTES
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
    sendFrame(link, packDaemonTcpTunnelCloseAbortFrame(streamId));
    return;
  }

  const socket = net.createConnection({
    host: LOOPBACK_HOST,
    port,
    allowHalfOpen: true,
  });
  socket.setNoDelay(true);

  const stream: DaemonTcpStream = {
    streamId,
    port,
    link,
    socket,
    connected: false,
    closed: false,
    draining: false,
    localReadEnded: false,
    remoteWriteEnded: false,
    pausedByBackpressure: false,
    pausedByServer: false,
  };

  streams.set(streamId, stream);

  const connectTimer = setTimeout(() => {
    stream.connectTimer = undefined;
    if (stream.connected || stream.closed) return;
    logger.debug({ streamId, port }, 'tcp-tunnel: loopback connect timeout');
    abortStream(stream, true);
  }, TCP_TUNNEL_LIMITS.CONNECT_TIMEOUT_MS);
  try {
    (connectTimer as { unref?: () => void }).unref?.();
  } catch {
    // ignore
  }
  stream.connectTimer = connectTimer;

  socket.on('connect', () => {
    if (stream.closed) return;
    stream.connected = true;
    if (stream.connectTimer) {
      clearTimeout(stream.connectTimer);
      stream.connectTimer = undefined;
    }
    if (!sendFrame(stream.link, packDaemonTcpTunnelFrame(stream.streamId, TCP_TUNNEL_OP.OPENED))) {
      abortStream(stream, false);
    }
  });

  socket.on('data', (chunk: Buffer) => {
    if (stream.closed || stream.localReadEnded || chunk.length === 0) return;
    forwardSocketChunk(stream, chunk);
  });

  socket.on('end', () => {
    if (stream.closed || stream.localReadEnded) return;
    stream.localReadEnded = true;
    if (stream.drainTimer) {
      clearTimeout(stream.drainTimer);
      stream.drainTimer = undefined;
    }
    sendFrame(stream.link, packDaemonTcpTunnelFrame(stream.streamId, TCP_TUNNEL_OP.CLOSE));
    enterDrainingStateIfHalfClosed(stream);
  });

  socket.on('error', (err) => {
    logger.debug({ streamId, port, err: err.message }, 'tcp-tunnel: loopback socket error');
    abortStream(stream, true);
  });

  socket.on('close', (hadError) => {
    if (stream.closed) return;
    if (!hadError && stream.localReadEnded && stream.remoteWriteEnded) {
      stream.closed = true;
      stream.draining = false;
      clearStreamTimers(stream);
      const map = activeTunnelsByLink.get(stream.link);
      if (map?.get(stream.streamId) === stream) {
        map.delete(stream.streamId);
      }
      sendFrame(stream.link, packDaemonTcpTunnelCloseDrainedFrame(stream.streamId));
      return;
    }
    abortStream(stream, true);
  });
}

function writeStreamData(stream: DaemonTcpStream, payload: Uint8Array): void {
  if (stream.closed || stream.remoteWriteEnded) return;
  const limit = stream.connected
    ? TCP_TUNNEL_LIMITS.MAX_SOCKET_WRITE_QUEUE_BYTES
    : TCP_TUNNEL_LIMITS.MAX_PENDING_CONNECT_BYTES;
  if (stream.socket.writableLength + payload.byteLength > limit) {
    logger.warn({ streamId: stream.streamId, port: stream.port }, 'tcp-tunnel: write buffer overflow');
    abortStream(stream, true);
    return;
  }
  try {
    stream.socket.write(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength));
  } catch {
    abortStream(stream, true);
  }
}

function closeStreamFromClient(stream: DaemonTcpStream, abort: boolean): void {
  if (stream.closed) return;
  if (abort) {
    abortStream(stream, false);
    return;
  }
  if (stream.remoteWriteEnded) return;
  stream.remoteWriteEnded = true;
  try {
    stream.socket.end();
  } catch {
    abortStream(stream, true);
    return;
  }
  enterDrainingStateIfHalfClosed(stream);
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

  if (parsed.op === TCP_TUNNEL_OP.PING) {
    sendFrame(link, packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PONG));
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.PONG || parsed.op === TCP_TUNNEL_OP.OPENED) {
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.OPEN) {
    const port = parseDaemonTcpTunnelOpenPort(parsed.payload);
    if (port === null) {
      sendFrame(link, packDaemonTcpTunnelCloseAbortFrame(parsed.streamId));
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

  if (parsed.op === TCP_TUNNEL_OP.PAUSE) {
    if (!stream.closed && !stream.localReadEnded) {
      stream.pausedByServer = true;
      try {
        stream.socket.pause();
      } catch {
        // ignore
      }
    }
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.RESUME) {
    stream.pausedByServer = false;
    if (!stream.closed && !stream.localReadEnded && !stream.pausedByBackpressure) {
      try {
        stream.socket.resume();
      } catch {
        // ignore destroyed socket
      }
    }
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.DATA) {
    writeStreamData(stream, parsed.payload);
    return true;
  }

  if (parsed.op === TCP_TUNNEL_OP.CLOSE) {
    closeStreamFromClient(stream, isTcpTunnelAbortClose(parsed.payload));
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
