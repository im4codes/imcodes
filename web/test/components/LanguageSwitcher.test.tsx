/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { UI_LOCALE_FOLLOW_SYSTEM } from '@shared/ui-locale.js';

interface TestI18nInstance {
  language: string;
  resolvedLanguage?: string;
  t: (key: string) => string;
  changeLanguage: (lng: string) => Promise<unknown>;
  on: (event: string, cb: () => void) => void;
  off: (event: string, cb: () => void) => void;
}

const i18nHolder = vi.hoisted<{ current: TestI18nInstance | null }>(() => ({ current: null }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => {
    const [, setTick] = useState(0);
    useEffect(() => {
      const inst = i18nHolder.current;
      if (!inst) return;
      const bump = () => setTick((n) => n + 1);
      inst.on('languageChanged', bump);
      return () => inst.off('languageChanged', bump);
    }, []);
    return {
      t: (key: string) => (i18nHolder.current ? i18nHolder.current.t(key) : key),
      i18n: i18nHolder.current,
    };
  },
}));

import { useTranslation } from 'react-i18next';

function LanguageProbe() {
  const { t } = useTranslation();
  return <span data-testid="probe-text">{t('language.system')}</span>;
}

describe('LanguageSwitcher real i18n sync & storage resilience', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalSetItem = Storage.prototype.setItem;
  const originalRemoveItem = Storage.prototype.removeItem;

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
    i18nHolder.current = null;
    Storage.prototype.setItem = originalSetItem;
    Storage.prototype.removeItem = originalRemoveItem;
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    i18nHolder.current = null;
    Storage.prototype.setItem = originalSetItem;
    Storage.prototype.removeItem = originalRemoveItem;
    localStorage.clear();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  it('keeps select preference, translated text, and html.lang in sync across cross-tab storage set/remove/clear events', async () => {
    setBrowserLanguages(['en-US']);
    const i18nMod = await import('../../src/i18n/index.js');
    i18nHolder.current = i18nMod.default as unknown as TestI18nInstance;
    const { LanguageSwitcher } = await import('../../src/components/LanguageSwitcher.js');

    const view = render(
      <div>
        <LanguageSwitcher />
        <LanguageProbe />
      </div>,
    );
    const select = view.container.querySelector('select.lang-switcher') as HTMLSelectElement;
    expect(select.value).toBe(UI_LOCALE_FOLLOW_SYSTEM);
    expect(document.documentElement.lang).toBe('en');
    expect(view.getByTestId('probe-text').textContent).toBe('Follow system');

    // Simulate Tab A setting 'ja' via cross-tab StorageEvent.
    localStorage.setItem('imcodes_lang', 'ja');
    window.dispatchEvent(new StorageEvent('storage', { key: 'imcodes_lang', newValue: 'ja', oldValue: null }));
    await waitFor(() => {
      expect(select.value).toBe('ja');
      expect(i18nMod.default.language).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(view.getByTestId('probe-text').textContent).toBe('システムに合わせる');
    });

    // Tab B re-selecting explicit 'ko' after cross-tab update works cleanly.
    fireEvent.change(select, { target: { value: 'ko' } });
    await waitFor(() => {
      expect(select.value).toBe('ko');
      expect(i18nMod.default.language).toBe('ko');
      expect(document.documentElement.lang).toBe('ko');
      expect(view.getByTestId('probe-text').textContent).toBe('시스템 설정 따르기');
    });

    // Simulate Tab A removing preference -> returns to follow-system ('en').
    localStorage.removeItem('imcodes_lang');
    window.dispatchEvent(new StorageEvent('storage', { key: 'imcodes_lang', newValue: null, oldValue: 'ko' }));
    await waitFor(() => {
      expect(select.value).toBe(UI_LOCALE_FOLLOW_SYSTEM);
      expect(i18nMod.default.language).toBe('en');
      expect(document.documentElement.lang).toBe('en');
      expect(view.getByTestId('probe-text').textContent).toBe('Follow system');
    });

    // Simulate Tab A setting 'ko', then localStorage.clear() (key: null).
    localStorage.setItem('imcodes_lang', 'ko');
    window.dispatchEvent(new StorageEvent('storage', { key: 'imcodes_lang', newValue: 'ko', oldValue: null }));
    await waitFor(() => {
      expect(select.value).toBe('ko');
      expect(document.documentElement.lang).toBe('ko');
    });

    setBrowserLanguages(['zh-CN']);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    await waitFor(() => {
      expect(select.value).toBe(UI_LOCALE_FOLLOW_SYSTEM);
      expect(i18nMod.default.language).toBe('zh-CN');
      expect(document.documentElement.lang).toBe('zh-CN');
      expect(view.getByTestId('probe-text').textContent).toBe('跟随系统');
    });
  });

  it('preserves in-memory preference, translation, and html.lang without snapping back when localStorage writes throw', async () => {
    setBrowserLanguages(['en-US']);
    localStorage.setItem('imcodes_lang', 'en');
    const i18nMod = await import('../../src/i18n/index.js');
    i18nHolder.current = i18nMod.default as unknown as TestI18nInstance;
    const { LanguageSwitcher } = await import('../../src/components/LanguageSwitcher.js');

    const view = render(
      <div>
        <LanguageSwitcher />
        <LanguageProbe />
      </div>,
    );
    const select = view.container.querySelector('select.lang-switcher') as HTMLSelectElement;
    expect(select.value).toBe('en');

    Storage.prototype.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    Storage.prototype.removeItem = () => {
      throw new Error('SecurityError');
    };

    // Switch to Japanese even though localStorage.setItem throws -> UI & select must stay 'ja'.
    fireEvent.change(select, { target: { value: 'ja' } });
    await waitFor(() => {
      expect(select.value).toBe('ja');
      expect(i18nMod.default.language).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(view.getByTestId('probe-text').textContent).toBe('システムに合わせる');
    });

    // Browser languagechange must NOT override in-memory explicit 'ja' preference.
    setBrowserLanguages(['zh-TW']);
    window.dispatchEvent(new Event('languagechange'));
    await new Promise((r) => setTimeout(r, 20));
    expect(select.value).toBe('ja');
    expect(i18nMod.default.language).toBe('ja');

    // Switch back to follow-system even though localStorage.removeItem throws -> resolves to zh-TW.
    fireEvent.change(select, { target: { value: UI_LOCALE_FOLLOW_SYSTEM } });
    await waitFor(() => {
      expect(select.value).toBe(UI_LOCALE_FOLLOW_SYSTEM);
      expect(i18nMod.default.language).toBe('zh-TW');
      expect(document.documentElement.lang).toBe('zh-TW');
      expect(view.getByTestId('probe-text').textContent).toBe('跟隨系統');
    });
  });
});
