/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../../src/components/ApiKeyManager.js', () => ({ ApiKeyManager: () => null }));
vi.mock('../../src/components/ServerList.js', () => ({ ServerList: () => <div data-testid="mock-server-list" /> }));
vi.mock('../../src/components/GettingStarted.js', () => ({ GettingStarted: () => <div data-testid="mock-getting-started" /> }));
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

import { DashboardPage } from '../../src/pages/DashboardPage.js';
import { configure } from '../../src/api.js';
import { CLIENT_DOWNLOAD_PATHS } from '../../src/client-downloads.js';

describe('DashboardPage controlled nodes entry points', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    configure('https://app.im.codes');
  });

  afterEach(() => {
    cleanup();
    configure('');
    vi.restoreAllMocks();
  });

  it('shows both header button and empty-state card when zero servers are bound', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const onOpenControlledNodes = vi.fn();
    const view = render(
      <DashboardPage
        servers={[]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        onOpenControlledNodes={onOpenControlledNodes}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const headerBtn = await waitFor(() => {
      const btn = view.getByTestId('dashboard-controlled-nodes-btn');
      expect(btn).toBeTruthy();
      return btn;
    });
    expect(headerBtn.textContent).toBe('controlled_nodes.title');

    const card = await waitFor(() => {
      const el = view.getByTestId('dashboard-empty-controlled-nodes-card');
      expect(el).toBeTruthy();
      return el;
    });
    expect(view.getByTestId('mock-getting-started')).toBeTruthy();
    expect(card.textContent).toContain('controlled_nodes.empty_dashboard_card.title');
    expect(card.textContent).toContain('controlled_nodes.empty_dashboard_card.subtitle');
    expect(view.queryByTestId('dashboard-mobile-desktop-prompt-card')).toBeNull();

    const ctaBtn = view.getByTestId('dashboard-empty-controlled-nodes-btn');
    fireEvent.click(headerBtn);
    fireEvent.click(ctaBtn);
    expect(onOpenControlledNodes).toHaveBeenCalledTimes(2);
  });

  it('keeps header button visible without duplicating empty-state card when servers exist', async () => {
    const server = {
      id: 'srv-1',
      name: 'Build Box',
      status: 'online',
      lastHeartbeatAt: Date.now(),
      createdAt: 1,
    };
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [server] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const onOpenControlledNodes = vi.fn();
    const view = render(
      <DashboardPage
        servers={[server]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        onOpenControlledNodes={onOpenControlledNodes}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const headerBtn = await waitFor(() => view.getByTestId('dashboard-controlled-nodes-btn'));
    expect(view.getByTestId('mock-server-list')).toBeTruthy();
    expect(view.queryByTestId('dashboard-empty-controlled-nodes-card')).toBeNull();
    expect(view.queryByTestId('dashboard-empty-controlled-nodes-btn')).toBeNull();

    fireEvent.click(headerBtn);
    expect(onOpenControlledNodes).toHaveBeenCalledTimes(1);
  });

  it('shows mobile desktop-app install prompt with copy, native share, AbortError silence, and clipboard fallback', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    const share = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    const originalShare = navigator.share;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });

    const onOpenDownloads = vi.fn();
    try {
      const view = render(
        <DashboardPage
          servers={[]}
          isMobile={true}
          onSelectServer={vi.fn()}
          onLogout={vi.fn()}
          onOpenUsageSummary={vi.fn()}
          onOpenControlledNodes={vi.fn()}
          onOpenDownloads={onOpenDownloads}
          sharedEntries={[]}
          sharedEntriesLoading={false}
          sharedEntriesLoaded={true}
          sharedEntriesError={null}
          openingSharedEntryId={null}
          onOpenSharedEntry={vi.fn()}
          onRefreshSharedEntries={vi.fn()}
        />,
      );

      const macUrl = `https://app.im.codes${CLIENT_DOWNLOAD_PATHS.pcAppMac}`;
      const winUrl = `https://app.im.codes${CLIENT_DOWNLOAD_PATHS.pcAppWin}`;

      const card = await waitFor(() => view.getByTestId('dashboard-mobile-desktop-prompt-card'));
      expect(card.textContent).toContain('client_downloads.mobile_install_prompt_title');
      expect(card.textContent).toContain('client_downloads.mobile_install_prompt_subtitle');
      expect(view.getByTestId('mobile-desktop-url-mac').textContent).toBe(macUrl);
      expect(view.getByTestId('mobile-desktop-url-win').textContent).toBe(winUrl);

      // Copy macOS link
      fireEvent.click(view.getByTestId('mobile-desktop-copy-mac'));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(macUrl);
        expect(view.getByTestId('mobile-desktop-copy-mac').textContent).toBe('client_downloads.copied');
      });

      // Share Windows link via navigator.share
      fireEvent.click(view.getByTestId('mobile-desktop-share-win'));
      await waitFor(() => {
        expect(share).toHaveBeenCalledWith({
          title: 'client_downloads.share_title',
          text: 'client_downloads.share_text',
          url: winUrl,
        });
        expect(view.getByTestId('mobile-desktop-share-win').textContent).toBe('client_downloads.shared');
      });

      // AbortError is silent (no clipboard fallback, button stays idle)
      writeText.mockClear();
      const abortErr = new Error('cancelled');
      abortErr.name = 'AbortError';
      share.mockRejectedValueOnce(abortErr);
      fireEvent.click(view.getByTestId('mobile-desktop-share-mac'));
      await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
      expect(writeText).not.toHaveBeenCalled();
      expect(view.getByTestId('mobile-desktop-share-mac').textContent).toBe('client_downloads.share_link');

      // Non-abort share error falls back to clipboard copy
      share.mockRejectedValueOnce(new Error('not supported'));
      fireEvent.click(view.getByTestId('mobile-desktop-share-mac'));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(macUrl);
        expect(view.getByTestId('mobile-desktop-copy-mac').textContent).toBe('client_downloads.copied');
      });

      // Missing navigator.share falls back seamlessly to clipboard copy
      writeText.mockClear();
      Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
      fireEvent.click(view.getByTestId('mobile-desktop-share-win'));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(winUrl);
        expect(view.getByTestId('mobile-desktop-copy-win').textContent).toBe('client_downloads.copied');
      });

      // Open all downloads button
      fireEvent.click(view.getByTestId('mobile-desktop-open-downloads-btn'));
      expect(onOpenDownloads).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: originalClipboard });
      Object.defineProperty(navigator, 'share', { configurable: true, value: originalShare });
    }
  });
});
