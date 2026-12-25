import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { PcAppIpcFrameLike, PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

/** Matches shared/local-tcp-tunnel.ts constants without breaking pc-app's rootDir. */
export const PC_APP_TCP_TUNNEL_OP = {
  OPEN: 0x01,
  OPENED: 0x02,
  DATA: 0x03,
  CLOSE: 0x04,
  PING: 0x05,
  PONG: 0x06,
} as const;

export const PC_APP_TCP_TUNNEL_CLOSE_ABORT = 0x01;
export const PC_APP_TCP_TUNNEL_CLOSE_DRAINED = 0x02;

export const PC_APP_TCP_TUNNEL_HEADER_BYTES = 5;
export const PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES = 64 * 1024;
export const PC_APP_TCP_TUNNEL_MAX_FRAME_BYTES = PC_APP_TCP_TUNNEL_HEADER_BYTES + PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES;
export const PC_APP_TCP_TUNNEL_MAX_STREAMS = 64;
export const PC_APP_TCP_TUNNEL_MAX_TUNNELS = 32;
export const PC_APP_TCP_TUNNEL_MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
export const PC_APP_TCP_TUNNEL_MAX_WS_HARD_CAP_BYTES = 4 * 1024 * 1024;
export const PC_APP_TCP_TUNNEL_MAX_SOCKET_WRITE_QUEUE_BYTES = 4 * 1024 * 1024;
export const PC_APP_TCP_TUNNEL_STICKY_MIN_PORT = 1024;
export const PC_APP_TCP_TUNNEL_MAX_PORT = 65535;
export const PC_APP_TCP_TUNNEL_MAX_PREFERRED_PORTS = 16;
const WS_CONNECT_TIMEOUT_MS = 10_000;
const HALF_CLOSE_DRAIN_TIMEOUT_MS = 30_000;
const BACKPRESSURE_RESUME_BYTES = Math.floor(PC_APP_TCP_TUNNEL_MAX_WS_BUFFERED_BYTES / 2);
const BACKPRESSURE_POLL_MS = 20;

export const PC_APP_TCP_TUNNEL_CHANNELS = Object.freeze({
  open: 'imcodes:pc-tcp-tunnel:open',
  close: 'imcodes:pc-tcp-tunnel:close',
  closeAll: 'imcodes:pc-tcp-tunnel:close-all',
  navigate: 'imcodes:pc-tcp-tunnel:navigate',
  closedEvent: 'imcodes:pc-tcp-tunnel:closed',
} as const);

export interface TcpTunnelWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  binaryType?: string;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  onopen?: ((ev: unknown) => void) | null;
  onmessage?: ((ev: { data: unknown }) => void) | null;
  onerror?: ((ev: unknown) => void) | null;
  onclose?: ((ev: unknown) => void) | null;
}

export interface PcAppTcpTunnelControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  getActiveOrigin: () => string | null;
  getTrustedOrigins: () => ReadonlySet<string>;
  createWebSocket?: (url: string) => TcpTunnelWebSocketLike;
  onTunnelClosed?: (payload: { tunnelId: string; reason: string }) => void;
  maxTunnels?: number;
  maxSocketWriteQueueBytes?: number;
  connectTimeoutMs?: number;
}

export interface PcAppTcpTunnelOpenResult {
  tunnelId: string;
  localPort: number;
  localUrl: string;
}

export interface PcAppTcpTunnelController {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
  closeAll: () => Promise<void>;
  dispose: () => Promise<void>;
  isAllowedLoopbackUrl: (rawUrl: string) => boolean;
  getActiveTunnelCount: () => number;
}

type TunnelOpValue = (typeof PC_APP_TCP_TUNNEL_OP)[keyof typeof PC_APP_TCP_TUNNEL_OP];

function packFrame(connId: number, op: TunnelOpValue, payload?: Uint8Array): Uint8Array {
  const body = payload ?? new Uint8Array(0);
  const out = new Uint8Array(PC_APP_TCP_TUNNEL_HEADER_BYTES + body.byteLength);
  out[0] = op;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, connId >>> 0, false);
  if (body.byteLength > 0) out.set(body, PC_APP_TCP_TUNNEL_HEADER_BYTES);
  return out;
}

