import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { ITheme } from 'xterm';
import {
  APP_THEME_DARK_META_COLOR,
  APP_THEME_DARK_PRO_META_COLOR,
  APP_THEME_LIGHT_META_COLOR,
  APP_THEME_MODE,
  APP_THEME_PREF_KEY,
  APP_THEME_STORAGE_KEY,
  normalizeAppThemeMode,
  RESOLVED_APP_THEME,
  resolveAppTheme,
  type AppThemeMode,
  type ResolvedAppTheme,
} from '@shared/theme.js';
import { useSyncedPreference } from './hooks/useSyncedPreference.js';

export const APP_THEME_EVENT = 'imcodes:appThemeChanged';
export const SYSTEM_LIGHT_MEDIA_QUERY = '(prefers-color-scheme: light)';
export type AppThemeChangeSource = 'user' | 'remote';

export const DARK_TERMINAL_THEME: Readonly<ITheme> = Object.freeze({
  background: '#0f0f13',
  foreground: '#e2e8f0',
  cursor: '#3b82f6',
  selectionBackground: '#1d4ed860',
});

export const LIGHT_TERMINAL_THEME: Readonly<ITheme> = Object.freeze({
  background: '#ffffff',
  foreground: '#0f172a',
  cursor: '#0284c7',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(2, 132, 199, 0.22)',
  black: '#0f172a',
  red: '#b91c1c',
  green: '#15803d',
  yellow: '#a16207',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#475569',
  brightBlack: '#64748b',
  brightRed: '#dc2626',
  brightGreen: '#16a34a',
  brightYellow: '#ca8a04',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#0f172a',
});

/** Return the xterm theme palette matching the active resolved theme without mutating dark defaults. */
export function resolveTerminalTheme(resolved: ResolvedAppTheme): ITheme {
  return resolved === RESOLVED_APP_THEME.LIGHT
    ? { ...LIGHT_TERMINAL_THEME }
    : { ...DARK_TERMINAL_THEME };
}

/** Check whether the OS currently prefers a light color scheme, defaulting to `false`. */
export function getSystemPrefersLight(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return Boolean(window.matchMedia(SYSTEM_LIGHT_MEDIA_QUERY)?.matches);
  } catch {
    return false;
  }
}

/** Read the persisted theme mode from localStorage, defaulting to `'system'` when unset or `'dark'` on storage failure. */
export function readAppThemeMode(): AppThemeMode {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return APP_THEME_MODE.DARK;
    return normalizeAppThemeMode(storage.getItem(APP_THEME_STORAGE_KEY));
  } catch {
    return APP_THEME_MODE.DARK;
  }
}

/** Resolve `<meta name="theme-color">` content for the active resolved theme and Pro unlock state. */
export function resolveThemeMetaColor(
  resolved: ResolvedAppTheme,
  proThemeUnlocked = false,
): string {
  if (resolved === RESOLVED_APP_THEME.LIGHT) {
    return APP_THEME_LIGHT_META_COLOR;
  }
  return proThemeUnlocked ? APP_THEME_DARK_PRO_META_COLOR : APP_THEME_DARK_META_COLOR;
}

function isCapacitorNativeRuntime(): boolean {
  try {
    const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    return cap?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}

/** Synchronize Capacitor native StatusBar style and background color when running on a native shell. */
export function syncNativeStatusBar(resolved: ResolvedAppTheme): void {
  if (!isCapacitorNativeRuntime()) return;
  void import('@capacitor/status-bar')
    .then(async ({ StatusBar, Style }) => {
      if (resolved === RESOLVED_APP_THEME.LIGHT) {
        await Promise.allSettled([
          Promise.resolve(StatusBar.setStyle({ style: Style.Light ?? Style.Dark })),
          Promise.resolve(StatusBar.setBackgroundColor({ color: APP_THEME_LIGHT_META_COLOR })),
        ]);
      } else {
        await Promise.allSettled([
          Promise.resolve(StatusBar.setStyle({ style: Style.Dark })),
          Promise.resolve(StatusBar.setBackgroundColor({ color: APP_THEME_DARK_PRO_META_COLOR })),
        ]);
      }
    })
    .catch(() => {});
}

/** Apply the resolved theme to `document.documentElement`, `<meta name="theme-color">`, and native StatusBar. */
export function applyAppTheme(
  mode: AppThemeMode,
  proThemeUnlocked?: boolean,
): ResolvedAppTheme {
  const resolved = resolveAppTheme(mode, getSystemPrefersLight());
  const doc = globalThis.document;
  if (doc) {
    const root = doc.documentElement;
    if (root?.dataset) {
      root.dataset.theme = resolved;
    }
    const effectivePro = proThemeUnlocked ?? Boolean(root?.classList?.contains('pro-unlocked'));
    const themeColorMeta = doc.querySelector?.('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', resolveThemeMetaColor(resolved, effectivePro));
    }
  }
  syncNativeStatusBar(resolved);
  try {
    const pcBridge = (globalThis as {
      __IMCODES_PC_APP__?: { theme?: { syncTheme?: (mode: AppThemeMode, resolved: ResolvedAppTheme) => void } };
    }).__IMCODES_PC_APP__?.theme;
    pcBridge?.syncTheme?.(normalizeAppThemeMode(mode), resolved);
  } catch {
    // Ignore optional desktop bridge errors in web/browser runtimes.
  }
  return resolved;
}

