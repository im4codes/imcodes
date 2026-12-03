import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

/** Matches shared/local-tcp-tunnel.ts constants without breaking pc-app's rootDir. */
export const PC_APP_TCP_TUNNEL_OP = {
  OPEN: 0x01,
  DATA: 0x02,
  CLOSE: 0x03,
} as const;

export const PC_APP_TCP_TUNNEL_HEADER_BYTES = 5;
export const PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES = 64 * 1024;
export const PC_APP_TCP_TUNNEL_MAX_FRAME_BYTES = PC_APP_TCP_TUNNEL_HEADER_BYTES + PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES;
export const PC_APP_TCP_TUNNEL_MAX_STREAMS = 64;
export const PC_APP_TCP_TUNNEL_MAX_TUNNELS = 32;
export const PC_APP_TCP_TUNNEL_MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const WS_CONNECT_TIMEOUT_MS = 10_000;
const BACKPRESSURE_RESUME_BYTES = Math.floor(PC_APP_TCP_TUNNEL_MAX_WS_BUFFERED_BYTES / 2);
const BACKPRESSURE_POLL_MS = 20;
const CLOSE_LINGER_MS = 2_000;

export const PC_APP_TCP_TUNNEL_CHANNELS = Object.freeze({
  open: 'imcodes:pc-tcp-tunnel:open',
  close: 'imcodes:pc-tcp-tunnel:close',
  closeAll: 'imcodes:pc-tcp-tunnel:close-all',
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
}

export interface PcAppTcpTunnelOpenResult {
  tunnelId: string;
  localPort: number;
}

export interface PcAppTcpTunnelController {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
  closeAll: () => Promise<void>;
  dispose: () => Promise<void>;
  isAllowedLoopbackUrl: (rawUrl: string) => boolean;
  getActiveTunnelCount: () => number;
}

function packFrame(
  connId: number,
  op: (typeof PC_APP_TCP_TUNNEL_OP)[keyof typeof PC_APP_TCP_TUNNEL_OP],
  payload?: Uint8Array,
): Uint8Array {
  const body = payload ?? new Uint8Array(0);
  const out = new Uint8Array(PC_APP_TCP_TUNNEL_HEADER_BYTES + body.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, connId >>> 0, false);
  out[4] = op;
  if (body.byteLength > 0) out.set(body, PC_APP_TCP_TUNNEL_HEADER_BYTES);
  return out;
}

function parseFrame(bytes: Uint8Array): { connId: number; op: number; payload: Uint8Array } | null {
  if (
    bytes.byteLength < PC_APP_TCP_TUNNEL_HEADER_BYTES
    || bytes.byteLength > PC_APP_TCP_TUNNEL_MAX_FRAME_BYTES
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const connId = view.getUint32(0, false);
  const op = bytes[4]!;
  if (
    connId === 0
    || (op !== PC_APP_TCP_TUNNEL_OP.OPEN && op !== PC_APP_TCP_TUNNEL_OP.DATA && op !== PC_APP_TCP_TUNNEL_OP.CLOSE)
  ) {
    return null;
  }
  const payload = bytes.subarray(PC_APP_TCP_TUNNEL_HEADER_BYTES);
  if ((op === PC_APP_TCP_TUNNEL_OP.OPEN || op === PC_APP_TCP_TUNNEL_OP.CLOSE) && payload.byteLength !== 0) {
    return null;
  }
  if (op === PC_APP_TCP_TUNNEL_OP.DATA && payload.byteLength === 0) {
    return null;
  }
  return { connId, op, payload };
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
  pausedByBackpressure: boolean;
  drainTimer?: ReturnType<typeof setTimeout>;
  lingerTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface ActiveTunnel {
  tunnelId: string;
  localPort: number;
  server: net.Server;
  ws: TcpTunnelWebSocketLike;
  sockets: Map<number, LocalSocketEntry>;
  nextConnId: number;
  closed: boolean;
}

export function createPcAppTcpTunnelController(
  deps: PcAppTcpTunnelControllerDeps,
): PcAppTcpTunnelController {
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
  let disposed = false;

  const clearSocketTimers = (entry: LocalSocketEntry): void => {
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = undefined;
    }
    if (entry.lingerTimer) {
      clearTimeout(entry.lingerTimer);
      entry.lingerTimer = undefined;
    }
  };

  const closeLocalSocketEntry = (tunnel: ActiveTunnel, entry: LocalSocketEntry, sendRemoteClose: boolean): void => {
    if (entry.closed) return;
    entry.closed = true;
    clearSocketTimers(entry);
    tunnel.sockets.delete(entry.connId);
    if (sendRemoteClose && !tunnel.closed && tunnel.ws.readyState === 1) {
      try {
        tunnel.ws.send(packFrame(entry.connId, PC_APP_TCP_TUNNEL_OP.CLOSE));
      } catch {
        // ignore closed ws
      }
    }
  };

  const scheduleBackpressureResume = (tunnel: ActiveTunnel, entry: LocalSocketEntry): void => {
    if (tunnel.closed || entry.closed || entry.drainTimer) return;
    const timer = setTimeout(() => {
      entry.drainTimer = undefined;
      if (tunnel.closed || entry.closed) return;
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

  const teardownTunnel = async (tunnelId: string): Promise<void> => {
    const tunnel = tunnels.get(tunnelId);
    if (!tunnel || tunnel.closed) return;
    tunnel.closed = true;
    tunnels.delete(tunnelId);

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
      if (tunnel.ws.readyState === 0 || tunnel.ws.readyState === 1) {
        tunnel.ws.close(1000, 'tunnel closed');
      }
    } catch {
      // ignore
    }

    await new Promise<void>((resolve) => {
      try {
        tunnel.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  const closeAll = async (): Promise<void> => {
    const ids = [...tunnels.keys()];
    await Promise.allSettled(ids.map((id) => teardownTunnel(id)));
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

  const handleOpen = async (
    event: PcAppIpcInvokeEventLike,
    request: unknown,
  ): Promise<PcAppTcpTunnelOpenResult> => {
    if (disposed || !deps.isTrustedSender(event)) {
      throw new Error('untrusted_sender');
    }
    if (tunnels.size >= PC_APP_TCP_TUNNEL_MAX_TUNNELS) {
      throw new Error('tunnel_limit_exceeded');
    }

    const rawWsUrl =
      request && typeof request === 'object' ? (request as { wsUrl?: unknown }).wsUrl : undefined;
    const validUrl = validateTunnelWsUrl(rawWsUrl, deps.getActiveOrigin(), deps.getTrustedOrigins());
    if (!validUrl) {
      throw new Error('invalid_tunnel_ws_url');
    }

    const tunnelId = randomUUID();
    const server = net.createServer();
    let ws: TcpTunnelWebSocketLike;
    try {
      ws = createWs(validUrl.toString());
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      try {
        server.close();
      } catch {
        // ignore
      }
      throw err instanceof Error ? err : new Error(String(err));
    }

    const tunnel: ActiveTunnel = {
      tunnelId,
      localPort: 0,
      server,
      ws,
      sockets: new Map(),
      nextConnId: 1,
      closed: false,
    };

    const connectResult = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let serverReady = false;
      let wsReady = false;
      const timer = setTimeout(() => {
        fail(new Error('tunnel_connect_timeout'));
      }, WS_CONNECT_TIMEOUT_MS);

      const succeedIfReady = () => {
        if (settled || !serverReady || !wsReady) return;
        if (disposed || tunnel.closed) {
          fail(new Error('tunnel_aborted'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(tunnel.localPort);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tunnel.closed = true;
        try {
          if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, 'open failed');
        } catch {
          // ignore
        }
        try {
          server.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      server.on('error', (err) => {
        if (!settled) {
          fail(err instanceof Error ? err : new Error(String(err)));
        } else {
          void teardownTunnel(tunnelId);
        }
      });

      server.on('connection', (socket) => {
        if (tunnel.closed || tunnel.ws.readyState !== 1) {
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
        const entry: LocalSocketEntry = {
          connId,
          socket,
          pausedByBackpressure: false,
          closed: false,
        };
        tunnel.sockets.set(connId, entry);

        try {
          tunnel.ws.send(packFrame(connId, PC_APP_TCP_TUNNEL_OP.OPEN));
        } catch {
          closeLocalSocketEntry(tunnel, entry, false);
          socket.destroy();
          return;
        }

        socket.on('data', (chunk: Buffer) => {
          if (tunnel.closed || entry.closed || chunk.length === 0) return;
          let offset = 0;
          while (offset < chunk.length && !tunnel.closed && !entry.closed) {
            const end = Math.min(chunk.length, offset + PC_APP_TCP_TUNNEL_MAX_CHUNK_BYTES);
            const slice = chunk.subarray(offset, end);
            try {
              tunnel.ws.send(packFrame(connId, PC_APP_TCP_TUNNEL_OP.DATA, slice));
            } catch {
              closeLocalSocketEntry(tunnel, entry, false);
              socket.destroy();
              return;
            }
            offset = end;
          }
          const buffered = typeof tunnel.ws.bufferedAmount === 'number' ? tunnel.ws.bufferedAmount : 0;
          if (!entry.closed && !entry.pausedByBackpressure && buffered >= PC_APP_TCP_TUNNEL_MAX_WS_BUFFERED_BYTES) {
            entry.pausedByBackpressure = true;
            try {
              socket.pause();
            } catch {
              // ignore
            }
            scheduleBackpressureResume(tunnel, entry);
          }
        });

        socket.on('error', () => {
          closeLocalSocketEntry(tunnel, entry, true);
          socket.destroy();
        });

        socket.on('close', () => {
          closeLocalSocketEntry(tunnel, entry, true);
        });
      });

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
                  void teardownTunnel(tunnelId);
                  return;
                }
                handleIncomingParsed(parsed);
              });
              return;
            }
            void teardownTunnel(tunnelId);
            return;
          }
          const parsed = parseFrame(bytes);
          if (!parsed) {
            void teardownTunnel(tunnelId);
            return;
          }
          handleIncomingParsed(parsed);
        },
        onError: () => {
          if (!settled) fail(new Error('tunnel_ws_error'));
          else void teardownTunnel(tunnelId);
        },
        onClose: () => {
          if (!settled) fail(new Error('tunnel_ws_closed'));
          else void teardownTunnel(tunnelId);
        },
      });

      const handleIncomingParsed = (parsed: { connId: number; op: number; payload: Uint8Array }) => {
        const entry = tunnel.sockets.get(parsed.connId);
        if (!entry || entry.closed) return;

        if (parsed.op === PC_APP_TCP_TUNNEL_OP.DATA) {
          try {
            if (!entry.socket.destroyed && entry.socket.writable) {
              entry.socket.write(
                Buffer.from(parsed.payload.buffer, parsed.payload.byteOffset, parsed.payload.byteLength),
              );
            }
          } catch {
            closeLocalSocketEntry(tunnel, entry, true);
            entry.socket.destroy();
          }
          return;
        }

        if (parsed.op === PC_APP_TCP_TUNNEL_OP.CLOSE) {
          closeLocalSocketEntry(tunnel, entry, false);
          // Flush any previously written DATA frames to Chromium/browser before sending TCP FIN.
          try {
            entry.socket.end();
          } catch {
            entry.socket.destroy();
            return;
          }
          const linger = setTimeout(() => {
            entry.lingerTimer = undefined;
            try {
              entry.socket.destroy();
            } catch {
              // ignore
            }
          }, CLOSE_LINGER_MS);
          try {
            (linger as { unref?: () => void }).unref?.();
          } catch {
            // ignore
          }
          entry.lingerTimer = linger;
        }
      };

      try {
        server.listen({ host: '127.0.0.1', port: 0 }, () => {
          const addr = server.address();
          if (!addr || typeof addr === 'string' || addr.port <= 0) {
            fail(new Error('loopback_listen_failed'));
            return;
          }
          tunnel.localPort = addr.port;
          serverReady = true;
          succeedIfReady();
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (disposed) {
      await teardownTunnel(tunnelId);
      throw new Error('tunnel_disposed');
    }

    tunnels.set(tunnelId, tunnel);
    return { tunnelId, localPort: connectResult };
  };

  const handleClose = async (event: PcAppIpcInvokeEventLike, request: unknown): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) return false;
    const tunnelId =
      request && typeof request === 'object' ? (request as { tunnelId?: unknown }).tunnelId : undefined;
    if (typeof tunnelId !== 'string' || !tunnelId) return false;
    const existed = tunnels.has(tunnelId);
    await teardownTunnel(tunnelId);
    return existed;
  };

  const handleCloseAll = async (event: PcAppIpcInvokeEventLike): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) return false;
    await closeAll();
    return true;
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.open);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.close);
    ipcMain.removeHandler?.(PC_APP_TCP_TUNNEL_CHANNELS.closeAll);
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
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.open, handleOpen);
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.close, handleClose);
    ipcMain.handle(PC_APP_TCP_TUNNEL_CHANNELS.closeAll, handleCloseAll);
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
      if (!tunnel.closed && tunnel.localPort === port) return true;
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
