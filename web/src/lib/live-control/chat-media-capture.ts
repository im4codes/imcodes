/**
 * Isolated video-only media capture controller for chat realtime calls.
 *
 * Isolation & leak-safety invariants:
 * - Always requests `{ video: ..., audio: false }` so camera/screen toggles
 *   never touch or interrupt `LiveAudioIo` microphone capture.
 * - Uses a monotonic operation sequence (`opSeq`) so any late-resolving
 *   `getUserMedia` / `getDisplayMedia` promise after stop, mode change, hangup,
 *   or account switch immediately calls `track.stop()` on all resolved tracks.
 * - Listens to `track.onended` (OS "Stop sharing" banner, camera unplug) and
 *   cleanly reverts to `'audio'` mode without tearing down the voice call.
 * - Pauses frame sampling while `document.hidden` is true, deduplicates
 *   static frames with a periodic keepalive, and clamps JPEG dimensions to
 *   keep token/bandwidth overhead bounded.
 */
import type { LiveChatMediaMode, LiveVisionFrame } from '@shared/live-control.js';

export type ChatCameraFacing = 'user' | 'environment';

export type ChatMediaNoticeCode =
  | 'camera_permission_denied'
  | 'camera_unavailable'
  | 'screen_share_denied'
  | 'screen_share_unsupported';

export interface ChatMediaSnapshot {
  mode: LiveChatMediaMode;
  facing: ChatCameraFacing;
  notice: ChatMediaNoticeCode | null;
  previewStream: MediaStream | null;
  previewSnapshotUrl: string | null;
  usingFallbackScreen: boolean;
}

export interface ChatMediaCaptureOptions {
  onFrame: (frame: LiveVisionFrame) => void;
  onStateChange: (snapshot: ChatMediaSnapshot) => void;
  /** Optional fallback screen frame provider (e.g. PC App local-node RCU screenshot). */
  captureFallbackScreen?: () => Promise<LiveVisionFrame | null>;
  frameIntervalMs?: number;
  keepaliveMs?: number;
  maxWidth?: number;
  jpegQuality?: number;
  /** Optional test overrides. */
  getMediaDevices?: () => MediaDevices | undefined;
  isCoarsePointer?: () => boolean;
}

const DEFAULT_FRAME_INTERVAL_MS = 1_000;
const DEFAULT_KEEPALIVE_MS = 5_000;
const DEFAULT_MAX_WIDTH = 864;
const DEFAULT_JPEG_QUALITY = 0.72;

function detectDefaultFacing(isCoarsePointer?: () => boolean): ChatCameraFacing {
  if (isCoarsePointer) return isCoarsePointer() ? 'environment' : 'user';
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(pointer: coarse)').matches ? 'environment' : 'user';
    } catch {
      return 'user';
    }
  }
  return 'user';
}

function defaultGetMediaDevices(): MediaDevices | undefined {
  if (typeof navigator === 'undefined') return undefined;
  return navigator.mediaDevices;
}

export function canShareLocalScreenInChat(opts?: {
  hasLocalNodeFallback?: boolean;
  getMediaDevices?: () => MediaDevices | undefined;
}): boolean {
  const devices = (opts?.getMediaDevices ?? defaultGetMediaDevices)();
  if (devices && typeof devices.getDisplayMedia === 'function') {
    return true;
  }
  return Boolean(opts?.hasLocalNodeFallback);
}

export function canUseCameraInChat(getMediaDevices?: () => MediaDevices | undefined): boolean {
  const devices = (getMediaDevices ?? defaultGetMediaDevices)();
  return Boolean(devices && typeof devices.getUserMedia === 'function');
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-ended tracks during teardown.
    }
  }
}

function classifyMediaError(kind: 'camera' | 'screen', err: unknown): ChatMediaNoticeCode {
  const name = err && typeof err === 'object' && 'name' in err
    ? String((err as { name?: unknown }).name ?? '')
    : '';
  if (kind === 'camera') {
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return 'camera_permission_denied';
    }
    return 'camera_unavailable';
  }
  if (name === 'NotSupportedError' || name === 'TypeError') {
    return 'screen_share_unsupported';
  }
  return 'screen_share_denied';
}

function fingerprintBase64(data: string): string {
  const len = data.length;
  if (len <= 64) return `${len}:${data}`;
  const step = Math.max(1, Math.floor(len / 32));
  let sample = `${len}:`;
  for (let i = 0; i < len; i += step) {
    sample += data.charAt(i);
  }
  return sample;
}

export class ChatMediaCaptureController {
  private readonly onFrame: (frame: LiveVisionFrame) => void;
  private readonly onStateChange: (snapshot: ChatMediaSnapshot) => void;
  private readonly captureFallbackScreen?: () => Promise<LiveVisionFrame | null>;
  private readonly frameIntervalMs: number;
  private readonly keepaliveMs: number;
  private readonly maxWidth: number;
  private readonly jpegQuality: number;
  private readonly getMediaDevices: () => MediaDevices | undefined;
  private readonly isCoarsePointer?: () => boolean;