/** Persist and apply a new theme mode, broadcasting a custom event with update source to all active hooks. */
export function writeAppThemeMode(
  mode: AppThemeMode,
  source: AppThemeChangeSource = 'user',
): AppThemeMode {
  const normalized = normalizeAppThemeMode(mode);
  try {
    globalThis.localStorage?.setItem(APP_THEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota or SecurityError in restricted contexts.
  }
  applyAppTheme(normalized);
  try {
    globalThis.dispatchEvent?.(new CustomEvent(APP_THEME_EVENT, { detail: { mode: normalized, source } }));
  } catch {
    // Ignore environments without CustomEvent dispatch support.
  }
  return normalized;
}

/** Initialize theme state synchronously on app startup. */
export function initAppTheme(): ResolvedAppTheme {
  return applyAppTheme(readAppThemeMode());
}

/** Reactive Preact hook returning `{ mode, resolved, setMode }` synced across UI controls and system changes. */
export function useAppTheme(): {
  mode: AppThemeMode;
  resolved: ResolvedAppTheme;
  setMode: (next: AppThemeMode) => void;
} {
  const [mode, setModeState] = useState<AppThemeMode>(() => readAppThemeMode());
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() => getSystemPrefersLight());

  useEffect(() => {
    const syncState = () => {
      const nextMode = readAppThemeMode();
      const nextSystem = getSystemPrefersLight();
      setModeState(nextMode);
      setSystemPrefersLight(nextSystem);
      applyAppTheme(nextMode);
    };

    const onCustom = (e: Event) => {
      const detailMode = (e as CustomEvent<{ mode?: unknown }>).detail?.mode;
      const nextMode = detailMode !== undefined ? normalizeAppThemeMode(detailMode) : readAppThemeMode();
      setModeState(nextMode);
      applyAppTheme(nextMode);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === APP_THEME_STORAGE_KEY) {
        syncState();
      }
    };

    let mql: MediaQueryList | null = null;
    const onMediaChange = (event?: MediaQueryListEvent) => {
      const prefersLight = typeof event?.matches === 'boolean' ? event.matches : getSystemPrefersLight();
      setSystemPrefersLight(prefersLight);
      applyAppTheme(readAppThemeMode());
    };

    try {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        mql = window.matchMedia(SYSTEM_LIGHT_MEDIA_QUERY);
        if (mql) {
          if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', onMediaChange);
          } else if (typeof (mql as { addListener?: (cb: () => void) => void }).addListener === 'function') {
            (mql as { addListener: (cb: () => void) => void }).addListener(onMediaChange);
          }
        }
      }
    } catch {
      mql = null;
    }

    globalThis.addEventListener?.(APP_THEME_EVENT, onCustom);
    globalThis.addEventListener?.('storage', onStorage);
    syncState();

    return () => {
      globalThis.removeEventListener?.(APP_THEME_EVENT, onCustom);
      globalThis.removeEventListener?.('storage', onStorage);
      if (mql) {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', onMediaChange);
        } else if (typeof (mql as { removeListener?: (cb: () => void) => void }).removeListener === 'function') {
          (mql as { removeListener: (cb: () => void) => void }).removeListener(onMediaChange);
        }
      }
    };
  }, []);

  const setMode = useCallback((next: AppThemeMode) => {
    const written = writeAppThemeMode(next, 'user');
    setModeState(written);
  }, []);

  const resolved = resolveAppTheme(mode, systemPrefersLight);
  return { mode, resolved, setMode };
}

/**
 * Bidirectional cross-device preference sync for the root authenticated shell.
 * Keeps remote updates as `'remote'` mirrors (never writing stale local state back)
 * and persists only explicit `'user'` theme selections to the server.
 */
export function useAppThemeSync(userId: string | null | undefined, localScope: string): void {
  const [syncedAppTheme, setSyncedAppTheme, appThemeHydrated] = useSyncedPreference<AppThemeMode>(
    APP_THEME_PREF_KEY,
    readAppThemeMode(),
    0,
    localScope,
  );
  const userIdRef = useRef<string | null>(userId ?? null);
  userIdRef.current = userId ?? null;
  const syncedThemeRef = useRef<AppThemeMode>(syncedAppTheme);
  syncedThemeRef.current = syncedAppTheme;

  useEffect(() => {
    const onThemeChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ mode?: unknown; source?: AppThemeChangeSource }>).detail;
      if (detail?.source !== 'user') return;
      const nextMode = normalizeAppThemeMode(detail.mode);
      if (userIdRef.current && normalizeAppThemeMode(syncedThemeRef.current) !== nextMode) {
        setSyncedAppTheme(nextMode);
      }
    };
    globalThis.addEventListener?.(APP_THEME_EVENT, onThemeChanged);
    return () => {
      globalThis.removeEventListener?.(APP_THEME_EVENT, onThemeChanged);
    };
  }, [setSyncedAppTheme]);

  useEffect(() => {
    if (!appThemeHydrated) return;
    const normalized = normalizeAppThemeMode(syncedAppTheme);
    if (normalized !== readAppThemeMode()) {
      writeAppThemeMode(normalized, 'remote');
    }
  }, [appThemeHydrated, syncedAppTheme]);
}

export { APP_THEME_MODE };
