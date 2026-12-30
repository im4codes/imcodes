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

  it('keeps physical screen size separate from downscaled JPEG preview dimensions', async () => {
    const readyVideo = createFakeVideo(4, 2000, 1000);
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-1',
      serverId: 'srv-1',
      displayName: 'Wide Box',
      os: 'linux',
      online: true,
      canView: true,
      canExecute: true,
      slot: 1,
      getVideoElement: () => readyVideo,
    }));

    router.setViewMode('single', '#1');
    const frame = await router.captureFrame();
    expect(frame?.width).toBe(960);
    expect(frame?.height).toBe(480);
    expect(router.getPhysicalDimensions('host-1')).toEqual({ width: 2000, height: 1000 });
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
});