function packCloseAbortFrame(connId: number): Uint8Array {
  return packFrame(connId, PC_APP_TCP_TUNNEL_OP.CLOSE, new Uint8Array([PC_APP_TCP_TUNNEL_CLOSE_ABORT]));
}

function parseFrame(bytes: Uint8Array): { op: number; connId: number; payload: Uint8Array } | null {
  if (
    bytes.byteLength < PC_APP_TCP_TUNNEL_HEADER_BYTES
    || bytes.byteLength > PC_APP_TCP_TUNNEL_MAX_FRAME_BYTES
  ) {
    return null;
  }
  const op = bytes[0]!;
  if (
    op !== PC_APP_TCP_TUNNEL_OP.OPEN
    && op !== PC_APP_TCP_TUNNEL_OP.OPENED
    && op !== PC_APP_TCP_TUNNEL_OP.DATA
    && op !== PC_APP_TCP_TUNNEL_OP.CLOSE
    && op !== PC_APP_TCP_TUNNEL_OP.PING
    && op !== PC_APP_TCP_TUNNEL_OP.PONG
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const connId = view.getUint32(1, false);
  const isControl = op === PC_APP_TCP_TUNNEL_OP.PING || op === PC_APP_TCP_TUNNEL_OP.PONG;
  if (isControl ? connId !== 0 : connId === 0) {
    return null;
  }
  const payload = bytes.subarray(PC_APP_TCP_TUNNEL_HEADER_BYTES);
  if (
    op === PC_APP_TCP_TUNNEL_OP.OPEN
    || op === PC_APP_TCP_TUNNEL_OP.OPENED
    || op === PC_APP_TCP_TUNNEL_OP.PING
    || op === PC_APP_TCP_TUNNEL_OP.PONG
  ) {
    if (payload.byteLength !== 0) return null;
  } else if (op === PC_APP_TCP_TUNNEL_OP.CLOSE) {
    if (!(payload.byteLength === 0 || (payload.byteLength === 1 && payload[0] === PC_APP_TCP_TUNNEL_CLOSE_ABORT))) {
      return null;
    }
  } else if (payload.byteLength === 0) {
    return null;
  }
  return { op, connId, payload };
}

function toBytes(data: unknown): Uint8Array | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * Validate that the requested WebSocket tunnel URL strictly matches the active
 * trusted IM.codes server origin, matching TLS scheme, fixed `/api/server/:id/tcp-tunnel`
 * path, and non-empty ticket query parameter.
 */
export function validateTunnelWsUrl(
  rawWsUrl: unknown,
  activeOrigin: string | null,
  trustedOrigins: ReadonlySet<string>,
): URL | null {
  if (typeof rawWsUrl !== 'string' || !rawWsUrl || !activeOrigin || !trustedOrigins.has(activeOrigin)) {
    return null;
  }
  let active: URL;
  let target: URL;
  try {
    active = new URL(activeOrigin);
    target = new URL(rawWsUrl);
  } catch {
    return null;
  }
  if (target.username || target.password) return null;

  const expectedWsProto = active.protocol === 'https:'
    ? 'wss:'
    : active.protocol === 'http:'
      ? 'ws:'
      : null;
  if (!expectedWsProto || target.protocol !== expectedWsProto) return null;
  if (target.host !== active.host) return null;
  if (!/^\/api\/server\/[^/]+\/tcp-tunnel$/.test(target.pathname)) return null;

  const ticket = target.searchParams.get('ticket');
  if (!ticket || ticket.trim().length === 0) return null;

  return target;
}

/**
 * Append `http://127.0.0.1:*` to the `frame-src` directive of an existing CSP header string
 * for the active Electron shell document so `<iframe src="http://127.0.0.1:<port>">` can mount
 * without loosening CSP for normal web browsers or non-loopback origins.
 */
export function appendLoopbackFrameSrcToCsp(cspHeader: string): string {
  const directives = cspHeader
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean);
  let foundFrameSrc = false;
  const updated = directives.map((directive) => {
    const lower = directive.toLowerCase();
    if (lower === 'frame-src' || lower.startsWith('frame-src ')) {
      foundFrameSrc = true;
      if (lower.includes('http://127.0.0.1:*')) return directive;
      return `${directive} http://127.0.0.1:*`;
    }
    return directive;
  });
  if (!foundFrameSrc) {
    updated.push("frame-src 'self' http://127.0.0.1:*");
  }
  return updated.join('; ');
}

