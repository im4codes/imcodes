/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

const apiFetchMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock('../../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/api.js')>('../../src/api.js');
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  };
});

vi.mock('../../src/components/ApiKeyManager.js', () => ({
  ApiKeyManager: ({ keys }: { keys: unknown[] }) => <div data-testid="mock-api-key-manager">keys:{keys.length}</div>,
}));
vi.mock('../../src/components/ServerList.js', () => ({ ServerList: () => <div data-testid="mock-server-list" /> }));
vi.mock('../../src/components/GettingStarted.js', () => ({ GettingStarted: () => <div data-testid="mock-getting-started" /> }));
vi.mock('../../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../../src/components/VoiceLanguageSwitcher.js', () => ({ VoiceLanguageSwitcher: () => null }));
vi.mock('../../src/components/PasskeyManager.js', () => ({ PasskeyManager: () => <div data-testid="mock-passkey-manager" /> }));
vi.mock('../../src/components/DeleteAccount.js', () => ({ DeleteAccount: () => null }));
vi.mock('../../src/components/SharedEntriesPanel.js', () => ({ SharedEntriesPanel: () => null }));
vi.mock('../../src/components/ProBadge.js', () => ({ ProPrestigeButton: () => null }));
vi.mock('../../src/hooks/useNativeProUnlocked.js', () => ({ useNativeProUnlocked: () => false }));
vi.mock('../../src/pro-extension.js', () => ({
  hasNativeProPlugin: () => false,
  openNativeProPaywall: vi.fn(),
  openNativeProSettings: vi.fn(),
}));

import { DashboardPage } from '../../src/pages/DashboardPage.js';

describe('DashboardPage requestedTab navigation', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [] };
      if (path === '/api/auth/user/me/keys') return { keys: [{ id: 'k1', label: 'Key 1', createdAt: 1 }] };
      return {};
    });
  });

  afterEach(cleanup);

  it('activates the requested keys tab immediately on mount, lets the user switch freely, and responds to repeated nonce updates', async () => {
    const baseProps = {
      servers: [],
      onSelectServer: vi.fn(),
      onLogout: vi.fn(),
      onOpenUsageSummary: vi.fn(),
      sharedEntries: [],
      sharedEntriesLoading: false,
      sharedEntriesLoaded: true,
      sharedEntriesError: null,
      openingSharedEntryId: null,
      onOpenSharedEntry: vi.fn(),
      onRefreshSharedEntries: vi.fn(),
    };

    const view = render(<DashboardPage {...baseProps} requestedTab={{ tab: 'keys', nonce: 1 }} />);

    await waitFor(() => {
      const keysPanel = view.container.querySelector('#dashboard-tabpanel-keys') as HTMLElement | null;
      expect(keysPanel).toBeTruthy();
      expect(keysPanel?.hidden).toBe(false);
    });
    expect(view.container.querySelector('#dashboard-tab-keys')?.getAttribute('aria-selected')).toBe('true');

    // User can still freely switch to devices and account tabs after jumping to keys
    fireEvent.click(view.container.querySelector('#dashboard-tab-devices')!);
    expect(view.container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
    expect((view.container.querySelector('#dashboard-tabpanel-devices') as HTMLElement).hidden).toBe(false);
    expect((view.container.querySelector('#dashboard-tabpanel-keys') as HTMLElement).hidden).toBe(true);

    fireEvent.click(view.container.querySelector('#dashboard-tab-account')!);
    expect(view.container.querySelector('#dashboard-tab-account')?.getAttribute('aria-selected')).toBe('true');

    // Same nonce rerender must not fight user selection
    view.rerender(<DashboardPage {...baseProps} requestedTab={{ tab: 'keys', nonce: 1 }} />);
    expect(view.container.querySelector('#dashboard-tab-account')?.getAttribute('aria-selected')).toBe('true');

    // Clicking sidebar + again bumps nonce -> switches cleanly back to keys
    view.rerender(<DashboardPage {...baseProps} requestedTab={{ tab: 'keys', nonce: 2 }} />);
    await waitFor(() => {
      expect(view.container.querySelector('#dashboard-tab-keys')?.getAttribute('aria-selected')).toBe('true');
      expect((view.container.querySelector('#dashboard-tabpanel-keys') as HTMLElement).hidden).toBe(false);
    });
  });
});
