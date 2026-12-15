import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';
import zhCN from './locales/zh-CN.json';
import zhTW from './locales/zh-TW.json';
import es from './locales/es.json';
import ru from './locales/ru.json';
import ja from './locales/ja.json';
import ko from './locales/ko.json';
import { systemLanguagesOf, UI_LOCALE_FOLLOW_SYSTEM, uiLocaleFromPreference } from '@shared/ui-locale.js';
import { installTranslationCache } from './translation-cache.js';
import {
  applyUiLocalePreference,
  detectUiLanguage,
  readStoredUiLocalePreference,
  resolveUiLocalePreferenceFromStorageEvent,
  setCentralI18nStorageSyncActive,
  UI_LANG_PREF_CHANGED_EVENT,
  UI_LANG_STORAGE_KEY,
} from './detect-language.js';
import { enterprisePlugin } from '@enterprise';

export { UI_LANG_PREF_CHANGED_EVENT, UI_LANG_STORAGE_KEY };

const savedLang = (() => {
  try { return localStorage.getItem(UI_LANG_STORAGE_KEY) ?? undefined; } catch { return undefined; }
})();

const initialUiLocale = uiLocaleFromPreference(
  savedLang,
  systemLanguagesOf(typeof navigator === 'undefined' ? null : navigator),
);

i18n
  .use(initReactI18next)
  .init({
    resources: {
      en: { translation: en },
      'zh-CN': { translation: zhCN },
      'zh-TW': { translation: zhTW },
      es: { translation: es },
      ru: { translation: ru },
      ja: { translation: ja },
      ko: { translation: ko },
    },
    lng: initialUiLocale,
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
  });

enterprisePlugin.registerI18n?.(i18n);
installTranslationCache(i18n);

export function syncLanguageCookie(lng: string): void {
  try {
    if (typeof document === 'undefined') return;
    const resolved = (lng || 'en').trim() || 'en';
    document.cookie = `${UI_LANG_STORAGE_KEY}=${encodeURIComponent(resolved)}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // Ignore restricted/SSR document.cookie environments.
  }
}

export function syncSystemLanguageOnChange(): void {
  try {
    if (readStoredUiLocalePreference() !== UI_LOCALE_FOLLOW_SYSTEM) return;
    const detected = detectUiLanguage();
    if (i18n.language !== detected) {
      void i18n.changeLanguage(detected);
    }
  } catch {
    // Ignore restricted window/storage environments.
  }
}

export function syncLanguagePreferenceFromStorage(e: StorageEvent): void {
  try {
    if (e.key !== null && e.key !== UI_LANG_STORAGE_KEY) return;
    const nextPref = resolveUiLocalePreferenceFromStorageEvent(e);
    applyUiLocalePreference(nextPref, i18n, { persist: false, forceChange: false });
  } catch {
    // Ignore restricted window/storage environments.
  }
}

const initialResolvedLang = uiLocaleFromPreference(
  i18n.resolvedLanguage || i18n.language || savedLang,
  systemLanguagesOf(typeof navigator === 'undefined' ? null : navigator),
);
if (typeof document !== 'undefined' && document.documentElement) {
  document.documentElement.lang = initialResolvedLang;
}
syncLanguageCookie(initialResolvedLang);

setCentralI18nStorageSyncActive(true);
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('languagechange', syncSystemLanguageOnChange);
  window.addEventListener('storage', syncLanguagePreferenceFromStorage);
}

i18n.on('languageChanged', (lng) => {
  const next = lng || 'en';
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = next;
  }
  syncLanguageCookie(next);
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('imcodes:languageChanged', { detail: next }));
    }
  } catch {
    // Ignore restricted window/CustomEvent environments.
  }
});

export default i18n;
