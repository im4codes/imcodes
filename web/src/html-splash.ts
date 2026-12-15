export const SPLASH_COLD_LAUNCH_MIN_PAINT_MS = 2000;
export const SPLASH_WARM_RESTORE_MIN_PAINT_MS = 0;
export const SPLASH_COLD_EXIT_MS = 80;
export const SPLASH_COLD_BOOT_SESSION_KEY = 'imcodes_splash_cold_booted';

export interface SplashExitTiming {
  minPaintMs: number;
  exitMs: number;
  immediate: boolean;
}

export interface SplashRuntimeDocument {
  documentElement?: {
    dataset?: Record<string, string | undefined>;
    classList?: {
      contains?: (token: string) => boolean;
    };
  } | null;
}

export interface SplashRuntimeWindow {
  __imcodesSplashWarmRestore?: boolean;
  __imcodesAndroidSplashBridge?: {
    consumeWarmRestore?: () => boolean;
  };
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem'>;
  performance?: Pick<Performance, 'getEntriesByType'>;
  document?: SplashRuntimeDocument | null;
}

export interface ResolveSplashExitTimingOptions {
  nativeCallback?: boolean;
  isNativeMobile: boolean;
  win?: SplashRuntimeWindow | null;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  perf?: Pick<Performance, 'getEntriesByType'> | null;
  doc?: SplashRuntimeDocument | null;
}

function readAndConsumeNativeWarmRestore(win: SplashRuntimeWindow | null): boolean {
  if (!win) return false;
  let warmRestore = false;
  try {
    if (win.__imcodesSplashWarmRestore === true) {
      warmRestore = true;
    }
    try {
      delete win.__imcodesSplashWarmRestore;
    } catch {
      try {
        win.__imcodesSplashWarmRestore = undefined;
      } catch {
        // Ignore non-writable/throwing warm-restore property
      }
    }
  } catch {
    // Ignore restricted __imcodesSplashWarmRestore getter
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

function resolveSessionStorage(
  explicitStorage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  win: SplashRuntimeWindow | null,
  hasExplicitWin: boolean,
): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (explicitStorage !== undefined) return explicitStorage;
  try {
    if (hasExplicitWin) {
      return win?.sessionStorage ?? null;
    }
    return win?.sessionStorage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
  } catch {
    return null;
  }
}

function resolvePerformance(
  explicitPerf: Pick<Performance, 'getEntriesByType'> | null | undefined,
  win: SplashRuntimeWindow | null,
  hasExplicitWin: boolean,
): Pick<Performance, 'getEntriesByType'> | null {
  if (explicitPerf !== undefined) return explicitPerf;
  try {
    if (hasExplicitWin) {
      return win?.performance ?? null;
    }
    return win?.performance ?? (typeof performance !== 'undefined' ? performance : null);
  } catch {
    return null;
  }
}

function resolveRuntimeDocument(
  explicitDoc: SplashRuntimeDocument | null | undefined,
  win: SplashRuntimeWindow | null,
  hasExplicitWin: boolean,
): SplashRuntimeDocument | null {
  if (explicitDoc !== undefined) return explicitDoc;
  try {
    if (hasExplicitWin) {
      return win?.document ?? null;
    }
    return win?.document ?? (typeof document !== 'undefined' ? document : null);
  } catch {
    return null;
  }
}

function readPrePaintSplashSkip(doc: SplashRuntimeDocument | null): boolean {
  if (!doc) return false;
  let docEl: SplashRuntimeDocument['documentElement'] | undefined;
  try {
    docEl = doc.documentElement;
  } catch {
    return false;
  }
  if (!docEl) return false;
  try {
    if (docEl.dataset?.imcodesSplashSkip === '1') return true;
  } catch {
    // Ignore restricted dataset getter and fall back to classList check
  }
  try {
    return docEl.classList?.contains?.('splash-skip') === true;
  } catch {
    return false;
  }
}

export function hasPrePaintSplashSkip(
  doc?: SplashRuntimeDocument | null,
  win?: SplashRuntimeWindow | null,
): boolean {
  const hasExplicitWin = win !== undefined;
  let resolvedWin: SplashRuntimeWindow | null = null;
  if (hasExplicitWin) {
    resolvedWin = win ?? null;
  } else {
    try {
      resolvedWin = typeof window !== 'undefined' ? (window as SplashRuntimeWindow) : null;
    } catch {
      resolvedWin = null;
    }
  }
  const resolvedDoc = resolveRuntimeDocument(doc, resolvedWin, hasExplicitWin);
  return readPrePaintSplashSkip(resolvedDoc);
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
  const hasExplicitWin = opts.win !== undefined;
  let win: SplashRuntimeWindow | null = null;
  if (hasExplicitWin) {
    win = opts.win ?? null;
  } else {
    try {
      win = typeof window !== 'undefined' ? (window as SplashRuntimeWindow) : null;
    } catch {
      win = null;
    }
  }

  if (opts.nativeCallback === true) {
    return {
      minPaintMs: SPLASH_WARM_RESTORE_MIN_PAINT_MS,
      exitMs: 0,
      immediate: true,
    };
  }

  const nativeWarmRestore = readAndConsumeNativeWarmRestore(win);
  const doc = resolveRuntimeDocument(opts.doc, win, hasExplicitWin);
  const prePaintSkipped = readPrePaintSplashSkip(doc);

  if (!opts.isNativeMobile) {
    return {
      minPaintMs: SPLASH_WARM_RESTORE_MIN_PAINT_MS,
      exitMs: 0,
      immediate: true,
    };
  }

  const storage = resolveSessionStorage(opts.storage, win, hasExplicitWin);

  let alreadyColdBooted = false;
  if (storage) {
    try {
      alreadyColdBooted = storage.getItem(SPLASH_COLD_BOOT_SESSION_KEY) === '1';
    } catch {
      alreadyColdBooted = false;
    }
  }

  const perf = resolvePerformance(opts.perf, win, hasExplicitWin);
  const isNavigationReload = readNavigationReload(perf);

  if (nativeWarmRestore || prePaintSkipped || alreadyColdBooted || isNavigationReload) {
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
  try {
    const docEl = document.documentElement;
    docEl?.classList?.add('splash-skip');
    if (docEl?.dataset) docEl.dataset.imcodesSplashSkip = '1';
  } catch {
    // Ignore restricted document access
  }
  document.getElementById('splash')?.remove();
}
