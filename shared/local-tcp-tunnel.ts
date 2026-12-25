/**
 * Pure L4 TCP loopback tunnel wire protocol, limits, and validation helpers.
 *
 * Client <-> Server (per-session WebSocket `/api/server/:serverId/tcp-tunnel?ticket=...`):
 *   [op: u8 (1B)][connId: u32BE (4B)][payload...]
 *   - OPEN   (0x01): client -> server, connId > 0, payload length 0 (targetPort fixed server-side)
 *   - OPENED (0x02): server -> client, connId > 0, payload length 0 (target loopback TCP connected)
 *   - DATA   (0x03): bidirectional,  connId > 0, raw TCP bytes (1..MAX_CHUNK_BYTES)
 *   - CLOSE  (0x04): bidirectional,  connId > 0, payload length 0 (orderly FIN) or [0x01] (abort/RST)
 *   - PING   (0x05): bidirectional,  connId = 0, payload length 0 (keepalive request)
 *   - PONG   (0x06): bidirectional,  connId = 0, payload length 0 (keepalive response)
 *
 * Server <-> Daemon (shared daemon WebSocket binary channel, magic 0x05):
 *   [0x05 (1B)][op: u8 (1B)][streamId: u32BE (4B)][payload...]
 *   - OPEN   (0x01): server -> daemon, streamId > 0, [targetPort: u16BE (2B)]
 *   - OPENED (0x02): daemon -> server, streamId > 0, payload length 0
 *   - DATA   (0x03): bidirectional,  streamId > 0, raw TCP bytes (1..MAX_CHUNK_BYTES)
 *   - CLOSE  (0x04): bidirectional,  streamId > 0, payload length 0 (orderly FIN) or [0x01] (abort/RST)
 *   - PING   (0x05): bidirectional,  streamId = 0, payload length 0
 *   - PONG   (0x06): bidirectional,  streamId = 0, payload length 0
 *   - PAUSE  (0x07): server -> daemon, streamId > 0, payload length 0 (downlink backpressure)
 *   - RESUME (0x08): server -> daemon, streamId > 0, payload length 0 (downlink drain resume)
 */

export const TCP_TUNNEL_DAEMON_MAGIC = 0x05;

export const TCP_TUNNEL_OP = {
  OPEN: 0x01,
  OPENED: 0x02,
  DATA: 0x03,
  CLOSE: 0x04,
  PING: 0x05,
  PONG: 0x06,
  PAUSE: 0x07,
  RESUME: 0x08,
} as const;

export type TcpTunnelOp = (typeof TCP_TUNNEL_OP)[keyof typeof TCP_TUNNEL_OP];

/** Optional 1-byte CLOSE payload markers: 0x01 = abort/RST; 0x02 = socket actually closed after dual-FIN drain. */
export const TCP_TUNNEL_CLOSE_ABORT = 0x01;
export const TCP_TUNNEL_CLOSE_DRAINED = 0x02;

export const TCP_TUNNEL_CLIENT_HEADER_BYTES = 5;
export const TCP_TUNNEL_DAEMON_HEADER_BYTES = 6;
export const LOCAL_PREVIEW_HISTORY_MAX = 10;

export const TCP_TUNNEL_STICKY_MIN_PORT = 1024;
export const TCP_TUNNEL_PRIVILEGED_PORT_OFFSET = 10000;
export const TCP_TUNNEL_MAX_PREFERRED_PORTS = 16;

export const TCP_TUNNEL_LIMITS = {
  MIN_PORT: 1,
  MAX_PORT: 65535,
  MAX_STREAMS_PER_SESSION: 64,
  MAX_STREAMS_PER_BRIDGE: 256,
  MAX_TUNNELS_PER_USER_PER_BRIDGE: 8,
  MAX_TUNNELS_PER_BRIDGE: 32,
  MAX_CHUNK_BYTES: 64 * 1024,
  MAX_CLIENT_FRAME_BYTES: TCP_TUNNEL_CLIENT_HEADER_BYTES + 64 * 1024,
  MAX_DAEMON_FRAME_BYTES: TCP_TUNNEL_DAEMON_HEADER_BYTES + 64 * 1024,
  MAX_PENDING_CONNECT_BYTES: 256 * 1024,
  MAX_SOCKET_WRITE_QUEUE_BYTES: 4 * 1024 * 1024,
  MAX_WS_BUFFERED_BYTES: 2 * 1024 * 1024,
  MAX_BRIDGE_WS_BUFFERED_BYTES: 2 * 1024 * 1024,
  MAX_BRIDGE_WS_HARD_CAP_BYTES: 4 * 1024 * 1024,
  TICKET_TTL_MS: 60_000,
  CONNECT_TIMEOUT_MS: 10_000,
  HALF_CLOSE_DRAIN_TIMEOUT_MS: 30_000,
  CLOSE_HEADROOM_BYTES: 4096,
  IDLE_TIMEOUT_MS: 10 * 60_000,
  MAX_LIFETIME_MS: 60 * 60_000,
  PING_INTERVAL_MS: 30_000,
} as const;

