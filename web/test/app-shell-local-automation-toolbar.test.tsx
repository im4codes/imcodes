/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { LOCAL_AUTOMATION_OPEN_PENDING_KEY } from '@shared/local-automation.js';

const consumeHolder = vi.hoisted(() => ({ fn: (() => false) as () => boolean }));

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
vi.mock('../src/pages/SettingsPage.js', async () => {
  const { useState } = await import('preact/hooks');
  return {
    SettingsPage: () => {
      const [mountedTab] = useState(() => (consumeHolder.fn() ? 'automation' : 'profile'));
      return <div data-testid="settings-mount-tab">{mountedTab}</div>;
    },
  };
});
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
  serverList,
  sessionList,
  setupAppShellAfterEach,
  setupAppShellBeforeEach,
  setupKeyboardShortcutsBeforeEach,
} from './helpers/app-shell-harness.js';

const { apiFetchMock } = appShellMocks;

type WinWithPending = typeof globalThis & {
  __IMCODES_PC_APP__?: { isElectron?: boolean; localAutomation?: Record<string, unknown> };
} & Partial<Record<typeof LOCAL_AUTOMATION_OPEN_PENDING_KEY, boolean>>;

describe('App desktop Local Automation toolbar & cold-start pending open', () => {
  beforeEach(async () => {
    setupAppShellBeforeEach();
    setupKeyboardShortcutsBeforeEach();
    const laMod = await import('../src/components/LocalAutomationPanel.js');
    consumeHolder.fn = laMod.consumePendingLocalAutomationTab;
    consumeHolder.fn();
    delete (globalThis as WinWithPending).__IMCODES_PC_APP__;
    delete (globalThis as WinWithPending)[LOCAL_AUTOMATION_OPEN_PENDING_KEY];
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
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
    consumeHolder.fn();
    delete (globalThis as WinWithPending).__IMCODES_PC_APP__;
    delete (globalThis as WinWithPending)[LOCAL_AUTOMATION_OPEN_PENDING_KEY];
    setupAppShellAfterEach();
  });

  it('hides the desktop toolbar button when running outside the PC App', async () => {
    const { App } = await import('../src/app.js');
    render(<App />);
    await screen.findByTestId('desktop-recent-topics-toggle-btn');
    expect(screen.queryByTestId('desktop-local-automation-btn')).toBeNull();
  }, 20_000);

  it('clicks the real desktop toolbar button and mounts SettingsPage directly on the automation tab', async () => {
    (globalThis as WinWithPending).__IMCODES_PC_APP__ = { isElectron: true, localAutomation: {} };
    const { App } = await import('../src/app.js');
    render(<App />);

    const btn = await screen.findByTestId('desktop-local-automation-btn');
    expect(screen.queryByTestId('settings-mount-tab')).toBeNull();

    fireEvent.click(btn);

    await waitFor(() => {
      expect(screen.getByTestId('settings-mount-tab').textContent).toBe('automation');
    });
  });

  it('consumes a pre-mount pending open request once auth finishes restoring', async () => {
    (globalThis as WinWithPending).__IMCODES_PC_APP__ = { isElectron: true, localAutomation: {} };
    localStorage.removeItem('rcc_auth');
    let resolveAuth!: (value: unknown) => void;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => {
          resolveAuth = resolve;
        });
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    (globalThis as WinWithPending)[LOCAL_AUTOMATION_OPEN_PENDING_KEY] = true;
    const { App } = await import('../src/app.js');
    render(<App />);

    // Before auth resolves, SettingsPage has not mounted yet and pending flag stays intact.
    expect(screen.queryByTestId('settings-mount-tab')).toBeNull();
    expect((globalThis as WinWithPending)[LOCAL_AUTOMATION_OPEN_PENDING_KEY]).toBe(true);

    // Once auth resolves, the pending flag is cleared and SettingsPage mounts on automation tab.
    resolveAuth({ id: 'user-1', hasPassword: true });
    await waitFor(() => {
      expect(screen.getByTestId('settings-mount-tab').textContent).toBe('automation');
    });
    expect((globalThis as WinWithPending)[LOCAL_AUTOMATION_OPEN_PENDING_KEY]).toBeUndefined();
  });
});
