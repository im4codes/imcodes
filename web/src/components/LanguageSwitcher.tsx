import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  isUiLocale,
  UI_LOCALE_FOLLOW_SYSTEM,
  type UiLocalePreference,
} from '@shared/ui-locale.js';
import {
  applyUiLocalePreference,
  detectUiLanguage,
  isCentralI18nStorageSyncActive,
  readStoredUiLocalePreference,
  resolveUiLocalePreferenceFromStorageEvent,
  UI_LANG_PREF_CHANGED_EVENT,
  UI_LANG_STORAGE_KEY,
} from '../i18n/detect-language.js';

const LANGUAGES = [
  { code: 'en',    label: 'English' },
  { code: 'zh-CN', label: '中文（简体）' },
  { code: 'zh-TW', label: '中文（繁體）' },
  { code: 'es',    label: 'Español' },
  { code: 'ru',    label: 'Русский' },
  { code: 'ja',    label: '日本語' },
  { code: 'ko',    label: '한국어' },
];

export { readStoredUiLocalePreference };

export function LanguageSwitcher() {
  const { t, i18n } = useTranslation();
  const [current, setCurrent] = useState<UiLocalePreference>(readStoredUiLocalePreference);
  const lastAppliedRef = useRef<UiLocalePreference>(current);

  useEffect(() => {
    const applySync = (next: UiLocalePreference) => {
      lastAppliedRef.current = next;
      setCurrent(next);
    };
    const onPrefChanged = (e: Event) => {
      const detail = (e as CustomEvent<unknown>).detail;
      const next = detail === UI_LOCALE_FOLLOW_SYSTEM || isUiLocale(detail)
        ? detail
        : readStoredUiLocalePreference();
      applySync(next);
    };
    const onLanguageChanged = () => {
      applySync(readStoredUiLocalePreference());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== UI_LANG_STORAGE_KEY) return;
      if (isCentralI18nStorageSyncActive()) return;
      const next = resolveUiLocalePreferenceFromStorageEvent(e);
      applyUiLocalePreference(next, i18n, { persist: false, forceChange: false });
    };
    window.addEventListener('imcodes:languageChanged', onLanguageChanged);
    window.addEventListener(UI_LANG_PREF_CHANGED_EVENT, onPrefChanged);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('imcodes:languageChanged', onLanguageChanged);
      window.removeEventListener(UI_LANG_PREF_CHANGED_EVENT, onPrefChanged);
      window.removeEventListener('storage', onStorage);
    };
  }, [i18n]);

  const onChange = (e: Event) => {
    const next = ((e.currentTarget ?? e.target) as HTMLSelectElement).value;
    const targetLang = next === UI_LOCALE_FOLLOW_SYSTEM ? detectUiLanguage() : next;
    const activeLang = i18n?.resolvedLanguage || i18n?.language;
    if (next === lastAppliedRef.current && (!activeLang || activeLang === targetLang)) return;
    const applied = applyUiLocalePreference(next, i18n, { persist: true, forceChange: true });
    if (applied) {
      lastAppliedRef.current = applied;
      setCurrent(applied);
    }
  };

  return (
    <select
      class="lang-switcher"
      value={current}
      onChange={onChange}
      onInput={onChange}
      title={t('language.label')}
      aria-label={t('language.label')}
    >
      <option value={UI_LOCALE_FOLLOW_SYSTEM}>{t('language.system')}</option>
      {LANGUAGES.map((l) => (
        <option key={l.code} value={l.code}>{l.label}</option>
      ))}
    </select>
  );
}
