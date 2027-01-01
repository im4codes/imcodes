import {
  KVM_CAPABILITY,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_HID_EVENT,
  KVM_INPUT_STATE,
  KVM_LIMITS,
  KVM_MSG,
  KVM_STREAM_STATE,
  KVM_TARGET_OS,
  KVM_VIDEO_CODEC,
  decodedBase64Bytes,
  hasKvmCapability,
  isLongRunningKvmMessage,
  validateKvmOutboundMessage,
  type KvmAtxAction,
  type KvmAtxResponseMessage,
  type KvmBackend,
  type KvmCapability,
  type KvmDiagnostics,
  type KvmEncoderBackend,
  type KvmErrorCode,
  type KvmFrameMessage,
  type KvmInputState,
  type KvmMouseButton,
  type KvmMsdAction,
  type KvmMsdDriveMode,
  type KvmMsdResponseMessage,
  type KvmPerformanceTier,
  type KvmStateMessage,
  type KvmStreamState,
  type KvmTargetOs,
  type KvmVideoCodec,
} from '@shared/kvm.js';
import type { RemoteDesktopChordKey, RemoteDesktopTargetPlatform } from './remote-desktop-keyboard.js';
import { addTrafficBytes } from '@shared/remote-desktop-traffic.js';
import { apiFetch, getControlledNodeAccountUserId, getServerAccountUserId } from './api.js';
import { getApiBaseUrl } from './api.js';

export function resolveDefaultStartFps(
  requestedCodec: KvmVideoCodec,
  capabilities: readonly KvmCapability[],
): number {
  if (
    requestedCodec === KVM_VIDEO_CODEC.H264
    || (requestedCodec === KVM_VIDEO_CODEC.AUTO && hasKvmCapability(capabilities, KVM_CAPABILITY.VIDEO_H264))
  ) {
    return KVM_LIMITS.H264_DEFAULT_FPS;
  }
  return KVM_LIMITS.ACTIVE_DEFAULT_FPS;
}

export interface KvmSnapshot {
  connectionState: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'closed';
  streamState: KvmStreamState;
  backend?: KvmBackend;
  capabilities: KvmCapability[];
  hasLiveCapabilities: boolean;
  requestedCodec: KvmVideoCodec;
  activeCodec?: KvmVideoCodec;
  encoder?: KvmEncoderBackend;
  performanceTier?: KvmPerformanceTier;
  targetOs: RemoteDesktopTargetPlatform;
  width: number;
  height: number;
  fps: number;
  measuredFps: number;
  bitrateBps: number;
  bytesSent: number;
  bytesReceived: number;
  totalBytes: number;
  droppedFrames: number;
  rttMs: number | null;
  connectedAt: number | null;
  viewerCount?: number;
  firstFramePresented: boolean;
  codecFallbackReason?: 'webcodecs_unsupported' | 'decoder_failed' | null;
  error?: KvmErrorCode | string | null;
  message?: string | null;
  diagnostics?: KvmDiagnostics | null;
  reconnectAttempt: number;
  reconnectCount: number;
}

export interface KvmClientDeps {
  serverId: string;
  accountUserId?: string | null;
  initialCapabilities?: readonly KvmCapability[];
  initialCodec?: KvmVideoCodec;
  fetchTicket?: (serverId: string, signal: AbortSignal, accountUserId?: string | null) => Promise<string>;
  createSocket?: (url: string) => WebSocket;
  onSnapshot?: (snapshot: KvmSnapshot) => void;
  onMsdEvent?: (msg: KvmMsdResponseMessage) => void;
  onAtxEvent?: (msg: KvmAtxResponseMessage) => void;
  onAuthorityLost?: (reason: KvmErrorCode | string) => void;
}

export function isWebCodecsH264Supported(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function';
}

export function formatKvmBitrate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 bps';
  if (bps < 1_000) return `${Math.round(bps)} bps`;
  if (bps < 1_000_000) {
    const kbps = bps / 1_000;
    return `${kbps.toFixed(kbps < 10 ? 1 : 0)} kbps`;
  }
  const mbps = bps / 1_000_000;
  return `${mbps.toFixed(mbps < 10 ? 2 : 1)} Mbps`;
}

const KVM_CODEC_PREF_PREFIX = 'imcodes:kvm-codec:';
const VALID_KVM_CODECS = new Set<string>(Object.values(KVM_VIDEO_CODEC));
const KVM_TARGET_OS_PREF_PREFIX = 'imcodes:kvm-target-os:';
export type KvmTargetOsPreference = 'auto' | KvmTargetOs;
const VALID_KVM_TARGET_OS_PREFS = new Set<string>(['auto', ...Object.values(KVM_TARGET_OS)]);

export function loadKvmTargetOsPreference(serverId: string): KvmTargetOsPreference {
  try {
    if (typeof localStorage === 'undefined') return 'auto';
    const raw = localStorage.getItem(`${KVM_TARGET_OS_PREF_PREFIX}${serverId}`);
    if (raw && VALID_KVM_TARGET_OS_PREFS.has(raw)) return raw as KvmTargetOsPreference;
    return 'auto';
  } catch {
    return 'auto';
  }
}

export function saveKvmTargetOsPreference(serverId: string, pref: KvmTargetOsPreference): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (pref === 'auto') {
      localStorage.removeItem(`${KVM_TARGET_OS_PREF_PREFIX}${serverId}`);
    } else {
      localStorage.setItem(`${KVM_TARGET_OS_PREF_PREFIX}${serverId}`, pref);
    }
  } catch {
    // Ignore storage quota/access errors.
  }
}

export function loadKvmCodecPreference(serverId: string): KvmVideoCodec | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(`${KVM_CODEC_PREF_PREFIX}${serverId}`);
    if (raw && VALID_KVM_CODECS.has(raw)) return raw as KvmVideoCodec;
    return null;
  } catch {
    return null;
  }
}

export function saveKvmCodecPreference(serverId: string, codec: KvmVideoCodec): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (codec === KVM_VIDEO_CODEC.AUTO) {
      localStorage.removeItem(`${KVM_CODEC_PREF_PREFIX}${serverId}`);
    } else {
      localStorage.setItem(`${KVM_CODEC_PREF_PREFIX}${serverId}`, codec);
    }
  } catch {
    // Ignore storage quota/access errors.
  }
}

export function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Extracts `avc1.XXYYZZ` from the first SPS NAL unit (type 7) inside an
 * Annex-B byte stream so WebCodecs VideoDecoder receives an exact profile/level string.
 */
export function parseH264AvcCodecString(annexB: Uint8Array): string | null {
  const len = annexB.length;
  let i = 0;
  const findStartCode = (from: number): { offset: number; scLen: number } | null => {
    for (let pos = from; pos + 3 < len; pos += 1) {
      if (annexB[pos] === 0 && annexB[pos + 1] === 0) {
        if (annexB[pos + 2] === 1) return { offset: pos, scLen: 3 };
        if (pos + 4 <= len && annexB[pos + 2] === 0 && annexB[pos + 3] === 1) {
          return { offset: pos, scLen: 4 };
        }
      }
    }
    return null;
  };

  let cur = findStartCode(i);
  while (cur) {
    const nalStart = cur.offset + cur.scLen;
    if (nalStart >= len) break;
    const next = findStartCode(nalStart);
    const nalEnd = next ? next.offset : len;
    const nalType = annexB[nalStart]! & 0x1f;
    if (nalType === 7 && nalEnd - nalStart >= 4) {
      const profile = annexB[nalStart + 1]!.toString(16).padStart(2, '0').toUpperCase();
      const compat = annexB[nalStart + 2]!.toString(16).padStart(2, '0').toUpperCase();
      const level = annexB[nalStart + 3]!.toString(16).padStart(2, '0').toUpperCase();
      return `avc1.${profile}${compat}${level}`;
    }
    cur = next;
  }
  return null;
}

