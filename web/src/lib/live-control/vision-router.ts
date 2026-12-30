/**
 * Pluggable vision router implementing `LiveVisionSource` across all four
 * Live Control modes: `local`, `single`, `wall_grid`, and `carousel`.
 *
 * Strictly neutral (`live-control`), zero model-specific wire code.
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

export interface VisionRouterOptions {
  defaultFps?: number;
  singleMaxWidth?: number;
  wallWidth?: number;
  wallHeight?: number;
  quality?: number;
  captureScreenshot?: (targetServerId: string, signal?: AbortSignal) => Promise<LiveVisionFrame | null>;
}

const DEFAULT_SINGLE_MAX_WIDTH = 960;
const DEFAULT_WALL_WIDTH = 1_024;
const DEFAULT_WALL_HEIGHT = 768;
const DEFAULT_QUALITY = 0.72;

async function defaultRcuScreenshot(
  targetServerId: string,
  signal?: AbortSignal,
): Promise<LiveVisionFrame | null> {
  try {
    const env = await invokeLiveControlComputerUse(
      targetServerId,
      { tool: 'screenshot', arguments: { format: 'jpeg', quality: 72, maxWidth: 960 } },
      signal,
    );
    if (env.outcome !== 'completed' || !env.result?.ok) return null;
    const imageItem = env.result.content.find((item) => item.type === 'image' && typeof item.data === 'string' && item.data.length > 0);
    if (!imageItem?.data) return null;
    return {
      targetId: targetServerId,
      width: 960,
      height: 540,
      mimeType: imageItem.mimeType || 'image/jpeg',
      dataBase64: imageItem.data,
      capturedAt: Date.now(),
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

export class VisionSourceRouter implements LiveVisionSource {
  readonly id = 'live-control-vision-router';

  private readonly singleMaxWidth: number;
  private readonly wallWidth: number;
  private readonly wallHeight: number;
  private readonly quality: number;
  private readonly captureScreenshotFn: (targetServerId: string, signal?: AbortSignal) => Promise<LiveVisionFrame | null>;
  private readonly frameListeners = new Set<(frame: LiveVisionFrame) => void>();

  private canvas: HTMLCanvasElement | null = null;
  private localStream: MediaStream | null = null;
  private localVideo: HTMLVideoElement | null = null;
  private localCaptureDenied = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private carouselTimer: ReturnType<typeof setInterval> | null = null;
  private carouselIndex = 0;
  private running = false;
  private captureInFlight = false;
  private visibilityListener: (() => void) | null = null;
  private lastFocusedHighlight: string | null = null;
  private lastFrameSizeByTarget = new Map<string, { width: number; height: number }>();

  constructor(options: VisionRouterOptions = {}) {
    this.singleMaxWidth = options.singleMaxWidth ?? DEFAULT_SINGLE_MAX_WIDTH;
    this.wallWidth = options.wallWidth ?? DEFAULT_WALL_WIDTH;
    this.wallHeight = options.wallHeight ?? DEFAULT_WALL_HEIGHT;
    this.quality = options.quality ?? DEFAULT_QUALITY;
    this.captureScreenshotFn = options.captureScreenshot ?? defaultRcuScreenshot;
    if (options.defaultFps && options.defaultFps > 0) {
      liveControlFleetRegistry.patchState({ fps: options.defaultFps });
    }
  }

  listTargets(): LiveControlTargetDescriptor[] {
    return liveControlFleetRegistry.listTargets();
  }

  getLastFrameDimensions(targetId: string): { width: number; height: number } | null {
    const cached = this.lastFrameSizeByTarget.get(targetId);
    if (cached) return cached;
    const reg = liveControlFleetRegistry.getRegisteredTarget(targetId);
    const video = reg?.getVideoElement?.();
    if (isVideoReady(video)) {
      return { width: video.videoWidth, height: video.videoHeight };
    }
    if (reg?.width && reg.height) return { width: reg.width, height: reg.height };
    return null;
  }

  subscribeFrames(listener: (frame: LiveVisionFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  private emitFrame(frame: LiveVisionFrame): void {
    if (frame.targetId && frame.width > 0 && frame.height > 0) {
      this.lastFrameSizeByTarget.set(frame.targetId, { width: frame.width, height: frame.height });
    }
    for (const listener of this.frameListeners) {
      listener(frame);
    }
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
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      this.localStream = null;
    }
    if (this.localVideo) {
      try {
        this.localVideo.pause?.();
        this.localVideo.srcObject = null;
      } catch {
        // Ignore element teardown errors.
      }
      this.localVideo = null;
    }
  }

  private async ensureLocalDisplayStream(): Promise<HTMLVideoElement | null> {
    if (isVideoReady(this.localVideo) && this.localStream?.active !== false) {
      return this.localVideo;
    }
    if (this.localCaptureDenied) return null;
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices?.getDisplayMedia) {
      liveControlFleetRegistry.patchState({ lastFallbackReason: 'display_media_unsupported' });
      return null;
    }
    try {
      const stream = await mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 2, max: 5 } },
        audio: false,
      });
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.addEventListener('ended', () => {
          this.releaseLocalStream();
          liveControlFleetRegistry.patchState({ lastFallbackReason: 'display_share_ended' });
        });
      }
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      this.localStream = stream;
      this.localVideo = video;
      try {
        await video.play()?.catch?.(() => {});
      } catch {
        // Some WebViews/test environments throw synchronously when autoplay isn't available.
      }
      liveControlFleetRegistry.patchState({ lastFallbackReason: null });
      return video;
    } catch {
      this.localCaptureDenied = true;
      liveControlFleetRegistry.patchState({ lastFallbackReason: 'display_media_denied' });
      return null;
    }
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

  private startCarouselTimer(): void {
    this.stopCarouselTimer();
    const intervalMs = liveControlFleetRegistry.getState().carouselIntervalMs;
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const candidates = liveControlFleetRegistry
        .getAllRegisteredTargets()
        .filter((t) => t.online && t.canView);
      if (candidates.length === 0) return;
      this.carouselIndex = this.carouselIndex % candidates.length;
      const chosen = candidates[this.carouselIndex]!;
      this.carouselIndex = (this.carouselIndex + 1) % candidates.length;
      liveControlFleetRegistry.patchState({ focusedTargetId: chosen.hostKey });
      this.updateViewingHighlight(chosen.hostKey);
    };
    tick();
    this.carouselTimer = setInterval(tick, intervalMs);
  }

  setViewMode(mode: LiveControlViewMode, targetRef?: string): {
    mode: LiveControlViewMode;
    focusedTargetId: string | null;
  } {
    let resolvedTarget: RegisteredLiveTarget | undefined;
    if (targetRef) {
      resolvedTarget = liveControlFleetRegistry.getRegisteredTarget(targetRef);
    }
    if (mode !== 'local') {
      this.releaseLocalStream();
      this.localCaptureDenied = false;
    }
    if (mode === 'local') {
      const local = resolvedTarget?.kind === 'local' ? resolvedTarget : liveControlFleetRegistry.getLocalTarget();
      this.stopCarouselTimer();
      liveControlFleetRegistry.patchState({
        viewMode: 'local',
        focusedTargetId: local?.hostKey ?? null,
      });
      this.updateViewingHighlight(local?.hostKey ?? null);
      return { mode: 'local', focusedTargetId: local?.hostKey ?? null };
    }
    if (mode === 'wall_grid') {
      this.stopCarouselTimer();
      this.updateViewingHighlight(null);
      liveControlFleetRegistry.patchState({
        viewMode: 'wall_grid',
        focusedTargetId: resolvedTarget?.hostKey ?? liveControlFleetRegistry.getState().focusedTargetId,
      });
      return { mode: 'wall_grid', focusedTargetId: resolvedTarget?.hostKey ?? null };
    }
    if (mode === 'carousel') {
      liveControlFleetRegistry.patchState({ viewMode: 'carousel' });
      if (this.running) this.startCarouselTimer();
      return { mode: 'carousel', focusedTargetId: liveControlFleetRegistry.getState().focusedTargetId };
    }
    // Single mode
    this.stopCarouselTimer();
    const fallbackTarget = resolvedTarget
      ?? (liveControlFleetRegistry.getState().focusedTargetId
        ? liveControlFleetRegistry.getRegisteredTarget(liveControlFleetRegistry.getState().focusedTargetId!)
        : undefined)
      ?? liveControlFleetRegistry.getWallTargets().find((t) => t.online)
      ?? liveControlFleetRegistry.getAllRegisteredTargets().find((t) => t.online)
      ?? liveControlFleetRegistry.getLocalTarget()
      ?? undefined;
    const focusedId = fallbackTarget?.hostKey ?? null;
    liveControlFleetRegistry.patchState({ viewMode: 'single', focusedTargetId: focusedId });
    this.updateViewingHighlight(focusedId);
    return { mode: 'single', focusedTargetId: focusedId };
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

        // High-contrast `#slot name` corner badge.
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

        // Border highlight when targeted by AI.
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

  async captureFrame(
    targetId?: string,
    opts?: { maxWidth?: number; quality?: number },
  ): Promise<LiveVisionFrame | null> {
    const state = liveControlFleetRegistry.getState();
    const maxWidth = opts?.maxWidth ?? this.singleMaxWidth;
    const quality = opts?.quality ?? this.quality;

    if (!targetId && state.viewMode === 'wall_grid') {
      const frame = this.captureWallGridFrame(quality);
      if (frame) this.lastFrameSizeByTarget.set(frame.targetId, { width: frame.width, height: frame.height });
      return frame;
    }

    if (targetId === 'wall_grid') {
      return this.captureWallGridFrame(quality);
    }

    const effectiveMode = targetId ? 'single' : state.viewMode;
    if (effectiveMode === 'local') {
      const localTarget = liveControlFleetRegistry.getLocalTarget();
      const video = await this.ensureLocalDisplayStream();
      if (video && isVideoReady(video)) {
        const frame = this.drawVideoToCanvas(
          video,
          maxWidth,
          quality,
          localTarget?.hostKey ?? 'local',
          localTarget?.displayName ?? 'This Computer',
        );
        if (frame) return frame;
      }
      if (localTarget?.online) {
        return this.captureScreenshotFn(localTarget.serverId || localTarget.nodeId || localTarget.hostKey);
      }
      return null;
    }

    const resolved = targetId
      ? liveControlFleetRegistry.getRegisteredTarget(targetId)
      : (state.focusedTargetId ? liveControlFleetRegistry.getRegisteredTarget(state.focusedTargetId) : undefined)
        ?? liveControlFleetRegistry.getAllRegisteredTargets().find((t) => t.online && t.canView);
    if (!resolved) return null;

    if (resolved.kind === 'local') {
      const video = await this.ensureLocalDisplayStream();
      if (video && isVideoReady(video)) {
        const frame = this.drawVideoToCanvas(video, maxWidth, quality, resolved.hostKey, resolved.displayName);
        if (frame) return frame;
      }
      return resolved.online
        ? this.captureScreenshotFn(resolved.serverId || resolved.nodeId || resolved.hostKey)
        : null;
    }

    const video = resolved.getVideoElement?.();
    if (isVideoReady(video)) {
      const frame = this.drawVideoToCanvas(video, maxWidth, quality, resolved.hostKey, resolved.displayName);
      if (frame) return frame;
    }
    if (resolved.online) {
      return this.captureScreenshotFn(resolved.serverId || resolved.nodeId || resolved.hostKey);
    }
    return null;
  }

  private scheduleNextLoop(): void {
    if (!this.running) return;
    const fps = Math.max(0.2, Math.min(5, liveControlFleetRegistry.getState().fps || 1));
    const hidden = typeof document !== 'undefined' && document.hidden;
    const delayMs = hidden ? Math.max(5_000, Math.round(1_000 / fps) * 5) : Math.round(1_000 / fps);
    this.loopTimer = setTimeout(() => {
      void this.tickOnce();
    }, delayMs);
  }

  private async tickOnce(): Promise<void> {
    if (!this.running) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!hidden && !this.captureInFlight) {
      this.captureInFlight = true;
      try {
        const frame = await this.captureFrame();
        if (frame && this.running) this.emitFrame(frame);
      } finally {
        this.captureInFlight = false;
      }
    }
    this.scheduleNextLoop();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.localCaptureDenied = false;
    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (!document.hidden && this.running && this.loopTimer !== null) {
          clearTimeout(this.loopTimer);
          this.loopTimer = null;
          void this.tickOnce();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
    if (liveControlFleetRegistry.getState().viewMode === 'carousel') {
      this.startCarouselTimer();
    }
    this.scheduleNextLoop();
  }

  stop(): void {
    this.running = false;
    if (this.loopTimer !== null) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.stopCarouselTimer();
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    this.releaseLocalStream();
    this.updateViewingHighlight(null);
    this.localCaptureDenied = false;
    if (this.canvas) {
      this.canvas.width = 1;
      this.canvas.height = 1;
    }
  }
}
