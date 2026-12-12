/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchSpy = vi.hoisted(() => vi.fn());
const fetchTextTailSpy = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({
  fetchTimelineHistoryHttp: fetchSpy,
  fetchTimelineTextTailHttp: fetchTextTailSpy,
}));

import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { h } from 'preact';
import type { WsClient } from '../src/ws-client.js';
import {
  installNativeAppResumeRefresh,
  scheduleAfterForegroundPaint,
  scheduleDeferredResumeTask,
} from '../src/app-resume-refresh.js';
import {
  __resetTimelineCacheForTests,
  ingestTimelineEventForCache,
  useTimeline,
} from '../src/hooks/useTimeline.js';

describe('native app resume refresh chain', () => {
  beforeEach(() => {
    __resetTimelineCacheForTests();
    cleanup();
    fetchSpy.mockReset();
    fetchTextTailSpy.mockReset();
    fetchTextTailSpy.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('appStateChange -> active timeline refresh -> HTTP backfill fires for the mounted session', async () => {
    const sessionName = `deck_resume_chain_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const reconnectNow = vi.fn();
    const removeSpy = vi.fn();
    let appStateListener: ((state: { isActive: boolean }) => void) | null = null;

    fetchSpy.mockResolvedValue({ events: [], epoch: 1, hasMore: false, nextCursor: null });

    ingestTimelineEventForCache({
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }, serverId);

    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest: vi.fn(() => 'history-resume-chain'),
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe' }, String(events.length));
    }

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('1');
    });

    // Consume the mount-time backfill so the assertion below only counts
    // the native resume path.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    fetchSpy.mockClear();

    const removeListener = await installNativeAppResumeRefresh(
      true,
      reconnectNow,
      {
        addListener: async (_eventName, listener) => {
          appStateListener = listener;
          return { remove: removeSpy };
        },
      },
    );

    expect(appStateListener).not.toBeNull();

    await act(async () => {
      appStateListener?.({ isActive: true });
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(reconnectNow).toHaveBeenCalledWith(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // Resume MUST drop the lower bound. While the app was backgrounded it had no
    // session subscription, so the server discarded its timeline events outright
    // (no queue, no replay). Those events sit BELOW the local tail, so the old
    // `afterTs: <localTail>` request could never reach them — that is exactly the
    // "notification arrived but the chat is empty until I press ↻" bug. This test
    // asserts the resume chain fires; the cursor value it used to pin was just
    // whatever the tail-anchored implementation produced.
    expect(fetchSpy).toHaveBeenCalledWith(
      serverId,
      sessionName,
      expect.objectContaining({ afterTs: undefined }),
    );

    removeListener();
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('native resume still refreshes after the timeline remounts in the same resume window', async () => {
    const sessionName = `deck_resume_remount_${Date.now()}`;
    const serverId = `srv-remount-${Date.now()}`;
    const reconnectNow = vi.fn();
    let appStateListener: ((state: { isActive: boolean }) => void) | null = null;

    fetchSpy.mockResolvedValue({ events: [], epoch: 1, hasMore: false, nextCursor: null });

    ingestTimelineEventForCache({
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }, serverId);

    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest: vi.fn(() => 'history-resume-remount'),
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe' }, String(events.length));
    }

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = render(h(Probe));
    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('1');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    first.unmount();
    fetchSpy.mockClear();

    await installNativeAppResumeRefresh(
      true,
      reconnectNow,
      {
        addListener: async (_eventName, listener) => {
          appStateListener = listener;
          return { remove: vi.fn() };
        },
      },
    );

    await act(async () => {
      appStateListener?.({ isActive: true });
    });

    render(h(Probe));
    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('1');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(reconnectNow).toHaveBeenCalledWith(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // Same contract as above: a resume backfill carries no lower bound.
    expect(fetchSpy).toHaveBeenCalledWith(
      serverId,
      sessionName,
      expect.objectContaining({ afterTs: undefined }),
    );
  });

  it('calls onBackground when appStateChange emits isActive: false without reconnecting', async () => {
    const reconnectNow = vi.fn();
    const onBackground = vi.fn();
    let appStateListener: ((state: { isActive: boolean }) => void) | null = null;

    const removeListener = await installNativeAppResumeRefresh(
      true,
      reconnectNow,
      {
        addListener: async (_eventName, listener) => {
          appStateListener = listener;
          return { remove: vi.fn() };
        },
      },
      onBackground,
    );

    appStateListener?.({ isActive: false });
    expect(onBackground).toHaveBeenCalledTimes(1);
    expect(reconnectNow).not.toHaveBeenCalled();

    appStateListener?.({ isActive: true });
    expect(reconnectNow).toHaveBeenCalledWith(true);

    removeListener();
  });

  it('staggers non-critical visibility resume tasks cleanly and cancels if hidden or superseded', async () => {
    vi.useFakeTimers();
    const task = vi.fn();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    const cancelFirst = scheduleDeferredResumeTask(task, 250);
    // Not synchronous on the resume frame
    expect(task).not.toHaveBeenCalled();

    // Cancelled before firing (e.g. re-hidden or rapid visibility toggle)
    cancelFirst();
    await vi.advanceTimersByTimeAsync(1500);
    expect(task).not.toHaveBeenCalled();

    // Skips if document turns hidden before execution
    scheduleDeferredResumeTask(task, 250);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(task).not.toHaveBeenCalled();

    // Runs once visible after the stagger window
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    scheduleDeferredResumeTask(task, 250);
    await vi.advanceTimersByTimeAsync(249);
    expect(task).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('defers foreground timeline refresh behind first paint via scheduleAfterForegroundPaint and cancels on background', async () => {
    vi.useFakeTimers();
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const prevRaf = window.requestAnimationFrame;
    const prevCancelRaf = window.cancelAnimationFrame;
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

      // 1. rAF path: yields synchronously, fires right after frame commit
      const rafCallbacks = new Map<number, FrameRequestCallback>();
      let nextRafId = 1;
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.set(id, cb);
        return id;
      }) as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = ((id: number) => {
        rafCallbacks.delete(id);
      }) as typeof window.cancelAnimationFrame;

      const rafTask = vi.fn();
      scheduleAfterForegroundPaint(rafTask, 60);
      expect(rafTask).not.toHaveBeenCalled();
      expect(rafCallbacks.size).toBe(1);

      const [[id1, cb1]] = Array.from(rafCallbacks.entries());
      rafCallbacks.delete(id1);
      cb1(16);
      expect(rafTask).not.toHaveBeenCalled();
      expect(rafCallbacks.size).toBe(1);

      const [[id2, cb2]] = Array.from(rafCallbacks.entries());
      rafCallbacks.delete(id2);
      cb2(32);
      expect(rafTask).toHaveBeenCalledTimes(1);
      // Fallback timeout does not double-fire
      await vi.advanceTimersByTimeAsync(100);
      expect(rafTask).toHaveBeenCalledTimes(1);

      // 2. Fallback timer path when rAF is throttled/unavailable
      window.requestAnimationFrame = undefined as unknown as typeof window.requestAnimationFrame;
      const fallbackTask = vi.fn();
      scheduleAfterForegroundPaint(fallbackTask, 60);
      await vi.advanceTimersByTimeAsync(59);
      expect(fallbackTask).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fallbackTask).toHaveBeenCalledTimes(1);

      // 3. Auto-cancels when visibilitychange -> hidden fires before paint
      const hiddenCancelledTask = vi.fn();
      scheduleAfterForegroundPaint(hiddenCancelledTask, 60);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(200);
      expect(hiddenCancelledTask).not.toHaveBeenCalled();

      // 4. installNativeAppResumeRefresh keeps reconnectNow immediate while deferring timeline refresh until paint and cancelling on isActive:false
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      const reconnectNow = vi.fn();
      const refreshListener = vi.fn();
      window.addEventListener('deck:active-timeline-refresh', refreshListener);
      try {
        let appStateListener: ((state: { isActive: boolean }) => void) | null = null;
        const remove = await installNativeAppResumeRefresh(true, reconnectNow, {
          addListener: async (_name, listener) => {
            appStateListener = listener;
            return { remove: vi.fn() };
          },
        });

        appStateListener?.({ isActive: true });
        expect(reconnectNow).toHaveBeenCalledTimes(1);
        expect(refreshListener).not.toHaveBeenCalled();

        // Quickly background before paint -> pending timeline refresh is cancelled
        appStateListener?.({ isActive: false });
        await vi.advanceTimersByTimeAsync(200);
        expect(refreshListener).not.toHaveBeenCalled();

        // Next foreground stays visible -> timeline refresh fires after paint
        appStateListener?.({ isActive: true });
        expect(reconnectNow).toHaveBeenCalledTimes(2);
        expect(refreshListener).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60);
        expect(refreshListener).toHaveBeenCalledTimes(1);
        remove();
      } finally {
        window.removeEventListener('deck:active-timeline-refresh', refreshListener);
      }
    } finally {
      window.requestAnimationFrame = prevRaf;
      window.cancelAnimationFrame = prevCancelRaf;
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
    }
  });
});
