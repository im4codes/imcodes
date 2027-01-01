/**
 * Pluggable vision router implementing `LiveVisionSource` across all four
 * Live Control modes: `local`, `single`, `wall_grid`, and `carousel`.
 *
 * Key invariants:
 * - Physical screen resolution comes from `connection.current()` display
 *   topology (`selectedDisplayId` + `displays`), explicit RCU screenshot
 *   metadata, or explicit target registration metadata — NEVER from decoded
 *   `<video>` dimensions (which may be adaptively downscaled).
 * - Separate `captureEpoch` (view/target/local-rebind invalidation) and
 *   `runEpoch` (loop ownership) ensure `stop()` immediately unlocks new runs
 *   and stale async callbacks can never spawn a second loop or mutate state.
 * - Subscribes to `onLocalTargetChange` so local A -> B rebinds immediately
 *   abort old screenshots and discard late frames.
 * - Preserves an active user-initiated pre-connect local share stream when
 *   `stop({ releaseLocalStream: false })` is used during initial connect.
 */
import type {
  LiveControlTargetDescriptor,
  LiveControlViewMode,
  LiveVisionFrame,
  LiveVisionSource,
} from '@shared/live-control.js';
import { invokeLiveControlComputerUse } from '../../api/live-control.js';
import {
  liveControlFleetRegistry,
  type RegisteredLiveTarget,
} from './fleet-registry.js';
import { isPcAppDesktop } from '../../native-platform.js';
import { canUseLocalLiveControl } from './capabilities.js';

export interface VisionScreenshotResult {
  frame: LiveVisionFrame;
  physicalWidth?: number;
  physicalHeight?: number;
}

export interface VisionRouterOptions {
  defaultFps?: number;
  singleMaxWidth?: number;
  wallWidth?: number;
  wallHeight?: number;
  quality?: number;
  /** Minimum interval before re-emitting an identical stationary frame (keeps provider frame TTL alive). */
  dedupKeepaliveMs?: number;
  captureScreenshot?: (
    targetServerId: string,
    opts?: { signal?: AbortSignal; accountUserId?: string | null },
  ) => Promise<LiveVisionFrame | VisionScreenshotResult | null>;
}

export type SwitchViewResult =
  | { ok: true; mode: LiveControlViewMode; focusedTargetId: string | null }
  | { ok: false; error: 'target_not_found' | 'local_mode_unavailable' };

const DEFAULT_SINGLE_MAX_WIDTH = 960;
const DEFAULT_WALL_WIDTH = 1_024;
const DEFAULT_WALL_HEIGHT = 768;
const DEFAULT_QUALITY = 0.72;
const DEFAULT_DEDUP_KEEPALIVE_MS = 2_500;

function computeFrameFingerprint(frame: LiveVisionFrame): string {
  const b64 = frame.dataBase64;
  const len = b64.length;
  if (len === 0) return '';
  const mid = len >> 1;
  const head = b64.slice(0, 64);
  const center = b64.slice(Math.max(0, mid - 32), Math.min(len, mid + 32));
  const tail = b64.slice(Math.max(0, len - 64));
  return `${frame.targetId}|${frame.width}x${frame.height}|${len}|${head}|${center}|${tail}`;
}

function parseSizeFromTextMetadata(content: ReadonlyArray<{ type: string; text?: string }>): { width: number; height: number } | null {
  for (const item of content) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text) as Record<string, unknown>;
      const w = Number(parsed.physicalWidth ?? parsed.screenWidth ?? parsed.width);
      const h = Number(parsed.physicalHeight ?? parsed.screenHeight ?? parsed.height);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        return { width: Math.round(w), height: Math.round(h) };
      }
    } catch {
      // Non-JSON text item; ignore.
    }
  }
  return null;
}

