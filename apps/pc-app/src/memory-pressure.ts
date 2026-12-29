/**
 * Lightweight Electron main-process renderer memory pressure watchdog.
 *
 * Polls `app.getAppMetrics()` for the main window renderer PID (`workingSetSize`
 * in KiB) and proactively dispatches `imcodes:background-trim` (soft threshold)
 * or `imcodes:memory-warning` (hard threshold) into trusted renderer pages so
 * caches can trim before V8/Oilpan hits Chromium's ~4 GB fatal crash ceiling.
 */
export const DEFAULT_MEMORY_POLL_INTERVAL_MS = 30_000;
/** Electron `ProcessMetric.memory.workingSetSize` is reported in KiB. */
export const SOFT_TRIM_THRESHOLD_KIB = 1_200 * 1024;
export const HARD_WARNING_THRESHOLD_KIB = 1_800 * 1024;
export const MEMORY_PRESSURE_COOLDOWN_MS = 60_000;

export const MEMORY_TRIM_EVENT_NAME = 'imcodes:background-trim' as const;
export const MEMORY_WARNING_EVENT_NAME = 'imcodes:memory-warning' as const;

export type MemoryPressureLevel = 'soft' | 'hard';

export interface ProcessMetricLike {
  pid: number;
  type?: string;
  memory?: {
    workingSetSize?: number;
  };
}

export interface MemoryPressureFrameLike {
  readonly origin?: string;
  readonly url?: string;
  readonly osProcessId?: number;
  readonly detached?: boolean;
  isDestroyed?(): boolean;
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface MemoryPressureWindowLike {
  isDestroyed(): boolean;
  webContents: {
    getOSProcessId?(): number;
    isCrashed?(): boolean;
    isDestroyed?(): boolean;
    isLoadingMainFrame?(): boolean;
    mainFrame?: MemoryPressureFrameLike | null;
  };
}

export interface MemoryPressureTimerHandle {
  unref?: () => void;
}

export interface PcAppMemoryPressureMonitorOptions {
  getAppMetrics: () => ProcessMetricLike[];
  getMainWindow: () => MemoryPressureWindowLike | null;
  getTrustedOrigin: () => string | null;
  log?: (message: string) => void;
  pollIntervalMs?: number;
  softThresholdKiB?: number;
  hardThresholdKiB?: number;
  cooldownMs?: number;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => MemoryPressureTimerHandle;
  clearIntervalFn?: (handle: MemoryPressureTimerHandle) => void;
}

function normalizeHttpOrigin(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export interface PcAppMemoryPressureMonitor {
  start(): void;
  checkNow(): MemoryPressureLevel | null;
  dispose(): void;
}

export function createPcAppMemoryPressureMonitor(
  options: PcAppMemoryPressureMonitorOptions,
): PcAppMemoryPressureMonitor {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_MEMORY_POLL_INTERVAL_MS;
  const softThresholdKiB = options.softThresholdKiB ?? SOFT_TRIM_THRESHOLD_KIB;
  const hardThresholdKiB = options.hardThresholdKiB ?? HARD_WARNING_THRESHOLD_KIB;
  const cooldownMs = options.cooldownMs ?? MEMORY_PRESSURE_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());
  const setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));

  let timer: MemoryPressureTimerHandle | null = null;
  let disposed = false;
  let lastSoftAt: number | null = null;
  let lastHardAt: number | null = null;

  const checkNow = (): MemoryPressureLevel | null => {
    if (disposed) return null;

    const trustedOrigin = normalizeHttpOrigin(options.getTrustedOrigin());
    if (!trustedOrigin) return null;

    const win = options.getMainWindow();
    if (!win || win.isDestroyed()) return null;

    const wc = win.webContents;
    if (!wc || wc.isDestroyed?.() || wc.isCrashed?.()) return null;
    // Skip polling while the main frame is navigating so we never schedule a
    // script while a recovery/welcome/untrusted page is about to commit.
    if (wc.isLoadingMainFrame?.()) return null;

    // Bind strictly to the confirmed `WebFrameMain` instance rather than
    // `WebContents.executeJavaScript`, which suspends during navigation and
    // executes against whichever document finishes loading next.
    const mainFrame = wc.mainFrame;
    if (!mainFrame || mainFrame.isDestroyed?.() || mainFrame.detached) return null;
    if (typeof mainFrame.executeJavaScript !== 'function') return null;

    const frameOrigin = normalizeHttpOrigin(mainFrame.origin);
    const frameUrlOrigin = normalizeHttpOrigin(mainFrame.url);
    if (frameOrigin !== trustedOrigin || frameUrlOrigin !== trustedOrigin) return null;

    const pid = wc.getOSProcessId?.();
    if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return null;
    if (typeof mainFrame.osProcessId === 'number' && mainFrame.osProcessId > 0 && mainFrame.osProcessId !== pid) {
      return null;
    }

    let metrics: ProcessMetricLike[];
    try {
      metrics = options.getAppMetrics();
    } catch {
      return null;
    }
    if (!Array.isArray(metrics)) return null;

    const metric = metrics.find((entry) => entry && entry.pid === pid);
    const workingSetKiB = metric?.memory?.workingSetSize;
    if (typeof workingSetKiB !== 'number' || !Number.isFinite(workingSetKiB) || workingSetKiB < 0) {
      return null;
    }

    let level: MemoryPressureLevel | null = null;
    if (workingSetKiB >= hardThresholdKiB) {
      level = 'hard';
    } else if (workingSetKiB >= softThresholdKiB) {
      level = 'soft';
    }
    if (!level) return null;

    const ts = now();
    if (level === 'hard') {
      if (lastHardAt !== null && ts - lastHardAt < cooldownMs) return null;
      lastHardAt = ts;
      lastSoftAt = ts;
    } else {
      if (lastSoftAt !== null && ts - lastSoftAt < cooldownMs) return null;
      lastSoftAt = ts;
    }

    const eventName = level === 'hard' ? MEMORY_WARNING_EVENT_NAME : MEMORY_TRIM_EVENT_NAME;
    const workingSetMiB = Math.round(workingSetKiB / 1024);
    options.log?.(
      `[memory-pressure] level=${level} pid=${pid} workingSet=${workingSetMiB}MiB event=${eventName}`,
    );

    // Re-check origin inside the evaluated script as defense-in-depth against
    // same-process document swaps between queueing and execution.
    const script = `if (window.location && window.location.origin === ${JSON.stringify(trustedOrigin)}) { window.dispatchEvent(new Event(${JSON.stringify(eventName)})); }`;
    try {
      const pending = mainFrame.executeJavaScript(script, false);
      if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
        (pending as Promise<unknown>).catch(() => {
          // Swallow transient navigation / renderer teardown rejections.
        });
      }
    } catch {
      // Swallow synchronous executeJavaScript errors (e.g. crashed/destroyed race).
    }
    return level;
  };

  const start = (): void => {
    if (disposed || timer !== null) return;
    timer = setIntervalFn(() => {
      checkNow();
    }, pollIntervalMs);
    timer.unref?.();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  };

  return { start, checkNow, dispose };
}
