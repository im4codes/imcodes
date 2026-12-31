/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

vi.mock('@enterprise', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_0());
vi.mock('react-i18next', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_1());
vi.mock('../src/api.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_2());
vi.mock('../src/native.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_3());
vi.mock('@capacitor/status-bar', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_4());
vi.mock('@capacitor/splash-screen', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_5());
vi.mock('@capacitor/app', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_6());
vi.mock('../src/biometric-auth.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_7());
vi.mock('../src/push-notifications.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_8());
vi.mock('../src/ws-client.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_9());
vi.mock('../src/hooks/useSubSessions.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_10());
vi.mock('../src/hooks/useProviderStatus.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_11());
vi.mock('../src/hooks/useUnreadCounts.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_12());
vi.mock('../src/hooks/usePref.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_13());
vi.mock('../src/hooks/useSyncedPreference.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_14());
vi.mock('../src/git-status-store.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_15());
vi.mock('../src/watch-bridge.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_16());
vi.mock('../src/watch-projection.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_17());
vi.mock('../src/hooks/useTimeline.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_18());
vi.mock('../src/components/ErrorBoundary.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_19());
vi.mock('../src/components/LanguageSwitcher.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_20());
vi.mock('../src/pages/LoginPage.js', async (importOriginal) => (await import('./helpers/app-shell-harness.js')).mockFactory_21(importOriginal as never));
vi.mock('../src/pages/ServerSetupPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_22());
vi.mock('../src/pages/NativeAuthBridge.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_23());
vi.mock('../src/pages/DashboardPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_24());
vi.mock('../src/pages/DiscussionsPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_25());
vi.mock('../src/pages/RepoPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_26());
vi.mock('../src/pages/SettingsPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_27());
vi.mock('../src/pages/AdminPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_28());
vi.mock('../src/pages/CronManager.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_29());
vi.mock('../src/components/ServerIconBar.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_30());
vi.mock('../src/components/Sidebar.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_31());
vi.mock('../src/components/SessionTree.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_32());
vi.mock('../src/components/SessionTabs.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_33());
vi.mock('../src/components/SessionPane.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_34());
vi.mock('../src/components/SubSessionBar.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_35());
vi.mock('../src/components/SubSessionWindow.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_36());
vi.mock('../src/components/ShareSessionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_37());
vi.mock('../src/components/DesktopWindowMaximizeButton.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_38());
vi.mock('../src/components/NewSessionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_39());
vi.mock('../src/components/StartSubSessionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_40());
vi.mock('../src/components/SessionSettingsDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_41());
vi.mock('../src/components/CloneSessionGroupDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_42());
vi.mock('../src/components/StartDiscussionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_43());
vi.mock('../src/components/AskQuestionDialog.js', async (importOriginal) => (await import('./helpers/app-shell-harness.js')).mockFactory_44(importOriginal as never));
vi.mock('../src/components/ServerContextMenu.js', async (importOriginal) => (await import('./helpers/app-shell-harness.js')).mockFactory_45(importOriginal as never));
vi.mock('../src/components/FloatingPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_46());
vi.mock('../src/components/SharedContextManagementPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_47());
vi.mock('../src/components/ControlledNodesPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_48());
vi.mock('../src/components/ControlledNodeQuickMenu.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_49());
vi.mock('../src/components/RemoteDesktopPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_50());
vi.mock('../src/components/RemoteDesktopWorkspace.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_51());
vi.mock('../src/components/TerminalView.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_52());
vi.mock('../src/components/MachineTerminalPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_53());
vi.mock('../src/components/RemoteDesktopWall.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_54());
vi.mock('../src/components/ContextDiagnosticsPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_55());
vi.mock('../src/components/NewUserGuide.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_56());
vi.mock('../src/components/P2pRingProgress.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_57());
vi.mock('../src/components/SidebarPinnedPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_58());
vi.mock('../src/components/LocalWebPreviewPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_59());
vi.mock('../src/components/file-browser-lazy.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_60());
vi.mock('../src/components/pinnedPanelTypes.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_61());

import {
  appShellMocks,
  importApp,
  serverList,
  sessionList,
  setupAppShellBeforeEach,
  setupAppShellAfterEach,
  setupKeyboardShortcutsBeforeEach,
} from './helpers/app-shell-harness.js';

const { apiFetchMock } = appShellMocks;

describe('App sidebar QR scan buttons (desktop & mobile)', () => {
  beforeEach(() => {
    setupAppShellBeforeEach();
    setupKeyboardShortcutsBeforeEach();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://app.im.codes' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });
  });

  afterEach(() => {
    cleanup();
    setupAppShellAfterEach();
  });

  it('opens QrScannerDialog from desktop Sidebar top scan button and tracks aria-pressed', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
    const { App } = await importApp();
    render(<App />);

    const scanBtn = await screen.findByTestId('desktop-sidebar-scan-qr-btn');
    expect(scanBtn.getAttribute('title')).toBe('qr_auth.scanner.trigger_label');
    expect(scanBtn.getAttribute('aria-label')).toBe('qr_auth.scanner.trigger_label');
    expect(scanBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('qr-scanner-dialog')).toBeNull();

    fireEvent.click(scanBtn);

    await waitFor(() => {
      expect(screen.getByTestId('qr-scanner-dialog')).toBeTruthy();
    });
    expect(screen.getByTestId('desktop-sidebar-scan-qr-btn').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('qr-scanner-close'));
    await waitFor(() => {
      expect(screen.queryByTestId('qr-scanner-dialog')).toBeNull();
    });
    expect(screen.getByTestId('desktop-sidebar-scan-qr-btn').getAttribute('aria-pressed')).toBe('false');
  }, 20_000);

  it('renders mobile sidebar and legacy sidebar QR scan buttons, closes drawer, and opens QrScannerDialog', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    Object.defineProperty(window, 'innerWidth', { value: 390, writable: true, configurable: true });
    try {
      const { App } = await importApp();
      const view = render(<App />);

      // Open mobile sidebar drawer from topbar menu button
      const toggleBtn = await waitFor(() => {
        const btn = view.container.querySelector('.mobile-sidebar-toggle') as HTMLButtonElement | null;
        expect(btn).not.toBeNull();
        return btn!;
      });
      fireEvent.click(toggleBtn);

      const overlay = view.container.querySelector('.mobile-sidebar-overlay') as HTMLDivElement;
      expect(overlay.classList.contains('open')).toBe(true);

      // Existing mobile sidebar selectors remain intact alongside new scan button
      expect(view.container.querySelector('button[title="Home"]')).not.toBeNull();
      expect(view.container.querySelector('button[title="Settings"]')).not.toBeNull();
      expect(screen.getByTestId('mobile-sidebar-downloads')).toBeTruthy();

      const mobileScanBtn = screen.getByTestId('mobile-sidebar-scan-qr-btn');
      expect(mobileScanBtn.getAttribute('title')).toBe('qr_auth.scanner.trigger_label');
      expect(mobileScanBtn.getAttribute('aria-label')).toBe('qr_auth.scanner.trigger_label');

      // Legacy sidebar header action also exposes QR scan button
      const legacyScanBtn = screen.getByTestId('sidebar-scan-qr-btn');
      expect(legacyScanBtn.getAttribute('title')).toBe('qr_auth.scanner.trigger_label');

      // Clicking mobile sidebar QR scan closes the drawer and opens QrScannerDialog
      fireEvent.click(mobileScanBtn);
      await waitFor(() => {
        expect(screen.getByTestId('qr-scanner-dialog')).toBeTruthy();
      });
      expect(overlay.classList.contains('open')).toBe(false);

      // Close dialog, return to Dashboard/Home, reopen mobile sidebar, and verify scan button still works
      fireEvent.click(screen.getByTestId('qr-scanner-close'));
      await waitFor(() => {
        expect(screen.queryByTestId('qr-scanner-dialog')).toBeNull();
      });
      fireEvent.click(toggleBtn);
      fireEvent.click(view.container.querySelector('.mobile-sidebar-actions button[title="Home"]')!);
      expect(await screen.findByText('dashboard-page')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }));
      await waitFor(() => {
        expect(overlay.classList.contains('open')).toBe(true);
      });
      fireEvent.click(screen.getByTestId('mobile-sidebar-scan-qr-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('qr-scanner-dialog')).toBeTruthy();
        expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  });
});