export interface ParsedClientTcpTunnelFrame {
  op: TcpTunnelOp;
  connId: number;
  payload: Uint8Array;
}

export interface ParsedDaemonTcpTunnelFrame {
  op: TcpTunnelOp;
  streamId: number;
  payload: Uint8Array;
}

export interface TcpTunnelTicketResponse {
  ticket: string;
  serverId: string;
  port: number;
  wsPath: string;
  expiresAt: number;
}

export function isValidTcpTunnelPort(port: unknown): port is number {
  return (
    typeof port === 'number'
    && Number.isInteger(port)
    && port >= TCP_TUNNEL_LIMITS.MIN_PORT
    && port <= TCP_TUNNEL_LIMITS.MAX_PORT
  );
}

export function isStickyTcpTunnelPort(port: unknown): port is number {
  return (
    typeof port === 'number'
    && Number.isInteger(port)
    && port >= TCP_TUNNEL_STICKY_MIN_PORT
    && port <= TCP_TUNNEL_LIMITS.MAX_PORT
  );
}

/**
 * Filter candidate local loopback ports to unique integers in 1024..65535,
 * preserving caller order and capping at TCP_TUNNEL_MAX_PREFERRED_PORTS.
 */
export function sanitizePreferredLocalTunnelPorts(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!isStickyTcpTunnelPort(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= TCP_TUNNEL_MAX_PREFERRED_PORTS) break;
  }
  return out;
}

/**
 * Derive ordered non-privileged local loopback port candidates for `targetPort`:
 * use `targetPort` directly when in 1024..65535 (or `targetPort + 10000` for
 * privileged ports 1..1023), incrementing sequentially up to 16 candidates
 * (clamped at 65535) so occupied ports step up +1 instead of hashing/drifting.
 */
export function derivePreferredLocalTunnelPorts(targetPort: number): number[] {
  if (!isValidTcpTunnelPort(targetPort)) return [];
  const basePort = targetPort >= TCP_TUNNEL_STICKY_MIN_PORT
    ? targetPort
    : targetPort + TCP_TUNNEL_PRIVILEGED_PORT_OFFSET;
  const out: number[] = [];
  for (let i = 0; i < TCP_TUNNEL_MAX_PREFERRED_PORTS; i += 1) {
    const candidate = basePort + i;
    if (candidate > TCP_TUNNEL_LIMITS.MAX_PORT) break;
    out.push(candidate);
  }
  return out;
}

export function parseTcpTunnelPort(input: unknown): number | null {
  if (typeof input === 'number') {
    return isValidTcpTunnelPort(input) ? input : null;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return isValidTcpTunnelPort(parsed) ? parsed : null;
  }
  return null;
}

export function isValidTcpTunnelOp(op: number): op is TcpTunnelOp {
  return (
    op === TCP_TUNNEL_OP.OPEN
    || op === TCP_TUNNEL_OP.OPENED
    || op === TCP_TUNNEL_OP.DATA
    || op === TCP_TUNNEL_OP.CLOSE
    || op === TCP_TUNNEL_OP.PING
    || op === TCP_TUNNEL_OP.PONG
  );
}

export function isValidDaemonTcpTunnelOp(op: number): op is TcpTunnelOp {
  return isValidTcpTunnelOp(op) || op === TCP_TUNNEL_OP.PAUSE || op === TCP_TUNNEL_OP.RESUME;
}

export function isTcpTunnelControlOp(op: TcpTunnelOp): boolean {
  return op === TCP_TUNNEL_OP.PING || op === TCP_TUNNEL_OP.PONG;
}

export function isTcpTunnelAbortClose(payload: Uint8Array): boolean {
  return payload.byteLength === 1 && payload[0] === TCP_TUNNEL_CLOSE_ABORT;
}

export function isTcpTunnelDrainedClose(payload: Uint8Array): boolean {
  return payload.byteLength === 1 && payload[0] === TCP_TUNNEL_CLOSE_DRAINED;
}

function isValidStreamOrConnId(id: number): boolean {
  return Number.isInteger(id) && id > 0 && id <= 0xffff_ffff;
}

function isValidHeaderId(op: TcpTunnelOp, id: number): boolean {
  if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) return false;
  if (isTcpTunnelControlOp(op)) return id === 0;
  return id > 0;
}

