import { describe, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('../src/i18n/locales/ru.json', () => { throw new Error('offline'); });

describe('unavailable language chunk', () => {
  it('settles initial loading in English without crashing when the active chunk is unavailable', async () => {
    localStorage.setItem('imcodes_lang', 'ru');
    const { default: i18n, initialLocaleReady } = await import('../src/i18n/index.js');
    await initialLocaleReady;
    expect(i18n.language).toBe('en');
    expect(i18n.t('common.cancel')).not.toBe('common.cancel');
    localStorage.removeItem('imcodes_lang');
  });
});