function decodeBase64HeaderBytes(base64: string, maxBytes = 64_536): Uint8Array | null {
  try {
    const neededChars = Math.min(base64.length, Math.ceil(maxBytes / 3) * 4);
    const slice = base64.slice(0, neededChars);
    const binary = atob(slice);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function parseImageDimensionsFromBase64(
  base64: string,
  mimeType: string,
): { width: number; height: number } | null {
  const bytes = decodeBase64HeaderBytes(base64);
  if (!bytes || bytes.length < 24) return null;
  if (
    mimeType.includes('png')
    || (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = view.getUint32(16, false);
    const h = view.getUint32(20, false);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = bytes[i + 1]!;
      if (marker === 0xd8 || marker === 0xd9) {
        i += 2;
        continue;
      }
      const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
      if (len < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      ) {
        const h = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        const w = (bytes[i + 7]! << 8) | bytes[i + 8]!;
        if (w > 0 && h > 0) return { width: w, height: h };
        break;
      }
      i += 2 + len;
    }
  }
  return null;
}

async function defaultRcuScreenshot(
  targetServerId: string,
  opts?: { signal?: AbortSignal; accountUserId?: string | null },
): Promise<VisionScreenshotResult | null> {
  try {
    const env = await invokeLiveControlComputerUse(
      targetServerId,
      { tool: 'screenshot', arguments: { format: 'jpeg', quality: 72, maxWidth: 960 } },
      { signal: opts?.signal, accountUserId: opts?.accountUserId },
    );
    if (env.outcome !== 'completed' || !env.result?.ok) return null;
    const imageItem = env.result.content.find(
      (item) => item.type === 'image' && typeof item.data === 'string' && item.data.length > 0,
    );
    if (!imageItem?.data) return null;
    const mimeType = imageItem.mimeType || 'image/jpeg';
    const metaSize = parseSizeFromTextMetadata(env.result.content);
    const decodedSize = parseImageDimensionsFromBase64(imageItem.data, mimeType);
    return {
      frame: {
        targetId: targetServerId,
        width: decodedSize?.width ?? metaSize?.width ?? 0,
        height: decodedSize?.height ?? metaSize?.height ?? 0,
        mimeType,
        dataBase64: imageItem.data,
        capturedAt: Date.now(),
      },
      ...(metaSize ? { physicalWidth: metaSize.width, physicalHeight: metaSize.height } : {}),
    };
  } catch {
    return null;
  }
}

function stripDataUrlPrefix(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

function isVideoReady(video: HTMLVideoElement | null | undefined): video is HTMLVideoElement {
  return Boolean(video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0);
}

function isScreenshotResult(
  res: LiveVisionFrame | VisionScreenshotResult,
): res is VisionScreenshotResult {
  return 'frame' in res && typeof res.frame === 'object' && res.frame !== null;
}

function targetIdentity(target: RegisteredLiveTarget | null | undefined): string {
  if (!target) return '';
  return `${target.hostKey}\0${target.serverId}\0${target.accountUserId ?? ''}`;
}

export class VisionSourceRouter implements LiveVisionSource {
  readonly id = 'live-control-vision-router';

  private readonly singleMaxWidth: number;
  private readonly wallWidth: number;
  private readonly wallHeight: number;
  private readonly quality: number;
  private readonly dedupKeepaliveMs: number;
  private readonly captureScreenshotFn: NonNullable<VisionRouterOptions['captureScreenshot']>;
  private readonly frameListeners = new Set<(frame: LiveVisionFrame) => void>();
  private readonly sourceChangeListeners = new Set<() => void>();

  private canvas: HTMLCanvasElement | null = null;
  private localStream: MediaStream | null = null;
  private localVideo: HTMLVideoElement | null = null;
  private localSharePromise: Promise<HTMLVideoElement | null> | null = null;
  private localCaptureDenied = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private carouselTimer: ReturnType<typeof setInterval> | null = null;
  private carouselIndex = 0;
  private running = false;
  private runEpoch = 0;
  private activeInFlightRunEpoch: number | null = null;
  private captureEpoch = 0;
  private activeScreenshotAbort: AbortController | null = null;
  private visibilityListener: (() => void) | null = null;
  private lastFocusedHighlight: string | null = null;
  private lastEmittedFingerprint: string | null = null;
  private lastEmittedAt = 0;
  private physicalSizeByTarget = new Map<string, { displayKey: string; width: number; height: number }>();
  private localTargetUnsub: (() => void) | null = null;

  constructor(options: VisionRouterOptions = {}) {
    this.singleMaxWidth = options.singleMaxWidth ?? DEFAULT_SINGLE_MAX_WIDTH;
    this.wallWidth = options.wallWidth ?? DEFAULT_WALL_WIDTH;
    this.wallHeight = options.wallHeight ?? DEFAULT_WALL_HEIGHT;
    this.quality = options.quality ?? DEFAULT_QUALITY;
    this.dedupKeepaliveMs = Math.max(0, options.dedupKeepaliveMs ?? DEFAULT_DEDUP_KEEPALIVE_MS);
    this.captureScreenshotFn = options.captureScreenshot ?? defaultRcuScreenshot;
    if (options.defaultFps && options.defaultFps > 0) {
      liveControlFleetRegistry.patchState({ fps: options.defaultFps });
    }
    this.localTargetUnsub = liveControlFleetRegistry.onLocalTargetChange(() => {
      if (liveControlFleetRegistry.getState().viewMode === 'local') {
        this.bumpCaptureEpoch();
      }
    });
  }

  dispose(): void {
    this.stop({ releaseLocalStream: true });
    if (this.localTargetUnsub) {
      this.localTargetUnsub();
      this.localTargetUnsub = null;
    }
  }

  listTargets(): LiveControlTargetDescriptor[] {
    return liveControlFleetRegistry.listTargets();
  }

  hasActiveLocalStream(): boolean {
    return Boolean(this.localStream && this.localStream.active !== false);
  }

  private setPhysicalSize(hostKey: string, displayKey: string, width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    this.physicalSizeByTarget.set(hostKey, {
      displayKey,
      width: Math.round(width),
      height: Math.round(height),
    });
  }

  /**
   * Returns actual physical display resolution for coordinate mapping.
   * Priority:
   * 1. Connection display topology (`selectedDisplayId` + `displays`).
   * 2. Explicit RCU screenshot metadata cached by target + display key.
   * 3. Explicit registered target dimensions (never decoded `<video>` size!).
   */
  getPhysicalDimensions(targetId: string): { width: number; height: number } | null {
    const reg = liveControlFleetRegistry.getRegisteredTarget(targetId);
    const key = reg?.hostKey ?? targetId;
    const snap = reg?.getConnection?.()?.current();
    if (snap && Array.isArray(snap.displays) && snap.displays.length > 0) {
      const display = (snap.selectedDisplayId
        ? snap.displays.find((d) => d.id === snap.selectedDisplayId && d.available !== false)
        : undefined)
        ?? snap.displays.find((d) => d.primary && d.available !== false)
        ?? snap.displays.find((d) => d.available !== false);
      if (display && display.width > 0 && display.height > 0) {
        const displayKey = `${display.id}\0${snap.layoutRevision ?? 0}`;
        this.setPhysicalSize(key, displayKey, display.width, display.height);
        return { width: display.width, height: display.height };
      }
      // Display topology changed or unavailable; drop any stale entry for this host.
      this.physicalSizeByTarget.delete(key);
    }
    const cached = this.physicalSizeByTarget.get(key);
    if (cached && cached.width > 0 && cached.height > 0) {
      return { width: cached.width, height: cached.height };
    }
    if (reg?.width && reg.height && reg.width > 0 && reg.height > 0) {
      return { width: reg.width, height: reg.height };
    }
    return null;
  }

  subscribeFrames(listener: (frame: LiveVisionFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onSourceChange(listener: () => void): () => void {
    this.sourceChangeListeners.add(listener);
    return () => {
      this.sourceChangeListeners.delete(listener);
    };
  }

  private emitSourceChange(): void {
    for (const listener of this.sourceChangeListeners) {
      listener();
    }
  }

  invalidateVisionFrame(): void {
    this.lastEmittedFingerprint = null;
    this.lastEmittedAt = 0;
    this.bumpCaptureEpoch();
  }

  private emitFrame(frame: LiveVisionFrame): void {
    const fp = computeFrameFingerprint(frame);
    const now = Date.now();
    if (
      fp
      && this.dedupKeepaliveMs > 0
      && fp === this.lastEmittedFingerprint
      && (now - this.lastEmittedAt) < this.dedupKeepaliveMs
    ) {
      return;
    }
    this.lastEmittedFingerprint = fp || null;
    this.lastEmittedAt = now;
    for (const listener of this.frameListeners) {
      listener(frame);
    }
  }

  private abortPendingScreenshot(): void {
    if (this.activeScreenshotAbort) {
      this.activeScreenshotAbort.abort('vision_epoch_changed');
      this.activeScreenshotAbort = null;
    }
  }

  private bumpCaptureEpoch(): number {
    this.captureEpoch += 1;
    this.lastEmittedFingerprint = null;
    this.lastEmittedAt = 0;
    this.abortPendingScreenshot();
    this.emitSourceChange();
    return this.captureEpoch;
  }

  private ensureCanvas(width: number, height: number): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
    }
    const safeW = Math.max(1, Math.round(width));
    const safeH = Math.max(1, Math.round(height));
    if (this.canvas.width !== safeW) this.canvas.width = safeW;
    if (this.canvas.height !== safeH) this.canvas.height = safeH;
    return this.canvas;
  }

  private releaseLocalStream(): void {
    this.localSharePromise = null;
    const stream = this.localStream;
    this.localStream = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
    }
    const video = this.localVideo;
    this.localVideo = null;
    if (video) {
      try {
        video.pause?.();
        video.srcObject = null;
      } catch {
        // Ignore element teardown errors.
      }
    }
    liveControlFleetRegistry.patchState({ localScreenActive: false });
  }

  private async ensureLocalDisplayStream(fromUserGesture = false): Promise<HTMLVideoElement | null> {
    if (!canUseLocalLiveControl()) return null;
    if (this.localVideo && this.localStream && this.localStream.active !== false) {
      return this.localVideo;
    }
    if (this.localSharePromise) return this.localSharePromise;
    if (this.localCaptureDenied && !fromUserGesture) return null;

    const suppressFallbackNoise = () => (
      isPcAppDesktop() && Boolean(liveControlFleetRegistry.getLocalTarget()?.online)
    );
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices?.getDisplayMedia) {
      this.localCaptureDenied = true;
      if (!suppressFallbackNoise()) {
        liveControlFleetRegistry.patchState({
          localScreenActive: false,
          localScreenDenied: true,
          lastFallbackReason: 'display_media_unsupported',
        });
      }
      return null;
    }

    const epochAtStart = this.captureEpoch;
    const accountEpochAtStart = liveControlFleetRegistry.getAccountEpoch();
    let promise: Promise<HTMLVideoElement | null> | null = null;
    promise = (async (): Promise<HTMLVideoElement | null> => {
      try {
        const stream = await mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 2, max: 5 } },
          audio: false,
        });
        const stillValid = () => (
          epochAtStart === this.captureEpoch
          && accountEpochAtStart === liveControlFleetRegistry.getAccountEpoch()
          && liveControlFleetRegistry.getState().viewMode === 'local'
        );
        if (!stillValid()) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore.
            }
          }
          return null;
        }
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          videoTrack.addEventListener('ended', () => {
            if (this.localStream === stream) {
              this.releaseLocalStream();
              this.bumpCaptureEpoch();
              liveControlFleetRegistry.patchState({ lastFallbackReason: 'display_share_ended' });
            }
          });
        }
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        this.localStream = stream;
        this.localVideo = video;
        this.localCaptureDenied = false;
        try {
          await video.play()?.catch?.(() => {});
        } catch {
          // Non-autoplay environments may throw synchronously.
        }
        // Re-check ownership after async play() — stop() may have run in the meantime!
        if (!stillValid() || this.localStream !== stream) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore.
            }
          }
          if (this.localStream === stream) this.releaseLocalStream();
          return null;
        }
        liveControlFleetRegistry.patchState({
          localScreenActive: true,
          localScreenDenied: false,
          lastFallbackReason: null,
        });
        return video;
      } catch (err) {
        if (
          epochAtStart !== this.captureEpoch
          || accountEpochAtStart !== liveControlFleetRegistry.getAccountEpoch()
        ) {
          return null;
        }
        this.localCaptureDenied = true;
        if (!suppressFallbackNoise()) {
          const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
          const reason = name === 'InvalidStateError' ? 'display_media_needs_gesture' : 'display_media_denied';
          liveControlFleetRegistry.patchState({
            localScreenActive: false,
            localScreenDenied: true,
            lastFallbackReason: reason,
          });
        } else {
          liveControlFleetRegistry.patchState({
            localScreenActive: false,
            localScreenDenied: false,
          });
        }
        return null;
      } finally {
        if (this.localSharePromise === promise) {
          this.localSharePromise = null;
        }
      }
    })();

    this.localSharePromise = promise;
    return promise;
  }

  /** Direct user-gesture entry for starting or retrying local screen share. */
  async requestLocalScreenShare(): Promise<boolean> {
    if (!canUseLocalLiveControl()) return false;
    this.localCaptureDenied = false;
    liveControlFleetRegistry.patchState({ localScreenDenied: false, lastFallbackReason: null });
    const video = await this.ensureLocalDisplayStream(true);
    return video !== null;
  }

  private updateViewingHighlight(hostKey: string | null): void {
    if (this.lastFocusedHighlight && this.lastFocusedHighlight !== hostKey) {
      liveControlFleetRegistry.setTargetHighlight(this.lastFocusedHighlight, 'idle');
    }
    this.lastFocusedHighlight = hostKey;
    if (hostKey) {
      liveControlFleetRegistry.setTargetHighlight(hostKey, 'viewing');
    }
  }

  private stopCarouselTimer(): void {
    if (this.carouselTimer !== null) {
      clearInterval(this.carouselTimer);
      this.carouselTimer = null;
    }
  }

  private startCarouselTimer(expectedRunEpoch: number): void {
    this.stopCarouselTimer();
    const intervalMs = liveControlFleetRegistry.getState().carouselIntervalMs;
    const tick = () => {
      if (!this.running || expectedRunEpoch !== this.runEpoch) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const candidates = liveControlFleetRegistry
        .getAllRegisteredTargets()
        .filter((t) => t.online && t.canView);
      if (candidates.length === 0) return;
      this.carouselIndex = this.carouselIndex % candidates.length;
      const chosen = candidates[this.carouselIndex]!;
      this.carouselIndex = (this.carouselIndex + 1) % candidates.length;
      this.bumpCaptureEpoch();
      liveControlFleetRegistry.patchState({ focusedTargetId: chosen.hostKey });
      this.updateViewingHighlight(chosen.hostKey);
    };
    tick();
    this.carouselTimer = setInterval(tick, intervalMs);
  }

  setViewMode(mode: LiveControlViewMode, targetRef?: string): SwitchViewResult {
    const canLocal = canUseLocalLiveControl();
    if (mode === 'local' && !canLocal) {
      return { ok: false, error: 'local_mode_unavailable' };
    }
    let resolvedTarget: RegisteredLiveTarget | undefined;
    if (typeof targetRef === 'string' && targetRef.trim().length > 0) {
      resolvedTarget = liveControlFleetRegistry.getRegisteredTarget(targetRef);
      if (!resolvedTarget) {
        return { ok: false, error: 'target_not_found' };
      }
      if (resolvedTarget.kind === 'local' && !canLocal) {
        return { ok: false, error: 'local_mode_unavailable' };
      }
    }

    this.bumpCaptureEpoch();

    if (mode !== 'local') {
      this.releaseLocalStream();
      this.localCaptureDenied = false;
      liveControlFleetRegistry.patchState({ localScreenDenied: false });
    }
    if (mode === 'local') {
      const local = resolvedTarget?.kind === 'local' ? resolvedTarget : liveControlFleetRegistry.getLocalTarget();
      this.stopCarouselTimer();
      liveControlFleetRegistry.patchState({
        viewMode: 'local',
        focusedTargetId: local?.hostKey ?? null,
      });
      this.updateViewingHighlight(local?.hostKey ?? null);
      return { ok: true, mode: 'local', focusedTargetId: local?.hostKey ?? null };
    }
    if (mode === 'wall_grid') {
      this.stopCarouselTimer();
      this.updateViewingHighlight(null);
      liveControlFleetRegistry.patchState({
        viewMode: 'wall_grid',
        focusedTargetId: resolvedTarget?.hostKey ?? liveControlFleetRegistry.getState().focusedTargetId,
      });
      return { ok: true, mode: 'wall_grid', focusedTargetId: resolvedTarget?.hostKey ?? null };
    }
    if (mode === 'carousel') {
      liveControlFleetRegistry.patchState({ viewMode: 'carousel' });
      if (this.running) this.startCarouselTimer(this.runEpoch);
      return { ok: true, mode: 'carousel', focusedTargetId: liveControlFleetRegistry.getState().focusedTargetId };
    }
    // Single mode
    this.stopCarouselTimer();
    const fallbackTarget = resolvedTarget
      ?? (liveControlFleetRegistry.getState().focusedTargetId
        ? liveControlFleetRegistry.getRegisteredTarget(liveControlFleetRegistry.getState().focusedTargetId!)
        : undefined)
      ?? liveControlFleetRegistry.getWallTargets().find((t) => t.online)
      ?? liveControlFleetRegistry.getAllRegisteredTargets().find((t) => t.online)
      ?? (canLocal ? liveControlFleetRegistry.getLocalTarget() : null)
      ?? undefined;
    const focusedId = fallbackTarget?.hostKey ?? null;
    liveControlFleetRegistry.patchState({ viewMode: 'single', focusedTargetId: focusedId });
    this.updateViewingHighlight(focusedId);
    return { ok: true, mode: 'single', focusedTargetId: focusedId };
  }

  private drawVideoToCanvas(
    video: HTMLVideoElement,
    maxWidth: number,
    quality: number,
    targetId: string,
    label?: string,
  ): LiveVisionFrame | null {
    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    if (srcW <= 0 || srcH <= 0) return null;
    // Do NOT overwrite physicalSizeByTarget with decoded video dimensions!
    const scale = srcW > maxWidth ? maxWidth / srcW : 1;
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const canvas = this.ensureCanvas(outW, outH);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    try {
      ctx.drawImage(video, 0, 0, outW, outH);
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      return {
        targetId,
        width: outW,
        height: outH,
        mimeType: 'image/jpeg',
        dataBase64: stripDataUrlPrefix(dataUrl),
        capturedAt: Date.now(),
        ...(label ? { label } : {}),
      };
    } catch {
      return null;
    }
  }

  private captureWallGridFrame(quality: number): LiveVisionFrame | null {
    const tiles = liveControlFleetRegistry.getWallTargets();
    const canvas = this.ensureCanvas(this.wallWidth, this.wallHeight);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, this.wallWidth, this.wallHeight);

    const count = Math.max(1, tiles.length);
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const cellW = Math.floor(this.wallWidth / cols);
    const cellH = Math.floor(this.wallHeight / rows);

    if (tiles.length === 0) {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = 'bold 20px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No desktop wall hosts online', this.wallWidth / 2, this.wallHeight / 2);
    } else {
      tiles.forEach((tile, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = col * cellW;
        const y = row * cellH;
        const video = tile.getVideoElement?.();

        ctx.save();
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(x + 2, y + 2, Math.max(1, cellW - 4), Math.max(1, cellH - 4));

        if (isVideoReady(video)) {
          try {
            ctx.drawImage(video, x + 2, y + 2, Math.max(1, cellW - 4), Math.max(1, cellH - 4));
          } catch {
            ctx.fillStyle = '#334155';
            ctx.fillRect(x + 2, y + 2, Math.max(1, cellW - 4), Math.max(1, cellH - 4));
          }
        } else {
          ctx.fillStyle = '#94a3b8';
          ctx.font = '14px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(tile.online ? 'Waiting for video...' : 'Offline', x + cellW / 2, y + cellH / 2);
        }

        const slot = tile.slot ?? idx + 1;
        const badgeText = `#${slot} ${tile.displayName}`;
        ctx.font = 'bold 14px sans-serif';
        const metrics = ctx.measureText(badgeText);
        const badgeW = Math.min(cellW - 12, Math.max(60, metrics.width + 16));
        const badgeH = 24;
        ctx.fillStyle = tile.online ? 'rgba(15, 23, 42, 0.86)' : 'rgba(127, 29, 29, 0.86)';
        ctx.fillRect(x + 6, y + 6, badgeW, badgeH);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 6, y + 6, badgeW, badgeH);
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, x + 13, y + 18, badgeW - 12);

        const hl = liveControlFleetRegistry.getTargetHighlightState(tile.hostKey).highlight;
        if (hl !== 'idle') {
          ctx.strokeStyle = hl === 'acting' ? '#f97316' : '#38bdf8';
          ctx.lineWidth = 4;
          ctx.strokeRect(x + 4, y + 4, Math.max(1, cellW - 8), Math.max(1, cellH - 8));
        }
        ctx.restore();
      });
    }

    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    return {
      targetId: 'wall_grid',
      width: this.wallWidth,
      height: this.wallHeight,
      mimeType: 'image/jpeg',
      dataBase64: stripDataUrlPrefix(dataUrl),
      capturedAt: Date.now(),
      label: `wall_grid (${tiles.length})`,
    };
  }

  private async captureRcuScreenshot(
    target: RegisteredLiveTarget,
    epoch: number,
    accountEpoch: number,
    isLocalMode: boolean,
  ): Promise<LiveVisionFrame | null> {
    this.abortPendingScreenshot();
    const controller = new AbortController();
    this.activeScreenshotAbort = controller;
    const expectedId = targetIdentity(target);
    try {
      const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
      const res = await this.captureScreenshotFn(rcuTargetId, {
        signal: controller.signal,
        accountUserId: target.accountUserId,
      });
      if (
        epoch !== this.captureEpoch
        || accountEpoch !== liveControlFleetRegistry.getAccountEpoch()
        || controller.signal.aborted
        || !res
      ) {
        return null;
      }
      if (isLocalMode && targetIdentity(liveControlFleetRegistry.getLocalTarget()) !== expectedId) {
        return null;
      }
      if (isScreenshotResult(res)) {
        if (res.physicalWidth && res.physicalHeight) {
          this.setPhysicalSize(target.hostKey, 'rcu-screenshot', res.physicalWidth, res.physicalHeight);
        }
        return res.frame;
      }
      return res;
    } finally {
      if (this.activeScreenshotAbort === controller) {
        this.activeScreenshotAbort = null;
      }
    }
  }

  async captureFrame(
    targetId?: string,
    opts?: { maxWidth?: number; quality?: number },
  ): Promise<LiveVisionFrame | null> {
    const epoch = this.captureEpoch;
    const accountEpoch = liveControlFleetRegistry.getAccountEpoch();
    const state = liveControlFleetRegistry.getState();
    const maxWidth = opts?.maxWidth ?? this.singleMaxWidth;
    const quality = opts?.quality ?? this.quality;

    if ((!targetId && state.viewMode === 'wall_grid') || targetId === 'wall_grid') {
      return this.captureWallGridFrame(quality);
    }

    const effectiveMode = targetId ? 'single' : state.viewMode;
    if (effectiveMode === 'local') {
      if (!canUseLocalLiveControl()) return null;
      const localTarget = liveControlFleetRegistry.getLocalTarget();
      const expectedLocalId = targetIdentity(localTarget);
      const video = await this.ensureLocalDisplayStream(false);
      if (
        epoch !== this.captureEpoch
        || accountEpoch !== liveControlFleetRegistry.getAccountEpoch()
        || targetIdentity(liveControlFleetRegistry.getLocalTarget()) !== expectedLocalId
      ) {
        return null;
      }
      if (video && isVideoReady(video)) {
        const frame = this.drawVideoToCanvas(
          video,
          maxWidth,
          quality,
          localTarget?.hostKey ?? 'local',
          localTarget?.displayName ?? '#0',
        );
        if (frame) return frame;
      }
      if (localTarget?.online) {
        return this.captureRcuScreenshot(localTarget, epoch, accountEpoch, true);
      }
      return null;
    }

    const resolved = targetId
      ? liveControlFleetRegistry.getRegisteredTarget(targetId)
      : (state.focusedTargetId ? liveControlFleetRegistry.getRegisteredTarget(state.focusedTargetId) : undefined)
        ?? liveControlFleetRegistry.getAllRegisteredTargets().find((t) => t.online && t.canView);
    if (!resolved) return null;

    if (resolved.kind === 'local') {
      if (!canUseLocalLiveControl()) return null;
      const expectedLocalId = targetIdentity(resolved);
      const video = await this.ensureLocalDisplayStream(false);
      if (
        epoch !== this.captureEpoch
        || accountEpoch !== liveControlFleetRegistry.getAccountEpoch()
        || targetIdentity(liveControlFleetRegistry.getLocalTarget()) !== expectedLocalId
      ) {
        return null;
      }
      if (video && isVideoReady(video)) {
        const frame = this.drawVideoToCanvas(video, maxWidth, quality, resolved.hostKey, resolved.displayName);
        if (frame) return frame;
      }
      return resolved.online ? this.captureRcuScreenshot(resolved, epoch, accountEpoch, true) : null;
    }

    const video = resolved.getVideoElement?.();
    if (isVideoReady(video)) {
      const frame = this.drawVideoToCanvas(video, maxWidth, quality, resolved.hostKey, resolved.displayName);
      if (frame) return frame;
    }
    if (resolved.online) {
      return this.captureRcuScreenshot(resolved, epoch, accountEpoch, false);
    }
    return null;
  }

  private scheduleNextLoop(expectedRunEpoch: number): void {
    if (!this.running || expectedRunEpoch !== this.runEpoch) return;
    const fps = Math.max(0.2, Math.min(5, liveControlFleetRegistry.getState().fps || 1));
    const hidden = typeof document !== 'undefined' && document.hidden;
    const delayMs = hidden ? Math.max(5_000, Math.round(1_000 / fps) * 5) : Math.round(1_000 / fps);
    this.loopTimer = setTimeout(() => {
      void this.tickOnce(expectedRunEpoch);
    }, delayMs);
  }

  private async tickOnce(expectedRunEpoch: number): Promise<void> {
    if (!this.running || expectedRunEpoch !== this.runEpoch) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    const tickCaptureEpoch = this.captureEpoch;
    if (!hidden && this.activeInFlightRunEpoch !== expectedRunEpoch) {
      this.activeInFlightRunEpoch = expectedRunEpoch;
      try {
        const frame = await this.captureFrame();
        if (
          frame
          && this.running
          && expectedRunEpoch === this.runEpoch
          && tickCaptureEpoch === this.captureEpoch
        ) {
          this.emitFrame(frame);
        }
      } finally {
        if (this.activeInFlightRunEpoch === expectedRunEpoch) {
          this.activeInFlightRunEpoch = null;
        }
      }
    }
    if (this.running && expectedRunEpoch === this.runEpoch) {
      this.scheduleNextLoop(expectedRunEpoch);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.runEpoch += 1;
    this.activeInFlightRunEpoch = null;
    const myRunEpoch = this.runEpoch;
    this.localCaptureDenied = false;
    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (!document.hidden && this.running && myRunEpoch === this.runEpoch && this.loopTimer !== null) {
          clearTimeout(this.loopTimer);
          this.loopTimer = null;
          void this.tickOnce(myRunEpoch);
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
    if (liveControlFleetRegistry.getState().viewMode === 'carousel') {
      this.startCarouselTimer(myRunEpoch);
    }
    this.scheduleNextLoop(myRunEpoch);
  }

  stop(options?: { releaseLocalStream?: boolean }): void {
    const releaseLocal = options?.releaseLocalStream !== false;
    this.running = false;
    this.runEpoch += 1;
    this.activeInFlightRunEpoch = null;
    this.bumpCaptureEpoch();
    if (this.loopTimer !== null) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.stopCarouselTimer();
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    if (releaseLocal) {
      this.releaseLocalStream();
      this.localCaptureDenied = false;
    }
    this.updateViewingHighlight(null);
    this.physicalSizeByTarget.clear();
    if (this.canvas) {
      this.canvas.width = 1;
      this.canvas.height = 1;
    }
  }
}
