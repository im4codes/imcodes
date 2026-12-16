import {
  KVM_CAPABILITY,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_HID_EVENT,
  KVM_LIMITS,
  KVM_MSG,
  KVM_STREAM_STATE,
  KVM_VIDEO_CODEC,
  validateKvmOutboundMessage,
  type KvmAtxAction,
  type KvmAtxResponseMessage,
  type KvmBackend,
  type KvmCapability,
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
  type KvmVideoCodec,
} from '@shared/kvm.js';
import { apiFetch, getControlledNodeAccountUserId, getServerAccountUserId } from './api.js';
import { getApiBaseUrl } from './api.js';

export interface KvmSnapshot {
  connectionState: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'closed';
  streamState: KvmStreamState;
  backend?: KvmBackend;
  capabilities: KvmCapability[];
  requestedCodec: KvmVideoCodec;
  activeCodec?: KvmVideoCodec;
  encoder?: KvmEncoderBackend;
  performanceTier?: KvmPerformanceTier;
  width: number;
  height: number;
  fps: number;
  measuredFps: number;
  viewerCount?: number;
  firstFramePresented: boolean;
  codecFallbackReason?: 'webcodecs_unsupported' | 'decoder_failed' | null;
  error?: KvmErrorCode | string | null;
  message?: string | null;
  reconnectAttempt: number;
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
}

