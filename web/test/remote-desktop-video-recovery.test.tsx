/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_ACCESS_MODE, REMOTE_DESKTOP_STATE } from '@shared/remote-desktop.js';
import {
  clearRemoteDesktopBrowserDiagnostics,
  readRemoteDesktopBrowserDiagnostics,
  REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT,
} from '../src/remote-desktop-browser-diagnostics.js';
import type { RemoteDesktopSnapshot } from '../src/remote-desktop-client.js';
import type {
  RemoteDesktopConnectionManager,
  RemoteDesktopManagedConnection,
  RemoteDesktopSnapshotListener,
} from '../src/remote-desktop-connection-manager.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/api.js', () => ({
  downloadAttachment: vi.fn(),
  getApiBaseUrl: () => 'https://im.example.test',
  getUserPref: vi.fn(async () => null),
  saveUserPref: vi.fn(async () => undefined),
  hasMultiAccountRoutingContext: () => false,
  resolveExplicitTargetAccountScope: (explicitAccountUserId?: string | null, extraMultiAccountActive?: boolean) => (
    explicitAccountUserId !== undefined
      ? { accountUserId: explicitAccountUserId }
      : (extraMultiAccountActive ? { accountUserId: null } : undefined)
  ),
}));

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
  primeVoiceGesture: vi.fn(() => true),
  triggerHapticFeedback: vi.fn(async () => undefined),
  startListening: vi.fn(async () => false),
  stopListening: vi.fn(async () => undefined),
  onAudioLevel: vi.fn(),
  pickLocale: vi.fn(() => 'en-US'),
}));

vi.mock('../src/native.js', () => ({
  isNative: () => false,
}));

vi.mock('@capacitor/browser', () => ({
  Browser: { open: vi.fn(async () => undefined) },
}));

vi.mock('../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

import { RemoteDesktopPanel } from '../src/components/RemoteDesktopPanel.js';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeMachine(serverId = 'host-ios-1') {
  return {
    serverId,
    refName: serverId,
    displayName: 'Test Windows Host',
    os: 'win',
    online: true,
    execEnabled: true,
    accessRole: 'owner' as const,
    capabilities: ['remote-desktop-v1' as const],
  };
}

function makeMediaStream(trackState: MediaStreamTrackState = 'live'): {
  stream: MediaStream;
  track: MediaStreamTrack;
} {
  const listeners = new Map<string, Set<EventListener>>();
  const track = {
    kind: 'video',
    readyState: trackState,
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }),
  } as unknown as MediaStreamTrack;
  const stream = {
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function makeSnapshot(overrides: Partial<RemoteDesktopSnapshot> = {}): RemoteDesktopSnapshot {
  return {
    state: REMOTE_DESKTOP_STATE.DIRECT,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    inputEpoch: 1,
    inputEnabled: true,
    route: 'direct',
    displays: [
      {
        id: 'display-1',
        label: 'Display 1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      },
    ],
    selectedDisplayId: 'display-1',
    layoutRevision: 1,
    stream: null,
    streamGeneration: 0,
    durationMs: 0,
    reconnectCount: 0,
    ...overrides,
  };
}

function createFakeConnectionManager(initialSnapshot: RemoteDesktopSnapshot) {
  let snapshot = initialSnapshot;
  const listeners = new Set<RemoteDesktopSnapshotListener>();
  const retry = vi.fn();
  const managedConnection: RemoteDesktopManagedConnection = {
    hostKey: 'host-ios-1',
    serverId: 'host-ios-1',
    current: () => snapshot,
    start: vi.fn(async () => undefined),
    setMode: vi.fn(),
    selectDisplay: vi.fn(() => true),
    setDisplayMode: vi.fn(() => true),
    setDisplayScale: vi.fn(() => true),
    requestUnlock: vi.fn(() => true),
    setQualityPreference: vi.fn(() => true),
    requestRemoteClipboard: vi.fn(async () => null),
    acknowledgePresentedFrame: vi.fn(() => true),
    pointerMove: vi.fn(),
    pointerButton: vi.fn(() => true),
    pointerClick: vi.fn(() => true),
    wheel: vi.fn(() => true),
    key: vi.fn(() => true),
    tapChords: vi.fn(() => true),
    text: vi.fn(() => true),
    pasteText: vi.fn(() => true),
    releaseAll: vi.fn(),
    reconcileModifiers: vi.fn(),
    noteMetaChordKey: vi.fn(),
    releasePointerButtons: vi.fn(),
    stop: vi.fn(),
    retry,
    subscribe: (_presentation, listener) => {
      listeners.add(listener);
      listener(snapshot);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const manager = {
    presentation: vi.fn(() => managedConnection),
  } as unknown as RemoteDesktopConnectionManager;

  const pushSnapshot = (next: Partial<RemoteDesktopSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  return { manager, retry, pushSnapshot };
}

function configureVideoMetrics(
  video: HTMLVideoElement,
  options: {
    paused?: boolean;
    readyState?: number;
    videoWidth?: number;
    videoHeight?: number;
    playImpl?: () => Promise<void>;
    rvfc?: (cb: VideoFrameRequestCallback) => number;
    cancelRvfc?: (id: number) => void;
  },
) {
  if ('paused' in options) {
    Object.defineProperty(video, 'paused', { configurable: true, value: options.paused });
  }
  if ('readyState' in options) {
    Object.defineProperty(video, 'readyState', { configurable: true, value: options.readyState });
  }
  if ('videoWidth' in options) {
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: options.videoWidth });
  }
  if ('videoHeight' in options) {
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: options.videoHeight });
  }
  if (options.playImpl) {
    Object.defineProperty(video, 'play', { configurable: true, value: options.playImpl });
  }
  if (options.rvfc) {
    Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: options.rvfc });
  }
  if (options.cancelRvfc) {
    Object.defineProperty(video, 'cancelVideoFrameCallback', { configurable: true, value: options.cancelRvfc });
  }
}