function isValidClosePayload(payload: Uint8Array): boolean {
  return (
    payload.byteLength === 0
    || (payload.byteLength === 1 && (payload[0] === TCP_TUNNEL_CLOSE_ABORT || payload[0] === TCP_TUNNEL_CLOSE_DRAINED))
  );
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

/** Encode a Client <-> Server tunnel frame: `[u8 op][u32be connId][payload]`. */
export function packClientTcpTunnelFrame(
  connId: number,
  op: TcpTunnelOp,
  payload?: Uint8Array,
): Uint8Array {
  if (!isValidTcpTunnelOp(op)) {
    throw new RangeError(`Invalid tcp tunnel op: ${op}`);
  }
  if (!isValidHeaderId(op, connId)) {
    throw new RangeError(`Invalid tcp tunnel connId ${connId} for op ${op}`);
  }
  const body = payload ?? new Uint8Array(0);
  if (
    op === TCP_TUNNEL_OP.OPEN
    || op === TCP_TUNNEL_OP.OPENED
    || op === TCP_TUNNEL_OP.PING
    || op === TCP_TUNNEL_OP.PONG
  ) {
    if (body.byteLength !== 0) {
      throw new RangeError(`Client tcp tunnel op ${op} must have empty payload`);
    }
  } else if (op === TCP_TUNNEL_OP.CLOSE) {
    if (!isValidClosePayload(body)) {
      throw new RangeError(`Client tcp tunnel CLOSE payload invalid (len=${body.byteLength})`);
    }
  } else if (body.byteLength === 0 || body.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    throw new RangeError(`Tcp tunnel DATA chunk length invalid: ${body.byteLength}`);
  }

  const out = new Uint8Array(TCP_TUNNEL_CLIENT_HEADER_BYTES + body.byteLength);
  out[0] = op;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, connId >>> 0, false);
  if (body.byteLength > 0) {
    out.set(body, TCP_TUNNEL_CLIENT_HEADER_BYTES);
  }
  return out;
}

export function packClientTcpTunnelCloseAbortFrame(connId: number): Uint8Array {
  return packClientTcpTunnelFrame(connId, TCP_TUNNEL_OP.CLOSE, new Uint8Array([TCP_TUNNEL_CLOSE_ABORT]));
}

/** Decode a Client <-> Server tunnel frame; returns null if malformed. */
export function parseClientTcpTunnelFrame(
  raw: Uint8Array | ArrayBuffer,
): ParsedClientTcpTunnelFrame | null {
  const bytes = toUint8Array(raw);
  if (
    bytes.byteLength < TCP_TUNNEL_CLIENT_HEADER_BYTES
    || bytes.byteLength > TCP_TUNNEL_LIMITS.MAX_CLIENT_FRAME_BYTES
  ) {
    return null;
  }
  const op = bytes[0]!;
  if (!isValidTcpTunnelOp(op)) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const connId = view.getUint32(1, false);
  if (!isValidHeaderId(op, connId)) {
    return null;
  }
  const payload = bytes.subarray(TCP_TUNNEL_CLIENT_HEADER_BYTES);
  if (
    op === TCP_TUNNEL_OP.OPEN
    || op === TCP_TUNNEL_OP.OPENED
    || op === TCP_TUNNEL_OP.PING
    || op === TCP_TUNNEL_OP.PONG
  ) {
    if (payload.byteLength !== 0) return null;
  } else if (op === TCP_TUNNEL_OP.CLOSE) {
    if (!isValidClosePayload(payload)) return null;
  } else if (payload.byteLength === 0 || payload.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    return null;
  }
  return { op, connId, payload };
}

