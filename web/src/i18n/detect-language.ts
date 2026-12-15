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

export function readStoredUiLocalePreference(): UiLocalePreference {
  try {
    const raw = localStorage.getItem(UI_LANG_STORAGE_KEY);
    return isUiLocale(raw) ? raw : UI_LOCALE_FOLLOW_SYSTEM;
  } catch {
    return UI_LOCALE_FOLLOW_SYSTEM;
  }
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