export function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let cur = '';
  let curBytes = 0;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    // Keep CRLF together across chunk boundaries so neither half triggers an extra Enter.
    const unit = ch === '\r' && chars[i + 1] === '\n' ? '\r\n' : ch;
    if (unit.length === 2 && unit === '\r\n') i += 1;
    const unitBytes = encoder.encode(unit).length;
    if (curBytes + unitBytes > maxBytes && cur.length > 0) {
      chunks.push(cur);
      cur = '';
      curBytes = 0;
    }
    if (unitBytes > maxBytes) continue;
    cur += unit;
    curBytes += unitBytes;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

async function defaultFetchWsTicket(
  serverId: string,
  signal: AbortSignal,
  explicitAccountUserId?: string | null,
): Promise<string> {
  const accountUserId = explicitAccountUserId !== undefined
    ? explicitAccountUserId
    : (getControlledNodeAccountUserId(serverId) ?? getServerAccountUserId(serverId));
  const res = await apiFetch<{ ticket: string }>('/api/auth/ws-ticket', {
    method: 'POST',
    body: JSON.stringify({ serverId }),
    signal,
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  });
  if (!res?.ticket) throw new Error('kvm_invalid_ws_ticket');
  return res.ticket;
}

function defaultWsUrl(serverId: string, ticket: string): string {
  const base = getApiBaseUrl().replace(/^http/, 'ws').replace(/\/$/, '');
  return `${base}/api/server/${encodeURIComponent(serverId)}/ws?ticket=${encodeURIComponent(ticket)}`;
}

