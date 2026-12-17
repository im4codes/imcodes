/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UI_LOCALE_FOLLOW_SYSTEM } from '@shared/ui-locale.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

describe('web i18n follow-system & languagechange sync', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  function setBrowserLanguages(languages: string[]) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        languages,
        language: languages[0] ?? 'en-US',
      },
    });
  }

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  it('resolves invalid or system saved preference through uiLocaleFromPreference and syncs on window languagechange when following system', async () => {
    setBrowserLanguages(['zh-CN', 'en-US']);
    localStorage.setItem('imcodes_lang', UI_LOCALE_FOLLOW_SYSTEM);

    const mod = await import('../src/i18n/index.js');
    await mod.initialLocaleReady;
    expect(mod.default.language).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.cookie).toContain('imcodes_lang=zh-CN');

    // Browser OS language changes -> auto-updates while following system
    setBrowserLanguages(['ja-JP']);
    window.dispatchEvent(new Event('languagechange'));
    await vi.waitFor(() => {
      expect(mod.default.language).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(document.cookie).toContain('imcodes_lang=ja');
    });

    // Explicit saved locale must NOT be overridden by browser languagechange
    localStorage.setItem('imcodes_lang', 'ko');
    await mod.default.changeLanguage('ko');
    setBrowserLanguages(['es-ES']);
    window.dispatchEvent(new Event('languagechange'));
    await new Promise((r) => setTimeout(r, 20));
    expect(mod.default.language).toBe('ko');
    expect(document.documentElement.lang).toBe('ko');
  });

  it('resolves garbage localStorage imcodes_lang safely without falling back to literal garbage string', async () => {
    setBrowserLanguages(['zh-TW']);
    localStorage.setItem('imcodes_lang', 'xx-INVALID');

    const mod = await import('../src/i18n/index.js');
    await mod.initialLocaleReady;
    expect(mod.default.language).toBe('zh-TW');
    expect(document.documentElement.lang).toBe('zh-TW');
  });

  it('ignores system sentinel in VoiceInput.pickLocale when localStorage stores system', async () => {
    setBrowserLanguages(['ja-JP']);
    localStorage.setItem('imcodes_lang', UI_LOCALE_FOLLOW_SYSTEM);
    const { pickLocale } = await import('../src/components/VoiceInput.js');
    expect(pickLocale()).toBe('ja-JP');
  });

  it('applies cross-tab storage set, remove, and clear events to i18n, html.lang, and cookie', async () => {
    setBrowserLanguages(['en-US']);
    const mod = await import('../src/i18n/index.js');
    await mod.initialLocaleReady;
    expect(mod.default.language).toBe('en');
    expect(document.documentElement.lang).toBe('en');

    // Cross-tab set explicit locale
    localStorage.setItem('imcodes_lang', 'ja');
    window.dispatchEvent(new StorageEvent('storage', { key: 'imcodes_lang', newValue: 'ja', oldValue: null }));
    await vi.waitFor(() => {
      expect(mod.default.language).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(document.cookie).toContain('imcodes_lang=ja');
    });

    // Cross-tab remove -> falls back to system language ('zh-CN')
    setBrowserLanguages(['zh-CN']);
    localStorage.removeItem('imcodes_lang');
    window.dispatchEvent(new StorageEvent('storage', { key: 'imcodes_lang', newValue: null, oldValue: 'ja' }));
    await vi.waitFor(() => {
      expect(mod.default.language).toBe('zh-CN');
      expect(document.documentElement.lang).toBe('zh-CN');
    });

    // Cross-tab explicit 'ko', then localStorage.clear() (key: null)
    localStorage.setItem('imcodes_lang', 'ko');
    window.dispatchEvent(new StorageEvent('storage', { key: 'imcodes_lang', newValue: 'ko', oldValue: null }));
    await vi.waitFor(() => expect(mod.default.language).toBe('ko'));

    setBrowserLanguages(['es-ES']);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    await vi.waitFor(() => {
      expect(mod.default.language).toBe('es');
      expect(document.documentElement.lang).toBe('es');
    });
  });
});