describe('remote desktop iOS minimize/restore and reconnect video recovery', () => {
  const originalPlay = HTMLMediaElement.prototype.play;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    HTMLMediaElement.prototype.play = originalPlay;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('hides minimized workspace and inactive tabs offscreen without display: none', () => {
    const css = readFileSync(resolve(WEB_ROOT, 'src/components/remote-desktop-workspace.css'), 'utf8');
    expect(css).not.toMatch(/\.remote-desktop-workspace\s*>\s*\.remote-desktop-panel\[hidden\][^}]*display:\s*none/i);
    expect(css).not.toMatch(/\.remote-desktop-workspace-window\[hidden\][^}]*display:\s*none/i);
    expect(css).toMatch(/\.remote-desktop-workspace\s*>\s*\.remote-desktop-panel\[hidden\][\s\S]*visibility:\s*hidden\s*!important/);
    expect(css).toMatch(/\.remote-desktop-workspace\s*>\s*\.remote-desktop-panel\[hidden\][\s\S]*pointer-events:\s*none\s*!important/);
    expect(css).toMatch(/\.remote-desktop-workspace-window\[hidden\][\s\S]*visibility:\s*hidden\s*!important/);
    expect(css).toMatch(/\.remote-desktop-workspace-window\[hidden\][\s\S]*left:\s*-99999px\s*!important/);
  });

  it('calls play() on srcObject attach, remounts <video> on streamGeneration reconnect, and rebinds effects', () => {
    const observedElements: Element[] = [];
    const disconnectedCount = { value: 0 };
    globalThis.ResizeObserver = class {
      observe = vi.fn((el: Element) => {
        observedElements.push(el);
      });
      unobserve = vi.fn();
      disconnect = vi.fn(() => {
        disconnectedCount.value += 1;
      });
    } as unknown as typeof ResizeObserver;

    const playMock = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.play = playMock;

    const { stream: stream1 } = makeMediaStream('live');
    const { stream: stream2 } = makeMediaStream('live');
    const { stream: stream2b } = makeMediaStream('live');
    const { manager, pushSnapshot } = createFakeConnectionManager(makeSnapshot({
      stream: stream1,
      streamGeneration: 1,
    }));

    const view = render(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );

    const video1 = view.container.querySelector('video') as HTMLVideoElement;
    expect(video1).not.toBeNull();
    expect(video1.srcObject).toBe(stream1);
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(observedElements).toContain(video1);

    // Reconnect: streamGeneration advances -> mounts a brand-new <video>, clears old srcObject, calls play() & re-observes.
    act(() => {
      pushSnapshot({ stream: stream2, streamGeneration: 2 });
    });

    const video2 = view.container.querySelector('video') as HTMLVideoElement;
    expect(video2).not.toBeNull();
    expect(video2).not.toBe(video1);
    expect(video1.srcObject).toBeNull();
    expect(video2.srcObject).toBe(stream2);
    expect(playMock).toHaveBeenCalledTimes(2);
    expect(observedElements).toContain(video2);

    // Same-peer stream update (same streamGeneration): reuses existing <video> element without remount.
    act(() => {
      pushSnapshot({ stream: stream2b, streamGeneration: 2 });
    });

    const videoAfterQualityUpdate = view.container.querySelector('video') as HTMLVideoElement;
    expect(videoAfterQualityUpdate).toBe(video2);
    expect(video2.srcObject).toBe(stream2b);
    expect(playMock).toHaveBeenCalledTimes(3);
  });

  it('recovers stalled <video> at most once on minimize->restore when live tracks produce no frame, and leaves healthy video intact', () => {
    const playMock = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.play = playMock;

    const { stream } = makeMediaStream('live');
    const { manager, retry } = createFakeConnectionManager(makeSnapshot({
      stream,
      streamGeneration: 1,
    }));

    const view = render(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );

    const video1 = view.container.querySelector('video') as HTMLVideoElement;
    configureVideoMetrics(video1, { paused: true, readyState: 0, videoWidth: 0, videoHeight: 0 });
    playMock.mockClear();

    // Minimize -> hidden
    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible={false}
        inputActive={false}
        onClose={vi.fn()}
      />,
    );
    expect(view.container.querySelector('.remote-desktop-panel')?.getAttribute('aria-hidden')).toBe('true');

    // Restore -> calls play(), then remounts <video> ONCE after 500ms if still wedged.
    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );
    expect(playMock).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    const video2 = view.container.querySelector('video') as HTMLVideoElement;
    expect(video2).not.toBe(video1);
    expect(video2.srcObject).toBe(stream);
    expect(playMock).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();

    // Advancing further time must NOT cause repeated remounts for the same restore transition.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(view.container.querySelector('video')).toBe(video2);
    expect(playMock).toHaveBeenCalledTimes(2);
  });

  it('does not remount healthy or empty streams on restore or visibilitychange, and cancels pending timers if hidden again', () => {
    const playMock = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.play = playMock;

    // Case A: Healthy static stream (readyState >= 2, videoWidth > 0, !paused) without rVFC -> never remounts.
    const { stream } = makeMediaStream('live');
    const { manager, pushSnapshot, retry } = createFakeConnectionManager(makeSnapshot({
      stream,
      streamGeneration: 1,
    }));

    const view = render(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible={false}
        inputActive={false}
        onClose={vi.fn()}
      />,
    );

    const video1 = view.container.querySelector('video') as HTMLVideoElement;
    configureVideoMetrics(video1, { paused: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 });
    playMock.mockClear();

    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );
    expect(playMock).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.container.querySelector('video')).toBe(video1);

    // Case B: Wedged restore cancelled immediately by re-minimizing before 500ms -> no remount while hidden.
    configureVideoMetrics(video1, { paused: true, readyState: 0, videoWidth: 0, videoHeight: 0 });
    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible={false}
        inputActive={false}
        onClose={vi.fn()}
      />,
    );
    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );
    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible={false}
        inputActive={false}
        onClose={vi.fn()}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.container.querySelector('video')).toBe(video1);

    // Case C: App foreground (visibilitychange -> visible) while hidden stays no-op.
    playMock.mockClear();
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(playMock).not.toHaveBeenCalled();

    // Case D: Stream null (disconnected/connecting) while visible -> visibilitychange does not remount or retry.
    act(() => {
      pushSnapshot({ stream: null });
    });
    view.rerender(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(1000);
    });
    expect(view.container.querySelector('video')).toBe(video1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('recovers foregrounded iOS app via rVFC frame check or single retry() when all tracks are ended', () => {
    const playMock = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.play = playMock;

    let nextRvfcId = 1;
    let pendingRvfc: VideoFrameRequestCallback | null = null;
    const cancelRvfc = vi.fn();

    const { stream: liveStream, track: liveTrack } = makeMediaStream('live');
    const { manager, pushSnapshot, retry } = createFakeConnectionManager(makeSnapshot({
      stream: liveStream,
      streamGeneration: 1,
    }));

    const view = render(
      <RemoteDesktopPanel
        machine={makeMachine()}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );

    const video1 = view.container.querySelector('video') as HTMLVideoElement;
    configureVideoMetrics(video1, {
      paused: false,
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
      rvfc: vi.fn((cb: VideoFrameRequestCallback) => {
        pendingRvfc = cb;
        return nextRvfcId++;
      }),
      cancelRvfc,
    });
    playMock.mockClear();

    // App goes background -> foreground, rVFC produces a frame -> NO remount.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(pendingRvfc).not.toBeNull();
    act(() => {
      pendingRvfc?.(100, {} as VideoFrameCallbackMetadata);
      vi.advanceTimersByTime(600);
    });
    expect(view.container.querySelector('video')).toBe(video1);

    // Next foreground: rVFC never fires within 500ms -> remounts <video> once.
    pendingRvfc = null;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(500);
    });
    const video2 = view.container.querySelector('video') as HTMLVideoElement;
    expect(video2).not.toBe(video1);
    expect(retry).not.toHaveBeenCalled();

    // When all video tracks are ended on restore/foreground -> calls retry() once per dead stream.
    (liveTrack as { readyState: MediaStreamTrackState }).readyState = 'ended';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(retry).toHaveBeenCalledTimes(1);

    // After retry produces a new stream that later ends, retry() can run once for the new stream too.
    const { stream: deadStream2 } = makeMediaStream('ended');
    act(() => {
      pushSnapshot({ stream: deadStream2, streamGeneration: 2 });
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it('records video_error with videoErrorCode, remounts <video> up to 3 times per streamGeneration while track is live, and resets budget on rVFC frame or generation advance', () => {
    const serverId = 'host-video-error-1';
    clearRemoteDesktopBrowserDiagnostics(serverId);
    const playMock = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.play = playMock;

    const { stream: stream1, track: track1 } = makeMediaStream('live');
    const { manager, pushSnapshot } = createFakeConnectionManager(makeSnapshot({
      stream: stream1,
      streamGeneration: 1,
    }));

    const view = render(
      <RemoteDesktopPanel
        machine={makeMachine(serverId)}
        connectionManager={manager}
        embedded
        active
        visible
        inputActive
        onClose={vi.fn()}
      />,
    );

    const dispatchMediaError = (video: HTMLVideoElement, code: number) => {
      Object.defineProperty(video, 'error', { configurable: true, value: { code } });
      act(() => {
        video.dispatchEvent(new Event('error'));
      });
    };

    // 3 consecutive MEDIA_ERR_DECODE (3) errors on live stream1 -> 3 bounded remounts after 150ms backoff.
    let currentVideo = view.container.querySelector('video') as HTMLVideoElement;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const prevVideo = currentVideo;
      dispatchMediaError(prevVideo, 3);
      expect(view.container.querySelector('video')).toBe(prevVideo);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      currentVideo = view.container.querySelector('video') as HTMLVideoElement;
      expect(currentVideo).not.toBe(prevVideo);
      expect(currentVideo.srcObject).toBe(stream1);
    }

    // 4th error in the same generation without any presented frame -> records diagnostic, MUST NOT remount-loop.
    const cappedVideo = currentVideo;
    dispatchMediaError(cappedVideo, 3);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(view.container.querySelector('video')).toBe(cappedVideo);

    const errorDiagnostics = readRemoteDesktopBrowserDiagnostics(serverId)
      .filter((entry) => entry.type === REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_ERROR);
    expect(errorDiagnostics).toHaveLength(4);
    expect(errorDiagnostics.every((entry) => entry.videoErrorCode === 3)).toBe(true);

    // Advancing streamGeneration resets the error recovery cap for the new generation.
    const { stream: stream2 } = makeMediaStream('live');
    act(() => {
      pushSnapshot({ stream: stream2, streamGeneration: 2 });
    });
    const gen2Video = view.container.querySelector('video') as HTMLVideoElement;
    expect(gen2Video).not.toBe(cappedVideo);
    dispatchMediaError(gen2Video, 3);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(view.container.querySelector('video')).not.toBe(gen2Video);

    // Ended video track: error event MUST NOT remount.
    (track1 as { readyState: MediaStreamTrackState }).readyState = 'ended';
    const { stream: endedStream } = makeMediaStream('ended');
    act(() => {
      pushSnapshot({ stream: endedStream, streamGeneration: 3 });
    });
    const endedVideo = view.container.querySelector('video') as HTMLVideoElement;
    dispatchMediaError(endedVideo, 3);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(view.container.querySelector('video')).toBe(endedVideo);
    clearRemoteDesktopBrowserDiagnostics(serverId);
  });

  it('resets errored <video> recovery counter when rVFC presents a frame and recovers errored <audio> on unmute while pausing on mute', async () => {
    const serverId = 'host-video-rvfc-audio-error';
    clearRemoteDesktopBrowserDiagnostics(serverId);
    localStorage.clear();
    HTMLMediaElement.prototype.play = vi.fn(async () => undefined);

    let pendingRvfc: VideoFrameRequestCallback | null = null;
    const origRvfc = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = vi.fn(function (
      this: HTMLVideoElement,
      cb: VideoFrameRequestCallback,
    ) {
      pendingRvfc = cb;
      Object.defineProperty(this, 'videoWidth', { configurable: true, value: 1280 });
      Object.defineProperty(this, 'videoHeight', { configurable: true, value: 720 });
      return 1;
    });

    try {
      const { stream: videoStream } = makeMediaStream('live');
      const audioStream = { id: 'audio-only-1' } as unknown as MediaStream;
      const setAudioEnabled = vi.fn();
      const { manager } = createFakeConnectionManager(makeSnapshot({
        stream: videoStream,
        audioStream,
        streamGeneration: 1,
      }));
      const presentation = manager.presentation({} as never) as unknown as {
        setAudioEnabled?: (enabled: boolean) => void;
      };
      presentation.setAudioEnabled = setAudioEnabled;

      const view = render(
        <RemoteDesktopPanel
          machine={makeMachine(serverId)}
          connectionManager={manager}
          embedded
          active
          visible
          inputActive
          onClose={vi.fn()}
        />,
      );

      const triggerErrorAndRemount = () => {
        const video = view.container.querySelector('video') as HTMLVideoElement;
        Object.defineProperty(video, 'error', { configurable: true, value: { code: 3 } });
        act(() => {
          video.dispatchEvent(new Event('error'));
          vi.advanceTimersByTime(150);
        });
        return view.container.querySelector('video') as HTMLVideoElement;
      };

      // Use all 3 retries, presenting a frame via rVFC after the 2nd remount to reset the budget.
      const v1 = view.container.querySelector('video') as HTMLVideoElement;
      const v2 = triggerErrorAndRemount();
      expect(v2).not.toBe(v1);
      const v3 = triggerErrorAndRemount();
      expect(v3).not.toBe(v2);

      // Present a frame on v3 -> resets error recovery count to 0.
      expect(pendingRvfc).not.toBeNull();
      act(() => {
        pendingRvfc?.(250, { mediaTime: 0.25, presentedFrames: 5 } as VideoFrameCallbackMetadata);
      });

      // Now 3 more errors can still recover before hitting the cap again.
      const v4 = triggerErrorAndRemount();
      expect(v4).not.toBe(v3);
      const v5 = triggerErrorAndRemount();
      expect(v5).not.toBe(v4);
      const v6 = triggerErrorAndRemount();
      expect(v6).not.toBe(v5);

      // 4th consecutive error after last presented frame hits cap and stops.
      Object.defineProperty(v6, 'error', { configurable: true, value: { code: 3 } });
      act(() => {
        v6.dispatchEvent(new Event('error'));
        vi.advanceTimersByTime(500);
      });
      expect(view.container.querySelector('video')).toBe(v6);

      // <audio> mute pauses when not paused, and unmute / retryAudioPlay resets errored srcObject (null -> stream) BEFORE first play().
      const audioEl = view.container.querySelector('audio') as HTMLAudioElement;
      const audioTimeline: string[] = [];
      let currentSrcObj: MediaProvider | null = audioEl.srcObject;
      let audioErrorState: { code: number } | null = { code: 3 };
      Object.defineProperty(audioEl, 'error', {
        configurable: true,
        get: () => audioErrorState,
      });
      Object.defineProperty(audioEl, 'srcObject', {
        configurable: true,
        get: () => currentSrcObj,
        set: (value: MediaProvider | null) => {
          audioTimeline.push(value === null ? 'srcObject:null' : 'srcObject:stream');
          if (value === null) audioErrorState = null;
          currentSrcObj = value;
        },
      });
      const audioPlaySpy = vi.fn(async () => {
        audioTimeline.push('play');
      });
      const audioPauseSpy = vi.fn(() => {
        audioTimeline.push('pause');
      });
      Object.defineProperty(audioEl, 'play', { configurable: true, value: audioPlaySpy });
      Object.defineProperty(audioEl, 'pause', { configurable: true, value: audioPauseSpy });
      Object.defineProperty(audioEl, 'paused', { configurable: true, value: false });

      const audioToggle = view.container.querySelector('.remote-desktop-audio-toggle') as HTMLButtonElement;
      expect(audioToggle).not.toBeNull();

      // Unmute via toggleAudio while audioEl.error is set -> synchronous gesture MUST clear srcObject=null -> re-attach audioStream BEFORE first play().
      audioTimeline.length = 0;
      await act(async () => {
        fireEvent.click(audioToggle);
        await Promise.resolve();
      });
      expect(audioEl.muted).toBe(false);
      // Synchronous toggleAudio click clears errored srcObject (null -> stream) BEFORE first play();
      // the post-render audio effect then also runs play() without re-clearing healthy srcObject.
      expect(audioTimeline).toEqual(['srcObject:null', 'srcObject:stream', 'play', 'play']);

      // Simulate autoplay block so retry button mounts, then error again and verify retryAudioPlay also clears srcObject=null -> audioStream BEFORE play().
      Object.defineProperty(audioEl, 'play', {
        configurable: true,
        value: vi.fn(async () => {
          audioTimeline.push('play-reject');
          throw new DOMException('blocked', 'NotAllowedError');
        }),
      });
      await act(async () => {
        fireEvent.click(audioToggle); // mute while !paused -> pause()
        await Promise.resolve();
      });
      expect(audioEl.muted).toBe(true);
      expect(audioTimeline).toContain('pause');

      await act(async () => {
        fireEvent.click(audioToggle); // unmute -> rejected play mounts retry button
        await Promise.resolve();
        await Promise.resolve();
      });
      const audioRetryBtn = view.container.querySelector('.remote-desktop-audio-retry') as HTMLButtonElement;
      expect(audioRetryBtn).not.toBeNull();

      audioErrorState = { code: 3 };
      audioTimeline.length = 0;
      Object.defineProperty(audioEl, 'play', { configurable: true, value: audioPlaySpy });
      await act(async () => {
        fireEvent.click(audioRetryBtn);
        await Promise.resolve();
      });
      expect(audioTimeline).toEqual(['srcObject:null', 'srcObject:stream', 'play']);
    } finally {
      HTMLVideoElement.prototype.requestVideoFrameCallback = origRvfc;
      clearRemoteDesktopBrowserDiagnostics(serverId);
    }
  });
});
