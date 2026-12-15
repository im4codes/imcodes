import { describe, expect, it, vi } from 'vitest';
import {
  SPLASH_COLD_BOOT_SESSION_KEY,
  SPLASH_COLD_EXIT_MS,
  SPLASH_COLD_LAUNCH_MIN_PAINT_MS,
  SPLASH_WARM_RESTORE_MIN_PAINT_MS,
  dismissHtmlSplashForDirectEntry,
  hasPrePaintSplashSkip,
  resolveSplashExitTiming,
  type SplashRuntimeWindow,
} from '../src/html-splash.js';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    snapshot: () => Object.fromEntries(store.entries()),
  };
}

describe('resolveSplashExitTiming', () => {
  it('returns 2000ms + 80ms fade for mobile native cold launch and records the session marker', () => {
    const storage = createMemoryStorage();
    const timing = resolveSplashExitTiming({
      isNativeMobile: true,
      nativeCallback: false,
      win: {},
      storage,
      perf: { getEntriesByType: () => [{ type: 'navigate' } as PerformanceEntry] },
    });

    expect(timing).toEqual({
      minPaintMs: SPLASH_COLD_LAUNCH_MIN_PAINT_MS,
      exitMs: SPLASH_COLD_EXIT_MS,
      immediate: false,
    });
    expect(timing.minPaintMs).toBe(2000);
    expect(timing.exitMs).toBe(80);
    expect(storage.snapshot()).toEqual({ [SPLASH_COLD_BOOT_SESSION_KEY]: '1' });
  });

  it('returns 0ms immediate exit on intra-session reload when sessionStorage marker is already present', () => {
    const storage = createMemoryStorage({ [SPLASH_COLD_BOOT_SESSION_KEY]: '1' });
    const timing = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {},
      storage,
      perf: { getEntriesByType: () => [{ type: 'navigate' } as PerformanceEntry] },
    });

    expect(timing).toEqual({
      minPaintMs: SPLASH_WARM_RESTORE_MIN_PAINT_MS,
      exitMs: 0,
      immediate: true,
    });
  });

  it('returns 0ms immediate exit when navigation type is reload and populates sessionStorage marker', () => {
    const storage = createMemoryStorage();
    const timing = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {},
      storage,
      perf: { getEntriesByType: () => [{ type: 'reload' } as PerformanceEntry] },
    });

    expect(timing).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });
    expect(storage.snapshot()).toEqual({ [SPLASH_COLD_BOOT_SESSION_KEY]: '1' });
  });

  it('returns 0ms immediate exit when iOS __imcodesSplashWarmRestore is set and consumes the flag', () => {
    const storage = createMemoryStorage();
    const win: SplashRuntimeWindow = { __imcodesSplashWarmRestore: true };
    const timing = resolveSplashExitTiming({
      isNativeMobile: true,
      win,
      storage,
      perf: { getEntriesByType: () => [{ type: 'navigate' } as PerformanceEntry] },
    });

    expect(timing).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });
    expect(win.__imcodesSplashWarmRestore).toBeUndefined();
    expect(storage.snapshot()).toEqual({ [SPLASH_COLD_BOOT_SESSION_KEY]: '1' });
  });

  it('returns 0ms immediate exit when Android __imcodesAndroidSplashBridge reports warm restore once', () => {
    const storage = createMemoryStorage();
    let pending = true;
    const win: SplashRuntimeWindow = {
      __imcodesAndroidSplashBridge: {
        consumeWarmRestore: () => {
          const val = pending;
          pending = false;
          return val;
        },
      },
    };

    const timing = resolveSplashExitTiming({
      isNativeMobile: true,
      win,
      storage,
      perf: { getEntriesByType: () => [] },
    });

    expect(timing).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });
    expect(pending).toBe(false);
    expect(storage.snapshot()).toEqual({ [SPLASH_COLD_BOOT_SESSION_KEY]: '1' });
  });

  it('returns 0ms immediate exit for nativeCallback without marking cold boot', () => {
    const storage = createMemoryStorage();
    const timing = resolveSplashExitTiming({
      isNativeMobile: true,
      nativeCallback: true,
      win: {},
      storage,
      perf: { getEntriesByType: () => [] },
    });

    expect(timing).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });
    expect(storage.snapshot()).toEqual({});
  });

  it('returns 0ms immediate exit for web / desktop shells and clears any stray warm-restore flag', () => {
    const storage = createMemoryStorage();
    const win: SplashRuntimeWindow = { __imcodesSplashWarmRestore: true };
    const timing = resolveSplashExitTiming({
      isNativeMobile: false,
      win,
      storage,
      perf: { getEntriesByType: () => [] },
    });

    expect(timing).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });
    expect(win.__imcodesSplashWarmRestore).toBeUndefined();
    expect(storage.snapshot()).toEqual({});
  });

  it('handles storage and performance API errors gracefully without throwing', () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const throwingPerf = {
      getEntriesByType: () => {
        throw new Error('Performance unavailable');
      },
    };

    const coldTiming = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {},
      storage: throwingStorage,
      perf: throwingPerf,
    });
    expect(coldTiming).toEqual({
      minPaintMs: 2000,
      exitMs: 80,
      immediate: false,
    });

    const warmTiming = resolveSplashExitTiming({
      isNativeMobile: true,
      win: { __imcodesSplashWarmRestore: true },
      storage: throwingStorage,
      perf: throwingPerf,
    });
    expect(warmTiming).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });
  });

  it('handles restricted property getters (sessionStorage / performance / warmRestore) without throwing', () => {
    const coldWithThrowingGetter = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {
        __imcodesSplashWarmRestore: false,
        get sessionStorage(): Storage {
          throw new DOMException('restricted', 'SecurityError');
        },
        get performance(): Performance {
          throw new DOMException('restricted', 'SecurityError');
        },
      },
    });
    expect(coldWithThrowingGetter).toEqual({
      minPaintMs: 2000,
      exitMs: 80,
      immediate: false,
    });

    const warmWithThrowingGetter = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {
        __imcodesSplashWarmRestore: true,
        get sessionStorage(): Storage {
          throw new DOMException('restricted', 'SecurityError');
        },
      },
    });
    expect(warmWithThrowingGetter).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });

    const reloadWithThrowingStorageGetter = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {
        get sessionStorage(): Storage {
          throw new DOMException('restricted', 'SecurityError');
        },
        performance: {
          getEntriesByType: () => [{ type: 'reload' } as PerformanceEntry],
        },
      },
    });
    expect(reloadWithThrowingStorageGetter).toEqual({
      minPaintMs: 0,
      exitMs: 0,
      immediate: true,
    });

    const throwingWarmRestoreGetter = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {
        get __imcodesSplashWarmRestore(): boolean {
          throw new DOMException('restricted', 'SecurityError');
        },
        get sessionStorage(): Storage {
          throw new DOMException('restricted', 'SecurityError');
        },
      },
    });
    expect(throwingWarmRestoreGetter).toEqual({
      minPaintMs: 2000,
      exitMs: 80,
      immediate: false,
    });
  });

  it('returns 0ms immediate exit when pre-paint index.html already marked imcodesSplashSkip=1 or splash-skip', () => {
    const storage = createMemoryStorage();
    const withDataset = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {},
      storage,
      perf: { getEntriesByType: () => [{ type: 'navigate' } as PerformanceEntry] },
      doc: {
        documentElement: {
          dataset: { imcodesSplashSkip: '1' },
        },
      },
    });
    expect(withDataset).toEqual({ minPaintMs: 0, exitMs: 0, immediate: true });
    expect(storage.snapshot()).toEqual({ [SPLASH_COLD_BOOT_SESSION_KEY]: '1' });

    const withClass = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {},
      storage: createMemoryStorage(),
      perf: { getEntriesByType: () => [] },
      doc: {
        documentElement: {
          classList: { contains: (cls: string) => cls === 'splash-skip' },
        },
      },
    });
    expect(withClass).toEqual({ minPaintMs: 0, exitMs: 0, immediate: true });

    const throwingDocGetter = resolveSplashExitTiming({
      isNativeMobile: true,
      win: {
        get document() {
          throw new DOMException('restricted', 'SecurityError');
        },
      },
      storage: createMemoryStorage(),
      perf: { getEntriesByType: () => [] },
    });
    expect(throwingDocGetter).toEqual({ minPaintMs: 2000, exitMs: 80, immediate: false });
  });
});

