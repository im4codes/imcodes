import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import {
  parseImageDimensionsFromBase64,
  VisionSourceRouter,
} from '../src/lib/live-control/vision-router.js';

function createMockCanvasContext() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
  };
}

function createFakeVideo(readyState: number, width: number, height: number): HTMLVideoElement {
  return {
    readyState,
    videoWidth: width,
    videoHeight: height,
    muted: false,
    playsInline: false,
    srcObject: null,
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
  } as unknown as HTMLVideoElement;
}

describe('VisionSourceRouter', () => {
  let ctx: ReturnType<typeof createMockCanvasContext>;
  let cleanups: Array<() => void>;
  let router: VisionSourceRouter;

  beforeEach(() => {
    cleanups = [];
    ctx = createMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,ZmFrZS1qcGVn');
    liveControlFleetRegistry.resetAccountState();
    router = new VisionSourceRouter({
      captureScreenshot: vi.fn(async (targetId) => ({
        frame: {
          targetId,
          width: 960,
          height: 540,
          mimeType: 'image/jpeg',
          dataBase64: 'cmN1LWZhbGxiYWNr',
          capturedAt: Date.now(),
        },
        physicalWidth: 1920,
        physicalHeight: 1080,
      })),
    });
  });

  afterEach(() => {
    router.stop();
    for (const fn of cleanups) fn();
    vi.restoreAllMocks();
    liveControlFleetRegistry.resetAccountState();
  });

  it('prefers display topology physical resolution over downscaled video and updates on display switch', async () => {
    const downscaledVideo = createFakeVideo(4, 960, 540);
    let selectedDisplayId = 'disp-1';
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-1',
      serverId: 'srv-1',
      displayName: 'Multi-Display Box',
      os: 'mac',
      online: true,
      canView: true,
      canExecute: true,
      slot: 1,
      getVideoElement: () => downscaledVideo,
      getConnection: () => ({
        current: () => ({
          selectedDisplayId,
          layoutRevision: selectedDisplayId === 'disp-1' ? 1 : 2,
          displays: [
            { id: 'disp-1', available: true, primary: true, width: 2560, height: 1440 },
            { id: 'disp-2', available: true, primary: false, width: 1920, height: 1080 },
          ],
        }),
      }) as never,
    }));

    router.setViewMode('single', '#1');
    const frame = await router.captureFrame();
    expect(frame?.width).toBe(960);
    expect(frame?.height).toBe(540);
    expect(router.getPhysicalDimensions('host-1')).toEqual({ width: 2560, height: 1440 });

    selectedDisplayId = 'disp-2';
    expect(router.getPhysicalDimensions('host-1')).toEqual({ width: 1920, height: 1080 });
  });

  it('aborts pending local screenshot on local rebind and prevents stale loop restart after stop/start', async () => {
    let resolveA: ((res: unknown) => void) | undefined;
    let notifyCaptureStarted!: () => void;
    const captureStarted = new Promise<void>((resolve) => { notifyCaptureStarted = resolve; });
    const slowRouter = new VisionSourceRouter({
      captureScreenshot: () => new Promise((resolve) => {
        resolveA = resolve;
        notifyCaptureStarted();
      }),
    });
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { isElectron: true, localNode: {} };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });
    try {
      liveControlFleetRegistry.setManualLocalNodeId('node_a');
      slowRouter.setViewMode('local');
      const pA = slowRouter.captureFrame();
      await captureStarted;
      expect(resolveA).toBeTypeOf('function');
      // Rebind A -> B before screenshot for A resolves.
      liveControlFleetRegistry.setManualLocalNodeId('node_b');
      resolveA!({
        frame: { targetId: 'node_a', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'staleA', capturedAt: 1 },
      });
      expect(await pA).toBeNull();
    } finally {
      if (prevPcApp === undefined) delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      else (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      slowRouter.dispose();
    }

    // Verify old run's in-flight tick does not emit or poison the new run after stop() + start().
    vi.useFakeTimers();
    try {
      const resolvers: Array<(res: unknown) => void> = [];
      const emitted: string[] = [];
      const loopRouter = new VisionSourceRouter({
        captureScreenshot: () => new Promise((resolve) => { resolvers.push(resolve); }),
      });
      loopRouter.subscribeFrames((frame) => { emitted.push(frame.dataBase64); });
      cleanups.push(liveControlFleetRegistry.registerWallTarget({
        hostKey: 'host-loop', serverId: 'srv-loop', displayName: 'Loop', online: true, canView: true, canExecute: true, slot: 1,
      }));
      loopRouter.setViewMode('single', '#1');
      loopRouter.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(resolvers).toHaveLength(1);

      // Restart loop while tick #1 is still in flight.
      loopRouter.stop();
      loopRouter.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(resolvers).toHaveLength(2);

      // Settle old tick #1 after restart -> must NOT emit or disturb new tick #2.
      resolvers[0]!({
        frame: { targetId: 'srv-loop', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'stale-run-1', capturedAt: 1 },
      });
      await Promise.resolve();
      expect(emitted).toEqual([]);

      resolvers[1]!({
        frame: { targetId: 'srv-loop', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'fresh-run-2', capturedAt: 2 },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(emitted).toEqual(['fresh-run-2']);
      loopRouter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves active pre-connect local share stream when stop({ releaseLocalStream: false }) runs', async () => {
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(async () => ({
          active: true,
          getTracks: () => [{ stop: stopTrack }],
          getVideoTracks: () => [{ addEventListener: vi.fn(), stop: stopTrack }],
        }) as unknown as MediaStream),
      },
    });
    router.setViewMode('local');
    expect(await router.requestLocalScreenShare()).toBe(true);
    router.stop({ releaseLocalStream: false });
    expect(stopTrack).not.toHaveBeenCalled();
    expect(router.hasActiveLocalStream()).toBe(true);
    router.stop({ releaseLocalStream: true });
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('parses non-16:9 PNG header dimensions accurately', () => {
    // Minimal PNG header (8-byte sig + IHDR len/type + 1440x900).
    const bytes = new Uint8Array(24);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, 1440, false);
    view.setUint32(20, 900, false);
    const b64 = btoa(String.fromCharCode(...bytes));
    expect(parseImageDimensionsFromBase64(b64, 'image/png')).toEqual({ width: 1440, height: 900 });
  });

  it('composites wall_grid with #slot corner badges and placeholders for unready/0 hosts', async () => {
    router.setViewMode('wall_grid');
    const empty = await router.captureFrame();
    expect(empty?.targetId).toBe('wall_grid');
    expect(ctx.fillText).toHaveBeenCalledWith('No desktop wall hosts online', 512, 384);

    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-2',
      serverId: 'srv-2',
      displayName: 'Ubuntu',
      os: 'linux',
      online: false,
      canView: true,
      canExecute: false,
      slot: 1,
      getVideoElement: () => createFakeVideo(0, 0, 0),
    }));
    const frame = await router.captureFrame();
    expect(frame?.width).toBe(1024);
    expect(frame?.height).toBe(768);
    expect(ctx.fillText).toHaveBeenCalledWith('#1 Ubuntu', expect.any(Number), expect.any(Number), expect.any(Number));
    expect(ctx.fillText).toHaveBeenCalledWith('Offline', expect.any(Number), expect.any(Number));
  });

  it('supports user-gesture retry after InvalidStateError / denial and stops late getDisplayMedia tracks', async () => {
    let resolveLate!: (stream: MediaStream) => void;
    const lateStop = vi.fn();
    const getDisplayMedia = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('No gesture'), { name: 'InvalidStateError' }))
      .mockImplementationOnce(() => new Promise<MediaStream>((resolve) => { resolveLate = resolve; }));

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getDisplayMedia },
    });

    liveControlFleetRegistry.setManualLocalNodeId('node_local_1');
    router.setViewMode('local');
    await router.captureFrame();
    expect(liveControlFleetRegistry.getState().lastFallbackReason).toBe('display_media_needs_gesture');

    // Explicit user gesture retries and then view switches before prompt resolves -> tracks must stop!
    const sharePromise = router.requestLocalScreenShare();
    router.setViewMode('wall_grid');
    resolveLate({
      active: true,
      getTracks: () => [{ stop: lateStop }],
      getVideoTracks: () => [{ addEventListener: vi.fn(), stop: lateStop }],
    } as unknown as MediaStream);
    const ok = await sharePromise;
    expect(ok).toBe(false);
    expect(lateStop).toHaveBeenCalledTimes(1);
  });

  it('discards stale RCU screenshots returning after carousel advance', async () => {
    let resolveSlow!: (res: unknown) => void;
    const slowRouter = new VisionSourceRouter({
      captureScreenshot: () => new Promise((resolve) => { resolveSlow = resolve; }),
    });
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-a', serverId: 'srv-a', displayName: 'A', online: true, canView: true, canExecute: true, slot: 1,
    }));
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-b', serverId: 'srv-b', displayName: 'B', online: true, canView: true, canExecute: true, slot: 2,
    }));

    slowRouter.setViewMode('single', '#1');
    const p = slowRouter.captureFrame();
    slowRouter.setViewMode('single', '#2');
    resolveSlow({
      targetId: 'srv-a', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'old', capturedAt: 1,
    });
    expect(await p).toBeNull();
    slowRouter.stop();
  });

  it('notifies source-change listeners on view switch, local rebind, and screen share end', async () => {
    const onChange = vi.fn();
    const unsub = router.onSourceChange(onChange);
    let endedHandler: (() => void) | undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(async () => ({
          active: true,
          getTracks: () => [{ stop: vi.fn() }],
          getVideoTracks: () => [{
            addEventListener: (ev: string, fn: () => void) => {
              if (ev === 'ended') endedHandler = fn;
            },
            stop: vi.fn(),
          }],
        }) as unknown as MediaStream),
      },
    });

    liveControlFleetRegistry.setManualLocalNodeId('node_x');
    router.setViewMode('local');
    expect(onChange).toHaveBeenCalledTimes(1);

    expect(await router.requestLocalScreenShare()).toBe(true);
    endedHandler?.();
    expect(onChange).toHaveBeenCalledTimes(2);

    liveControlFleetRegistry.setManualLocalNodeId('node_y');
    expect(onChange).toHaveBeenCalledTimes(3);

    router.setViewMode('wall_grid');
    expect(onChange).toHaveBeenCalledTimes(4);
    unsub();
  });

  it('deduplicates unchanged stationary frames inside keepalive window and resets on invalidateVisionFrame()', async () => {
    vi.useFakeTimers();
    try {
      const emitted: string[] = [];
      const dedupRouter = new VisionSourceRouter({
        dedupKeepaliveMs: 2_500,
        captureScreenshot: vi.fn(async (targetId) => ({
          frame: {
            targetId,
            width: 960,
            height: 540,
            mimeType: 'image/jpeg',
            dataBase64: 'U0FNRV9GUkFNRQ==',
            capturedAt: Date.now(),
          },
          physicalWidth: 1920,
          physicalHeight: 1080,
        })),
      });
      cleanups.push(liveControlFleetRegistry.registerWallTarget({
        hostKey: 'host-dedup', serverId: 'srv-dedup', displayName: 'Dedup', online: true, canView: true, canExecute: true, slot: 1,
      }));
      dedupRouter.subscribeFrames((frame) => { emitted.push(frame.dataBase64); });
      dedupRouter.setViewMode('single', '#1');
      dedupRouter.start();

      // t=1s: emits first frame.
      await vi.advanceTimersByTimeAsync(1_050);
      expect(emitted).toHaveLength(1);

      // t=2s: identical frame suppressed inside 2.5s keepalive window.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(emitted).toHaveLength(1);

      // t=3s: delta is 2000ms (< 2500ms), still deduplicated.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(emitted).toHaveLength(1);

      // t=4s: delta is 3000ms (>= 2500ms) -> keepalive re-emit keeps provider TTL alive.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(emitted).toHaveLength(2);

      // invalidateVisionFrame resets fingerprint immediately so next tick emits.
      dedupRouter.invalidateVisionFrame();
      await vi.advanceTimersByTimeAsync(1_050);
      expect(emitted).toHaveLength(3);
      dedupRouter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