/** Encode a Server <-> Daemon frame (all non-OPEN ops): `[0x05][u8 op][u32be streamId][payload]`. */
export function packDaemonTcpTunnelFrame(
  streamId: number,
  op: Exclude<TcpTunnelOp, typeof TCP_TUNNEL_OP.OPEN>,
  payload?: Uint8Array,
): Uint8Array {
  if (!isValidDaemonTcpTunnelOp(op) || (op as number) === TCP_TUNNEL_OP.OPEN) {
    throw new RangeError('Use packDaemonTcpTunnelOpenFrame for OPEN or pass OPENED/DATA/CLOSE/PING/PONG/PAUSE/RESUME');
  }
  if (!isValidHeaderId(op, streamId)) {
    throw new RangeError(`Invalid tcp tunnel streamId ${streamId} for op ${op}`);
  }
  const body = payload ?? new Uint8Array(0);
  if (
    op === TCP_TUNNEL_OP.OPENED
    || op === TCP_TUNNEL_OP.PING
    || op === TCP_TUNNEL_OP.PONG
    || op === TCP_TUNNEL_OP.PAUSE
    || op === TCP_TUNNEL_OP.RESUME
  ) {
    if (body.byteLength !== 0) {
      throw new RangeError(`Daemon tcp tunnel op ${op} must have empty payload`);
    }
  } else if (op === TCP_TUNNEL_OP.CLOSE) {
    if (!isValidClosePayload(body)) {
      throw new RangeError(`Daemon tcp tunnel CLOSE payload invalid (len=${body.byteLength})`);
    }
  } else if (body.byteLength === 0 || body.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    throw new RangeError(`Tcp tunnel DATA chunk length invalid: ${body.byteLength}`);
  }

  const out = new Uint8Array(TCP_TUNNEL_DAEMON_HEADER_BYTES + body.byteLength);
  out[0] = TCP_TUNNEL_DAEMON_MAGIC;
  out[1] = op;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(2, streamId >>> 0, false);
  if (body.byteLength > 0) {
    out.set(body, TCP_TUNNEL_DAEMON_HEADER_BYTES);
  }
  return out;
}

export function packDaemonTcpTunnelCloseAbortFrame(streamId: number): Uint8Array {
  return packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.CLOSE, new Uint8Array([TCP_TUNNEL_CLOSE_ABORT]));
}

export function packDaemonTcpTunnelCloseDrainedFrame(streamId: number): Uint8Array {
  return packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.CLOSE, new Uint8Array([TCP_TUNNEL_CLOSE_DRAINED]));
}

/** Encode a Server -> Daemon OPEN frame with server-authoritative targetPort: `[0x05][0x01][u32be streamId][u16be port]`. */
export function packDaemonTcpTunnelOpenFrame(streamId: number, targetPort: number): Uint8Array {
  if (!isValidStreamOrConnId(streamId)) {
    throw new RangeError(`Invalid tcp tunnel streamId: ${streamId}`);
  }
  if (!isValidTcpTunnelPort(targetPort)) {
    throw new RangeError(`Invalid tcp tunnel targetPort: ${targetPort}`);
  }
  const out = new Uint8Array(TCP_TUNNEL_DAEMON_HEADER_BYTES + 2);
  out[0] = TCP_TUNNEL_DAEMON_MAGIC;
  out[1] = TCP_TUNNEL_OP.OPEN;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(2, streamId >>> 0, false);
  view.setUint16(TCP_TUNNEL_DAEMON_HEADER_BYTES, targetPort, false);
  return out;
}

/** Decode a Server <-> Daemon tunnel frame; returns null if not magic 0x05 or malformed. */
export function parseDaemonTcpTunnelFrame(
  raw: Uint8Array | ArrayBuffer,
): ParsedDaemonTcpTunnelFrame | null {
  const bytes = toUint8Array(raw);
  if (
    bytes.byteLength < TCP_TUNNEL_DAEMON_HEADER_BYTES
    || bytes.byteLength > TCP_TUNNEL_LIMITS.MAX_DAEMON_FRAME_BYTES
  ) {
    return null;
  }
  if (bytes[0] !== TCP_TUNNEL_DAEMON_MAGIC) {
    return null;
  }
  const op = bytes[1]!;
  if (!isValidDaemonTcpTunnelOp(op)) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const streamId = view.getUint32(2, false);
  if (!isValidHeaderId(op, streamId)) {
    return null;
  }
  const payload = bytes.subarray(TCP_TUNNEL_DAEMON_HEADER_BYTES);
  if (op === TCP_TUNNEL_OP.OPEN) {
    if (payload.byteLength !== 2) return null;
    const port = parseDaemonTcpTunnelOpenPort(payload);
    if (port === null) return null;
  } else if (
    op === TCP_TUNNEL_OP.OPENED
    || op === TCP_TUNNEL_OP.PING
    || op === TCP_TUNNEL_OP.PONG
    || op === TCP_TUNNEL_OP.PAUSE
    || op === TCP_TUNNEL_OP.RESUME
  ) {
    if (payload.byteLength !== 0) return null;
  } else if (op === TCP_TUNNEL_OP.CLOSE) {
    if (!isValidClosePayload(payload)) return null;
  } else if (payload.byteLength === 0 || payload.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    return null;
  }
  return { op, streamId, payload };
}

/** Extract and validate the 2-byte big-endian targetPort from a Daemon OPEN payload. */
export function parseDaemonTcpTunnelOpenPort(payload: Uint8Array): number | null {
  if (payload.byteLength !== 2) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const port = view.getUint16(0, false);
  return isValidTcpTunnelPort(port) ? port : null;
}
