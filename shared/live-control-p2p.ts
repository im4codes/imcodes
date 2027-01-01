/**
 * Shared neutral contracts, binary chunking/reassembly codec, and strict
 * loopback validation helpers for account-shared Live Control WebRTC P2P
 * direct DataChannel transport.
 *
 * All cross-language wire constants live in `shared/live-control-p2p-protocol.json`
 * (single source of truth consumed directly by both TypeScript and Rust build.rs).
 */
import protocolSpec from './live-control-p2p-protocol.json' with { type: 'json' };

export const LIVE_CONTROL_P2P_CAPABILITY = protocolSpec.capability;
export const LIVE_CONTROL_P2P_SIGNALING_PATH = protocolSpec.signalingPath;
export const LIVE_CONTROL_P2P_TICKET_PATH = protocolSpec.ticketPath;
export const LIVE_CONTROL_P2P_SHARED_HOSTS_PATH = protocolSpec.sharedHostsPath;
export const LIVE_CONTROL_P2P_CHANNEL = protocolSpec.channel;

export const LIVE_CONTROL_P2P_DEFAULT_PORT = protocolSpec.defaultPort;
export const LIVE_CONTROL_P2P_DEFAULT_WS_PATH = protocolSpec.defaultWsPath;
export const LIVE_CONTROL_P2P_DEFAULT_SUBPROTOCOL = protocolSpec.defaultSubprotocol;

export const LIVE_CONTROL_P2P_MIN_PORT = protocolSpec.minPort;
export const LIVE_CONTROL_P2P_MAX_PORT = protocolSpec.maxPort;
export const LIVE_CONTROL_P2P_MAX_WS_PATH_CHARS = protocolSpec.maxWsPathChars;
export const LIVE_CONTROL_P2P_MAX_SUBPROTOCOL_CHARS = protocolSpec.maxSubprotocolChars;
export const LIVE_CONTROL_P2P_MAX_HOST_SERVER_ID_CHARS = protocolSpec.maxHostServerIdChars;
export const LIVE_CONTROL_P2P_MAX_HOST_DISPLAY_NAME_CHARS = protocolSpec.maxHostDisplayNameChars;

export const LIVE_CONTROL_P2P_TICKET_TTL_MS = protocolSpec.ticketTtlMs;
export const LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT_MS = protocolSpec.handshakeTimeoutMs;
export const LIVE_CONTROL_P2P_DISCONNECT_GRACE_MS = protocolSpec.disconnectGraceMs;
export const LIVE_CONTROL_P2P_UPSTREAM_CONNECT_TIMEOUT_MS = protocolSpec.upstreamConnectTimeoutMs;
export const LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_FRAMES = protocolSpec.maxPendingOutboundFrames;
export const LIVE_CONTROL_P2P_MAX_PENDING_OUTBOUND_BYTES = protocolSpec.maxPendingOutboundBytes;

export const LIVE_CONTROL_P2P_TRANSPORTS = ['direct', 'p2p'] as const;
export type LiveControlTransport = (typeof LIVE_CONTROL_P2P_TRANSPORTS)[number];

export const LIVE_CONTROL_P2P_MSG_PREFIX = protocolSpec.msgPrefix;
export const LIVE_CONTROL_P2P_MSG = Object.freeze({
  START: protocolSpec.messages.START as 'live_control_p2p.start',
  AUTHORIZED: protocolSpec.messages.AUTHORIZED as 'live_control_p2p.authorized',
  PREPARE: protocolSpec.messages.PREPARE as 'live_control_p2p.prepare',
  OFFER: protocolSpec.messages.OFFER as 'live_control_p2p.offer',
  ANSWER: protocolSpec.messages.ANSWER as 'live_control_p2p.answer',
  ICE: protocolSpec.messages.ICE as 'live_control_p2p.ice',
  STOP: protocolSpec.messages.STOP as 'live_control_p2p.stop',
  STATUS: protocolSpec.messages.STATUS as 'live_control_p2p.status',
  ERROR: protocolSpec.messages.ERROR as 'live_control_p2p.error',
});
export type LiveControlP2pMessageType =
  (typeof LIVE_CONTROL_P2P_MSG)[keyof typeof LIVE_CONTROL_P2P_MSG];

