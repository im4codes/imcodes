/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { PcAppLocalNodeStatus } from '../src/native-platform.js';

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

const { apiFetchMock, discoverSharedEntriesMock, openSharedEntryMock } = appShellMocks;

describe('App shell PC local-server auto-switch manual cancellation', () => {
  let localNodeListener: ((status: PcAppLocalNodeStatus) => void) | null = null;
  let serverListCalls = 0;
  let includeNewBoundServer = false;

  beforeEach(() => {
    setupAppShellBeforeEach();
    setupKeyboardShortcutsBeforeEach();
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
    localNodeListener = null;
    serverListCalls = 0;
    includeNewBoundServer = false;

    const origin = window.location.origin;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: origin }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus: vi.fn(async () => ({
          currentOrigin: origin,
          nodeId: null,
          identityServerOrigin: null,
          boundToDifferentServer: false,
          localBoundServerId: null,
          canInstallThisComputer: true,
          installing: false,
        })),
        onChanged: vi.fn((listener: (status: PcAppLocalNodeStatus) => void) => {
          localNodeListener = listener;
          return () => {
            if (localNodeListener === listener) localNodeListener = null;
          };
        }),
      },
    };

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        serverListCalls += 1;
        const servers = [
          { id: 'srv-1', name: 'Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11', accountUserId: 'user-1' },
        ];
        if (includeNewBoundServer) {
          servers.push({ id: 'srv-new-local', name: 'New Local PC', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11', accountUserId: 'user-1' });
        }
        return { servers };
      }
      if (path === '/api/machines') {
        return { machines: [] };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            {
              name: 'deck_alpha_brain',
              project_name: 'Alpha',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              agent_version: '5.0',
              state: 'idle',
              project_dir: '/work/alpha',
              runtime_type: 'transport',
              label: 'Alpha Brain',
            },
          ],
        };
      }
      if (path === '/api/server/srv-new-local/sessions') {
        return {
          sessions: [
            {
              name: 'deck_new_brain',
              project_name: 'NewPC',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              agent_version: '5.0',
              state: 'idle',
              project_dir: '/work/new',
              runtime_type: 'transport',
              label: 'New Brain',
            },
          ],
        };
      }
      if (path.endsWith('/sub-sessions')) {
        return { subSessions: [] };
      }
      return {};
    });

    discoverSharedEntriesMock.mockResolvedValue([
      {
        id: 'share-desk-1',
        serverId: 'srv-shared-desk',
        serverName: 'Shared Desk Server',
        role: 'participant',
        status: 'active',
        target: { kind: 'server' },
        targetLabel: 'Shared Desk Server',
        serverStatus: 'online',
        lastHeartbeatAt: Date.now(),
        statusObservedAt: Date.now(),
      },
    ]);

    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared-desk', name: 'Shared Desk Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server' },
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-desk-1'],
        primaryShareId: 'share-desk-1',
        authorizedAt: Date.now(),
      },
      sessions: [{ sessionName: 'deck_shared_main', title: 'Shared Main', state: 'idle', agentType: 'claude-code-sdk' }],
      subSessions: [],
    });
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__;
    setupAppShellAfterEach();
  });

  it('cancels pending fresh-bind auto-switch when user clicks a shared server icon in desktop ServerIconBar', async () => {
    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    const sharedBtn = await screen.findByTestId('server-icon-srv-shared-desk');
    await waitFor(() => {
      expect(localNodeListener).not.toBeNull();
    });

    const callsBeforeBind = serverListCalls;
    await act(async () => {
      localNodeListener!({
        currentOrigin: window.location.origin,
        nodeId: null,
        identityServerOrigin: null,
        boundToDifferentServer: false,
        localBoundServerId: 'srv-new-local',
        canInstallThisComputer: true,
        installing: false,
        changeReason: 'bind',
      });
    });

    // Immediate uncoalesced refresh ran because srv-new-local is not in /api/server yet.
    await waitFor(() => {
      expect(serverListCalls).toBeGreaterThan(callsBeforeBind);
    });

    // User manually clicks the shared server in desktop ServerIconBar while bind retry is pending.
    fireEvent.click(sharedBtn);
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
    });
    const callsAfterManualClick = serverListCalls;

    // Even once srv-new-local becomes available and /api/server returns it, the manual shared choice stays active.
    includeNewBoundServer = true;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });

    expect(serverListCalls).toBe(callsAfterManualClick);
    expect(screen.queryByTestId('session-pane-deck_new_brain')).toBeNull();
    expect(screen.getByTestId('server-icon-bar').getAttribute('data-return-hint-server-id')).toBeTruthy();
  }, 30_000);
});
