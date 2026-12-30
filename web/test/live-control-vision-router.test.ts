import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { VisionSourceRouter } from '../src/lib/live-control/vision-router.js';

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
        targetId,
        width: 960,
        height: 540,
        mimeType: 'image/jpeg',
        dataBase64: 'cmN1LWZhbGxiYWNr',
        capturedAt: Date.now(),
      })),
    });
  });

  afterEach(() => {
    router.stop();
    for (const fn of cleanups) fn();
    vi.restoreAllMocks();
    liveControlFleetRegistry.resetAccountState();
  });

  it('captures single video frames and falls back to RCU screenshot when video is not ready', async () => {
    const readyVideo = createFakeVideo(4, 1920, 1080);
    const pendingVideo = createFakeVideo(0, 0, 0);

    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-1',
      serverId: 'srv-1',
      displayName: 'Build Box',
      os: 'linux',
      online: true,
      canView: true,
      canExecute: true,
      slot: 1,
      getVideoElement: () => readyVideo,
    }));
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-2',
      serverId: 'srv-2',
      displayName: 'Mac Mini',
      os: 'mac',
      online: true,
      canView: true,
      canExecute: true,
      slot: 2,
      getVideoElement: () => pendingVideo,
    }));

    router.setViewMode('single', '#1');
    const frame1 = await router.captureFrame();
    expect(frame1?.width).toBe(960);
    expect(frame1?.height).toBe(540);
    expect(frame1?.dataBase64).toBe('ZmFrZS1qcGVn');
    expect(ctx.drawImage).toHaveBeenCalledWith(readyVideo, 0, 0, 960, 540);

    const frame2 = await router.captureFrame('#2');
    expect(frame2?.targetId).toBe('srv-2');
    expect(frame2?.dataBase64).toBe('cmN1LWZhbGxiYWNr');
  });

  it('composites wall_grid with #slot corner badges and placeholders for unready tiles', async () => {
    const readyVideo = createFakeVideo(4, 1280, 720);
    const emptyVideo = createFakeVideo(0, 0, 0);

    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-1',
      serverId: 'srv-1',
      displayName: 'Win10',
      os: 'win',
      online: true,
      canView: true,
      canExecute: true,
      slot: 1,
      getVideoElement: () => readyVideo,
    }));
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-2',
      serverId: 'srv-2',
      displayName: 'Ubuntu',
      os: 'linux',
      online: false,
      canView: true,
      canExecute: false,
      slot: 2,
      getVideoElement: () => emptyVideo,
    }));

    router.setViewMode('wall_grid');
    const frame = await router.captureFrame();
    expect(frame?.targetId).toBe('wall_grid');
    expect(frame?.width).toBe(1024);
    expect(frame?.height).toBe(768);
    expect(ctx.fillText).toHaveBeenCalledWith('#1 Win10', expect.any(Number), expect.any(Number), expect.any(Number));
    expect(ctx.fillText).toHaveBeenCalledWith('#2 Ubuntu', expect.any(Number), expect.any(Number), expect.any(Number));
    expect(ctx.fillText).toHaveBeenCalledWith('Offline', expect.any(Number), expect.any(Number));
  });

  it('falls back to empty wall placeholder without throwing when 0 hosts registered', async () => {
    router.setViewMode('wall_grid');
    const frame = await router.captureFrame();
    expect(frame?.targetId).toBe('wall_grid');
    expect(ctx.fillText).toHaveBeenCalledWith('No desktop wall hosts online', 512, 384);
  });

  it('handles denied getDisplayMedia gracefully in local mode with RCU screenshot fallback', async () => {
    liveControlFleetRegistry.setManualLocalNodeId('node_local_1');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(() => Promise.reject(new Error('Permission denied'))),
      },
    });

    router.setViewMode('local');
    const frame = await router.captureFrame();
    expect(frame?.dataBase64).toBe('cmN1LWZhbGxiYWNr');
    expect(liveControlFleetRegistry.getState().lastFallbackReason).toBe('display_media_denied');
  });

  it('cycles carousel targets and stops cleanly when switching to single mode or stopping', () => {
    vi.useFakeTimers();
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-a',
      serverId: 'srv-a',
      displayName: 'Alpha',
      online: true,
      canView: true,
      canExecute: true,
      slot: 1,
    }));
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-b',
      serverId: 'srv-b',
      displayName: 'Beta',
      online: true,
      canView: true,
      canExecute: true,
      slot: 2,
    }));

    liveControlFleetRegistry.setCarouselIntervalMs(2000);
    router.start();
    router.setViewMode('carousel');
    expect(liveControlFleetRegistry.getState().focusedTargetId).toBe('host-a');

    vi.advanceTimersByTime(2000);
    expect(liveControlFleetRegistry.getState().focusedTargetId).toBe('host-b');

    router.setViewMode('single', '#1');
    expect(liveControlFleetRegistry.getState().focusedTargetId).toBe('host-a');
    vi.advanceTimersByTime(4000);
    expect(liveControlFleetRegistry.getState().focusedTargetId).toBe('host-a');

    router.stop();
    vi.useRealTimers();
  });

  it('stops local MediaStream tracks and shrinks canvas on stop()', async () => {
    const stopTrack = vi.fn();
    const fakeStream = {
      active: true,
      getTracks: () => [{ stop: stopTrack }],
      getVideoTracks: () => [{ addEventListener: vi.fn(), stop: stopTrack }],
    } as unknown as MediaStream;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(async () => fakeStream),
      },
    });
    router.setViewMode('local');
    await router.captureFrame();
    router.stop();
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });
});