export const LIVE_CONTROL_P2P_ERROR = Object.freeze({
  HOST_OFFLINE: protocolSpec.errors.HOST_OFFLINE as 'host_offline',
  HOST_UPGRADE_REQUIRED: protocolSpec.errors.HOST_UPGRADE_REQUIRED as 'host_upgrade_required',
  PROVIDER_BUSY: protocolSpec.errors.PROVIDER_BUSY as 'provider_busy',
  UPSTREAM_CONNECT_FAILED: protocolSpec.errors.UPSTREAM_CONNECT_FAILED as 'upstream_connect_failed',
  P2P_CONNECT_FAILED: protocolSpec.errors.P2P_CONNECT_FAILED as 'p2p_connect_failed',
  INVALID_REQUEST: protocolSpec.errors.INVALID_REQUEST as 'invalid_request',
  HANDSHAKE_TIMEOUT: protocolSpec.errors.HANDSHAKE_TIMEOUT as 'handshake_timeout',
  UNAUTHORIZED: protocolSpec.errors.UNAUTHORIZED as 'unauthorized',
  FORBIDDEN: protocolSpec.errors.FORBIDDEN as 'forbidden',
  INVALID_TICKET: protocolSpec.errors.INVALID_TICKET as 'invalid_ticket',
  SESSION_CLOSED: protocolSpec.errors.SESSION_CLOSED as 'session_closed',
  INTERNAL_ERROR: protocolSpec.errors.INTERNAL_ERROR as 'internal_error',
});
export type LiveControlP2pErrorCode =
  (typeof LIVE_CONTROL_P2P_ERROR)[keyof typeof LIVE_CONTROL_P2P_ERROR];

export const LIVE_CONTROL_P2P_STATUS = Object.freeze({
  PREPARING: protocolSpec.statuses.PREPARING as 'preparing',
  READY: protocolSpec.statuses.READY as 'ready',
  UPSTREAM_CONNECTED: protocolSpec.statuses.UPSTREAM_CONNECTED as 'upstream_connected',
  UPSTREAM_CLOSED: protocolSpec.statuses.UPSTREAM_CLOSED as 'upstream_closed',
  CLOSED: protocolSpec.statuses.CLOSED as 'closed',
});
export type LiveControlP2pStatusState =
  (typeof LIVE_CONTROL_P2P_STATUS)[keyof typeof LIVE_CONTROL_P2P_STATUS];

export const LIVE_CONTROL_P2P_FRAME_VERSION = protocolSpec.frameVersion;
export const LIVE_CONTROL_P2P_FRAME_HEADER_BYTES = protocolSpec.frameHeaderBytes;
export const LIVE_CONTROL_P2P_MAX_CHUNK_BYTES = protocolSpec.maxChunkBytes;
export const LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES =
  LIVE_CONTROL_P2P_MAX_CHUNK_BYTES - LIVE_CONTROL_P2P_FRAME_HEADER_BYTES;
export const LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES = protocolSpec.maxMessageBytes;
export const LIVE_CONTROL_P2P_REASSEMBLY_TTL_MS = protocolSpec.reassemblyTtlMs;
export const LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES = protocolSpec.maxConcurrentMessages;

export const LIVE_CONTROL_P2P_FRAME_TYPE = Object.freeze({
  TEXT: protocolSpec.frameTypes.TEXT as 0x01,
  RESET_UPSTREAM: protocolSpec.frameTypes.RESET_UPSTREAM as 0x02,
  PING: protocolSpec.frameTypes.PING as 0x03,
  PONG: protocolSpec.frameTypes.PONG as 0x04,
  UPSTREAM_CLOSED: protocolSpec.frameTypes.UPSTREAM_CLOSED as 0x05,
  UPSTREAM_READY: protocolSpec.frameTypes.UPSTREAM_READY as 0x06,
});
export type LiveControlP2pFrameType =
  (typeof LIVE_CONTROL_P2P_FRAME_TYPE)[keyof typeof LIVE_CONTROL_P2P_FRAME_TYPE];

