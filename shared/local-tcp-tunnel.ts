/**
 * Pure L4 TCP loopback tunnel wire protocol, limits, and validation helpers.
 *
 * Client <-> Server (per-session WebSocket `/api/server/:serverId/tcp-tunnel?ticket=...`):
 *   [connId: u32BE (4B)][op: u8 (1B)][payload...]
 *   - OPEN  (0x01): payload length 0 (targetPort is fixed server-side by the ticket)
 *   - DATA  (0x02): raw TCP bytes (1..MAX_CHUNK_BYTES)
 *   - CLOSE (0x03): payload length 0
 *
 * Server <-> Daemon (shared daemon WebSocket binary channel, magic 0x05):
 *   [0x05 (1B)][streamId: u32BE (4B)][op: u8 (1B)][payload...]
 *   - OPEN  (0x01): [targetPort: u16BE (2B)]
 *   - DATA  (0x02): raw TCP bytes (1..MAX_CHUNK_BYTES)
 *   - CLOSE (0x03): payload length 0
 */

export const TCP_TUNNEL_DAEMON_MAGIC = 0x05;

export const TCP_TUNNEL_OP = {
  OPEN: 0x01,
  DATA: 0x02,
  CLOSE: 0x03,
} as const;

export type TcpTunnelOp = (typeof TCP_TUNNEL_OP)[keyof typeof TCP_TUNNEL_OP];

export const TCP_TUNNEL_CLIENT_HEADER_BYTES = 5;
export const TCP_TUNNEL_DAEMON_HEADER_BYTES = 6;
export const LOCAL_PREVIEW_HISTORY_MAX = 10;

export const TCP_TUNNEL_LIMITS = {
  MIN_PORT: 1,
  MAX_PORT: 65535,
  MAX_STREAMS_PER_SESSION: 64,
  MAX_STREAMS_PER_BRIDGE: 256,
  MAX_CHUNK_BYTES: 64 * 1024,
  MAX_CLIENT_FRAME_BYTES: TCP_TUNNEL_CLIENT_HEADER_BYTES + 64 * 1024,
  MAX_DAEMON_FRAME_BYTES: TCP_TUNNEL_DAEMON_HEADER_BYTES + 64 * 1024,
  MAX_PENDING_CONNECT_BYTES: 256 * 1024,
  MAX_WS_BUFFERED_BYTES: 2 * 1024 * 1024,
  TICKET_TTL_MS: 60_000,
  CONNECT_TIMEOUT_MS: 10_000,
} as const;

export interface ParsedClientTcpTunnelFrame {
  connId: number;
  op: TcpTunnelOp;
  payload: Uint8Array;
}

export interface ParsedDaemonTcpTunnelFrame {
  streamId: number;
  op: TcpTunnelOp;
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
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= TCP_TUNNEL_LIMITS.MIN_PORT &&
    port <= TCP_TUNNEL_LIMITS.MAX_PORT
  );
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
  return op === TCP_TUNNEL_OP.OPEN || op === TCP_TUNNEL_OP.DATA || op === TCP_TUNNEL_OP.CLOSE;
}