  private mode: LiveChatMediaMode = 'audio';
  private facing: ChatCameraFacing;
  private notice: ChatMediaNoticeCode | null = null;
  private stream: MediaStream | null = null;
  private previewSnapshotUrl: string | null = null;
  private usingFallbackScreen = false;
  private videoEl: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private trackEndedCleanups: Array<() => void> = [];
  private opSeq = 0;
  private lastFingerprint = '';
  private lastSentAt = 0;
  private samplingFallback = false;

  constructor(options: ChatMediaCaptureOptions) {
    this.onFrame = options.onFrame;
    this.onStateChange = options.onStateChange;
    this.captureFallbackScreen = options.captureFallbackScreen;
    this.frameIntervalMs = options.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS;
    this.keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
    this.jpegQuality = options.jpegQuality ?? DEFAULT_JPEG_QUALITY;
    this.getMediaDevices = options.getMediaDevices ?? defaultGetMediaDevices;
    this.isCoarsePointer = options.isCoarsePointer;
    this.facing = detectDefaultFacing(options.isCoarsePointer);
  }

  getSnapshot(): ChatMediaSnapshot {
    return {
      mode: this.mode,
      facing: this.facing,
      notice: this.notice,
      previewStream: this.stream,
      previewSnapshotUrl: this.previewSnapshotUrl,
      usingFallbackScreen: this.usingFallbackScreen,
    };
  }

  private emit(): void {
    this.onStateChange(this.getSnapshot());
  }

  private stopSampler(): void {
    if (this.sampleTimer !== null) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
    this.lastFingerprint = '';
    this.lastSentAt = 0;
    this.samplingFallback = false;
  }

  private teardownStream(): void {
    this.stopSampler();
    for (const off of this.trackEndedCleanups) off();
    this.trackEndedCleanups = [];
    if (this.videoEl) {
      try {
        this.videoEl.pause();
        (this.videoEl as HTMLVideoElement & { srcObject?: MediaStream | null }).srcObject = null;
      } catch {
        // Ignore media element cleanup failures in headless/jsdom environments.
      }
      this.videoEl = null;
    }
    stopStreamTracks(this.stream);
    this.stream = null;
    this.previewSnapshotUrl = null;
    this.usingFallbackScreen = false;
  }

  private attachTrackEndedListeners(stream: MediaStream, seq: number): void {
    for (const track of stream.getVideoTracks()) {
      const handler = () => {
        if (seq !== this.opSeq) return;
        this.teardownStream();
        this.mode = 'audio';
        this.notice = null;
        this.emit();
      };
      if (typeof track.addEventListener === 'function') {
        track.addEventListener('ended', handler, { once: true });
        this.trackEndedCleanups.push(() => {
          track.removeEventListener('ended', handler);
        });
      }
    }
  }

  private startVideoSampler(stream: MediaStream, targetId: 'chat_camera' | 'chat_screen', seq: number): void {
    if (typeof document === 'undefined') return;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    (video as HTMLVideoElement & { srcObject?: MediaStream | null }).srcObject = stream;
    void Promise.resolve(video.play?.()).catch(() => undefined);
    this.videoEl = video;

    const tick = () => {
      if (seq !== this.opSeq) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return;
      const scale = vw > this.maxWidth ? this.maxWidth / vw : 1;
      const width = Math.max(1, Math.round(vw * scale));
      const height = Math.max(1, Math.round(vh * scale));
      if (!this.canvas) {
        this.canvas = document.createElement('canvas');
      }
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      const ctx = this.canvas.getContext?.('2d');
      if (!ctx) return;
      try {
        ctx.drawImage(video, 0, 0, width, height);
        const dataUrl = this.canvas.toDataURL('image/jpeg', this.jpegQuality);
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx < 0) return;
        const base64 = dataUrl.slice(commaIdx + 1);
        if (!base64) return;
        const now = Date.now();
        const fp = fingerprintBase64(base64);
        if (fp === this.lastFingerprint && now - this.lastSentAt < this.keepaliveMs) {
          return;
        }
        this.lastFingerprint = fp;
        this.lastSentAt = now;
        this.onFrame({
          targetId,
          width,
          height,
          mimeType: 'image/jpeg',
          dataBase64: base64,
          capturedAt: now,
          label: targetId === 'chat_camera' ? 'camera' : 'screen',
        });
      } catch {
        // Ignore transient canvas taint/decode failures; keep voice alive.
      }
    };

