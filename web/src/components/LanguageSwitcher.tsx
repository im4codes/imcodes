import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  isUiLocale,
  UI_LOCALE_FOLLOW_SYSTEM,
  type UiLocalePreference,
} from '@shared/ui-locale.js';
import {
  detectUiLanguage,
  readStoredUiLocalePreference,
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
    const sync = () => {
      const next = readStoredUiLocalePreference();
      lastAppliedRef.current = next;
      setCurrent(next);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === UI_LANG_STORAGE_KEY) sync();
    };
    window.addEventListener('imcodes:languageChanged', sync);
    window.addEventListener(UI_LANG_PREF_CHANGED_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('imcodes:languageChanged', sync);
      window.removeEventListener(UI_LANG_PREF_CHANGED_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const onChange = (e: Event) => {
    const next = ((e.currentTarget ?? e.target) as HTMLSelectElement).value;
    if (next === lastAppliedRef.current) return;
    if (next === UI_LOCALE_FOLLOW_SYSTEM) {
      lastAppliedRef.current = UI_LOCALE_FOLLOW_SYSTEM;
      try { localStorage.removeItem(UI_LANG_STORAGE_KEY); } catch { /* ignore */ }
      setCurrent(UI_LOCALE_FOLLOW_SYSTEM);
      void i18n?.changeLanguage?.(detectUiLanguage());
    } else if (isUiLocale(next)) {
      lastAppliedRef.current = next;
      try { localStorage.setItem(UI_LANG_STORAGE_KEY, next); } catch { /* ignore */ }
      setCurrent(next);
      void i18n?.changeLanguage?.(next);
    } else {
      return;
    }
    try {
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent(UI_LANG_PREF_CHANGED_EVENT, { detail: next }));
      }
    } catch { /* ignore */ }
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