const VALID_FRAME_TYPES = new Set<number>(Object.values(LIVE_CONTROL_P2P_FRAME_TYPE));
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const SUBPROTOCOL_RE = /^[A-Za-z0-9._-]+$/;
const ENCODED_TRAVERSAL_RE = /%2e%2e|%2f%2f|%5c|%40/i;

export function isLiveControlTransport(value: unknown): value is LiveControlTransport {
  return typeof value === 'string' && (LIVE_CONTROL_P2P_TRANSPORTS as readonly string[]).includes(value);
}

export function isLiveControlP2pFrameType(value: number): value is LiveControlP2pFrameType {
  return VALID_FRAME_TYPES.has(value);
}

export function validateLiveControlP2pLocalPort(
  raw: unknown,
): { ok: true; port: number } | { ok: false; error: string } {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, error: 'localPort must be an integer' };
  }
  if (raw < LIVE_CONTROL_P2P_MIN_PORT || raw > LIVE_CONTROL_P2P_MAX_PORT) {
    return {
      ok: false,
      error: `localPort must be between ${LIVE_CONTROL_P2P_MIN_PORT} and ${LIVE_CONTROL_P2P_MAX_PORT}`,
    };
  }
  return { ok: true, port: raw };
}

export function validateLiveControlP2pWsPath(
  raw: unknown,
): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'wsPath must be a string' };
  }
  if (!raw || raw.length > LIVE_CONTROL_P2P_MAX_WS_PATH_CHARS) {
    return { ok: false, error: `wsPath must be 1..${LIVE_CONTROL_P2P_MAX_WS_PATH_CHARS} characters` };
  }
  if (CONTROL_CHAR_RE.test(raw) || WHITESPACE_RE.test(raw)) {
    return { ok: false, error: 'wsPath must not contain whitespace or control characters' };
  }
  if (!raw.startsWith('/')) {
    return { ok: false, error: 'wsPath must start with /' };
  }
  if (raw.startsWith('//')) {
    return { ok: false, error: 'wsPath must not start with //' };
  }
  if (raw.includes('..') || raw.includes('@') || raw.includes('\\') || raw.includes('#')) {
    return { ok: false, error: 'wsPath contains disallowed characters or traversal' };
  }
  if (ENCODED_TRAVERSAL_RE.test(raw)) {
    return { ok: false, error: 'wsPath contains disallowed encoded sequence' };
  }
  try {
    const parsed = new URL(`ws://127.0.0.1:${LIVE_CONTROL_P2P_DEFAULT_PORT}${raw}`);
    if (
      parsed.protocol !== 'ws:'
      || parsed.hostname !== '127.0.0.1'
      || parsed.port !== String(LIVE_CONTROL_P2P_DEFAULT_PORT)
      || parsed.username !== ''
      || parsed.password !== ''
    ) {
      return { ok: false, error: 'wsPath must stay on loopback host' };
    }
  } catch {
    return { ok: false, error: 'wsPath is not a valid WebSocket path' };
  }
  return { ok: true, path: raw };
}

export function validateLiveControlP2pSubprotocol(
  raw: unknown,
): { ok: true; subprotocol: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, subprotocol: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'subprotocol must be a string or null' };
  }
  if (raw.length > LIVE_CONTROL_P2P_MAX_SUBPROTOCOL_CHARS) {
    return { ok: false, error: `subprotocol must not exceed ${LIVE_CONTROL_P2P_MAX_SUBPROTOCOL_CHARS} characters` };
  }
  if (!SUBPROTOCOL_RE.test(raw)) {
    return { ok: false, error: 'subprotocol contains invalid characters' };
  }
  return { ok: true, subprotocol: raw };
}

export function buildLiveControlP2pLoopbackUrl(localPort: number, wsPath: string): string {
  const portRes = validateLiveControlP2pLocalPort(localPort);
  if (!portRes.ok) {
    throw new Error(portRes.error);
  }
  const pathRes = validateLiveControlP2pWsPath(wsPath);
  if (!pathRes.ok) {
    throw new Error(pathRes.error);
  }
  return `ws://127.0.0.1:${portRes.port}${pathRes.path}`;
}

