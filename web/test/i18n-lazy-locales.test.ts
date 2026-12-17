import { describe, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => {} } }));
import i18n, { ensureLocaleLoaded, initialLocaleReady, syncLanguagePreferenceFromStorage, syncSystemLanguageOnChange } from '../src/i18n/index.js';

describe('lazy locale loading', () => {
  it('loads all supported languages before switching and keeps English fallback', async () => {
    await initialLocaleReady;
    for (const lng of ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      await i18n.changeLanguage(lng);
      expect(i18n.language).toBe(lng);
      expect(i18n.hasResourceBundle(lng, 'translation')).toBe(true);
      expect(i18n.t('common.cancel')).not.toBe('common.cancel');
      expect(i18n.hasResourceBundle('en', 'translation')).toBe(true);
    }
  });

  it('deduplicates pending loads and prevents an old import from overriding the latest choice', async () => {
    i18n.removeResourceBundle('ja', 'translation');
    const first = ensureLocaleLoaded('ja');
    expect(ensureLocaleLoaded('ja')).toBe(first);
    const old = i18n.changeLanguage('ja');
    await i18n.changeLanguage('en');
    await old;
    expect(i18n.language).toBe('en');
    await first;
  });
  it('cancels a pending import when storage or system returns to the already displayed language', async () => {
    await i18n.changeLanguage('en');
    for (const sync of [
      () => syncLanguagePreferenceFromStorage(new StorageEvent('storage', { key: 'imcodes_lang', newValue: 'en' })),
      () => {
        localStorage.setItem('imcodes_lang', 'system');
        vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
        syncSystemLanguageOnChange();
      },
    ]) {
      i18n.removeResourceBundle('ja', 'translation');
      const pending = i18n.changeLanguage('ja');
      sync();
      await pending;
      expect(i18n.language).toBe('en');
    }
    vi.restoreAllMocks();
  });

  it('falls back safely for unknown locale identifiers', async () => {
    for (const lng of ['unknown', 'toString', '__proto__']) {
      await i18n.changeLanguage(lng);
      expect(i18n.language).toBe('en');
    }
  });

});