describe('dismissHtmlSplashForDirectEntry', () => {
  it('removes #splash element and marks splash-skip when present', () => {
    document.documentElement.classList.remove('splash-skip');
    delete document.documentElement.dataset.imcodesSplashSkip;
    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    dismissHtmlSplashForDirectEntry();
    expect(document.getElementById('splash')).toBeNull();
    expect(document.documentElement.classList.contains('splash-skip')).toBe(true);
    expect(document.documentElement.dataset.imcodesSplashSkip).toBe('1');
  });
});

describe('hasPrePaintSplashSkip', () => {
  it('checks both dataset.imcodesSplashSkip and splash-skip class safely without throwing on restricted getters', () => {
    expect(hasPrePaintSplashSkip({ documentElement: { dataset: { imcodesSplashSkip: '1' } } })).toBe(true);
    expect(hasPrePaintSplashSkip({ documentElement: { classList: { contains: (c: string) => c === 'splash-skip' } } })).toBe(true);
    expect(hasPrePaintSplashSkip({ documentElement: { dataset: {}, classList: { contains: () => false } } })).toBe(false);
    expect(hasPrePaintSplashSkip({
      documentElement: {
        get dataset(): Record<string, string | undefined> {
          throw new DOMException('restricted', 'SecurityError');
        },
        classList: { contains: (c: string) => c === 'splash-skip' },
      },
    })).toBe(true);
    expect(hasPrePaintSplashSkip(undefined, {
      get document() {
        throw new DOMException('restricted', 'SecurityError');
      },
    })).toBe(false);
  });
});
