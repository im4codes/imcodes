import { isConstrainedMobileRuntime } from './native-platform.js';
import { isMobileDevice } from './mobile-device.js';

/**
 * Desktop/PC App renderer memory budgets and pure LRU helpers.
 *
 * Keeps desktop memory bounded (preventing V8/Oilpan pointer-compression OOMs
 * on long-running Electron / desktop browser sessions) without altering
 * constrained mobile runtime limits.
 */

/** Max sessions prewarmed from IndexedDB on desktop startup / server switch. */
export const DESKTOP_PREWARM_TARGET_LIMIT = 8;

/** Max hidden (non-open) sub-session windows kept mounted for fast tab switching on desktop. */
export const DESKTOP_MAX_HIDDEN_RETAINED_SUB_WINDOWS = 4;

/** Hidden retained sub-session windows kept after desktop background-trim / visibility hidden. */
export const DESKTOP_BACKGROUND_TRIM_HIDDEN_SUB_WINDOWS = 2;

/** Max same-server main panes (active + recent) kept resident on desktop in Workspace Aggregate mode. */
export const DESKTOP_MAX_SAME_SERVER_KEEPALIVE_PANES = 4;

/** Same-server main panes (active + 1 recent) kept resident after desktop background-trim. */
export const DESKTOP_BACKGROUND_TRIM_KEEPALIVE_PANES = 2;

/** Subscribed timeline tail retained after desktop background-trim / visibility hidden. */
export const DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL = 500;

/** Subscribed timeline tail retained after desktop memory-warning. */
export const DESKTOP_MEMORY_WARNING_HISTORY_TAIL = 250;

/** Max `timeline_snapshot:` keys kept per storage tier on desktop. */
export const DESKTOP_MAX_STORED_SNAPSHOT_KEYS = 64;

/** Steady-state in-memory chat image preview blob/ObjectURL cache cap on desktop. */
export const DESKTOP_IMAGE_CACHE_LIMIT = 96;

/** In-memory chat image preview cache cap after desktop background-trim. */
export const DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT = 64;

/** In-memory chat image preview cache cap after desktop memory-warning. */
export const DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT = 24;

/**
 * Move any ids from `idsToTouch` that are already present in `retained` to the
 * MRU tail of a new Set. Never inserts cold/unretained ids.
 */
export function touchExistingRetainedIds(
  retained: ReadonlySet<string>,
  idsToTouch?: Iterable<string>,
): Set<string> {
  const next = new Set(retained);
  if (!idsToTouch) return next;
  for (const id of idsToTouch) {
    if (next.delete(id)) {
      next.add(id);
    }
  }
  return next;
}

/**
 * Bound hidden (non-open) entries in an insertion-ordered retained-window Set
 * using LRU order (tail entries are most recently used).
 * Always preserves every id in `openIds`, and returns `retained` unchanged when
 * nothing needs to be evicted.
 */
export function pruneHiddenRetainedIds(
  retained: ReadonlySet<string>,
  openIds: ReadonlySet<string>,
  maxHidden: number,
): ReadonlySet<string> {
  const cap = Math.max(0, Math.floor(maxHidden));
  const hiddenIds: string[] = [];
  for (const id of retained) {
    if (!openIds.has(id)) hiddenIds.push(id);
  }
  if (hiddenIds.length <= cap) return retained;
  const keptHidden = new Set(cap > 0 ? hiddenIds.slice(-cap) : []);
  const next = new Set<string>();
  for (const id of retained) {
    if (openIds.has(id) || keptHidden.has(id)) next.add(id);
  }
  return next;
}

/**
 * Update an oldest-to-newest LRU list of pane keys so `activeKey` sits at the
 * tail and the total list length does not exceed `maxRecent`.
 * Returns `prev` unchanged (referential stability) when the result matches `prev`.
 */
export function updateRecentPaneKeys(
  prev: readonly string[],
  activeKey: string | null | undefined,
  maxRecent: number,
): readonly string[] {
  const cap = Math.max(0, Math.floor(maxRecent));
  let next: string[];
  if (!activeKey) {
    if (cap === 0) return prev.length === 0 ? prev : [];
    if (prev.length <= cap) return prev;
    next = prev.slice(-cap);
  } else if (cap === 0) {
    next = [];
  } else {
    next = prev.filter((key) => key !== activeKey);
    next.push(activeKey);
    if (next.length > cap) {
      next = next.slice(-cap);
    }
  }
  if (next.length === prev.length && next.every((key, i) => key === prev[i])) {
    return prev;
  }
  return next;
}

/** Periodic background trim interval for desktop browsers (works without `performance.memory`). */
export const BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS = 5 * 60 * 1000;

