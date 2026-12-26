/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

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

vi.mock('../../src/components/ApiKeyManager.js', () => ({ ApiKeyManager: () => null }));
vi.mock('../../src/components/GettingStarted.js', () => ({ GettingStarted: () => null }));
vi.mock('../../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../../src/components/VoiceLanguageSwitcher.js', () => ({ VoiceLanguageSwitcher: () => null }));
vi.mock('../../src/components/PasskeyManager.js', () => ({ PasskeyManager: () => null }));
vi.mock('../../src/components/DeleteAccount.js', () => ({ DeleteAccount: () => null }));
vi.mock('../../src/components/SharedEntriesPanel.js', () => ({ SharedEntriesPanel: () => null }));
vi.mock('../../src/components/ProBadge.js', () => ({ ProPrestigeButton: () => null }));
vi.mock('../../src/hooks/useNativeProUnlocked.js', () => ({ useNativeProUnlocked: () => false }));
vi.mock('../../src/pro-extension.js', () => ({
  hasNativeProPlugin: () => false,
  openNativeProPaywall: vi.fn(),
  openNativeProSettings: vi.fn(),
}));

import { ServerList } from '../../src/components/ServerList.js';
import { DashboardPage } from '../../src/pages/DashboardPage.js';

const servers = [
  { id: 'srv-1', name: 'Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1, isOwner: true },
  { id: 'srv-2', name: 'Beta', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2, isOwner: true },
];

describe('ServerList focus, scroll, and highlight lifecycle', () => {
  let originalScrollIntoView: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    if (originalScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
    } else {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
    vi.restoreAllMocks();
  });

  it('scrolls target card into view once per focusNonce, highlights it, and clears highlight after timer', () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });

    const view = render(
      <ServerList
        servers={servers}
        onSelectServer={vi.fn()}
        focusedServerId="srv-2"
        focusNonce={1}
      />,
    );

    const card1 = view.container.querySelector('[data-server-id="srv-1"]') as HTMLElement;
    const card2 = view.container.querySelector('[data-server-id="srv-2"]') as HTMLElement;
    expect(card2.classList.contains('is-focused')).toBe(true);
    expect(card1.classList.contains('is-focused')).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });

    // Rerender with same focusNonce must NOT re-scroll
    view.rerender(
      <ServerList
        servers={servers.map((s) => ({ ...s }))}
        onSelectServer={vi.fn()}
        focusedServerId="srv-2"
        focusNonce={1}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Highlight clears automatically after 2400ms
    act(() => {
      vi.advanceTimersByTime(2400);
    });
    expect(card2.classList.contains('is-focused')).toBe(false);

    // Repeated jump to the same server with a bumped nonce re-triggers scroll + highlight
    view.rerender(
      <ServerList
        servers={servers}
        onSelectServer={vi.fn()}
        focusedServerId="srv-2"
        focusNonce={2}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(card2.classList.contains('is-focused')).toBe(true);

    // Switching quickly from srv-2 to srv-1 replaces highlight and resets timer
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    view.rerender(
      <ServerList
        servers={servers}
        onSelectServer={vi.fn()}
        focusedServerId="srv-1"
        focusNonce={3}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(3);
    expect(card1.classList.contains('is-focused')).toBe(true);
    expect(card2.classList.contains('is-focused')).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(card1.classList.contains('is-focused')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(card1.classList.contains('is-focused')).toBe(false);
  });

  it('fails soft when focusedServerId is unknown or scrollIntoView is unavailable', () => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    const view = render(
      <ServerList
        servers={servers}
        onSelectServer={vi.fn()}
        focusedServerId="srv-missing"
        focusNonce={1}
      />,
    );
    expect(view.container.querySelector('.dashboard-server-card.is-focused')).toBeNull();

    view.rerender(
      <ServerList
        servers={servers}
        onSelectServer={vi.fn()}
        focusedServerId="srv-1"
        focusNonce={2}
      />,
    );
    expect(view.container.querySelector('[data-server-id="srv-1"]')?.classList.contains('is-focused')).toBe(true);
  });

  it('waits for DashboardPage loading to finish before scrolling and clears pending focus when switching tabs', async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });

    let resolveServers!: (v: { servers: typeof servers }) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/server') {
        return new Promise((resolve) => {
          resolveServers = resolve;
        });
      }
      if (path === '/api/auth/user/me/keys') {
        return Promise.resolve({ keys: [] });
      }
      return Promise.resolve({});
    });

    const baseProps = {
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

    const view = render(
      <DashboardPage
        {...baseProps}
        servers={servers}
        requestedTab={{ tab: 'devices', nonce: 1, focusServerId: 'srv-2' }}
      />,
    );

    // While loading is still true, focus must NOT fire prematurely
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(view.container.querySelector('.dashboard-server-card.is-focused')).toBeNull();

    await act(async () => {
      resolveServers({ servers });
      await Promise.resolve();
    });

    await waitFor(() => {
      const card2 = view.container.querySelector('[data-server-id="srv-2"]') as HTMLElement | null;
      expect(card2?.classList.contains('is-focused')).toBe(true);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // User switches away to keys and back to devices -> must NOT re-scroll
    fireEvent.click(view.container.querySelector('#dashboard-tab-keys')!);
    expect(view.container.querySelector('#dashboard-tab-keys')?.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(view.container.querySelector('#dashboard-tab-devices')!);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Jumping from keys tab to devices with focusServerId switches tab and focuses target card
    fireEvent.click(view.container.querySelector('#dashboard-tab-keys')!);
    view.rerender(
      <DashboardPage
        {...baseProps}
        servers={servers}
        requestedTab={{ tab: 'devices', nonce: 2, focusServerId: 'srv-1' }}
      />,
    );
    await waitFor(() => {
      expect(view.container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
      const card1 = view.container.querySelector('[data-server-id="srv-1"]') as HTMLElement | null;
      expect(card1?.classList.contains('is-focused')).toBe(true);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });
});