export interface LiveControlP2pFrame {
  version: number;
  frameType: LiveControlP2pFrameType;
  msgId: number;
  chunkIdx: number;
  totalChunks: number;
  payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeLiveControlP2pFrame(
  frameType: LiveControlP2pFrameType,
  msgId: number,
  chunkIdx: number,
  totalChunks: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (!isLiveControlP2pFrameType(frameType)) {
    throw new Error(`Invalid live-control P2P frame type: ${frameType}`);
  }
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > 0xffff_ffff) {
    throw new Error('msgId must be a uint32 integer');
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 0xffff) {
    throw new Error('totalChunks must be between 1 and 65535');
  }
  if (!Number.isInteger(chunkIdx) || chunkIdx < 0 || chunkIdx >= totalChunks) {
    throw new Error('chunkIdx must be within [0, totalChunks)');
  }
  if (payload.byteLength > LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES) {
    throw new Error(`payload exceeds max chunk payload (${LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES} bytes)`);
  }
  const out = new Uint8Array(LIVE_CONTROL_P2P_FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = LIVE_CONTROL_P2P_FRAME_VERSION;
  out[1] = frameType;
  view.setUint32(2, msgId >>> 0, false);
  view.setUint16(6, chunkIdx, false);
  view.setUint16(8, totalChunks, false);
  if (payload.byteLength > 0) {
    out.set(payload, LIVE_CONTROL_P2P_FRAME_HEADER_BYTES);
  }
  return out;
}

export function decodeLiveControlP2pFrame(
  raw: Uint8Array | ArrayBuffer,
): { ok: true; frame: LiveControlP2pFrame } | { ok: false; error: string } {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < LIVE_CONTROL_P2P_FRAME_HEADER_BYTES) {
    return { ok: false, error: 'frame too short' };
  }
  if (bytes.byteLength > LIVE_CONTROL_P2P_MAX_CHUNK_BYTES) {
    return { ok: false, error: 'frame exceeds max chunk size' };
  }
  const version = bytes[0]!;
  if (version !== LIVE_CONTROL_P2P_FRAME_VERSION) {
    return { ok: false, error: `unsupported frame version: ${version}` };
  }
  const rawType = bytes[1]!;
  if (!isLiveControlP2pFrameType(rawType)) {
    return { ok: false, error: `unknown frame type: ${rawType}` };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const msgId = view.getUint32(2, false);
  const chunkIdx = view.getUint16(6, false);
  const totalChunks = view.getUint16(8, false);
  if (totalChunks < 1 || chunkIdx >= totalChunks) {
    return { ok: false, error: 'invalid chunk bounds' };
  }
  return {
    ok: true,
    frame: {
      version,
      frameType: rawType,
      msgId,
      chunkIdx,
      totalChunks,
      payload: bytes.subarray(LIVE_CONTROL_P2P_FRAME_HEADER_BYTES),
    },
  };
}

export function encodeLiveControlP2pTextChunks(text: string, msgId: number): Uint8Array[] {
  const encoded = textEncoder.encode(text);
  if (encoded.byteLength > LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES) {
    throw new Error(`message exceeds max size (${LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES} bytes)`);
  }
  const totalChunks = Math.max(1, Math.ceil(encoded.byteLength / LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES));
  if (totalChunks > 0xffff) {
    throw new Error('message requires too many chunks');
  }
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES;
    const end = Math.min(encoded.byteLength, start + LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES);
    chunks.push(
      encodeLiveControlP2pFrame(
        LIVE_CONTROL_P2P_FRAME_TYPE.TEXT,
        msgId,
        i,
        totalChunks,
        encoded.subarray(start, end),
      ),
    );
  }
  return chunks;
}