interface LocalSocketEntry {
  connId: number;
  socket: net.Socket;
  opened: boolean;
  localReadEnded: boolean;
  remoteWriteEnded: boolean;
  draining: boolean;
  pausedByBackpressure: boolean;
  connectTimer?: ReturnType<typeof setTimeout>;
  drainTimer?: ReturnType<typeof setTimeout>;
  drainDeadlineTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

function sanitizePreferredPorts(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (
      typeof item !== 'number'
      || !Number.isInteger(item)
      || item < PC_APP_TCP_TUNNEL_STICKY_MIN_PORT
      || item > PC_APP_TCP_TUNNEL_MAX_PORT
      || seen.has(item)
    ) {
      continue;
    }
    seen.add(item);
    out.push(item);
    if (out.length >= PC_APP_TCP_TUNNEL_MAX_PREFERRED_PORTS) break;
  }
  return out;
}

async function bindLoopbackServer(
  preferredPorts: number[],
  shouldAbort: () => boolean,
): Promise<{ server: net.Server; localPort: number }> {
  const candidates = [...preferredPorts, 0];
  let lastError: Error | null = null;
  for (const port of candidates) {
    if (shouldAbort()) {
      throw new Error('tunnel_aborted');
    }
    const server = net.createServer({ allowHalfOpen: true });
    try {
      const localPort = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        server.once('error', onError);
        server.listen({ host: '127.0.0.1', port }, () => {
          server.removeListener('error', onError);
          if (settled) return;
          const addr = server.address();
          if (!addr || typeof addr === 'string' || addr.port <= 0) {
            settled = true;
            reject(new Error('loopback_listen_failed'));
            return;
          }
          settled = true;
          resolve(addr.port);
        });
      });
      if (shouldAbort()) {
        await new Promise<void>((resolve) => {
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
        });
        throw new Error('tunnel_aborted');
      }
      return { server, localPort };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      if (lastError.message === 'tunnel_aborted' || port === 0) {
        throw lastError;
      }
    }
  }
  throw lastError ?? new Error('loopback_listen_failed');
}

interface ActiveTunnel {
  tunnelId: string;
  state: 'pending' | 'active';
  localPort: number;
  openGeneration: number;
  openOrigin: string;
  openSender: unknown;
  server: net.Server | null;
  ws: TcpTunnelWebSocketLike | null;
  sockets: Map<number, LocalSocketEntry>;
  nextConnId: number;
  closed: boolean;
  abortPending?: (err: Error) => void;
}

