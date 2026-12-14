export const SPLASH_COLD_LAUNCH_MIN_PAINT_MS = 2000;
export const SPLASH_WARM_RESTORE_MIN_PAINT_MS = 0;
export const SPLASH_COLD_EXIT_MS = 80;
export const SPLASH_COLD_BOOT_SESSION_KEY = 'imcodes_splash_cold_booted';

export interface SplashExitTiming {
  minPaintMs: number;
  exitMs: number;
  immediate: boolean;
}

export interface SplashRuntimeWindow {
  __imcodesSplashWarmRestore?: boolean;
  __imcodesAndroidSplashBridge?: {
    consumeWarmRestore?: () => boolean;
  };
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem'>;
  performance?: Pick<Performance, 'getEntriesByType'>;
}

export interface ResolveSplashExitTimingOptions {
  nativeCallback?: boolean;
  isNativeMobile: boolean;
  win?: SplashRuntimeWindow | null;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  perf?: Pick<Performance, 'getEntriesByType'> | null;
}

function readAndConsumeNativeWarmRestore(win: SplashRuntimeWindow | null): boolean {
  if (!win) return false;
  let warmRestore = false;
  if (win.__imcodesSplashWarmRestore === true) {
    warmRestore = true;
  }
  try {
    delete win.__imcodesSplashWarmRestore;
  } catch {
    win.__imcodesSplashWarmRestore = undefined;
  }
  try {
    if (win.__imcodesAndroidSplashBridge?.consumeWarmRestore?.() === true) {
      warmRestore = true;
    }
  } catch {
    // Ignore native bridge errors
  }
  return warmRestore;
}

function readNavigationReload(perf: Pick<Performance, 'getEntriesByType'> | null): boolean {
  if (!perf || typeof perf.getEntriesByType !== 'function') return false;
  try {
    const entries = perf.getEntriesByType('navigation') as Array<{ type?: string }>;
    return entries?.[0]?.type === 'reload';
  } catch {
    return false;
  }
}

function markColdBootSession(storage: Pick<Storage, 'getItem' | 'setItem'> | null): void {
  if (!storage) return;
  try {
    storage.setItem(SPLASH_COLD_BOOT_SESSION_KEY, '1');
  } catch {
    // Ignore storage access failures in restricted environments
  }
}

/**
 * Resolves HTML splash display timing for the current page load.
 * Must be called once per page/app lifecycle and locked in a ref so Effect
 * re-runs do not re-read the newly written sessionStorage marker.
 *
 * - True mobile native cold launch: 2000ms min paint + 80ms exit fade.
 * - All warm restores, reloads, native callbacks, and desktop/web loads: 0ms immediate exit.
 */
export function resolveSplashExitTiming(opts: ResolveSplashExitTimingOptions): SplashExitTiming {
  const win = opts.win !== undefined
    ? opts.win
    : (typeof window !== 'undefined' ? (window as SplashRuntimeWindow) : null);

  if (opts.nativeCallback === true) {
    return {
      minPaintMs: SPLASH_WARM_RESTORE_MIN_PAINT_MS,
      exitMs: 0,
      immediate: true,
    };
  }

  const nativeWarmRestore = readAndConsumeNativeWarmRestore(win);

  if (!opts.isNativeMobile) {
    return {
      minPaintMs: SPLASH_WARM_RESTORE_MIN_PAINT_MS,
      exitMs: 0,
      immediate: true,
    };
  }

  const storage = opts.storage !== undefined
    ? opts.storage
    : (win?.sessionStorage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null));

  let alreadyColdBooted = false;
  if (storage) {
    try {
      alreadyColdBooted = storage.getItem(SPLASH_COLD_BOOT_SESSION_KEY) === '1';
    } catch {
      alreadyColdBooted = false;
    }
  }

  const perf = opts.perf !== undefined
    ? opts.perf
    : (win?.performance ?? (typeof performance !== 'undefined' ? performance : null));
  const isNavigationReload = readNavigationReload(perf);

  if (nativeWarmRestore || alreadyColdBooted || isNavigationReload) {
    if (!alreadyColdBooted) {
      markColdBootSession(storage);
    }
    return {
      minPaintMs: SPLASH_WARM_RESTORE_MIN_PAINT_MS,
      exitMs: 0,
      immediate: true,
    };
  }

  markColdBootSession(storage);
  return {
    minPaintMs: SPLASH_COLD_LAUNCH_MIN_PAINT_MS,
    exitMs: SPLASH_COLD_EXIT_MS,
    immediate: false,
  };
}

/**
 * Direct-entry pages bypass the main App splash lifecycle. Remove the static
 * HTML splash as soon as their first layout commits so their own loading and
 * error states can remain visible.
 */
export function dismissHtmlSplashForDirectEntry(): void {
  document.getElementById('splash')?.remove();
}
