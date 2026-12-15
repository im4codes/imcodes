import {
  isUiLocale,
  resolveUiLocale,
  systemLanguagesOf,
  UI_LOCALE_FOLLOW_SYSTEM,
  type UiLocale,
  type UiLocalePreference,
} from '@shared/ui-locale.js';

export const UI_LANG_STORAGE_KEY = 'imcodes_lang';
export const UI_LANG_PREF_CHANGED_EVENT = 'imcodes:languagePrefChanged';

interface InMemoryUiLocaleFallback {
  pref: UiLocalePreference;
  baselineRaw: string | null;
}

let inMemoryUiLocaleFallback: InMemoryUiLocaleFallback | null = null;
let centralI18nStorageSyncActive = false;

function readRawStoredLang(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(UI_LANG_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

export function normalizeUiLocalePreference(raw: unknown): UiLocalePreference {
  return isUiLocale(raw) ? raw : UI_LOCALE_FOLLOW_SYSTEM;
}

export function setCentralI18nStorageSyncActive(active: boolean): void {
  centralI18nStorageSyncActive = active;
}

export function isCentralI18nStorageSyncActive(): boolean {
  return centralI18nStorageSyncActive;
}

export function readStoredUiLocalePreference(): UiLocalePreference {
  if (inMemoryUiLocaleFallback !== null) {
    const currentRaw = readRawStoredLang();
    if (currentRaw === inMemoryUiLocaleFallback.baselineRaw) {
      return inMemoryUiLocaleFallback.pref;
    }
    inMemoryUiLocaleFallback = null;
  }
  return normalizeUiLocalePreference(readRawStoredLang());
}

export function resolveUiLocalePreferenceFromStorageEvent(e: StorageEvent): UiLocalePreference {
  if (e.key === UI_LANG_STORAGE_KEY) {
    const nextPref = normalizeUiLocalePreference(e.newValue);
    const currentRaw = readRawStoredLang();
    if (normalizeUiLocalePreference(currentRaw) === nextPref) {
      inMemoryUiLocaleFallback = null;
    } else {
      inMemoryUiLocaleFallback = { pref: nextPref, baselineRaw: currentRaw };
    }
    return nextPref;
  }
  inMemoryUiLocaleFallback = null;
  return normalizeUiLocalePreference(readRawStoredLang());
}

export interface I18nLanguageController {
  language?: string;
  resolvedLanguage?: string;
  changeLanguage?: (lng: string) => unknown;
}

export function dispatchUiLocalePrefChanged(pref: UiLocalePreference): void {
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(UI_LANG_PREF_CHANGED_EVENT, { detail: pref }));
    }
  } catch {
    // Ignore restricted/SSR window environments.
  }
}

export function applyUiLocalePreference(
  rawPref: string,
  i18nLike?: I18nLanguageController | null,
  options?: { persist?: boolean; forceChange?: boolean },
): UiLocalePreference | null {
  if (rawPref !== UI_LOCALE_FOLLOW_SYSTEM && !isUiLocale(rawPref)) {
    return null;
  }
  const nextPref: UiLocalePreference = rawPref;
  const persist = options?.persist !== false;
  if (persist) {
    try {
      if (nextPref === UI_LOCALE_FOLLOW_SYSTEM) {
        localStorage.removeItem(UI_LANG_STORAGE_KEY);
      } else {
        localStorage.setItem(UI_LANG_STORAGE_KEY, nextPref);
      }
      inMemoryUiLocaleFallback = null;
    } catch {
      inMemoryUiLocaleFallback = {
        pref: nextPref,
        baselineRaw: readRawStoredLang(),
      };
    }
  }
  const targetLang = nextPref === UI_LOCALE_FOLLOW_SYSTEM ? detectUiLanguage() : nextPref;
  const currentLang = i18nLike?.resolvedLanguage || i18nLike?.language;
  if (i18nLike?.changeLanguage && (options?.forceChange !== false || currentLang !== targetLang)) {
    void i18nLike.changeLanguage(targetLang);
  }
  dispatchUiLocalePrefChanged(nextPref);
  return nextPref;
}

/**
 * The language this browser speaks, as one of the seven the app offers.
 * The matching itself is shared with every other surface that picks a language
 * from the system (the controlled node's local panel), so it lives in
 * shared/ui-locale.ts and nowhere else.
 */
export function detectUiLanguage(
  navigatorLike: { languages?: readonly string[]; language?: string } | null | undefined = typeof navigator === 'undefined' ? null : navigator,
): UiLocale {
  return resolveUiLocale(systemLanguagesOf(navigatorLike));
}