function isValidStreamOrConnId(id: number): boolean {
  return Number.isInteger(id) && id > 0 && id <= 0xffff_ffff;
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

/** Encode a Client <-> Server tunnel frame. */
export function packClientTcpTunnelFrame(
  connId: number,
  op: TcpTunnelOp,
  payload?: Uint8Array,
): Uint8Array {
  if (!isValidStreamOrConnId(connId)) {
    throw new RangeError(`Invalid tcp tunnel connId: ${connId}`);
  }
  if (!isValidTcpTunnelOp(op)) {
    throw new RangeError(`Invalid tcp tunnel op: ${op}`);
  }
  const body = payload ?? new Uint8Array(0);
  if (op === TCP_TUNNEL_OP.OPEN || op === TCP_TUNNEL_OP.CLOSE) {
    if (body.byteLength !== 0) {
      throw new RangeError(`Client tcp tunnel op ${op} must have empty payload`);
    }
  } else if (body.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    throw new RangeError(`Tcp tunnel chunk exceeds max size: ${body.byteLength}`);
  }

  const out = new Uint8Array(TCP_TUNNEL_CLIENT_HEADER_BYTES + body.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, connId >>> 0, false);
  out[4] = op;
  if (body.byteLength > 0) {
    out.set(body, TCP_TUNNEL_CLIENT_HEADER_BYTES);
  }
  return out;
}

/** Decode a Client <-> Server tunnel frame; returns null if malformed. */
export function parseClientTcpTunnelFrame(
  raw: Uint8Array | ArrayBuffer,
): ParsedClientTcpTunnelFrame | null {
  const bytes = toUint8Array(raw);
  if (
    bytes.byteLength < TCP_TUNNEL_CLIENT_HEADER_BYTES ||
    bytes.byteLength > TCP_TUNNEL_LIMITS.MAX_CLIENT_FRAME_BYTES
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const connId = view.getUint32(0, false);
  const op = bytes[4]!;
  if (connId === 0 || !isValidTcpTunnelOp(op)) {
    return null;
  }
  const payload = bytes.subarray(TCP_TUNNEL_CLIENT_HEADER_BYTES);
  if (op === TCP_TUNNEL_OP.OPEN || op === TCP_TUNNEL_OP.CLOSE) {
    if (payload.byteLength !== 0) return null;
  } else if (payload.byteLength === 0 || payload.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    return null;
  }
  return { connId, op, payload };
}

/** Encode a Server <-> Daemon DATA or CLOSE frame. */
export function packDaemonTcpTunnelFrame(
  streamId: number,
  op: typeof TCP_TUNNEL_OP.DATA | typeof TCP_TUNNEL_OP.CLOSE,
  payload?: Uint8Array,
): Uint8Array {
  if (!isValidStreamOrConnId(streamId)) {
    throw new RangeError(`Invalid tcp tunnel streamId: ${streamId}`);
  }
  if (op !== TCP_TUNNEL_OP.DATA && op !== TCP_TUNNEL_OP.CLOSE) {
    throw new RangeError(`Use packDaemonTcpTunnelOpenFrame for OPEN or valid DATA/CLOSE op`);
  }
  const body = payload ?? new Uint8Array(0);
  if (op === TCP_TUNNEL_OP.CLOSE) {
    if (body.byteLength !== 0) {
      throw new RangeError('Daemon tcp tunnel CLOSE frame must have empty payload');
    }
  } else if (body.byteLength === 0 || body.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    throw new RangeError(`Tcp tunnel DATA chunk length invalid: ${body.byteLength}`);
  }

  const out = new Uint8Array(TCP_TUNNEL_DAEMON_HEADER_BYTES + body.byteLength);
  out[0] = TCP_TUNNEL_DAEMON_MAGIC;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, streamId >>> 0, false);
  out[5] = op;
  if (body.byteLength > 0) {
    out.set(body, TCP_TUNNEL_DAEMON_HEADER_BYTES);
  }
  return out;
}

/** Encode a Server -> Daemon OPEN frame with server-authoritative targetPort. */
export function packDaemonTcpTunnelOpenFrame(streamId: number, targetPort: number): Uint8Array {
  if (!isValidStreamOrConnId(streamId)) {
    throw new RangeError(`Invalid tcp tunnel streamId: ${streamId}`);
  }
  if (!isValidTcpTunnelPort(targetPort)) {
    throw new RangeError(`Invalid tcp tunnel targetPort: ${targetPort}`);
  }
  const out = new Uint8Array(TCP_TUNNEL_DAEMON_HEADER_BYTES + 2);
  out[0] = TCP_TUNNEL_DAEMON_MAGIC;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, streamId >>> 0, false);
  out[5] = TCP_TUNNEL_OP.OPEN;
  view.setUint16(TCP_TUNNEL_DAEMON_HEADER_BYTES, targetPort, false);
  return out;
}

/** Decode a Server <-> Daemon tunnel frame; returns null if not magic 0x05 or malformed. */
export function parseDaemonTcpTunnelFrame(
  raw: Uint8Array | ArrayBuffer,
): ParsedDaemonTcpTunnelFrame | null {
  const bytes = toUint8Array(raw);
  if (
    bytes.byteLength < TCP_TUNNEL_DAEMON_HEADER_BYTES ||
    bytes.byteLength > TCP_TUNNEL_LIMITS.MAX_DAEMON_FRAME_BYTES
  ) {
    return null;
  }
  if (bytes[0] !== TCP_TUNNEL_DAEMON_MAGIC) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const streamId = view.getUint32(1, false);
  const op = bytes[5]!;
  if (streamId === 0 || !isValidTcpTunnelOp(op)) {
    return null;
  }
  const payload = bytes.subarray(TCP_TUNNEL_DAEMON_HEADER_BYTES);
  if (op === TCP_TUNNEL_OP.OPEN) {
    if (payload.byteLength !== 2) return null;
    const port = parseDaemonTcpTunnelOpenPort(payload);
    if (port === null) return null;
  } else if (op === TCP_TUNNEL_OP.CLOSE) {
    if (payload.byteLength !== 0) return null;
  } else if (payload.byteLength === 0 || payload.byteLength > TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES) {
    return null;
  }
  return { streamId, op, payload };
}

/** Extract and validate the 2-byte big-endian targetPort from a Daemon OPEN payload. */
export function parseDaemonTcpTunnelOpenPort(payload: Uint8Array): number | null {
  if (payload.byteLength !== 2) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const port = view.getUint16(0, false);
  return isValidTcpTunnelPort(port) ? port : null;
}
