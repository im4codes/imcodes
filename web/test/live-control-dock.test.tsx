import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';

function lookupEn(key: string): string {
  const parts = key.split('.');
  let cur: unknown = en;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return key;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'string' ? cur : key;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => lookupEn(key),
    i18n: { language: 'en' },
  }),
}));

import { LiveControlHost } from '../src/components/LiveControlHost.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { liveControlSessionHub } from '../src/lib/live-control/session-hub.js';

describe('LiveControlDock & LiveControlSettingsModal', () => {
  beforeEach(() => {
    liveControlFleetRegistry.resetAccountState();
    vi.spyOn(liveControlSessionHub, 'loadConfig').mockResolvedValue();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    liveControlFleetRegistry.resetAccountState();
  });

  it('stays unmounted when closed and opens with all four view mode tabs', () => {
    render(<LiveControlHost />);
    expect(screen.queryByRole('tablist', { name: 'Live vision source' })).toBeNull();

    act(() => {
      liveControlSessionHub.openDock('wall_grid');
    });
    expect(screen.getByRole('tab', { name: 'Local' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Single' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Wall' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Carousel' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Wall' }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows local node missing prompt in local view and renders confirmation banner when pending', () => {
    render(<LiveControlHost />);

    act(() => {
      liveControlSessionHub.openDock('local');
    });
    expect(screen.getByText('No local controlled node bound for this computer yet.')).toBeTruthy();

    const confirmSpy = vi.spyOn(liveControlSessionHub, 'confirmFleetBroadcast').mockResolvedValue();
    act(() => {
      liveControlFleetRegistry.patchState({
        pendingFleetConfirmation: {
          token: 'tok123',
          summary: 'press_key(Enter) -> Win10, Mac Mini',
          targetIds: ['h1', 'h2'],
          targetNames: ['Win10', 'Mac Mini'],
          actionLabel: 'press_key(Enter)',
          toolArgs: {},
          createdAt: Date.now(),
        },
      });
    });
    expect(screen.getByRole('alertdialog', { name: 'Confirm Multi-Machine Action' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run on All' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
  });

  it('opens settings modal and supports adding a provider profile draft', () => {
    render(<LiveControlHost />);

    act(() => {
      liveControlSessionHub.openDock('single');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Live Control Settings' }));
    expect(screen.getByRole('dialog', { name: 'Live Control Settings' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+ Add Profile' }));
    expect(screen.getByDisplayValue('MiniCPM-o Local')).toBeTruthy();
  });

  it('keeps live_control i18n keysets identical across all 7 locales', () => {
    const baseKeys = Object.keys((en as { live_control: Record<string, string> }).live_control).sort();
    for (const bundle of [zhCN, zhTW, es, ru, ja, ko]) {
      const keys = Object.keys((bundle as { live_control: Record<string, string> }).live_control).sort();
      expect(keys).toEqual(baseKeys);
    }
    expect(baseKeys.length).toBeGreaterThanOrEqual(60);
  });
});