export function isWebCodecsH264Supported(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function';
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
  for (const ch of text) {
    const chBytes = encoder.encode(ch).length;
    if (curBytes + chBytes > maxBytes && cur.length > 0) {
      chunks.push(cur);
      cur = '';
      curBytes = 0;
    }
    if (chBytes > maxBytes) continue;
    cur += ch;
    curBytes += chBytes;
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

export class KvmRemoteDesktopClient {
  private readonly viewerId = `kvm_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
  private canvas: HTMLCanvasElement | null = null;
  private socket: WebSocket | null = null;
  private connectAbort: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private manualDisconnected = false;

  private decoder: VideoDecoder | null = null;
  private decoderCodec: string | null = null;
  private decoderConfiguring = false;
  private awaitingKeyframe = true;
  private pendingDecodeQueue: Array<{ bytes: Uint8Array; keyframe: boolean; timestampMs: number }> = [];
  private jpegRenderBusy = false;
  private pendingJpegFrame: KvmFrameMessage | null = null;

  private frameTimestamps: number[] = [];
  private pendingMoveCoords: { x: number; y: number } | null = null;
  private moveRafId: number | null = null;
  private readonly pendingRpcs = new Map<string, PendingRpc>();

  private snapshot: KvmSnapshot;

  constructor(private readonly deps: KvmClientDeps) {
    const initialCodec = deps.initialCodec ?? KVM_VIDEO_CODEC.AUTO;
    const canH264 = isWebCodecsH264Supported();
    const fallbackNotice = (initialCodec === KVM_VIDEO_CODEC.AUTO || initialCodec === KVM_VIDEO_CODEC.H264) && !canH264
      ? 'webcodecs_unsupported'
      : null;

    this.snapshot = {
      connectionState: 'connecting',
      streamState: KVM_STREAM_STATE.IDLE,
      capabilities: [...(deps.initialCapabilities ?? [KVM_CAPABILITY.AIKVM])],
      requestedCodec: fallbackNotice ? KVM_VIDEO_CODEC.MJPEG : initialCodec,
      width: 0,
      height: 0,
      fps: 0,
      measuredFps: 0,
      firstFramePresented: false,
      codecFallbackReason: fallbackNotice,
      error: null,
      message: null,
      reconnectAttempt: 0,
    };
  }

  current(): KvmSnapshot {
    return this.snapshot;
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
    this.teardownSocket(false);
    this.resetDecoder();
    this.updateSnapshot({
      connectionState: 'connecting',
      error: null,
      message: null,
      reconnectAttempt: 0,
    });
    void this.connect();
  }

  setRequestedCodec(codec: KvmVideoCodec): void {
    if (this.disposed) return;
    const canH264 = isWebCodecsH264Supported();
    let effective = codec;
    let fallbackReason: KvmSnapshot['codecFallbackReason'] = null;
    if ((codec === KVM_VIDEO_CODEC.H264 || codec === KVM_VIDEO_CODEC.AUTO) && !canH264) {
      effective = KVM_VIDEO_CODEC.MJPEG;
      fallbackReason = 'webcodecs_unsupported';
    }
    this.resetDecoder();
    this.awaitingKeyframe = true;
    this.updateSnapshot({
      requestedCodec: effective,
      codecFallbackReason: fallbackReason,
    });
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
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
    this.rejectAllPendingRpcs(new Error('kvm_client_disposed'));
    this.updateSnapshot({
      connectionState: 'closed',
      streamState: KVM_STREAM_STATE.STOPPED,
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

  sendMouseButton(
    button: KvmMouseButton,
    state: KvmInputState,
    x?: number,
    y?: number,
  ): boolean {
    if (x !== undefined && y !== undefined) {
      this.pendingMoveCoords = null;
      this.sendRaw({
        type: KVM_MSG.HID,
        event: KVM_HID_EVENT.MOUSE_MOVE_ABS,
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
      });
    }
    return this.sendRaw({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_BUTTON,
      button,
      state,
    });
  }

  sendMouseWheel(deltaX: number, deltaY: number, x?: number, y?: number): boolean {
    if (x !== undefined && y !== undefined) {
      this.sendMouseMoveAbs(x, y);
    }
    const clampedX = Math.max(KVM_LIMITS.HID_WHEEL_MIN, Math.min(KVM_LIMITS.HID_WHEEL_MAX, Math.trunc(deltaX)));
    const clampedY = Math.max(KVM_LIMITS.HID_WHEEL_MIN, Math.min(KVM_LIMITS.HID_WHEEL_MAX, Math.trunc(deltaY)));
    if (clampedX === 0 && clampedY === 0) return true;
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

  sendTypeText(text: string): boolean {
    if (!text) return false;
    const chunks = splitUtf8Chunks(text, KVM_LIMITS.HID_MAX_TYPE_TEXT_BYTES);
    let ok = true;
    for (const chunk of chunks) {
      if (!this.sendRaw({
        type: KVM_MSG.HID,
        event: KVM_HID_EVENT.TYPE_TEXT,
        text: chunk,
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
    return this.sendCorrelatedRpc<KvmMsdResponseMessage>({
      type: KVM_MSG.MSD,
      action: params.action,
      ...(params.image ? { image: params.image } : {}),
      ...(params.url ? { url: params.url } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
    }, params.timeoutMs ?? 60_000);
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
      ws.binaryType = 'arraybuffer';

      ws.addEventListener('open', () => {
        if (this.socket !== ws || this.disposed) return;
        this.awaitingKeyframe = true;
        this.updateSnapshot({
          connectionState: 'connected',
          error: null,
          message: null,
          reconnectAttempt: 0,
        });
        this.sendStartFrame();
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
        this.rejectAllPendingRpcs(new Error(KVM_ERROR.OFFLINE));
        if (this.disposed || this.manualDisconnected) return;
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
    const delayMs = Math.min(15_000, 1_000 * Math.pow(2, Math.min(attempt - 1, 4)));
    this.updateSnapshot({
      connectionState: 'reconnecting',
      reconnectAttempt: attempt,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed && !this.manualDisconnected) {
        void this.connect();
      }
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
    this.sendRaw({
      type: KVM_MSG.START,
      viewerId: this.viewerId,
      codec: this.snapshot.requestedCodec,
      fps: KVM_LIMITS.ACTIVE_DEFAULT_FPS,
      idleFps: KVM_LIMITS.IDLE_MAX_FPS,
      requestId: `start_${Date.now().toString(36)}`,
    });
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(payload));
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
    const resetSync = msg.state === KVM_STREAM_STATE.STOPPED
      || msg.state === KVM_STREAM_STATE.UNAVAILABLE
      || msg.state === KVM_STREAM_STATE.ERROR;
    if (resetSync) {
      this.awaitingKeyframe = true;
    }
    this.updateSnapshot({
      streamState: msg.state,
      capabilities: msg.capabilities.length > 0 ? msg.capabilities : this.snapshot.capabilities,
      ...(msg.backend ? { backend: msg.backend } : {}),
      ...(msg.codec ? { activeCodec: msg.codec } : {}),
      ...(msg.encoder ? { encoder: msg.encoder } : {}),
      ...(msg.performanceTier ? { performanceTier: msg.performanceTier } : {}),
      ...(typeof msg.width === 'number' && msg.width > 0 ? { width: msg.width } : {}),
      ...(typeof msg.height === 'number' && msg.height > 0 ? { height: msg.height } : {}),
      ...(typeof msg.fps === 'number' ? { fps: msg.fps } : {}),
      ...(typeof msg.viewerCount === 'number' ? { viewerCount: msg.viewerCount } : {}),
      error: msg.error ?? null,
      message: msg.message ?? null,
    });
  }

  private handleFrameMessage(msg: KvmFrameMessage): void {
    if (msg.mimeType === KVM_FRAME_MIME_TYPE.JPEG) {
      if (this.jpegRenderBusy) {
        this.pendingJpegFrame = msg;
        return;
      }
      void this.renderJpegFrame(msg);
      return;
    }
    if (msg.mimeType === KVM_FRAME_MIME_TYPE.H264) {
      void this.handleH264Frame(msg);
    }
  }

  private async renderJpegFrame(msg: KvmFrameMessage): Promise<void> {
    this.jpegRenderBusy = true;
    try {
      const bytes = decodeBase64Bytes(msg.data);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: KVM_FRAME_MIME_TYPE.JPEG });
      let drawnWidth = msg.width ?? 0;
      let drawnHeight = msg.height ?? 0;

      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        try {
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
          drawnWidth = img.naturalWidth || drawnWidth;
          drawnHeight = img.naturalHeight || drawnHeight;
          this.drawDrawableToCanvas(img, drawnWidth, drawnHeight);
        } finally {
          URL.revokeObjectURL(url);
        }
      }

      this.notePresentedFrame(
        drawnWidth,
        drawnHeight,
        msg.codec ?? KVM_VIDEO_CODEC.MJPEG,
        Boolean(msg.heartbeat),
      );
    } catch {
      // Ignore single corrupted JPEG frame.
    } finally {
      this.jpegRenderBusy = false;
      const queued = this.pendingJpegFrame;
      this.pendingJpegFrame = null;
      if (queued && !this.disposed) {
        void this.renderJpegFrame(queued);
      }
    }
  }

  private async handleH264Frame(msg: KvmFrameMessage): Promise<void> {
    if (!isWebCodecsH264Supported()) {
      this.triggerH264Fallback('webcodecs_unsupported');
      return;
    }

    const bytes = decodeBase64Bytes(msg.data);
    const keyframe = msg.keyframe === true;
    if (this.awaitingKeyframe && !keyframe) {
      return;
    }
    if (keyframe) {
      this.awaitingKeyframe = false;
    }

    if (this.decoderConfiguring) {
      if (keyframe) {
        this.pendingDecodeQueue = [{ bytes, keyframe, timestampMs: msg.timestampMs }];
      } else if (this.pendingDecodeQueue.length < 16) {
        this.pendingDecodeQueue.push({ bytes, keyframe, timestampMs: msg.timestampMs });
      }
      return;
    }

    const detectedCodec = keyframe ? (parseH264AvcCodecString(bytes) ?? this.decoderCodec ?? 'avc1.42E01F') : (this.decoderCodec ?? 'avc1.42E01F');
    if (!this.decoder || this.decoder.state === 'closed' || (keyframe && detectedCodec !== this.decoderCodec)) {
      const ok = await this.configureH264Decoder(detectedCodec);
      if (!ok || this.disposed) return;
    }

    this.decodeH264Chunk(bytes, keyframe, msg.timestampMs);
  }

  private async configureH264Decoder(codec: string): Promise<boolean> {
    this.decoderConfiguring = true;
    try {
      const support = await VideoDecoder.isConfigSupported({
        codec,
        optimizeForLatency: true,
      });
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
      const nextDecoder = new VideoDecoder({
        output: (videoFrame) => {
          try {
            const w = videoFrame.displayWidth || videoFrame.codedWidth || this.snapshot.width;
            const h = videoFrame.displayHeight || videoFrame.codedHeight || this.snapshot.height;
            this.drawDrawableToCanvas(videoFrame, w, h);
            this.notePresentedFrame(w, h, KVM_VIDEO_CODEC.H264, false);
          } finally {
            videoFrame.close();
          }
        },
        error: () => {
          this.resetDecoder();
          this.triggerH264Fallback('decoder_failed');
        },
      });
      nextDecoder.configure({
        codec,
        optimizeForLatency: true,
      });
      this.decoder = nextDecoder;
      this.decoderCodec = codec;
      const queued = this.pendingDecodeQueue.splice(0);
      for (const item of queued) {
        this.decodeH264Chunk(item.bytes, item.keyframe, item.timestampMs);
      }
      return true;
    } catch {
      this.resetDecoder();
      this.triggerH264Fallback('decoder_failed');
      return false;
    } finally {
      this.decoderConfiguring = false;
    }
  }

  private decodeH264Chunk(bytes: Uint8Array, keyframe: boolean, timestampMs: number): void {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    try {
      const chunk = new EncodedVideoChunk({
        type: keyframe ? 'key' : 'delta',
        timestamp: Math.max(0, Math.round(timestampMs * 1_000)),
        data: bytes,
      });
      this.decoder.decode(chunk);
    } catch {
      this.awaitingKeyframe = true;
      this.resetDecoder();
      this.triggerH264Fallback('decoder_failed');
    }
  }

  private triggerH264Fallback(reason: 'webcodecs_unsupported' | 'decoder_failed'): void {
    if (this.snapshot.requestedCodec === KVM_VIDEO_CODEC.MJPEG) return;
    this.awaitingKeyframe = true;
    this.pendingDecodeQueue = [];
    this.updateSnapshot({
      requestedCodec: KVM_VIDEO_CODEC.MJPEG,
      codecFallbackReason: reason,
    });
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendStartFrame();
    }
  }

  private resetDecoder(): void {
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

  private notePresentedFrame(
    width: number,
    height: number,
    codec: KvmVideoCodec,
    heartbeat: boolean,
  ): void {
    const now = Date.now();
    if (!heartbeat) {
      this.frameTimestamps.push(now);
      const cutoff = now - 1_000;
      while (this.frameTimestamps.length > 0 && this.frameTimestamps[0]! < cutoff) {
        this.frameTimestamps.shift();
      }
    }
    this.updateSnapshot({
      ...(width > 0 ? { width } : {}),
      ...(height > 0 ? { height } : {}),
      activeCodec: codec,
      measuredFps: this.frameTimestamps.length,
      firstFramePresented: true,
    });
  }

  private rejectAllPendingRpcs(err: Error): void {
    for (const [id, rpc] of this.pendingRpcs) {
      this.pendingRpcs.delete(id);
      clearTimeout(rpc.timer);
      rpc.reject(err);
    }
  }

  private updateSnapshot(patch: Partial<KvmSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.deps.onSnapshot?.(this.snapshot);
  }
}
