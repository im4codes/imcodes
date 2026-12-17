import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';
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

export const initialUiLocale = uiLocaleFromPreference(
  savedLang,
  systemLanguagesOf(typeof navigator === 'undefined' ? null : navigator),
);

i18n
  .use(initReactI18next)
  .init({
    resources: {
      en: { translation: en },
    },
    lng: initialUiLocale,
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
  });

const localeLoaders: Record<string, () => Promise<{ default: typeof en }>> = {
  'zh-CN': () => import('./locales/zh-CN.json'),
  'zh-TW': () => import('./locales/zh-TW.json'),
  es: () => import('./locales/es.json'),
  ru: () => import('./locales/ru.json'),
  ja: () => import('./locales/ja.json'),
  ko: () => import('./locales/ko.json'),
};
const pendingLocales = new Map<string, Promise<void>>();

export function ensureLocaleLoaded(lng: string): Promise<void> {
  if (i18n.hasResourceBundle(lng, 'translation')) return Promise.resolve();
  const loader = Object.prototype.hasOwnProperty.call(localeLoaders, lng) ? localeLoaders[lng] : undefined;
  if (!loader) return Promise.resolve();
  const pending = pendingLocales.get(lng);
  if (pending) return pending;
  const loading = loader().then(({ default: translation }) => {
    i18n.addResourceBundle(lng, 'translation', translation);
  }).finally(() => pendingLocales.delete(lng));
  pendingLocales.set(lng, loading);
  return loading;
}

// Every caller, including settings and cross-window/system changes, uses the
// same load-before-switch boundary. Latest requested language wins slow imports.
const changeLanguage = i18n.changeLanguage.bind(i18n);
let languageRequest = 0;
i18n.changeLanguage = (lng, callback) => {
  const request = ++languageRequest;
  if (!lng || i18n.hasResourceBundle(lng, 'translation')) return changeLanguage(lng, callback);
  return ensureLocaleLoaded(lng).catch(() => {}).then(() => {
    if (request !== languageRequest) return i18n.t.bind(i18n);
    return changeLanguage(i18n.hasResourceBundle(lng, 'translation') ? lng : 'en', callback);
  });
};
export const initialLocaleReady = i18n.changeLanguage(initialUiLocale);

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
    // Also cancel an outstanding import when the resolved language is unchanged.
    void i18n.changeLanguage(detected);
  } catch {
    // Ignore restricted window/storage environments.
  }
}

export function syncLanguagePreferenceFromStorage(e: StorageEvent): void {
  try {
    if (e.key !== null && e.key !== UI_LANG_STORAGE_KEY) return;
    const nextPref = resolveUiLocalePreferenceFromStorageEvent(e);
    applyUiLocalePreference(nextPref, i18n, { persist: false, forceChange: true });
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
