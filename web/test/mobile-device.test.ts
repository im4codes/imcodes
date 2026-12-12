import { describe, expect, it, vi } from 'vitest';
import {
  FOLDABLE_EXPANDED_MIN_WIDTH,
  isExpandedMobileViewport,
  isMobileDevice,
  isMobileLayout,
  subscribeDeviceLayoutChange,
} from '../src/mobile-device.js';
import { NATIVE_HOST_EVENT } from '../src/native-platform.js';

describe('shared mobile layout detection', () => {
  it.each([
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 390, false, 5],
    ['Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8)', 412, false, 5],
    ['iPadOS desktop UA', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15', 1024, false, 5],
    ['desktop site on phone', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128 Safari/537.36', 390, false, 0],
    ['native Capacitor', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', 1280, true, 0],
  ])('%s is mobile', (_label, userAgent, width, native, maxTouchPoints) => {
    expect(isMobileLayout({ userAgent, width, native, maxTouchPoints, pointerCoarse: width <= 720 })).toBe(true);
  });

  it('treats an iPadOS desktop UA as mobile but a real desktop as desktop', () => {
    expect(isMobileLayout({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15',
      width: 1280,
      maxTouchPoints: 5,
      pointerCoarse: false,
    })).toBe(true);
    expect(isMobileLayout({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128 Safari/537.36',
      width: 1280,
      maxTouchPoints: 0,
      pointerCoarse: false,
    })).toBe(false);
  });

  it('recognizes a touch device independently of viewport width', () => {
    expect(isMobileLayout({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', width: 800, pointerCoarse: true, maxTouchPoints: 1 })).toBe(true);
    expect(isMobileDevice({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', width: 1280, pointerCoarse: true, maxTouchPoints: 1 })).toBe(true);
  });

  it('keeps a narrow fine-pointer desktop in the desktop app shell', () => {
    const desktop = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', width: 600, pointerCoarse: false, maxTouchPoints: 0 };
    expect(isMobileDevice(desktop)).toBe(false);
    expect(isMobileLayout(desktop)).toBe(true);
  });

  it('recognizes desktop-site phones through touch without using width', () => {
    expect(isMobileDevice({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', width: 1024, pointerCoarse: true, maxTouchPoints: 5 })).toBe(true);
  });

  it('keeps coarse touchscreen Windows PCs and Electron PC App shells in the desktop shell', () => {
    // Windows 2-in-1 / tablet mode Chromium reports Windows NT + Win32 + coarse + maxTouchPoints > 0
    const winTouchTabletMode = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
      platform: 'Win32',
      userAgentDataPlatform: 'Windows',
      width: 1280,
      pointerCoarse: true,
      hoverFinePointer: false,
      maxTouchPoints: 10,
    };
    expect(isMobileDevice(winTouchTabletMode)).toBe(false);
    expect(isMobileLayout(winTouchTabletMode)).toBe(false);

    // Electron PC App with preload bridge or Electron UA stays desktop even with coarse + touch on Linux/Windows/macOS
    for (const pcAppEnv of [
      {
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
        pcApp: { isElectron: true },
      },
      {
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Electron/34.0.0 Safari/537.36',
        platform: 'Linux x86_64',
      },
      {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Electron/34.0.0 Safari/537.36',
        platform: 'MacIntel',
        pcApp: { isElectron: true },
      },
    ]) {
      expect(isMobileDevice({
        ...pcAppEnv,
        width: 1280,
        pointerCoarse: true,
        hoverFinePointer: false,
        maxTouchPoints: 10,
      })).toBe(false);
    }

    // Real mobile UAs & native iOS/Android still return true
    expect(isMobileDevice({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)',
      pointerCoarse: true,
      maxTouchPoints: 5,
    })).toBe(true);
    expect(isMobileDevice({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15',
      pointerCoarse: false,
      maxTouchPoints: 5,
    })).toBe(true);
  });

  it('keeps Capacitor iOS running on macOS in the desktop shell while keeping real iOS/Android mobile', () => {
    // Mac Designed-for-iPad with Swift nativeHost signal (even if WebKit reports iPad UA and narrow width)
    const macAppNarrow = {
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
      native: true,
      nativePlatform: 'ios',
      platform: 'iPad',
      maxTouchPoints: 0,
      width: 600,
      nativeHost: { isMacDesktop: true, pageZoomApplied: true },
    };
    expect(isMobileDevice(macAppNarrow)).toBe(false);
    expect(isMobileLayout(macAppNarrow)).toBe(true);
    expect(isMobileLayout({ ...macAppNarrow, width: 1280 })).toBe(false);

    // Mac Designed-for-iPad fallback without nativeHost global (older native binary / MacIntel)
    expect(isMobileDevice({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
      native: true,
      nativePlatform: 'ios',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      width: 1280,
    })).toBe(false);

    // Real iPhone & real iPad (including desktop UA & trackpad) stay mobile
    expect(isMobileDevice({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      native: true,
      nativePlatform: 'ios',
      platform: 'iPhone',
      maxTouchPoints: 5,
      width: 390,
      nativeHost: { isMacDesktop: false, pageZoomApplied: false },
    })).toBe(true);

    expect(isMobileDevice({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15',
      native: true,
      nativePlatform: 'ios',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      hoverFinePointer: true,
      width: 1180,
    })).toBe(true);

    // Android native stays mobile
    expect(isMobileDevice({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)',
      native: true,
      nativePlatform: 'android',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      width: 1080,
    })).toBe(true);
  });

  it('subscribes to native-host, pointer media queries, and optional resize with full cleanup', () => {
    const mqListeners = new Map<string, Set<() => void>>();
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: (_ev: string, fn: () => void) => {
          const set = mqListeners.get(query) ?? new Set<() => void>();
          set.add(fn);
          mqListeners.set(query, set);
        },
        removeEventListener: (_ev: string, fn: () => void) => {
          mqListeners.get(query)?.delete(fn);
        },
      }),
    });

    try {
      const fullListener = vi.fn();
      const unsubFull = subscribeDeviceLayoutChange(fullListener);
      window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
      window.dispatchEvent(new Event('resize'));
      mqListeners.get('(hover: hover) and (pointer: fine)')?.forEach((fn) => fn());
      mqListeners.get('(pointer: coarse)')?.forEach((fn) => fn());
      mqListeners.get('(max-width: 720px)')?.forEach((fn) => fn());
      expect(fullListener).toHaveBeenCalledTimes(5);

      unsubFull();
      window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
      window.dispatchEvent(new Event('resize'));
      expect(fullListener).toHaveBeenCalledTimes(5);

      const noResizeListener = vi.fn();
      const unsubNoResize = subscribeDeviceLayoutChange(noResizeListener, { includeResize: false });
      window.dispatchEvent(new Event('resize'));
      expect(noResizeListener).not.toHaveBeenCalled();
      window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
      expect(noResizeListener).toHaveBeenCalledTimes(1);
      unsubNoResize();

      // Missing matchMedia still subscribes to native-host without throwing
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: undefined });
      const fallbackListener = vi.fn();
      const unsubFallback = subscribeDeviceLayoutChange(fallbackListener);
      window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
      expect(fallbackListener).toHaveBeenCalledTimes(1);
      unsubFallback();
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });
    }
  });

  it('detects unfolded foldable / expanded mobile viewports without changing isMobileDevice or desktop shells', () => {
    const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)';
    const desktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/537.36 Chrome/134 Safari/537.36';

    expect(FOLDABLE_EXPANDED_MIN_WIDTH).toBe(720);

    // Folded outer screen (390px) -> mobile device, not expanded
    expect(isMobileDevice({ userAgent: iphoneUa, width: 390, maxTouchPoints: 5, pointerCoarse: true })).toBe(true);
    expect(isExpandedMobileViewport({ userAgent: iphoneUa, width: 390, maxTouchPoints: 5, pointerCoarse: true })).toBe(false);
    expect(isExpandedMobileViewport({ userAgent: iphoneUa, width: 719, maxTouchPoints: 5, pointerCoarse: true })).toBe(false);

    // Unfolded inner screen (720px..860px) -> mobile device AND expanded
    expect(isMobileDevice({ userAgent: iphoneUa, width: 780, maxTouchPoints: 5, pointerCoarse: true })).toBe(true);
    expect(isExpandedMobileViewport({ userAgent: iphoneUa, width: 720, maxTouchPoints: 5, pointerCoarse: true })).toBe(true);
    expect(isExpandedMobileViewport({ userAgent: iphoneUa, width: 780, maxTouchPoints: 5, pointerCoarse: true })).toBe(true);
    expect(isExpandedMobileViewport({ userAgent: iphoneUa, width: 860, maxTouchPoints: 5, pointerCoarse: true })).toBe(true);

    // Narrow and wide fine-pointer desktops stay false
    expect(isExpandedMobileViewport({ userAgent: desktopUa, width: 600, maxTouchPoints: 0, pointerCoarse: false })).toBe(false);
    expect(isExpandedMobileViewport({ userAgent: desktopUa, width: 1280, maxTouchPoints: 0, pointerCoarse: false })).toBe(false);

    // Mac Catalyst / Designed-for-iPad stays desktop (never expanded mobile)
    expect(isExpandedMobileViewport({
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
      native: true,
      nativePlatform: 'ios',
      platform: 'iPad',
      maxTouchPoints: 0,
      width: 1280,
      nativeHost: { isMacDesktop: true, pageZoomApplied: true },
    })).toBe(false);
  });
});
