/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';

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
  setupAppShellBeforeEach,
  setupAppShellAfterEach,
  setupKeyboardShortcutsBeforeEach,
} from './helpers/app-shell-harness.js';

const { apiFetchMock } = appShellMocks;

describe('App mobile zero-server Controlled Nodes entry', () => {
  beforeEach(() => {
    setupAppShellBeforeEach();
    setupKeyboardShortcutsBeforeEach();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://app.im.codes' }));
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [] };
      return {};
    });
  });

  afterEach(() => {
    cleanup();
    setupAppShellAfterEach();
  });

  it('opens ControlledNodesPanel and closes the mobile drawer when servers=[] and selectedServerId=null', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    Object.defineProperty(window, 'innerWidth', { value: 375, writable: true, configurable: true });
    try {
      const { App } = await importApp();
      const view = render(<App />);

      const menuBtn = await waitFor(() => {
        const btn = view.container.querySelector('.mobile-dashboard-menu-button') as HTMLButtonElement | null;
        expect(btn).toBeTruthy();
        return btn!;
      }, { timeout: 10000 });

      // Before opening the drawer, the closed-drawer button must not be mounted (prevents duplicate accessible matches).
      expect(screen.queryByTestId('mobile-sidebar-controlled-nodes-btn')).toBeNull();
      expect(screen.queryByTestId('controlled-nodes-mock')).toBeNull();
      fireEvent.click(menuBtn);

      const overlay = view.container.querySelector('.mobile-sidebar-overlay') as HTMLElement;
      await waitFor(() => {
        expect(overlay.classList.contains('open')).toBe(true);
      });

      const nodesBtn = screen.getByTestId('mobile-sidebar-controlled-nodes-btn');
      expect(nodesBtn.textContent).toContain('controlled_nodes.title');

      fireEvent.click(nodesBtn);

      await waitFor(() => {
        expect(screen.getByTestId('controlled-nodes-mock')).toBeTruthy();
        expect(overlay.classList.contains('open')).toBe(false);
        expect(screen.queryByTestId('mobile-sidebar-controlled-nodes-btn')).toBeNull();
      });

      // Ensure ControlledNodesPanel floats cleanly above mobile-dashboard-menu-button (z-index: 2).
      const panel = screen.getByTestId('floating-panel-controlled-nodes');
      expect(Number(panel.style.zIndex || 0)).toBeGreaterThan(2);

      // Zero-daemon full control flows: Remote Desktop Workspace
      fireEvent.click(screen.getByText('controlled-nodes-panel'));
      await waitFor(() => {
        expect(screen.getByTestId('remote-desktop-workspace')).toBeTruthy();
      });
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => {
        expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull();
        expect(screen.getByTestId('controlled-nodes-mock')).toBeTruthy();
      });

      // Zero-daemon full control flows: Desktop Wall
      fireEvent.click(screen.getByText('controlled-nodes-wall'));
      await waitFor(() => {
        expect(screen.getByTestId('remote-desktop-wall')).toBeTruthy();
      });
      fireEvent.click(screen.getByText('remote-desktop-wall-close'));
      await waitFor(() => {
        expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();
        expect(screen.getByTestId('controlled-nodes-mock')).toBeTruthy();
      });

      // Zero-daemon full control flows: Machine Terminal
      fireEvent.click(screen.getByText('controlled-nodes-terminal'));
      await waitFor(() => {
        expect(screen.getByTestId('machine-terminal-panel')).toBeTruthy();
      });
      fireEvent.click(screen.getByText('machine-terminal-close'));
      await waitFor(() => {
        expect(screen.queryByTestId('machine-terminal-panel')).toBeNull();
        expect(screen.getByTestId('controlled-nodes-mock')).toBeTruthy();
      });

      // Zero-daemon full control flows: Connect by ID (must open guest overlay above panel and exit cleanly)
      const cnBeforeGuestZ = Number(screen.getByTestId('floating-panel-controlled-nodes').style.zIndex || 0);
      fireEvent.click(screen.getByText('controlled-nodes-connect-by-id'));
      const guestOverlay = await waitFor(() => {
        const element = view.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement | null;
        expect(element).not.toBeNull();
        return element!;
      });
      expect(Number(guestOverlay.style.zIndex || 0)).toBeGreaterThan(cnBeforeGuestZ);
      fireEvent.click(guestOverlay.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
      await waitFor(() => {
        expect(view.container.querySelector('.remote-desktop-guest-overlay')).toBeNull();
        expect(screen.getByTestId('controlled-nodes-mock')).toBeTruthy();
      });

      // Closing ControlledNodesPanel via its close button returns cleanly to DashboardPage without dead state.
      const controlledNodesPanel = screen.getByTestId('floating-panel-controlled-nodes');
      fireEvent.click(within(controlledNodesPanel).getByText('floating-close'));
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(screen.queryByTestId('controlled-nodes-mock')).toBeNull();
        expect(view.container.querySelector('.mobile-dashboard-menu-button')).toBeTruthy();
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);
});