interface PendingRpc {
  resolve: (msg: KvmMsdResponseMessage | KvmAtxResponseMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const UTF8_TEXT_DECODER = typeof TextDecoder === 'function' ? new TextDecoder() : null;
const UTF8_TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
const TERMINAL_AUTH_ERRORS = new Set<string>([
  KVM_ERROR.AUTHORITY_REVOKED,
  KVM_ERROR.TARGET_FORBIDDEN,
  KVM_ERROR.EXEC_DISABLED,
]);
const NON_RETRYABLE_REQUEST_ERRORS = new Set<string>([
  KVM_ERROR.RATE_LIMITED,
  KVM_ERROR.INVALID_REQUEST,
]);

export class KvmRemoteDesktopClient {
  private readonly viewerId = `kvm_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
  private canvas: HTMLCanvasElement | null = null;
  private socket: WebSocket | null = null;
  private connectAbort: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private manualDisconnected = false;
  private socketGeneration = 0;
  private startReqSeq = 0;
  private activeStartRequestId: string | null = null;

  private decoder: VideoDecoder | null = null;
  private decoderCodec: string | null = null;
  private playbackGeneration = 0;
  private h264Generation = 0;
  private activeDrainId = 0;
  private currentDrainToken: number | null = null;
  private activeDrainPlaybackGen: number | null = null;
  private activeDrainH264Gen: number | null = null;
  private framePresentationOrder = 0;
  private lastPresentedOrder = 0;
  private awaitingKeyframe = true;
  private pendingDecodeQueue: Array<{
    bytes: Uint8Array;
    keyframe: boolean;
    timestampMs: number;
    gen: number;
    h264Gen: number;
    order: number;
  }> = [];
  private readonly decoderSubmittedFrames = new WeakMap<VideoDecoder, Array<{ timestampUs: number; order: number }>>();
  private jpegRenderBusy = false;
  private pendingJpegFrame: { msg: KvmFrameMessage; gen: number; order: number } | null = null;

  private static readonly BITRATE_WINDOW_MS = 2_000;
  private static readonly BITRATE_MAX_SAMPLES = 256;
  private static readonly TELEMETRY_EMIT_MIN_INTERVAL_MS = 500;

  private frameTimestamps: number[] = [];
  private preferredCodec: KvmVideoCodec;
  private lastServerCodec: KvmVideoCodec | null = null;
  private bitrateSamples: Array<{ at: number; bytes: number }> = [];
  private bitrateWindowBytes = 0;
  private bytesSent = 0;
  private bytesReceived = 0;
  private droppedFrames = 0;
  private connectedAt: number | null = null;
  private reconnectCount = 0;
  private lastTelemetryEmitAt = 0;
  private telemetryFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private bitrateDecayTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingMoveCoords: { x: number; y: number } | null = null;
  private moveRafId: number | null = null;
  private readonly pendingRpcs = new Map<string, PendingRpc>();

  private snapshot: KvmSnapshot;

  constructor(private readonly deps: KvmClientDeps) {
    const initialCodec = deps.initialCodec ?? KVM_VIDEO_CODEC.H264;
    this.preferredCodec = initialCodec;
    const canH264 = isWebCodecsH264Supported();
    const fallbackNotice = (initialCodec === KVM_VIDEO_CODEC.AUTO || initialCodec === KVM_VIDEO_CODEC.H264) && !canH264
      ? 'webcodecs_unsupported'
      : null;

    this.snapshot = {
      connectionState: 'connecting',
      streamState: KVM_STREAM_STATE.IDLE,
      capabilities: [...(deps.initialCapabilities ?? [KVM_CAPABILITY.AIKVM])],
      hasLiveCapabilities: false,
      requestedCodec: fallbackNotice ? KVM_VIDEO_CODEC.MJPEG : initialCodec,
      targetOs: null,
      width: 0,
      height: 0,
      fps: 0,
      measuredFps: 0,
      bitrateBps: 0,
      bytesSent: 0,
      bytesReceived: 0,
      totalBytes: 0,
      droppedFrames: 0,
      rttMs: null,
      connectedAt: null,
      firstFramePresented: false,
      codecFallbackReason: fallbackNotice,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 0,
    };
  }

  current(): KvmSnapshot {
    return this.snapshot;
  }

  connectionGeneration(): number {
    return this.socketGeneration;
  }

  attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas;
  }

  start(): void {
    if (this.disposed) return;
    this.manualDisconnected = false;
    this.clearReconnectTimer();
    void this.connect();
  }

  reconnect(): void {
    if (this.disposed) return;
    this.manualDisconnected = false;
    this.clearReconnectTimer();
    this.activeStartRequestId = null;
    this.teardownSocket(false);
    this.resetDecoder();
    this.resetTrafficTelemetry(true);
    this.connectedAt = null;
    this.reconnectCount += 1;
    this.updateSnapshot({
      connectionState: 'connecting',
      activeCodec: undefined,
      firstFramePresented: false,
      measuredFps: 0,
      bitrateBps: 0,
      connectedAt: null,
      targetOs: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: this.reconnectCount,
    });
    void this.connect();
  }

  setRequestedCodec(codec: KvmVideoCodec): void {
    if (this.disposed) return;
    this.preferredCodec = codec;
    const canH264 = isWebCodecsH264Supported();
    let effective = codec;
    let fallbackReason: KvmSnapshot['codecFallbackReason'] = null;
    if ((codec === KVM_VIDEO_CODEC.H264 || codec === KVM_VIDEO_CODEC.AUTO) && !canH264) {
      effective = KVM_VIDEO_CODEC.MJPEG;
      fallbackReason = 'webcodecs_unsupported';
    }
    this.resetDecoder();
    this.resetTrafficTelemetry(false);
    this.awaitingKeyframe = true;
    this.updateSnapshot({
      requestedCodec: effective,
      activeCodec: undefined,
      codecFallbackReason: fallbackReason,
      bitrateBps: 0,
    });
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.snapshot.connectionState === 'connected') {
      this.sendStartFrame();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.manualDisconnected = true;
    this.clearReconnectTimer();
    if (this.moveRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.moveRafId);
      this.moveRafId = null;
    }
    this.pendingMoveCoords = null;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: KVM_MSG.HID, event: KVM_HID_EVENT.RELEASE_ALL });
      this.sendRaw({ type: KVM_MSG.STOP, viewerId: this.viewerId });
    }
    this.teardownSocket(true);
    this.resetDecoder();
    this.resetTrafficTelemetry(false);
    this.connectedAt = null;
    this.rejectAllPendingRpcs(new Error('kvm_client_disposed'));
    this.updateSnapshot({
      connectionState: 'closed',
      streamState: KVM_STREAM_STATE.STOPPED,
      activeCodec: undefined,
      measuredFps: 0,
      bitrateBps: 0,
      connectedAt: null,
    });
  }

  sendMouseMoveAbs(x: number, y: number): void {
    const clampedX = Math.max(0, Math.min(1, x));
    const clampedY = Math.max(0, Math.min(1, y));
    this.pendingMoveCoords = { x: clampedX, y: clampedY };
    if (this.moveRafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.moveRafId = requestAnimationFrame(() => {
        this.moveRafId = null;
        this.flushPendingMouseMove();
      });
    } else {
      this.flushPendingMouseMove();
    }
  }

  private flushPendingMouseMove(): void {
    const coords = this.pendingMoveCoords;
    if (!coords) return;
    this.pendingMoveCoords = null;
    this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_MOVE_ABS,
      x: coords.x,
      y: coords.y,
    });
  }

  private flushMouseMoveSync(x: number, y: number): void {
    if (this.moveRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.moveRafId);
      this.moveRafId = null;
    }
    this.pendingMoveCoords = null;
    this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_MOVE_ABS,
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
    });
  }

  sendMouseButton(
    button: KvmMouseButton,
    state: KvmInputState,
    x?: number,
    y?: number,
  ): boolean {
    if (x !== undefined && y !== undefined) {
      this.flushMouseMoveSync(x, y);
    }
    return this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_BUTTON,
      button,
      state,
    });
  }

  sendMouseWheel(deltaX: number, deltaY: number, x?: number, y?: number): boolean {
    const clampedX = Math.max(KVM_LIMITS.HID_WHEEL_MIN, Math.min(KVM_LIMITS.HID_WHEEL_MAX, Math.trunc(deltaX)));
    const clampedY = Math.max(KVM_LIMITS.HID_WHEEL_MIN, Math.min(KVM_LIMITS.HID_WHEEL_MAX, Math.trunc(deltaY)));
    if (clampedX === 0 && clampedY === 0) return true;
    if (x !== undefined && y !== undefined) {
      this.flushMouseMoveSync(x, y);
    }
    return this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_WHEEL,
      deltaX: clampedX,
      deltaY: clampedY,
    });
  }

  sendKey(code: string, state: KvmInputState): boolean {
    const trimmed = code.trim();
    if (!trimmed) return false;
    return this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.KEY,
      key: trimmed.slice(0, KVM_LIMITS.HID_MAX_KEY_NAME_CHARS),
      state,
    });
  }

  sendKeyCombo(keys: readonly string[]): boolean {
    const cleaned = keys
      .map((k) => k.trim().slice(0, KVM_LIMITS.HID_MAX_KEY_NAME_CHARS))
      .filter(Boolean)
      .slice(0, KVM_LIMITS.HID_MAX_COMBO_KEYS);
    if (cleaned.length === 0) return false;
    return this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.KEY_COMBO,
      keys: cleaned,
    });
  }

  tapChords(chords: readonly (readonly RemoteDesktopChordKey[])[]): boolean {
    let ok = true;
    for (const chord of chords) {
      const keys = chord.map((k) => k.code.trim()).filter(Boolean);
      if (keys.length === 1) {
        if (!this.sendKey(keys[0]!, KVM_INPUT_STATE.CLICK)) ok = false;
      } else if (keys.length > 1) {
        if (!this.sendKeyCombo(keys)) ok = false;
      }
    }
    if (!ok) this.sendReleaseAll();
    return ok;
  }

  sendTypeText(text: string, targetOs?: KvmTargetOs | null): boolean {
    if (!text) return false;
    const chunks = splitUtf8Chunks(text, KVM_LIMITS.HID_MAX_TYPE_TEXT_BYTES);
    // Explicitly opt into clipboard Ctrl+V ONLY for single-chunk pastes so older clients/servers
    // that omit `allowClipboard` safely fall back to ordered text input.
    const allowClipboard = chunks.length === 1;
    let ok = true;
    for (const chunk of chunks) {
      if (!this.sendRaw({
        type: KVM_MSG.HID,
        event: KVM_HID_EVENT.TYPE_TEXT,
        text: chunk,
        ...(targetOs ? { targetOs } : {}),
        allowClipboard,
      })) {
        ok = false;
      }
    }
    return ok;
  }

  sendReleaseAll(): boolean {
    return this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.RELEASE_ALL,
    });
  }

  sendMsdAction(params: {
    action: KvmMsdAction;
    image?: string;
    url?: string;
    mode?: KvmMsdDriveMode;
    timeoutMs?: number;
  }): Promise<KvmMsdResponseMessage> {
    const defaultTimeout = isLongRunningKvmMessage({ type: KVM_MSG.MSD, action: params.action })
      ? KVM_LIMITS.MSD_REMOTE_PULL_TIMEOUT_MS
      : KVM_LIMITS.WS_RPC_TIMEOUT_MS;
    return this.sendCorrelatedRpc<KvmMsdResponseMessage>({
      type: KVM_MSG.MSD,
      action: params.action,
      ...(params.image ? { image: params.image } : {}),
      ...(params.url ? { url: params.url } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
    }, params.timeoutMs ?? defaultTimeout);
  }

  sendAtxAction(action: KvmAtxAction, timeoutMs = 15_000): Promise<KvmAtxResponseMessage> {
    return this.sendCorrelatedRpc<KvmAtxResponseMessage>({
      type: KVM_MSG.ATX,
      action,
    }, timeoutMs);
  }

  private sendCorrelatedRpc<T extends KvmMsdResponseMessage | KvmAtxResponseMessage>(
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(KVM_ERROR.OFFLINE));
    }
    const requestId = `kvm_req_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpcs.delete(requestId)) {
          reject(new Error(KVM_ERROR.TIMEOUT));
        }
      }, timeoutMs);
      this.pendingRpcs.set(requestId, {
        resolve: (msg) => resolve(msg as T),
        reject,
        timer,
      });
      const ok = this.sendRaw({ ...payload, requestId });
      if (!ok) {
        this.pendingRpcs.delete(requestId);
        clearTimeout(timer);
        reject(new Error(KVM_ERROR.OFFLINE));
      }
    });
  }

  private async connect(): Promise<void> {
    const abort = new AbortController();
    this.connectAbort = abort;
    try {
      const fetcher = this.deps.fetchTicket ?? defaultFetchWsTicket;
      const ticket = await fetcher(this.deps.serverId, abort.signal, this.deps.accountUserId);
      if (abort.signal.aborted || this.disposed) return;

      const wsUrl = defaultWsUrl(this.deps.serverId, ticket);
      const ws = (this.deps.createSocket ?? ((url) => new WebSocket(url)))(wsUrl);
      this.socket = ws;
      this.socketGeneration += 1;
      ws.binaryType = 'arraybuffer';

      ws.addEventListener('open', () => {
        if (this.socket !== ws || this.disposed) return;
        this.awaitingKeyframe = true;
        if (this.connectedAt === null) {
          this.connectedAt = Date.now();
        }
        this.sendStartFrame();
        this.updateSnapshot({
          connectionState: 'connected',
          connectedAt: this.connectedAt,
          error: null,
          message: null,
          reconnectAttempt: 0,
        });
      });

      ws.addEventListener('message', (event) => {
        if (this.socket !== ws || this.disposed) return;
        let text: string;
        if (typeof event.data === 'string') {
          text = event.data;
        } else if (event.data instanceof ArrayBuffer && UTF8_TEXT_DECODER) {
          text = UTF8_TEXT_DECODER.decode(new Uint8Array(event.data));
        } else {
          return;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          return;
        }
        this.handleInboundMessage(raw);
      });

      ws.addEventListener('close', () => {
        if (this.socket !== ws) return;
        this.socket = null;
        this.resetDecoder();
        this.resetTrafficTelemetry(false);
        this.rejectAllPendingRpcs(new Error(KVM_ERROR.OFFLINE));
        if (this.disposed || this.manualDisconnected) return;
        this.updateSnapshot({
          activeCodec: undefined,
          firstFramePresented: false,
          measuredFps: 0,
          bitrateBps: 0,
          targetOs: null,
          error: KVM_ERROR.OFFLINE,
        });
        this.scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.socket !== ws || this.disposed) return;
        // Close event follows shortly and handles reconnect.
      });
    } catch (err) {
      if (abort.signal.aborted || this.disposed || this.manualDisconnected) return;
      this.updateSnapshot({
        connectionState: 'error',
        error: KVM_ERROR.OFFLINE,
        message: err instanceof Error ? err.message : String(err),
      });
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const attempt = this.snapshot.reconnectAttempt + 1;
    this.reconnectCount += 1;
    const delayMs = Math.min(15_000, 1_000 * Math.pow(2, Math.min(attempt - 1, 4)));
    this.updateSnapshot({
      connectionState: 'reconnecting',
      reconnectAttempt: attempt,
      reconnectCount: this.reconnectCount,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.manualDisconnected) return;
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.awaitingKeyframe = true;
        this.sendStartFrame();
        return;
      }
      void this.connect();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownSocket(closing: boolean): void {
    this.connectAbort?.abort();
    this.connectAbort = null;
    const ws = this.socket;
    this.socket = null;
    this.socketGeneration += 1;
    this.rejectAllPendingRpcs(new Error(closing && this.disposed ? 'kvm_client_disposed' : KVM_ERROR.OFFLINE));
    if (ws) {
      try {
        if (closing || ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // Ignore close failures on stale sockets.
      }
    }
  }

  private sendStartFrame(): void {
    const requestId = `start_${++this.startReqSeq}_${Date.now().toString(36)}`;
    this.activeStartRequestId = requestId;
    this.sendRaw({
      type: KVM_MSG.START,
      viewerId: this.viewerId,
      codec: this.snapshot.requestedCodec,
      fps: resolveDefaultStartFps(this.snapshot.requestedCodec, this.snapshot.capabilities),
      idleFps: KVM_LIMITS.IDLE_MAX_FPS,
      requestId,
    });
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      const encoded = JSON.stringify(payload);
      this.socket.send(encoded);
      const sentBytes = UTF8_TEXT_ENCODER ? UTF8_TEXT_ENCODER.encode(encoded).byteLength : encoded.length;
      if (sentBytes > 0) {
        this.bytesSent = addTrafficBytes(this.bytesSent, sentBytes);
        if (this.snapshot.connectionState === 'connected' && !this.disposed) {
          this.requestTrafficEmit(Date.now(), false);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private handleInboundMessage(raw: unknown): void {
    const validated = validateKvmOutboundMessage(raw);
    if (!validated.ok) return;
    const msg = validated.value;

    if (msg.type === KVM_MSG.STATE) {
      this.handleStateMessage(msg);
      return;
    }
    if (msg.type === KVM_MSG.FRAME) {
      this.handleFrameMessage(msg);
      return;
    }
    if (msg.type === KVM_MSG.MSD || msg.type === KVM_MSG.ATX) {
      const reqId = msg.requestId;
      if (reqId) {
        const rpc = this.pendingRpcs.get(reqId);
        if (rpc) {
          this.pendingRpcs.delete(reqId);
          clearTimeout(rpc.timer);
          rpc.resolve(msg);
        }
      }
      if (msg.type === KVM_MSG.MSD) this.deps.onMsdEvent?.(msg);
      else this.deps.onAtxEvent?.(msg);
    }
  }

  private handleStateMessage(msg: KvmStateMessage): void {
    if (
      msg.requestId
      && msg.requestId.startsWith('start_')
      && this.activeStartRequestId !== null
      && msg.requestId !== this.activeStartRequestId
    ) {
      return;
    }

    const errCode = msg.error ?? null;
    if (errCode && TERMINAL_AUTH_ERRORS.has(errCode)) {
      this.manualDisconnected = true;
      this.clearReconnectTimer();
      this.resetDecoder();
      this.resetTrafficTelemetry(false);
      this.awaitingKeyframe = true;
      this.rejectAllPendingRpcs(new Error(errCode));
      this.teardownSocket(true);
      this.updateSnapshot({
        connectionState: 'error',
        streamState: msg.state,
        activeCodec: undefined,
        hasLiveCapabilities: true,
        capabilities: [...msg.capabilities],
        firstFramePresented: false,
        measuredFps: 0,
        bitrateBps: 0,
        error: errCode,
        message: msg.message ?? null,
      });
      this.deps.onAuthorityLost?.(errCode);
      return;
    }

    if (errCode && NON_RETRYABLE_REQUEST_ERRORS.has(errCode)) {
      this.clearReconnectTimer();
      this.resetDecoder();
      this.resetTrafficTelemetry(false);
      this.awaitingKeyframe = true;
      this.updateSnapshot({
        connectionState: 'error',
        streamState: msg.state,
        activeCodec: undefined,
        ...(msg.capabilities.length > 0 ? { capabilities: [...msg.capabilities], hasLiveCapabilities: true } : {}),
        firstFramePresented: false,
        measuredFps: 0,
        bitrateBps: 0,
        error: errCode,
        message: msg.message ?? null,
      });
      return;
    }

    const nextCaps = msg.capabilities.length > 0 ? [...msg.capabilities] : null;
    const hadH264 = hasKvmCapability(this.snapshot.capabilities, KVM_CAPABILITY.VIDEO_H264);
    const hasH264Now = nextCaps ? hasKvmCapability(nextCaps, KVM_CAPABILITY.VIDEO_H264) : false;
    const h264Removed = Boolean(
      nextCaps
      && this.snapshot.requestedCodec === KVM_VIDEO_CODEC.H264
      && !hasH264Now,
    );
    const effectiveActiveCodec = msg.codec ?? this.snapshot.activeCodec;
    const shouldUpgradeToH264 = Boolean(
      nextCaps
      && !hadH264
      && hasH264Now
      && (this.preferredCodec === KVM_VIDEO_CODEC.H264 || this.preferredCodec === KVM_VIDEO_CODEC.AUTO)
      && this.snapshot.codecFallbackReason !== 'decoder_failed'
      && effectiveActiveCodec !== KVM_VIDEO_CODEC.H264
      && isWebCodecsH264Supported(),
    );
    const nextRequestedCodec = h264Removed
      ? (hasKvmCapability(nextCaps!, KVM_CAPABILITY.VIDEO_MJPEG) ? KVM_VIDEO_CODEC.MJPEG : KVM_VIDEO_CODEC.AUTO)
      : (shouldUpgradeToH264 ? this.preferredCodec : this.snapshot.requestedCodec);

    const isTransientUnavailable = msg.state === KVM_STREAM_STATE.UNAVAILABLE
      || errCode === KVM_ERROR.OFFLINE
      || (msg.state === KVM_STREAM_STATE.ERROR && errCode === KVM_ERROR.KVM_UNAVAILABLE);

    if (isTransientUnavailable) {
      this.resetDecoder();
      this.resetTrafficTelemetry(false);
      this.awaitingKeyframe = true;
      this.rejectAllPendingRpcs(new Error(errCode ?? KVM_ERROR.OFFLINE));
      this.updateSnapshot({
        streamState: msg.state,
        activeCodec: undefined,
        ...(nextCaps ? { capabilities: nextCaps, hasLiveCapabilities: true } : {}),
        ...(msg.backend ? { backend: msg.backend } : {}),
        ...(msg.targetOs !== undefined ? { targetOs: msg.targetOs } : {}),
        requestedCodec: nextRequestedCodec,
        firstFramePresented: false,
        measuredFps: 0,
        bitrateBps: 0,
        error: errCode ?? KVM_ERROR.OFFLINE,
        message: msg.message ?? null,
        diagnostics: msg.diagnostics ?? null,
      });
      if (!this.disposed && !this.manualDisconnected) {
        this.scheduleReconnect();
      }
      return;
    }

    this.clearReconnectTimer();
    const liveCapsList = nextCaps ?? [];
    const codecTransition = h264Removed || shouldUpgradeToH264;

    const serverRecoveredToH264 = msg.state === KVM_STREAM_STATE.STREAMING
      && msg.codec === KVM_VIDEO_CODEC.H264
      && this.lastServerCodec === KVM_VIDEO_CODEC.MJPEG;

    if (msg.state === KVM_STREAM_STATE.STOPPED || msg.state === KVM_STREAM_STATE.ERROR) {
      this.resetDecoder();
      this.resetTrafficTelemetry(false);
      this.awaitingKeyframe = true;
    } else if (
      h264Removed
      || (msg.state === KVM_STREAM_STATE.STREAMING
        && msg.codec === KVM_VIDEO_CODEC.MJPEG
        && (this.decoder || this.pendingDecodeQueue.length > 0 || this.currentDrainToken !== null))
    ) {
      this.resetH264Decoder();
    } else if (serverRecoveredToH264) {
      // Invalidate any in-flight MJPEG decode/pending JPEG and reset H.264 to await a fresh IDR.
      this.resetDecoder();
    }
    if (msg.state === KVM_STREAM_STATE.STREAMING && msg.codec) {
      this.lastServerCodec = msg.codec;
    }
    if (codecTransition) {
      this.resetTrafficTelemetry(false);
    }

    const sameBackendStreaming = msg.state === KVM_STREAM_STATE.STREAMING
      && (msg.backend === undefined || msg.backend === this.snapshot.backend);
    const nextDiagnostics = msg.diagnostics !== undefined
      ? (msg.diagnostics ?? null)
      : (sameBackendStreaming ? this.snapshot.diagnostics : null);
    const clearActiveCodec = msg.state === KVM_STREAM_STATE.STOPPED
      || msg.state === KVM_STREAM_STATE.ERROR
      || codecTransition;

    this.updateSnapshot({
      connectionState: 'connected',
      streamState: msg.state,
      hasLiveCapabilities: true,
      capabilities: liveCapsList,
      requestedCodec: nextRequestedCodec,
      ...(shouldUpgradeToH264 && this.snapshot.codecFallbackReason === 'webcodecs_unsupported'
        ? { codecFallbackReason: null }
        : {}),
      ...(msg.backend ? { backend: msg.backend } : {}),
      ...(msg.codec ? { activeCodec: msg.codec } : (clearActiveCodec ? { activeCodec: undefined } : {})),
      ...(msg.encoder ? { encoder: msg.encoder } : {}),
      ...(msg.performanceTier ? { performanceTier: msg.performanceTier } : {}),
      ...(msg.targetOs !== undefined ? { targetOs: msg.targetOs } : {}),
      ...(typeof msg.width === 'number' && msg.width > 0 ? { width: msg.width } : {}),
      ...(typeof msg.height === 'number' && msg.height > 0 ? { height: msg.height } : {}),
      ...(typeof msg.fps === 'number' ? { fps: msg.fps } : {}),
      ...(typeof msg.viewerCount === 'number' ? { viewerCount: msg.viewerCount } : {}),
      ...(msg.state === KVM_STREAM_STATE.STOPPED || msg.state === KVM_STREAM_STATE.ERROR || codecTransition
        ? { measuredFps: 0, bitrateBps: 0 }
        : {}),
      error: errCode,
      message: msg.message ?? null,
      diagnostics: nextDiagnostics,
      reconnectAttempt: 0,
    });

    if (codecTransition && this.socket && this.socket.readyState === WebSocket.OPEN) {
      if (shouldUpgradeToH264) {
        this.awaitingKeyframe = true;
      }
      this.sendStartFrame();
    }
  }

  private handleFrameMessage(msg: KvmFrameMessage): void {
    if (this.disposed || this.manualDisconnected || this.snapshot.connectionState === 'error') {
      return;
    }
    if (this.snapshot.connectionState === 'reconnecting') {
      this.clearReconnectTimer();
      this.updateSnapshot({
        connectionState: 'connected',
        error: null,
        message: null,
        reconnectAttempt: 0,
      });
    }
    const recvNow = Date.now();
    this.recordFrameBytes(decodedBase64Bytes(msg.data), recvNow);
    this.scheduleBitrateDecayTimer(recvNow);
    if (msg.mimeType === KVM_FRAME_MIME_TYPE.JPEG) {
      const gen = this.playbackGeneration;
      const order = ++this.framePresentationOrder;
      if (this.jpegRenderBusy) {
        if (this.pendingJpegFrame) {
          this.droppedFrames += 1;
        }
        this.pendingJpegFrame = { msg, gen, order };
        this.requestTrafficEmit(recvNow, false);
        return;
      }
      void this.renderJpegFrame(msg, gen, order);
      this.requestTrafficEmit(recvNow, false);
      return;
    }
    if (msg.mimeType === KVM_FRAME_MIME_TYPE.H264) {
      if (this.snapshot.requestedCodec === KVM_VIDEO_CODEC.MJPEG) {
        this.droppedFrames += 1;
        this.requestTrafficEmit(recvNow, false);
        return;
      }
      void this.handleH264Frame(msg);
      this.requestTrafficEmit(recvNow, false);
    }
  }

  private async renderJpegFrame(msg: KvmFrameMessage, gen: number, order: number): Promise<void> {
    this.jpegRenderBusy = true;
    try {
      if (this.disposed || gen !== this.playbackGeneration || this.manualDisconnected) return;
      if (order <= this.lastPresentedOrder) {
        this.droppedFrames += 1;
        this.requestTrafficEmit(Date.now(), false);
        return;
      }
      let bytes: Uint8Array;
    try {
      bytes = decodeBase64Bytes(msg.data);
    } catch {
      this.droppedFrames += 1;
      this.requestTrafficEmit(Date.now(), false);
      return;
    }
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: KVM_FRAME_MIME_TYPE.JPEG });
      let drawnWidth = msg.width ?? 0;
      let drawnHeight = msg.height ?? 0;

      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        try {
          if (this.disposed || gen !== this.playbackGeneration || this.manualDisconnected || this.snapshot.connectionState === 'error') {
            return;
          }
          if (order <= this.lastPresentedOrder) {
            this.droppedFrames += 1;
            this.requestTrafficEmit(Date.now(), false);
            return;
          }
          drawnWidth = bitmap.width || drawnWidth;
          drawnHeight = bitmap.height || drawnHeight;
          this.drawDrawableToCanvas(bitmap, drawnWidth, drawnHeight);
        } finally {
          bitmap.close();
        }
      } else if (typeof Image === 'function' && typeof URL?.createObjectURL === 'function') {
        const url = URL.createObjectURL(blob);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('jpeg_decode_failed'));
            el.src = url;
          });
          if (this.disposed || gen !== this.playbackGeneration || this.manualDisconnected || this.snapshot.connectionState === 'error') {
            return;
          }
          if (order <= this.lastPresentedOrder) {
            this.droppedFrames += 1;
            this.requestTrafficEmit(Date.now(), false);
            return;
          }
          drawnWidth = img.naturalWidth || drawnWidth;
          drawnHeight = img.naturalHeight || drawnHeight;
          this.drawDrawableToCanvas(img, drawnWidth, drawnHeight);
        } finally {
          URL.revokeObjectURL(url);
        }
      }

      if (this.disposed || gen !== this.playbackGeneration || this.manualDisconnected || this.snapshot.connectionState === 'error') {
        return;
      }
      if (order <= this.lastPresentedOrder) {
        this.droppedFrames += 1;
        this.requestTrafficEmit(Date.now(), false);
        return;
      }
      this.lastPresentedOrder = Math.max(this.lastPresentedOrder, order);
      this.notePresentedFrame(
        drawnWidth,
        drawnHeight,
        msg.codec ?? KVM_VIDEO_CODEC.MJPEG,
        Boolean(msg.heartbeat),
      );
    } catch {
      // Ignore single corrupted JPEG frame.
      this.droppedFrames += 1;
      this.requestTrafficEmit(Date.now(), false);
    } finally {
      this.jpegRenderBusy = false;
      const queued = this.pendingJpegFrame;
      this.pendingJpegFrame = null;
      if (queued && queued.gen === this.playbackGeneration && !this.disposed && !this.manualDisconnected) {
        if (queued.order > this.lastPresentedOrder) {
          void this.renderJpegFrame(queued.msg, queued.gen, queued.order);
        } else {
          this.droppedFrames += 1;
          this.requestTrafficEmit(Date.now(), false);
        }
      }
    }
  }

  private async handleH264Frame(msg: KvmFrameMessage): Promise<void> {
    if (!isWebCodecsH264Supported()) {
      this.droppedFrames += 1;
      this.triggerH264Fallback('webcodecs_unsupported');
      return;
    }

    let bytes: Uint8Array;
    try {
      bytes = decodeBase64Bytes(msg.data);
    } catch {
      this.droppedFrames += 1;
      this.requestTrafficEmit(Date.now(), false);
      return;
    }
    const keyframe = msg.keyframe === true;
    if (this.awaitingKeyframe && !keyframe) {
      this.droppedFrames += 1;
      this.requestTrafficEmit(Date.now(), false);
      return;
    }
    const order = ++this.framePresentationOrder;
    const gen = this.playbackGeneration;
    const h264Gen = this.h264Generation;
    if (keyframe) {
      this.awaitingKeyframe = false;
      if (this.pendingDecodeQueue.length > 0) {
        this.droppedFrames += this.pendingDecodeQueue.length;
        this.requestTrafficEmit(Date.now(), false);
      }
      this.pendingDecodeQueue = [{ bytes, keyframe: true, timestampMs: msg.timestampMs, gen, h264Gen, order }];
    } else {
      if (this.pendingDecodeQueue.length >= 16) {
        this.droppedFrames += this.pendingDecodeQueue.length + 1;
        this.pendingDecodeQueue = [];
        this.awaitingKeyframe = true;
        this.requestTrafficEmit(Date.now(), false);
        return;
      }
      this.pendingDecodeQueue.push({ bytes, keyframe: false, timestampMs: msg.timestampMs, gen, h264Gen, order });
    }

    await this.drainH264Queue();
  }

  private async drainH264Queue(): Promise<void> {
    const targetPlaybackGen = this.playbackGeneration;
    const targetH264Gen = this.h264Generation;
    if (
      this.currentDrainToken !== null
      && this.activeDrainPlaybackGen === targetPlaybackGen
      && this.activeDrainH264Gen === targetH264Gen
    ) {
      return;
    }
    const token = ++this.activeDrainId;
    this.currentDrainToken = token;
    this.activeDrainPlaybackGen = targetPlaybackGen;
    this.activeDrainH264Gen = targetH264Gen;
    try {
      while (
        this.currentDrainToken === token
        && this.pendingDecodeQueue.length > 0
        && !this.disposed
        && !this.manualDisconnected
      ) {
        const item = this.pendingDecodeQueue[0]!;
        if (item.gen !== this.playbackGeneration || item.h264Gen !== this.h264Generation) {
          this.pendingDecodeQueue.shift();
          continue;
        }
        if (item.keyframe) {
          const detectedCodec = parseH264AvcCodecString(item.bytes) ?? this.decoderCodec ?? 'avc1.42E01F';
          if (!this.decoder || this.decoder.state === 'closed' || detectedCodec !== this.decoderCodec) {
            const ok = await this.configureH264Decoder(detectedCodec, item.gen, item.h264Gen, token);
            if (!ok || this.disposed || item.gen !== this.playbackGeneration || item.h264Gen !== this.h264Generation || this.currentDrainToken !== token) {
              break;
            }
            if (this.pendingDecodeQueue[0] !== item) {
              continue;
            }
          }
        } else if (!this.decoder || this.decoder.state !== 'configured') {
          this.pendingDecodeQueue.shift();
          this.awaitingKeyframe = true;
          continue;
        }
        this.pendingDecodeQueue.shift();
        this.decodeH264Chunk(item.bytes, item.keyframe, item.timestampMs, item.gen, item.h264Gen, item.order);
      }
    } finally {
      if (this.currentDrainToken === token) {
        this.currentDrainToken = null;
        this.activeDrainPlaybackGen = null;
        this.activeDrainH264Gen = null;
        if (!this.disposed && !this.manualDisconnected && this.pendingDecodeQueue.some((x) => x.gen === this.playbackGeneration && x.h264Gen === this.h264Generation)) {
          void this.drainH264Queue();
        }
      }
    }
  }

  private async configureH264Decoder(codec: string, gen: number, h264Gen: number, token: number): Promise<boolean> {
    try {
      const support = await VideoDecoder.isConfigSupported({
        codec,
        optimizeForLatency: true,
      });
      if (
        this.disposed
        || gen !== this.playbackGeneration
        || h264Gen !== this.h264Generation
        || this.currentDrainToken !== token
        || this.manualDisconnected
      ) {
        return false;
      }
      if (!support.supported) {
        this.triggerH264Fallback('webcodecs_unsupported');
        return false;
      }
      if (this.decoder && this.decoder.state !== 'closed') {
        try {
          this.decoder.close();
        } catch {
          // Ignore close failure.
        }
      }
      const submittedFrames: Array<{ timestampUs: number; order: number }> = [];
      let nextDecoder!: VideoDecoder;
      nextDecoder = new VideoDecoder({
        output: (videoFrame) => {
          try {
            const frameOrder = this.consumeSubmittedH264Order(submittedFrames, videoFrame);
            if (
              this.disposed
              || gen !== this.playbackGeneration
              || h264Gen !== this.h264Generation
              || nextDecoder !== this.decoder
              || this.manualDisconnected
              || this.snapshot.connectionState === 'error'
              || frameOrder <= this.lastPresentedOrder
            ) {
              return;
            }
            this.lastPresentedOrder = frameOrder;
            const w = videoFrame.displayWidth || videoFrame.codedWidth || this.snapshot.width;
            const h = videoFrame.displayHeight || videoFrame.codedHeight || this.snapshot.height;
            this.drawDrawableToCanvas(videoFrame, w, h);
            this.notePresentedFrame(w, h, KVM_VIDEO_CODEC.H264, false);
          } finally {
            videoFrame.close();
          }
        },
        error: () => {
          if (this.disposed || gen !== this.playbackGeneration || h264Gen !== this.h264Generation || nextDecoder !== this.decoder) return;
          this.resetDecoder();
          this.triggerH264Fallback('decoder_failed');
        },
      });
      nextDecoder.configure({
        codec,
        optimizeForLatency: true,
      });
      this.decoderSubmittedFrames.set(nextDecoder, submittedFrames);
      this.decoder = nextDecoder;
      this.decoderCodec = codec;
      return true;
    } catch {
      if (this.disposed || gen !== this.playbackGeneration || h264Gen !== this.h264Generation || this.currentDrainToken !== token) return false;
      this.resetDecoder();
      this.triggerH264Fallback('decoder_failed');
      return false;
    }
  }

  private consumeSubmittedH264Order(
    submittedFrames: Array<{ timestampUs: number; order: number }>,
    videoFrame: VideoFrame,
  ): number {
    const ts = (videoFrame as unknown as { timestamp?: unknown }).timestamp;
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      const idx = submittedFrames.findIndex((entry) => entry.timestampUs === ts);
      if (idx >= 0) {
        const matched = submittedFrames[idx]!;
        submittedFrames.splice(0, idx + 1);
        return matched.order;
      }
      return this.lastPresentedOrder;
    }
    return submittedFrames.shift()?.order ?? this.lastPresentedOrder;
  }

  private decodeH264Chunk(
    bytes: Uint8Array,
    keyframe: boolean,
    timestampMs: number,
    gen: number,
    h264Gen: number,
    order: number,
  ): void {
    if (gen !== this.playbackGeneration || h264Gen !== this.h264Generation || !this.decoder || this.decoder.state !== 'configured') return;
    const timestampUs = Math.max(0, Math.round(timestampMs * 1_000));
    const submittedFrames = this.decoderSubmittedFrames.get(this.decoder);
    if (submittedFrames) {
      if (submittedFrames.length >= 64) {
        submittedFrames.shift();
      }
      submittedFrames.push({ timestampUs, order });
    }
    try {
      const chunk = new EncodedVideoChunk({
        type: keyframe ? 'key' : 'delta',
        timestamp: timestampUs,
        data: bytes,
      });
      this.decoder.decode(chunk);
    } catch {
      if (gen !== this.playbackGeneration || h264Gen !== this.h264Generation) return;
      this.awaitingKeyframe = true;
      this.resetDecoder();
      this.triggerH264Fallback('decoder_failed');
    }
  }

  private triggerH264Fallback(reason: 'webcodecs_unsupported' | 'decoder_failed'): void {
    if (this.snapshot.requestedCodec === KVM_VIDEO_CODEC.MJPEG) return;
    this.awaitingKeyframe = true;
    this.pendingDecodeQueue = [];
    this.resetTrafficTelemetry(false);
    this.updateSnapshot({
      requestedCodec: KVM_VIDEO_CODEC.MJPEG,
      activeCodec: undefined,
      codecFallbackReason: reason,
      bitrateBps: 0,
      measuredFps: 0,
    });
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.snapshot.connectionState === 'connected') {
      this.sendStartFrame();
    }
  }

  private resetH264Decoder(): void {
    this.h264Generation += 1;
    this.awaitingKeyframe = true;
    this.currentDrainToken = null;
    this.activeDrainPlaybackGen = null;
    this.activeDrainH264Gen = null;
    this.pendingDecodeQueue = [];
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // Ignore close errors.
      }
      this.decoder = null;
    }
    this.decoderCodec = null;
  }

  private resetDecoder(): void {
    this.playbackGeneration += 1;
    this.pendingJpegFrame = null;
    this.lastServerCodec = null;
    this.resetH264Decoder();
  }

  private drawDrawableToCanvas(
    drawable: CanvasImageSource,
    width: number,
    height: number,
  ): void {
    const canvas = this.canvas;
    if (!canvas || width <= 0 || height <= 0) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(drawable, 0, 0, width, height);
  }

  private recordFrameBytes(byteLength: number, now: number): void {
    if (!Number.isFinite(byteLength) || byteLength <= 0) return;
    this.bytesReceived = addTrafficBytes(this.bytesReceived, Math.trunc(byteLength));
    this.pruneBitrateWindow(now);
    this.bitrateSamples.push({ at: now, bytes: Math.trunc(byteLength) });
    this.bitrateWindowBytes += Math.trunc(byteLength);
    while (this.bitrateSamples.length > KvmRemoteDesktopClient.BITRATE_MAX_SAMPLES) {
      const evicted = this.bitrateSamples.shift();
      if (evicted) this.bitrateWindowBytes -= evicted.bytes;
    }
    if (this.bitrateWindowBytes < 0) this.bitrateWindowBytes = 0;
  }

  private pruneBitrateWindow(now: number): void {
    const cutoff = now - KvmRemoteDesktopClient.BITRATE_WINDOW_MS;
    while (this.bitrateSamples.length > 0 && this.bitrateSamples[0]!.at < cutoff) {
      const evicted = this.bitrateSamples.shift();
      if (evicted) this.bitrateWindowBytes -= evicted.bytes;
    }
    if (this.bitrateWindowBytes < 0 || this.bitrateSamples.length === 0) {
      this.bitrateWindowBytes = 0;
    }
  }

  private computeCurrentBitrateBps(now: number): number {
    this.pruneBitrateWindow(now);
    if (this.bitrateSamples.length === 0 || this.bitrateWindowBytes <= 0) return 0;
    const spanMs = this.bitrateSamples.length > 1
      ? Math.max(250, now - this.bitrateSamples[0]!.at)
      : 1_000;
    const bps = (this.bitrateWindowBytes * 8 * 1_000) / Math.max(spanMs, 250);
    return Number.isFinite(bps) && bps > 0 ? Math.round(bps) : 0;
  }

  private clearTelemetryTimers(): void {
    if (this.telemetryFlushTimer !== null) {
      clearTimeout(this.telemetryFlushTimer);
      this.telemetryFlushTimer = null;
    }
    if (this.bitrateDecayTimer !== null) {
      clearTimeout(this.bitrateDecayTimer);
      this.bitrateDecayTimer = null;
    }
  }

  private scheduleBitrateDecayTimer(now: number, minDelayMs = 1): void {
    if (this.bitrateDecayTimer !== null) {
      clearTimeout(this.bitrateDecayTimer);
      this.bitrateDecayTimer = null;
    }
    if (this.disposed) return;
    this.pruneBitrateWindow(now);
    if (this.bitrateSamples.length === 0) return;
    const oldestExpiry = this.bitrateSamples[0]!.at + KvmRemoteDesktopClient.BITRATE_WINDOW_MS + 1;
    const delayMs = Math.max(minDelayMs, oldestExpiry - now);
    this.bitrateDecayTimer = setTimeout(() => {
      this.bitrateDecayTimer = null;
      if (this.disposed) return;
      const t = Date.now();
      this.pruneBitrateWindow(t);
      if (this.bitrateSamples.length === 0) {
        this.emitTrafficSnapshot(t);
        return;
      }
      this.requestTrafficEmit(t, false);
      this.scheduleBitrateDecayTimer(t, KvmRemoteDesktopClient.TELEMETRY_EMIT_MIN_INTERVAL_MS);
    }, delayMs);
  }

  private pruneFrameTimestamps(now: number): void {
    const cutoff = now - 1_000;
    while (this.frameTimestamps.length > 0 && this.frameTimestamps[0]! < cutoff) {
      this.frameTimestamps.shift();
    }
  }

  private emitTrafficSnapshot(now: number): void {
    if (this.disposed) return;
    if (this.telemetryFlushTimer !== null) {
      clearTimeout(this.telemetryFlushTimer);
      this.telemetryFlushTimer = null;
    }
    this.pruneFrameTimestamps(now);
    this.lastTelemetryEmitAt = now;
    this.updateSnapshot({
      measuredFps: this.frameTimestamps.length,
      bitrateBps: this.computeCurrentBitrateBps(now),
    });
  }

  private requestTrafficEmit(now: number, force = false): void {
    if (this.disposed) return;
    if (force) {
      this.emitTrafficSnapshot(now);
      return;
    }
    const elapsed = now - this.lastTelemetryEmitAt;
    if (elapsed >= KvmRemoteDesktopClient.TELEMETRY_EMIT_MIN_INTERVAL_MS) {
      this.emitTrafficSnapshot(now);
      return;
    }
    if (this.telemetryFlushTimer === null) {
      const waitMs = Math.max(1, KvmRemoteDesktopClient.TELEMETRY_EMIT_MIN_INTERVAL_MS - elapsed);
      this.telemetryFlushTimer = setTimeout(() => {
        this.telemetryFlushTimer = null;
        if (this.disposed) return;
        this.emitTrafficSnapshot(Date.now());
      }, waitMs);
    }
  }

  private resetTrafficTelemetry(resetTotal: boolean): void {
    this.clearTelemetryTimers();
    this.bitrateSamples = [];
    this.bitrateWindowBytes = 0;
    this.frameTimestamps = [];
    this.lastTelemetryEmitAt = 0;
    if (resetTotal) {
      this.bytesSent = 0;
      this.bytesReceived = 0;
      this.droppedFrames = 0;
    }
  }

  private notePresentedFrame(
    width: number,
    height: number,
    codec: KvmVideoCodec,
    heartbeat: boolean,
  ): void {
    const now = Date.now();
    if (!heartbeat) {
      this.frameTimestamps.push(now);
    }
    this.pruneFrameTimestamps(now);
    const immediateChange = !this.snapshot.firstFramePresented
      || (width > 0 && width !== this.snapshot.width)
      || (height > 0 && height !== this.snapshot.height)
      || codec !== this.snapshot.activeCodec;
    if (immediateChange) {
      if (this.telemetryFlushTimer !== null) {
        clearTimeout(this.telemetryFlushTimer);
        this.telemetryFlushTimer = null;
      }
      this.lastTelemetryEmitAt = now;
      this.updateSnapshot({
        ...(width > 0 ? { width } : {}),
        ...(height > 0 ? { height } : {}),
        activeCodec: codec,
        measuredFps: this.frameTimestamps.length,
        bitrateBps: this.computeCurrentBitrateBps(now),
        firstFramePresented: true,
      });
      return;
    }
    this.requestTrafficEmit(now, false);
  }

  private rejectAllPendingRpcs(err: Error): void {
    for (const [id, rpc] of this.pendingRpcs) {
      this.pendingRpcs.delete(id);
      clearTimeout(rpc.timer);
      rpc.reject(err);
    }
  }

  private cumulativeTrafficFields(): Pick<
    KvmSnapshot,
    'bytesSent' | 'bytesReceived' | 'totalBytes' | 'droppedFrames'
  > {
    return {
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
      totalBytes: addTrafficBytes(this.bytesSent, this.bytesReceived),
      droppedFrames: this.droppedFrames,
    };
  }

  private updateSnapshot(patch: Partial<KvmSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      ...this.cumulativeTrafficFields(),
    };
    this.deps.onSnapshot?.(this.snapshot);
  }
}
