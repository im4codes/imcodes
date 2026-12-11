import { requestActiveTimelineRefresh } from './hooks/useTimeline.js';
import { notifyUploadAppStateChange } from './upload-suspend-wait.js';

export interface NativeAppStateApi {
  addListener(
    eventName: 'appStateChange',
    listenerFunc: (state: { isActive: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> | void }>;
}

export function scheduleAfterForegroundPaint(task: () => void, fallbackMs = 60): () => void {
  if (typeof window === 'undefined') {
    task();
    return () => {};
  }
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return () => {};
  }
  const win = window as Window & {
    requestAnimationFrame?: (cb: FrameRequestCallback) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  let cancelled = false;
  let ran = false;
  let rafId: number | null = null;
  let fallbackTimerId: number | null = null;

  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      cancel();
    }
  };

  function cleanup() {
    if (rafId !== null) {
      win.cancelAnimationFrame?.(rafId);
      rafId = null;
    }
    if (fallbackTimerId !== null) {
      window.clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  }

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    cleanup();
  }

  function execute() {
    if (cancelled || ran) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      cancel();
      return;
    }
    ran = true;
    cleanup();
    task();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }
  fallbackTimerId = window.setTimeout(execute, fallbackMs);
  if (typeof win.requestAnimationFrame === 'function') {
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      if (cancelled || ran) return;
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        execute();
      });
    });
  }
  return cancel;
}

export async function installNativeAppResumeRefresh(
  enabled: boolean,
  reconnectNow: (force: boolean) => void,
  appApi: NativeAppStateApi,
  onBackground?: () => void,
): Promise<() => void> {
  if (!enabled) return () => {};
  let cancelPendingTimelineRefresh = () => {};
  const handle = await appApi.addListener('appStateChange', ({ isActive }) => {
    notifyUploadAppStateChange(isActive);
    if (!isActive) {
      cancelPendingTimelineRefresh();
      cancelPendingTimelineRefresh = () => {};
      onBackground?.();
      return;
    }
    reconnectNow(true);
    cancelPendingTimelineRefresh();
    cancelPendingTimelineRefresh = scheduleAfterForegroundPaint(() => {
      cancelPendingTimelineRefresh = () => {};
      requestActiveTimelineRefresh({ resetCooldowns: true });
    });
  });
  return () => {
    cancelPendingTimelineRefresh();
    cancelPendingTimelineRefresh = () => {};
    const result = handle.remove();
    if (result && typeof (result as Promise<void>).then === 'function') void result;
  };
}

/**
 * Stagger non-critical foreground-resume housekeeping work behind critical
 * WebSocket reconnect and active view painting, using `requestIdleCallback`
 * after a short delay when available and aborting cleanly if hidden again.
 */
export function scheduleDeferredResumeTask(task: () => void, delayMs = 250): () => void {
  if (typeof window === 'undefined') {
    task();
    return () => {};
  }
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  let cancelled = false;
  let idleId: number | null = null;
  let timerId: number | null = null;
  const run = () => {
    timerId = null;
    if (cancelled) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(() => {
        idleId = null;
        if (cancelled) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        task();
      }, { timeout: delayMs + 800 });
      return;
    }
    task();
  };
  timerId = window.setTimeout(run, delayMs);
  return () => {
    cancelled = true;
    if (timerId !== null) window.clearTimeout(timerId);
    if (idleId !== null) win.cancelIdleCallback?.(idleId);
  };
}