export function encodeLiveControlP2pControlFrame(
  frameType: Exclude<LiveControlP2pFrameType, typeof LIVE_CONTROL_P2P_FRAME_TYPE.TEXT>,
  msgId: number,
  reason?: string,
): Uint8Array {
  const payload = reason ? textEncoder.encode(reason).subarray(0, LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES) : new Uint8Array(0);
  return encodeLiveControlP2pFrame(frameType, msgId, 0, 1, payload);
}

export function decodeLiveControlP2pUtf8(payload: Uint8Array): { ok: true; text: string } | { ok: false; error: string } {
  try {
    return { ok: true, text: textDecoder.decode(payload) };
  } catch {
    return { ok: false, error: 'invalid utf-8 payload' };
  }
}

export interface LiveControlP2pAssembledMessage {
  frameType: LiveControlP2pFrameType;
  msgId: number;
  payload: Uint8Array;
}

export type LiveControlP2pPushResult =
  | { kind: 'pending' }
  | { kind: 'complete'; message: LiveControlP2pAssembledMessage }
  | { kind: 'dropped'; reason: string };

interface PendingAssembly {
  frameType: LiveControlP2pFrameType;
  totalChunks: number;
  receivedChunks: number;
  totalBytes: number;
  createdAt: number;
  chunks: Array<Uint8Array | null>;
}

/**
 * Bounded, TTL-expiring chunk reassembler for WebRTC DataChannel frames.
 * Byte-compatible with the Rust implementation in `crates/imcodes-edge`.
 */
export class LiveControlP2pReassembler {
  private readonly pending = new Map<number, PendingAssembly>();
  private readonly maxMessageBytes: number;
  private readonly ttlMs: number;
  private readonly maxConcurrent: number;

