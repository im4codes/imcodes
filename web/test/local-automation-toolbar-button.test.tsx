/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';
import ru from '../src/i18n/locales/ru.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';

const mockGetPcAppBridge = vi.fn<() => { localAutomation?: Record<string, unknown> } | null>(() => null);

vi.mock('../src/native-platform.js', () => ({
  getPcAppBridge: () => mockGetPcAppBridge(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'local_automation.toolbar_title' ? 'Local Automation' : key),
  }),
}));

import { LocalAutomationToolbarButton } from '../src/components/LocalAutomationToolbarButton.js';

describe('LocalAutomationToolbarButton', () => {
  afterEach(() => {
    cleanup();
    mockGetPcAppBridge.mockReset();
    mockGetPcAppBridge.mockReturnValue(null);
  });

  it('renders nothing when running outside the PC App or without localAutomation bridge', () => {
    mockGetPcAppBridge.mockReturnValue(null);
    const { container, rerender } = render(<LocalAutomationToolbarButton onClick={() => {}} />);
    expect(container.innerHTML).toBe('');

    mockGetPcAppBridge.mockReturnValue({});
    rerender(<LocalAutomationToolbarButton onClick={() => {}} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders the compact toolbar button when localAutomation bridge exists and calls onClick', () => {
    mockGetPcAppBridge.mockReturnValue({ localAutomation: {} });
    const onClick = vi.fn();
    render(<LocalAutomationToolbarButton onClick={onClick} />);

    const btn = screen.getByTestId('desktop-local-automation-btn');
    expect(btn.getAttribute('title')).toBe('Local Automation');
    expect(btn.getAttribute('aria-label')).toBe('Local Automation');
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('defines non-empty local_automation.toolbar_title across all 7 locale files', () => {
    const locales = [en, zhCN, zhTW, es, ru, ja, ko] as Array<{
      local_automation?: { toolbar_title?: string };
    }>;
    for (const loc of locales) {
      expect(typeof loc.local_automation?.toolbar_title).toBe('string');
      expect((loc.local_automation?.toolbar_title ?? '').trim().length).toBeGreaterThan(0);
    }
  });
});