function frameMatchesLoopbackOrigin(frame: PcAppIpcFrameLike, expectedOrigin: string): boolean {
  if (typeof frame.origin === 'string' && frame.origin === expectedOrigin) {
    return true;
  }
  if (typeof frame.url === 'string' && frame.url.length > 0) {
    try {
      return new URL(frame.url).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

export function createPcAppTcpTunnelController(
  deps: PcAppTcpTunnelControllerDeps,
): PcAppTcpTunnelController {
  const maxTunnels = deps.maxTunnels ?? PC_APP_TCP_TUNNEL_MAX_TUNNELS;
  const maxSocketWriteQueueBytes =
    deps.maxSocketWriteQueueBytes ?? PC_APP_TCP_TUNNEL_MAX_SOCKET_WRITE_QUEUE_BYTES;
  const connectTimeoutMs = deps.connectTimeoutMs ?? WS_CONNECT_TIMEOUT_MS;
  const createWs = deps.createWebSocket
    ?? ((url: string): TcpTunnelWebSocketLike => {
      const WsCtor = globalThis.WebSocket;
      if (typeof WsCtor !== 'function') {
        throw new Error('WebSocket global unavailable in Electron main process');
      }
      return new WsCtor(url) as unknown as TcpTunnelWebSocketLike;
    });

  const tunnels = new Map<string, ActiveTunnel>();
  let registeredIpc: PcAppIpcMainLike | null = null;
  let navigationGeneration = 0;
  let disposed = false;

  const clearSocketTimers = (entry: LocalSocketEntry): void => {
    if (entry.connectTimer) {
      clearTimeout(entry.connectTimer);
      entry.connectTimer = undefined;
    }
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = undefined;
    }
    if (entry.drainDeadlineTimer) {
      clearTimeout(entry.drainDeadlineTimer);
      entry.drainDeadlineTimer = undefined;
    }
  };

  const abortLocalSocketEntry = (
    tunnel: ActiveTunnel,
    entry: LocalSocketEntry,
    sendRemoteAbort: boolean,
  ): void => {
    if (entry.closed) return;
    entry.closed = true;
    entry.draining = false;
    clearSocketTimers(entry);
    if (tunnel.sockets.get(entry.connId) === entry) {
      tunnel.sockets.delete(entry.connId);
    }
    if (sendRemoteAbort && !tunnel.closed && tunnel.ws && tunnel.ws.readyState === 1) {
      try {
        tunnel.ws.send(packCloseAbortFrame(entry.connId));
      } catch {
        // ignore closed ws
      }
    }
    try {
      entry.socket.destroy();
    } catch {
      // ignore
    }
  };

  const enterDrainingStateIfHalfClosed = (tunnel: ActiveTunnel, entry: LocalSocketEntry): void => {
    if (entry.closed || entry.draining) return;
    if (!entry.localReadEnded || !entry.remoteWriteEnded) return;
    entry.draining = true;
    if (entry.connectTimer) {
      clearTimeout(entry.connectTimer);
      entry.connectTimer = undefined;
    }
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = undefined;
    }
    const deadlineTimer = setTimeout(() => {
      entry.drainDeadlineTimer = undefined;
      if (!entry.closed) {
        abortLocalSocketEntry(tunnel, entry, true);
      }
    }, HALF_CLOSE_DRAIN_TIMEOUT_MS);
    try {
      (deadlineTimer as { unref?: () => void }).unref?.();
    } catch {
      // ignore
    }
    entry.drainDeadlineTimer = deadlineTimer;
  };

  const scheduleBackpressureResume = (tunnel: ActiveTunnel, entry: LocalSocketEntry): void => {
    if (tunnel.closed || entry.closed || entry.localReadEnded || entry.drainTimer || !entry.opened) return;
    const timer = setTimeout(() => {
      entry.drainTimer = undefined;
      if (tunnel.closed || entry.closed || entry.localReadEnded || !tunnel.ws) return;
      const buffered = typeof tunnel.ws.bufferedAmount === 'number' ? tunnel.ws.bufferedAmount : 0;
      if (buffered < BACKPRESSURE_RESUME_BYTES) {
        entry.pausedByBackpressure = false;
        try {
          entry.socket.resume();
        } catch {
          // ignore destroyed socket
        }
        return;
      }
      scheduleBackpressureResume(tunnel, entry);
    }, BACKPRESSURE_POLL_MS);
    try {
      (timer as { unref?: () => void }).unref?.();
    } catch {
      // ignore
    }
    entry.drainTimer = timer;
  };

  const teardownTunnel = async (
    tunnelId: string,
    reason = 'tunnel_closed',
    notifyRenderer = false,
  ): Promise<void> => {
    const tunnel = tunnels.get(tunnelId);
    if (!tunnel) return;
    const wasActive = tunnel.state === 'active';
    if (tunnel.closed) return;
    tunnel.closed = true;
    tunnels.delete(tunnelId);
    tunnel.abortPending?.(new Error(reason));

    for (const entry of [...tunnel.sockets.values()]) {
      entry.closed = true;
      clearSocketTimers(entry);
      try {
        entry.socket.destroy();
      } catch {
        // ignore
      }
    }
    tunnel.sockets.clear();

    try {
      if (tunnel.ws && (tunnel.ws.readyState === 0 || tunnel.ws.readyState === 1)) {
        tunnel.ws.close(1000, reason);
      }
    } catch {
      // ignore
    }

    if (notifyRenderer && wasActive) {
      try {
        deps.onTunnelClosed?.({ tunnelId, reason });
      } catch {
        // ignore callback errors
      }
    }

    await new Promise<void>((resolve) => {
      if (!tunnel.server) {
        resolve();
        return;
      }
      try {
        (tunnel.server as { closeAllConnections?: () => void }).closeAllConnections?.();
        tunnel.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  const closeAll = async (): Promise<void> => {
    navigationGeneration += 1;
    const ids = [...tunnels.keys()];
    await Promise.allSettled(ids.map((id) => teardownTunnel(id, 'navigation_or_close_all', false)));
  };

  const allocateConnId = (tunnel: ActiveTunnel): number => {
    for (let i = 0; i < 1024; i++) {
      const id = tunnel.nextConnId;
      tunnel.nextConnId = tunnel.nextConnId >= 0xffff_ffff ? 1 : tunnel.nextConnId + 1;
      if (id !== 0 && !tunnel.sockets.has(id)) return id;
    }
    return 0;
  };

  const wireWebSocketHandlers = (
    ws: TcpTunnelWebSocketLike,
    handlers: {
      onOpen: () => void;
      onMessage: (data: unknown) => void;
      onError: () => void;
      onClose: () => void;
    },
  ): void => {
    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', () => handlers.onOpen());
      ws.addEventListener('message', (ev) => {
        const msgEvent = ev as { data?: unknown };
        handlers.onMessage(msgEvent?.data ?? ev);
      });
      ws.addEventListener('error', () => handlers.onError());
      ws.addEventListener('close', () => handlers.onClose());
      return;
    }
    if (typeof ws.on === 'function') {
      ws.on('open', () => handlers.onOpen());
      ws.on('message', (data) => handlers.onMessage(data));
      ws.on('error', () => handlers.onError());
      ws.on('close', () => handlers.onClose());
      return;
    }
    ws.onopen = () => handlers.onOpen();
    ws.onmessage = (ev) => handlers.onMessage(ev.data);
    ws.onerror = () => handlers.onError();
    ws.onclose = () => handlers.onClose();
  };

  const isContextStillValid = (tunnel: ActiveTunnel, event: PcAppIpcInvokeEventLike): boolean => {
    if (disposed || tunnel.closed) return false;
    if (navigationGeneration !== tunnel.openGeneration) return false;
    if (deps.getActiveOrigin() !== tunnel.openOrigin) return false;
    if (event.sender !== tunnel.openSender) return false;
    if (!deps.isTrustedSender(event)) return false;
    return true;
  };

  const handleOpen = async (
    event: PcAppIpcInvokeEventLike,
    request: unknown,
  ): Promise<PcAppTcpTunnelOpenResult> => {
    if (disposed || !deps.isTrustedSender(event)) {
      throw new Error('untrusted_sender');
    }
    if (tunnels.size >= maxTunnels) {
      throw new Error('tunnel_limit_exceeded');
    }

    const activeOrigin = deps.getActiveOrigin();
    const rawWsUrl =
      request && typeof request === 'object' ? (request as { wsUrl?: unknown }).wsUrl : undefined;
    const validUrl = validateTunnelWsUrl(rawWsUrl, activeOrigin, deps.getTrustedOrigins());
    if (!validUrl || !activeOrigin) {
      throw new Error('invalid_tunnel_ws_url');
    }

    const rawPreferredPorts =
      request && typeof request === 'object' ? (request as { preferredPorts?: unknown }).preferredPorts : undefined;
    const preferredPorts = sanitizePreferredPorts(rawPreferredPorts);

    const tunnelId = randomUUID();
    const openGeneration = navigationGeneration;
    const tunnel: ActiveTunnel = {
      tunnelId,
      state: 'pending',
      localPort: 0,
      openGeneration,
      openOrigin: activeOrigin,
      openSender: event.sender,
      server: null,
      ws: null,
      sockets: new Map(),
      nextConnId: 1,
      closed: false,
    };

    // Register BEFORE creating WS / binding so closeAll / dispose / capacity
    // see pending handshakes synchronously.
    tunnels.set(tunnelId, tunnel);

    let ws: TcpTunnelWebSocketLike;
    try {
      ws = createWs(validUrl.toString());
      ws.binaryType = 'arraybuffer';
      tunnel.ws = ws;
    } catch (err) {
      await teardownTunnel(tunnelId, 'open_failed', false);
      throw err instanceof Error ? err : new Error(String(err));
    }

    const connectResult = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let serverReady = false;
      let wsReady = false;
      const timer = setTimeout(() => {
        fail(new Error('tunnel_connect_timeout'));
      }, connectTimeoutMs);
      try {
        (timer as { unref?: () => void }).unref?.();
      } catch {
        // ignore
      }

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tunnel.abortPending = undefined;
        reject(err);
      };
      tunnel.abortPending = fail;

      const succeedIfReady = () => {
        if (settled || !serverReady || !wsReady) return;
        if (!isContextStillValid(tunnel, event)) {
          fail(new Error('tunnel_aborted'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        tunnel.abortPending = undefined;
        resolve(tunnel.localPort);
      };

      const wireServerHandlers = (server: net.Server) => {
        server.on('error', (err) => {
          if (!settled) {
            fail(err instanceof Error ? err : new Error(String(err)));
          } else {
            void teardownTunnel(tunnelId, 'loopback_server_error', true);
          }
        });

        server.on('connection', (socket) => {
        if (
          tunnel.closed
          || tunnel.state !== 'active'
          || !tunnel.ws
          || tunnel.ws.readyState !== 1
          || navigationGeneration !== tunnel.openGeneration
          || deps.getActiveOrigin() !== tunnel.openOrigin
        ) {
          socket.destroy();
          return;
        }
        if (tunnel.sockets.size >= PC_APP_TCP_TUNNEL_MAX_STREAMS) {
          socket.destroy();
          return;
        }
        const connId = allocateConnId(tunnel);
        if (connId === 0) {
          socket.destroy();
          return;
        }
        socket.setNoDelay(true);
        // Pause reading until daemon confirms TCP connect via OPENED (preserves ordering + ECONNREFUSED fast abort).
        socket.pause();
        const entry: LocalSocketEntry = {
          connId,
          socket,
          opened: false,
          localReadEnded: false,
          remoteWriteEnded: false,
          draining: false,
          pausedByBackpressure: false,
          closed: false,
        };
        tunnel.sockets.set(connId, entry);

        const connectAckTimer = setTimeout(() => {
          entry.connectTimer = undefined;
          if (!entry.closed && !entry.opened) {
            abortLocalSocketEntry(tunnel, entry, true);
          }
        }, connectTimeoutMs);
        try {
          (connectAckTimer as { unref?: () => void }).unref?.();
        } catch {
          // ignore
        }
        entry.connectTimer = connectAckTimer;

        try {
          tunnel.ws.send(packFrame(connId, PC_APP_TCP_TUNNEL_OP.OPEN));
        } catch {
          abortLocalSocketEntry(tunnel, entry, false);
          return;
        }

        socket.on('data', (chunk: Buffer) => {
          if (tunnel.closed || entry.closed || entry.localReadEnded || !tunnel.ws || chunk.length === 0) return;
          let offset = 0;
          while (offset < chunk.length && !tunnel.closed && !entry.closed && !entry.localReadEnded) {
            const bufferedNow = typeof tunnel.ws.bufferedAmount === 'number' ? tunnel.ws.bufferedAmount : 0;
            if (bufferedNow > PC_APP_TCP_TUNNEL_MAX_WS_HARD_CAP_BYTES) {
              abortLocalSocketEntry(tunnel, entry, true);
              return;
            }
            const end = Math.min(chunk.length, offset + PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES);
            const slice = chunk.subarray(offset, end);
            try {
              tunnel.ws.send(packFrame(connId, PC_APP_TCP_TUNNEL_OP.DATA, slice));
            } catch {
              abortLocalSocketEntry(tunnel, entry, false);
              return;
            }
            offset = end;
          }
          const buffered = typeof tunnel.ws.bufferedAmount === 'number' ? tunnel.ws.bufferedAmount : 0;
          if (!entry.closed && !entry.localReadEnded && !entry.pausedByBackpressure && buffered >= PC_APP_TCP_TUNNEL_MAX_WS_BUFFERED_BYTES) {
            entry.pausedByBackpressure = true;
            try {
              socket.pause();
            } catch {
              // ignore
            }
            scheduleBackpressureResume(tunnel, entry);
          }
        });

        socket.on('end', () => {
          if (entry.closed || entry.localReadEnded) return;
          entry.localReadEnded = true;
          if (entry.drainTimer) {
            clearTimeout(entry.drainTimer);
            entry.drainTimer = undefined;
          }
          if (!tunnel.closed && tunnel.ws && tunnel.ws.readyState === 1) {
            try {
              tunnel.ws.send(packFrame(connId, PC_APP_TCP_TUNNEL_OP.CLOSE));
            } catch {
              // ignore
            }
          }
          enterDrainingStateIfHalfClosed(tunnel, entry);
        });

        socket.on('error', () => {
          abortLocalSocketEntry(tunnel, entry, true);
        });

        socket.on('close', (hadError) => {
          if (entry.closed) return;
          if (!hadError && entry.localReadEnded && entry.remoteWriteEnded) {
            entry.closed = true;
            entry.draining = false;
            clearSocketTimers(entry);
            if (tunnel.sockets.get(entry.connId) === entry) {
              tunnel.sockets.delete(entry.connId);
            }
            return;
          }
          abortLocalSocketEntry(tunnel, entry, true);
        });
      });
      };

      const handleIncomingParsed = (parsed: { op: number; connId: number; payload: Uint8Array }) => {
        if (parsed.op === PC_APP_TCP_TUNNEL_OP.PING) {
          if (!tunnel.closed && tunnel.ws && tunnel.ws.readyState === 1) {
            try {
              tunnel.ws.send(packFrame(0, PC_APP_TCP_TUNNEL_OP.PONG));
            } catch {
              // ignore
            }
          }
          return;
        }
        if (parsed.op === PC_APP_TCP_TUNNEL_OP.PONG) {
          return;
        }
        if (parsed.op === PC_APP_TCP_TUNNEL_OP.OPEN) {
          void teardownTunnel(tunnelId, 'invalid_tunnel_op', true);
          return;
        }

        const entry = tunnel.sockets.get(parsed.connId);
        if (!entry || entry.closed) return;

        if (parsed.op === PC_APP_TCP_TUNNEL_OP.OPENED) {
          entry.opened = true;
          if (entry.connectTimer) {
            clearTimeout(entry.connectTimer);
            entry.connectTimer = undefined;
          }
          try {
            entry.socket.resume();
          } catch {
            // ignore
          }
          return;
        }

        if (parsed.op === PC_APP_TCP_TUNNEL_OP.DATA) {
          if (entry.remoteWriteEnded) return;
          if (entry.socket.writableLength + parsed.payload.byteLength > maxSocketWriteQueueBytes) {
            abortLocalSocketEntry(tunnel, entry, true);
            return;
          }
          try {
            if (!entry.socket.destroyed && entry.socket.writable) {
              entry.socket.write(
                Buffer.from(parsed.payload.buffer, parsed.payload.byteOffset, parsed.payload.byteLength),
              );
            }
          } catch {
            abortLocalSocketEntry(tunnel, entry, true);
          }
          return;
        }

        if (parsed.op === PC_APP_TCP_TUNNEL_OP.CLOSE) {
          const isAbort = parsed.payload.byteLength === 1 && parsed.payload[0] === PC_APP_TCP_TUNNEL_CLOSE_ABORT;
          if (isAbort) {
            abortLocalSocketEntry(tunnel, entry, false);
            return;
          }
          if (entry.remoteWriteEnded) return;
          entry.remoteWriteEnded = true;
          try {
            entry.socket.end();
          } catch {
            abortLocalSocketEntry(tunnel, entry, false);
            return;
          }
          enterDrainingStateIfHalfClosed(tunnel, entry);
        }
      };

      wireWebSocketHandlers(ws, {
        onOpen: () => {
          wsReady = true;
          succeedIfReady();
        },
        onMessage: (rawData) => {
          if (tunnel.closed) return;
          const bytes = toBytes(rawData);
          if (!bytes) {
            if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
              void rawData.arrayBuffer().then((buf) => {
                if (tunnel.closed) return;
                const parsed = parseFrame(new Uint8Array(buf));
                if (!parsed) {
                  void teardownTunnel(tunnelId, 'invalid_tunnel_frame', true);
                  return;
                }
                handleIncomingParsed(parsed);
              });
              return;
            }
            void teardownTunnel(tunnelId, 'invalid_tunnel_frame', true);
            return;
          }
          const parsed = parseFrame(bytes);
          if (!parsed) {
            void teardownTunnel(tunnelId, 'invalid_tunnel_frame', true);
            return;
          }
          handleIncomingParsed(parsed);
        },
        onError: () => {
          if (!settled) fail(new Error('tunnel_ws_error'));
          else void teardownTunnel(tunnelId, 'tunnel_ws_error', true);
        },
        onClose: () => {
          if (!settled) fail(new Error('tunnel_ws_closed'));
          else void teardownTunnel(tunnelId, 'tunnel_ws_closed', true);
        },
      });

      void bindLoopbackServer(
        preferredPorts,
        () => settled || tunnel.closed || disposed || navigationGeneration !== openGeneration,
      ).then(({ server, localPort }) => {
        if (settled || tunnel.closed || disposed || navigationGeneration !== openGeneration) {
          try {
            server.close();
          } catch {
            // ignore
          }
          fail(new Error('tunnel_aborted'));
          return;
        }
        tunnel.server = server;
        tunnel.localPort = localPort;
        wireServerHandlers(server);
        serverReady = true;
        succeedIfReady();
      }).catch((err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    }).catch(async (err) => {
      await teardownTunnel(tunnelId, err instanceof Error ? err.message : 'open_failed', false);
      throw err;
    });

    if (!isContextStillValid(tunnel, event)) {
      await teardownTunnel(tunnelId, 'tunnel_aborted', false);
      throw new Error('tunnel_aborted');
    }

    tunnel.state = 'active';
    return {
      tunnelId,
      localPort: connectResult,
      localUrl: `http://127.0.0.1:${connectResult}`,
    };
  };

  const handleClose = async (event: PcAppIpcInvokeEventLike, request: unknown): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) return false;
    const tunnelId =
      request && typeof request === 'object' ? (request as { tunnelId?: unknown }).tunnelId : undefined;
    if (typeof tunnelId !== 'string' || !tunnelId) return false;
    const existed = tunnels.has(tunnelId);
    await teardownTunnel(tunnelId, 'explicit_close', false);
    return existed;
  };

  const handleCloseAll = async (event: PcAppIpcInvokeEventLike): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) return false;
    await closeAll();
    return true;
  };

  const handleNavigate = async (event: PcAppIpcInvokeEventLike, request: unknown): Promise<boolean> => {
    if (disposed || !deps.isTrustedSender(event)) return false;
    if (!request || typeof request !== 'object') return false;
    const { tunnelId, delta } = request as { tunnelId?: unknown; delta?: unknown };
    if (typeof tunnelId !== 'string' || !tunnelId) return false;
    if (delta !== -1 && delta !== 1) return false;

    const tunnel = tunnels.get(tunnelId);
    if (!tunnel || tunnel.closed || tunnel.state !== 'active' || tunnel.localPort <= 0) return false;
    if (!isContextStillValid(tunnel, event)) return false;

    const senderObj = event.sender as { mainFrame?: PcAppIpcFrameLike | null } | null | undefined;
    const mainFrame = senderObj?.mainFrame;
    const subtree = mainFrame?.framesInSubtree;
    if (!mainFrame || !Array.isArray(subtree)) return false;

    const expectedOrigin = `http://127.0.0.1:${tunnel.localPort}`;
    const targetFrame = subtree.find((frame) => {
      if (!frame || frame === mainFrame) return false;
      if (frame.detached === true) return false;
      if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) return false;
      return frameMatchesLoopbackOrigin(frame, expectedOrigin);
    });
    if (!targetFrame || typeof targetFrame.executeJavaScript !== 'function') return false;

    try {
      await targetFrame.executeJavaScript(delta < 0 ? 'window.history.back()' : 'window.history.forward()', true);
      return true;
    } catch {
      return false;
    }
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.open);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.close);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.closeAll);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.navigate);
    if (registeredIpc === ipcMain) {
      registeredIpc = null;
    }
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.open);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.close);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.closeAll);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.navigate);
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.open, handleOpen);
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.close, handleClose);
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.closeAll, handleCloseAll);
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.navigate, handleNavigate);
    registeredIpc = ipcMain;
  };

  const isAllowedLoopbackUrl = (rawUrl: string): boolean => {
    if (!rawUrl || tunnels.size === 0) return false;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') return false;
    if (parsed.username || parsed.password) return false;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0) return false;
    for (const tunnel of tunnels.values()) {
      if (!tunnel.closed && tunnel.state === 'active' && tunnel.localPort === port) return true;
    }
    return false;
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    await closeAll();
  };

  return {
    registerIpc,
    unregisterIpc,
    closeAll,
    dispose,
    isAllowedLoopbackUrl,
    getActiveTunnelCount: () => tunnels.size,
  };
}