  constructor(opts?: {
    maxMessageBytes?: number;
    ttlMs?: number;
    maxConcurrent?: number;
  }) {
    this.maxMessageBytes = opts?.maxMessageBytes ?? LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES;
    this.ttlMs = opts?.ttlMs ?? LIVE_CONTROL_P2P_REASSEMBLY_TTL_MS;
    this.maxConcurrent = opts?.maxConcurrent ?? LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  clear(): void {
    this.pending.clear();
  }

  evictExpired(now: number = Date.now()): void {
    for (const [msgId, entry] of this.pending) {
      if (now - entry.createdAt >= this.ttlMs) {
        this.pending.delete(msgId);
      }
    }
  }

  push(raw: Uint8Array | ArrayBuffer, now: number = Date.now()): LiveControlP2pPushResult {
    this.evictExpired(now);
    const decoded = decodeLiveControlP2pFrame(raw);
    if (!decoded.ok) {
      return { kind: 'dropped', reason: decoded.error };
    }
    const { frame } = decoded;
    if (frame.totalChunks === 1) {
      if (frame.payload.byteLength > this.maxMessageBytes) {
        return { kind: 'dropped', reason: 'message exceeds max size' };
      }
      return {
        kind: 'complete',
        message: {
          frameType: frame.frameType,
          msgId: frame.msgId,
          payload: frame.payload.slice(),
        },
      };
    }

    if (frame.frameType !== LIVE_CONTROL_P2P_FRAME_TYPE.TEXT) {
      return { kind: 'dropped', reason: 'control frames cannot be fragmented' };
    }

    let entry = this.pending.get(frame.msgId);
    if (!entry) {
      if (this.pending.size >= this.maxConcurrent) {
        return { kind: 'dropped', reason: 'too many concurrent incomplete messages' };
      }
      entry = {
        frameType: frame.frameType,
        totalChunks: frame.totalChunks,
        receivedChunks: 0,
        totalBytes: 0,
        createdAt: now,
        chunks: new Array<Uint8Array | null>(frame.totalChunks).fill(null),
      };
      this.pending.set(frame.msgId, entry);
    } else if (entry.frameType !== frame.frameType || entry.totalChunks !== frame.totalChunks) {
      this.pending.delete(frame.msgId);
      return { kind: 'dropped', reason: 'chunk metadata mismatch' };
    }

    if (entry.chunks[frame.chunkIdx] !== null) {
      return { kind: 'pending' };
    }

    const nextBytes = entry.totalBytes + frame.payload.byteLength;
    if (nextBytes > this.maxMessageBytes) {
      this.pending.delete(frame.msgId);
      return { kind: 'dropped', reason: 'message exceeds max size' };
    }

    entry.chunks[frame.chunkIdx] = frame.payload.slice();
    entry.receivedChunks += 1;
    entry.totalBytes = nextBytes;

    if (entry.receivedChunks < entry.totalChunks) {
      return { kind: 'pending' };
    }

    this.pending.delete(frame.msgId);
    const merged = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (const chunk of entry.chunks) {
      if (!chunk) {
        return { kind: 'dropped', reason: 'missing chunk during assembly' };
      }
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      kind: 'complete',
      message: {
        frameType: entry.frameType,
        msgId: frame.msgId,
        payload: merged,
      },
    };
  }
}

// ─── Shared Signaling & Host Listing Types ──────────────────────────────────

export interface LiveControlSharedHost {
  serverId: string;
  nodeId: string | null;
  displayName: string;
  os: string | null;
  online: boolean;
  isControlledNode: boolean;
  p2pSupported: boolean;
  execEnabled: boolean;
}

export interface LiveControlP2pTicketResponse {
  ok: true;
  ticket: string;
  serverId: string;
  wsPath: string;
  expiresInMs: number;
}

export interface LiveControlP2pIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface LiveControlP2pSdpPayload {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface LiveControlP2pIceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface LiveControlP2pSignalingStart {
  type: typeof LIVE_CONTROL_P2P_MSG.START;
  localPort?: number;
  wsPath?: string;
  subprotocol?: string | null;
  takeover?: boolean;
}

export interface LiveControlP2pSignalingAuthorized {
  type: typeof LIVE_CONTROL_P2P_MSG.AUTHORIZED;
  sessionId: string;
  serverId: string;
  iceServers: LiveControlP2pIceServer[];
  credentialExpiresAt?: number;
  relayBitrateCapBps?: number;
}

export interface LiveControlP2pSignalingPrepare {
  type: typeof LIVE_CONTROL_P2P_MSG.PREPARE;
  sessionId: string;
  localPort: number;
  wsPath: string;
  subprotocol: string | null;
  takeover: boolean;
  iceServers: LiveControlP2pIceServer[];
  credentialExpiresAt?: number;
  relayBitrateCapBps?: number;
}

export interface LiveControlP2pSignalingOffer {
  type: typeof LIVE_CONTROL_P2P_MSG.OFFER;
  sessionId: string;
  sdp: LiveControlP2pSdpPayload;
}

export interface LiveControlP2pSignalingAnswer {
  type: typeof LIVE_CONTROL_P2P_MSG.ANSWER;
  sessionId: string;
  sdp: LiveControlP2pSdpPayload;
}

export interface LiveControlP2pSignalingIce {
  type: typeof LIVE_CONTROL_P2P_MSG.ICE;
  sessionId: string;
  candidate: LiveControlP2pIceCandidatePayload;
}

export interface LiveControlP2pSignalingStop {
  type: typeof LIVE_CONTROL_P2P_MSG.STOP;
  sessionId: string;
  reason?: string;
}

export interface LiveControlP2pSignalingStatus {
  type: typeof LIVE_CONTROL_P2P_MSG.STATUS;
  sessionId: string;
  state: LiveControlP2pStatusState;
  detail?: string;
}

export interface LiveControlP2pSignalingError {
  type: typeof LIVE_CONTROL_P2P_MSG.ERROR;
  sessionId?: string;
  code: LiveControlP2pErrorCode;
  message: string;
}

export type LiveControlP2pSignalingMessage =
  | LiveControlP2pSignalingStart
  | LiveControlP2pSignalingAuthorized
  | LiveControlP2pSignalingPrepare
  | LiveControlP2pSignalingOffer
  | LiveControlP2pSignalingAnswer
  | LiveControlP2pSignalingIce
  | LiveControlP2pSignalingStop
  | LiveControlP2pSignalingStatus
  | LiveControlP2pSignalingError;
