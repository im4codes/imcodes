import { requestActiveTimelineRefresh } from './hooks/useTimeline.js';
import { notifyUploadAppStateChange } from './upload-suspend-wait.js';

export interface NativeAppStateApi {
  addListener(
    eventName: 'appStateChange',
    listenerFunc: (state: { isActive: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> | void }>;
}

export async function installNativeAppResumeRefresh(
  enabled: boolean,
  reconnectNow: (force: boolean) => void,
  appApi: NativeAppStateApi,
  onBackground?: () => void,
): Promise<() => void> {
  if (!enabled) return () => {};
  const handle = await appApi.addListener('appStateChange', ({ isActive }) => {
    notifyUploadAppStateChange(isActive);
    if (!isActive) {
      onBackground?.();
      return;
    }
    reconnectNow(true);
    requestActiveTimelineRefresh({ resetCooldowns: true });
  });
  return () => {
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