    tick();
    this.sampleTimer = setInterval(tick, this.frameIntervalMs);
  }

  private startFallbackScreenSampler(seq: number): void {
    const capture = this.captureFallbackScreen;
    if (!capture) return;
    const tick = () => {
      if (seq !== this.opSeq || this.samplingFallback) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      this.samplingFallback = true;
      void capture()
        .then((frame) => {
          if (seq !== this.opSeq || !frame || !frame.dataBase64) return;
          const now = Date.now();
          const fp = fingerprintBase64(frame.dataBase64);
          this.previewSnapshotUrl = `data:${frame.mimeType || 'image/jpeg'};base64,${frame.dataBase64}`;
          this.emit();
          if (fp === this.lastFingerprint && now - this.lastSentAt < this.keepaliveMs) {
            return;
          }
          this.lastFingerprint = fp;
          this.lastSentAt = now;
          this.onFrame({
            ...frame,
            targetId: 'chat_screen',
            capturedAt: now,
            label: 'screen',
          });
        })
        .catch(() => undefined)
        .finally(() => {
          if (seq === this.opSeq) this.samplingFallback = false;
        });
    };
    tick();
    this.sampleTimer = setInterval(tick, this.frameIntervalMs);
  }

  stop(clearNotice = true): void {
    this.opSeq += 1;
    this.teardownStream();
    this.mode = 'audio';
    if (clearNotice) this.notice = null;
    this.emit();
  }

  resetForAccountSwitch(): void {
    this.facing = detectDefaultFacing(this.isCoarsePointer);
    this.stop(true);
  }

  async startCamera(facingOverride?: ChatCameraFacing): Promise<{ ok: boolean; notice: ChatMediaNoticeCode | null }> {
    const devices = this.getMediaDevices();
    const targetFacing = facingOverride ?? this.facing;
    this.opSeq += 1;
    const seq = this.opSeq;
    // Stop any previous video track BEFORE opening a new camera (mobile hardware often allows only 1 active camera).
    this.teardownStream();

    if (!devices || typeof devices.getUserMedia !== 'function') {
      this.mode = 'audio';
      this.notice = 'camera_unavailable';
      this.emit();
      return { ok: false, notice: this.notice };
    }

    let nextStream: MediaStream;
    try {
      nextStream = await devices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: targetFacing },
          width: { ideal: 960 },
          height: { ideal: 720 },
        },
      });
    } catch (err) {
      if (seq !== this.opSeq) return { ok: false, notice: null };
      this.mode = 'audio';
      this.notice = classifyMediaError('camera', err);
      this.emit();
      return { ok: false, notice: this.notice };
    }

    if (seq !== this.opSeq) {
      stopStreamTracks(nextStream);
      return { ok: false, notice: null };
    }

    this.facing = targetFacing;
    this.stream = nextStream;
    this.mode = 'camera';
    this.notice = null;
    this.usingFallbackScreen = false;
    this.attachTrackEndedListeners(nextStream, seq);
    this.startVideoSampler(nextStream, 'chat_camera', seq);
    this.emit();
    return { ok: true, notice: null };
  }

  async flipCamera(): Promise<{ ok: boolean; notice: ChatMediaNoticeCode | null }> {
    const nextFacing: ChatCameraFacing = this.facing === 'environment' ? 'user' : 'environment';
    this.facing = nextFacing;
    if (this.mode !== 'camera') {
      this.emit();
      return { ok: true, notice: null };
    }
    return this.startCamera(nextFacing);
  }

  async startScreenShare(): Promise<{ ok: boolean; notice: ChatMediaNoticeCode | null }> {
    const devices = this.getMediaDevices();
    this.opSeq += 1;
    const seq = this.opSeq;
    this.teardownStream();

    if (devices && typeof devices.getDisplayMedia === 'function') {
      let nextStream: MediaStream;
      try {
        nextStream = await devices.getDisplayMedia({
          audio: false,
          video: {
            width: { ideal: 960 },
            height: { ideal: 720 },
            frameRate: { ideal: 5, max: 15 },
          },
        });
      } catch (err) {
        if (seq !== this.opSeq) return { ok: false, notice: null };
        this.mode = 'audio';
        this.notice = classifyMediaError('screen', err);
        this.emit();
        return { ok: false, notice: this.notice };
      }

      if (seq !== this.opSeq) {
        stopStreamTracks(nextStream);
        return { ok: false, notice: null };
      }

      this.stream = nextStream;
      this.mode = 'screen';
      this.notice = null;
      this.usingFallbackScreen = false;
      this.attachTrackEndedListeners(nextStream, seq);
      this.startVideoSampler(nextStream, 'chat_screen', seq);
      this.emit();
      return { ok: true, notice: null };
    }

    if (this.captureFallbackScreen) {
      this.mode = 'screen';
      this.notice = null;
      this.usingFallbackScreen = true;
      this.startFallbackScreenSampler(seq);
      this.emit();
      return { ok: true, notice: null };
    }

    this.mode = 'audio';
    this.notice = 'screen_share_unsupported';
    this.emit();
    return { ok: false, notice: this.notice };
  }

  async setMode(nextMode: LiveChatMediaMode): Promise<{ ok: boolean; notice: ChatMediaNoticeCode | null }> {
    if (nextMode === 'audio') {
      this.stop(true);
      return { ok: true, notice: null };
    }
    if (nextMode === 'camera') {
      return this.startCamera();
    }
    return this.startScreenShare();
  }
}
