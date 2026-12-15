export const APP_THEME_MODE = {
  DARK: 'dark',
  LIGHT: 'light',
  SYSTEM: 'system',
} as const;

export type AppThemeMode = (typeof APP_THEME_MODE)[keyof typeof APP_THEME_MODE];

export const RESOLVED_APP_THEME = {
  DARK: 'dark',
  LIGHT: 'light',
} as const;

export type ResolvedAppTheme = (typeof RESOLVED_APP_THEME)[keyof typeof RESOLVED_APP_THEME];

export const DEFAULT_APP_THEME_MODE: AppThemeMode = APP_THEME_MODE.SYSTEM;
export const APP_THEME_PREF_KEY = 'app_theme';
export const APP_THEME_STORAGE_KEY = 'imcodes_app_theme';
export const APP_THEME_LIGHT_META_COLOR = '#f8fafc';
export const APP_THEME_DARK_META_COLOR = '#0a0e1a';
export const APP_THEME_DARK_PRO_META_COLOR = '#080b10';

/** Normalize any persisted or external theme mode input, defaulting invalid values to `'dark'`. */
export function normalizeAppThemeMode(raw: unknown): AppThemeMode {
  if (raw === APP_THEME_MODE.DARK || raw === APP_THEME_MODE.LIGHT || raw === APP_THEME_MODE.SYSTEM) {
    return raw;
  }
  return DEFAULT_APP_THEME_MODE;
}

/** Resolve an explicit or system-following theme mode into a concrete `'dark' | 'light'` surface theme. */
export function resolveAppTheme(mode: unknown, systemPrefersLight: boolean): ResolvedAppTheme {
  const normalized = normalizeAppThemeMode(mode);
  if (normalized === APP_THEME_MODE.LIGHT) return RESOLVED_APP_THEME.LIGHT;
  if (normalized === APP_THEME_MODE.DARK) return RESOLVED_APP_THEME.DARK;
  return systemPrefersLight ? RESOLVED_APP_THEME.LIGHT : RESOLVED_APP_THEME.DARK;
}