/** Polling interval for Chromium/Electron `performance.memory` checks. */
export const BROWSER_MEMORY_POLL_INTERVAL_MS = 60 * 1000;

/** Minimum cooldown between repeated trims of the same level (soft→hard escalates immediately). */
export const BROWSER_MEMORY_TRIM_COOLDOWN_MS = 60 * 1000;

/** Soft pressure thresholds (trigger `imcodes:background-trim`). */
export const BROWSER_MEMORY_SOFT_BYTES = 512 * 1024 * 1024;
export const BROWSER_MEMORY_SOFT_RATIO = 0.5;

/** Hard pressure thresholds (trigger `imcodes:memory-warning`). */
export const BROWSER_MEMORY_HARD_BYTES = 900 * 1024 * 1024;
export const BROWSER_MEMORY_HARD_RATIO = 0.7;

export interface BrowserMemorySample {
  usedJSHeapSize: number;
  jsHeapSizeLimit?: number;
}

export type BrowserMemoryPressureLevel = 'none' | 'soft' | 'hard';

/** Classify a JS heap memory sample into none / soft / hard pressure. */
export function classifyBrowserMemoryPressure(
  sample: BrowserMemorySample | null | undefined,
): BrowserMemoryPressureLevel {
  if (!sample || typeof sample.usedJSHeapSize !== 'number' || !Number.isFinite(sample.usedJSHeapSize) || sample.usedJSHeapSize <= 0) {
    return 'none';
  }
  const limit = sample.jsHeapSizeLimit;
  const ratio = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? sample.usedJSHeapSize / limit
    : 0;
  if (sample.usedJSHeapSize >= BROWSER_MEMORY_HARD_BYTES || ratio >= BROWSER_MEMORY_HARD_RATIO) {
    return 'hard';
  }
  if (sample.usedJSHeapSize >= BROWSER_MEMORY_SOFT_BYTES || ratio >= BROWSER_MEMORY_SOFT_RATIO) {
    return 'soft';
  }
  return 'none';
}

function readDefaultBrowserMemory(): BrowserMemorySample | undefined {
  const perf = typeof performance !== 'undefined'
    ? (performance as Performance & { memory?: BrowserMemorySample })
    : undefined;
  return perf?.memory;
}

function isDefaultMobileRuntime(): boolean {
  return isConstrainedMobileRuntime() || isMobileDevice();
}

/**
 * Install the desktop browser memory watchdog emitting `imcodes:background-trim`
 * and `imcodes:memory-warning`. Complete no-op on constrained mobile runtimes
 * and mobile browsers (phones/tablets).
 */
export function installBrowserMemoryWatchdog(options?: {
  targetWindow?: Window;
  isMobileRuntime?: () => boolean;
  readMemory?: () => BrowserMemorySample | undefined;
  now?: () => number;
}): () => void {
  const isMobile = options?.isMobileRuntime ?? isDefaultMobileRuntime;
  if (isMobile()) return () => {};
  const targetWin = options?.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!targetWin) return () => {};

  const readMemory = options?.readMemory ?? readDefaultBrowserMemory;
  const getNow = options?.now ?? (() => Date.now());
  let lastSoftTrimAt = Number.NEGATIVE_INFINITY;
  let lastHardTrimAt = Number.NEGATIVE_INFINITY;

  const dispatchSoft = () => {
    const t = getNow();
    if (t - lastSoftTrimAt < BROWSER_MEMORY_TRIM_COOLDOWN_MS) return;
    if (t - lastHardTrimAt < BROWSER_MEMORY_TRIM_COOLDOWN_MS) return;
    lastSoftTrimAt = t;
    targetWin.dispatchEvent(new CustomEvent('imcodes:background-trim'));
  };

  const dispatchHard = () => {
    const t = getNow();
    if (t - lastHardTrimAt < BROWSER_MEMORY_TRIM_COOLDOWN_MS) return;
    lastHardTrimAt = t;
    targetWin.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
  };

  const periodicTimer = targetWin.setInterval(dispatchSoft, BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS);
  const hasMemoryApi = Boolean(options?.readMemory || readDefaultBrowserMemory());
  const pollTimer = hasMemoryApi
    ? targetWin.setInterval(() => {
        const level = classifyBrowserMemoryPressure(readMemory());
        if (level === 'hard') {
          dispatchHard();
        } else if (level === 'soft') {
          dispatchSoft();
        }
      }, BROWSER_MEMORY_POLL_INTERVAL_MS)
    : undefined;

  return () => {
    targetWin.clearInterval(periodicTimer);
    if (pollTimer !== undefined) {
      targetWin.clearInterval(pollTimer);
    }
  };
}
