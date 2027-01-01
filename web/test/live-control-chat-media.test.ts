/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ChatMediaCaptureController,
  canShareLocalScreenInChat,
  type ChatMediaSnapshot,
} from '../src/lib/live-control/chat-media-capture.js';

function createFakeStream(label = 'video') {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    kind: 'video',
    label,
    stopped: false,
    stop: vi.fn(function (this: { stopped: boolean }) {
      this.stopped = true;
    }),
    addEventListener: vi.fn((event: string, fn: () => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn);
    }),
    fireEnded() {
      for (const fn of listeners.get('ended') ?? []) fn();
    },
  };
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

describe('ChatMediaCaptureController', () => {
  it('requests video-only streams, flips camera after stopping old track, and handles camera -> screen -> audio', async () => {
    const cam1 = createFakeStream('cam-env');
    const cam2 = createFakeStream('cam-user');
    const scr1 = createFakeStream('screen-1');
    const order: string[] = [];
    const getUserMedia = vi.fn()
      .mockImplementationOnce(async () => {
        order.push('open-cam1');
        return cam1.stream;
      })
      .mockImplementationOnce(async () => {
        order.push(`open-cam2:cam1Stopped=${cam1.track.stopped}`);
        return cam2.stream;
      });
    const getDisplayMedia = vi.fn().mockResolvedValueOnce(scr1.stream);
    const states: ChatMediaSnapshot[] = [];

    const controller = new ChatMediaCaptureController({
      onFrame: () => {},
      onStateChange: (s) => states.push(s),
      getMediaDevices: () => ({ getUserMedia, getDisplayMedia } as unknown as MediaDevices),
      isCoarsePointer: () => true,
    });

    const started = await controller.startCamera();
    expect(started).toEqual({ ok: true, notice: null });
    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({
      audio: false,
      video: expect.objectContaining({ facingMode: { ideal: 'environment' } }),
    }));
    expect(controller.getSnapshot().mode).toBe('camera');
    expect(controller.getSnapshot().facing).toBe('environment');

    const flipped = await controller.flipCamera();
    expect(flipped.ok).toBe(true);
    expect(order).toEqual(['open-cam1', 'open-cam2:cam1Stopped=true']);
    expect(controller.getSnapshot().facing).toBe('user');

    const screen = await controller.startScreenShare();
    expect(screen.ok).toBe(true);
    expect(cam2.track.stop).toHaveBeenCalledTimes(1);
    expect(getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
    expect(controller.getSnapshot().mode).toBe('screen');

    // Simulate OS "Stop sharing" button ending the track.
    scr1.track.fireEnded();
    expect(controller.getSnapshot().mode).toBe('audio');
    expect(scr1.track.stop).toHaveBeenCalledTimes(1);
  });

  it('reverts cleanly on NotAllowedError and prevents late-resolving stream leaks on stop/account reset', async () => {
    const err = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    let resolveLate!: (stream: MediaStream) => void;
    const late = createFakeStream('late-cam');
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(err)
      .mockImplementationOnce(() => new Promise<MediaStream>((resolve) => { resolveLate = resolve; }));

    const controller = new ChatMediaCaptureController({
      onFrame: () => {},
      onStateChange: () => {},
      getMediaDevices: () => ({ getUserMedia } as unknown as MediaDevices),
    });

    const denied = await controller.startCamera();
    expect(denied).toEqual({ ok: false, notice: 'camera_permission_denied' });
    expect(controller.getSnapshot().mode).toBe('audio');

    const pendingPromise = controller.startCamera();
    controller.resetForAccountSwitch();
    resolveLate(late.stream);
    const lateResult = await pendingPromise;
    expect(lateResult.ok).toBe(false);
    expect(late.track.stop).toHaveBeenCalledTimes(1);
  });

  it('detects screen-share capability with local-node fallback and reports unsupported cleanly', async () => {
    expect(canShareLocalScreenInChat({
      hasLocalNodeFallback: false,
      getMediaDevices: () => ({} as MediaDevices),
    })).toBe(false);
    expect(canShareLocalScreenInChat({
      hasLocalNodeFallback: true,
      getMediaDevices: () => ({} as MediaDevices),
    })).toBe(true);

    const controller = new ChatMediaCaptureController({
      onFrame: () => {},
      onStateChange: () => {},
      getMediaDevices: () => ({} as MediaDevices),
    });
    const res = await controller.startScreenShare();
    expect(res).toEqual({ ok: false, notice: 'screen_share_unsupported' });
    expect(controller.getSnapshot().mode).toBe('audio');
  });
});
