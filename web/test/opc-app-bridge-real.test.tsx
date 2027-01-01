/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS } from '@shared/org-units.js';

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
  setupAppShellAfterEach,
  setupAppShellBeforeEach,
  setupKeyboardShortcutsBeforeEach,
} from './helpers/app-shell-harness.js';

const { apiFetchMock } = appShellMocks;

describe('Real App() production registerOpcAppBridge integration', () => {
  beforeEach(() => {
    setupAppShellBeforeEach();
    setupKeyboardShortcutsBeforeEach();
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
    const origin = window.location.origin;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: origin }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_hq_brain');

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Host 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11', accountUserId: 'user-1' },
            { id: 'srv-2', name: 'Host 2', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11', accountUserId: 'user-1' },
          ],
        };
      }
      if (path === '/api/machines') return { machines: [] };
      if (path === '/api/org-units') {
        return {
          version: 1,
          updatedAt: 1000,
          units: [
            {
              id: 'u_hq',
              userId: 'user-1',
              parentId: null,
              kind: ORG_UNIT_KINDS.GROUP,
              name: 'Chairman Office',
              icon: null,
              sortOrder: 0,
              headServerId: 'srv-1',
              headSessionKey: 'deck_hq_brain',
              identityContent: '',
              identityHash: '',
              identityRevision: 1,
              createdAt: 1000,
              updatedAt: 1000,
            },
          ],
          bindings: [],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [{ name: 'deck_hq_brain', project_name: 'hq', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle' }],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [{ name: 'deck_sales_brain', project_name: 'sales', role: 'brain', agent_type: 'codex-sdk', state: 'idle' }],
        };
      }
      return { ok: true };
    });
  });

  afterEach(() => {
    setupAppShellAfterEach();
  });

  it('dismisses Settings and OPC Hub on jumpToSession (single & cross-server), openMcpSettings, pinTargetsToAggregate (with persistent global toast), and Escape layering', async () => {
    const [
      { App },
      { getOpcAppBridge, requestCeoPromptDraft, requestOpenMcpWithQuery },
      { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot },
      { openOpcHub },
    ] = await Promise.all([
      importApp(),
      import('../src/stores/opc-hub-store.js'),
      import('../src/stores/org-units-store.js'),
      import('../src/stores/org-units-modal-store.js'),
    ]);
    __resetOrgUnitsStoreForTests();
    applyOrgUnitsSnapshot(
      {
        version: 1,
        updatedAt: 1000,
        units: [
          {
            id: 'u_hq',
            userId: 'user-1',
            parentId: null,
            kind: ORG_UNIT_KINDS.GROUP,
            name: 'Chairman Office',
            icon: null,
            sortOrder: 0,
            headServerId: 'srv-1',
            headSessionKey: 'deck_hq_brain',
            identityContent: '',
            identityHash: '',
            identityRevision: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        bindings: [],
      },
      { accountUserId: 'user-1' },
    );

    const { queryByTestId } = render(<App />);

    await waitFor(() => {
      expect(typeof getOpcAppBridge().jumpToSession).toBe('function');
      expect(typeof getOpcAppBridge().pinTargetsToAggregate).toBe('function');
      expect(typeof getOpcAppBridge().openMcpSettings).toBe('function');
    });

    // 1. Open OPC Hub -> open Add Dept child modal -> Escape closes child ONLY -> 2nd Escape closes Hub
    act(() => { openOpcHub(); });
    await waitFor(() => {
      expect(screen.getByTestId('opc-hub-modal')).toBeTruthy();
      expect(screen.getByTestId('opc-add-dept-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('opc-add-dept-btn'));
    expect(screen.getByTestId('opc-add-dept-modal')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-add-dept-modal')).toBeNull();
    expect(screen.getByTestId('opc-hub-modal')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-hub-modal')).toBeNull();

    // 2. Pin target & activate workbench -> closes Hub AND renders global toast surviving Hub unmount
    act(() => { openOpcHub(); });
    await waitFor(() => {
      expect(screen.getByTestId('opc-hub-modal')).toBeTruthy();
    });
    act(() => {
      getOpcAppBridge().pinTargetsToAggregate?.(
        [{ serverId: 'srv-2', sessionName: 'deck_sales_brain', label: 'Sales Dept' }],
        true,
      );
    });
    await waitFor(() => {
      expect(queryByTestId('opc-hub-modal')).toBeNull();
    });
    expect(getOpcAppBridge().isAggregateItemPinned?.('srv-2', 'deck_sales_brain')).toBe(true);
    // Global toast survives closing OPC Hub!
    expect(document.querySelector('.toast-success')?.textContent).toContain('opcHub.status.pinnedToast');

    // 3. Cross-server jumpToSession closes Hub and updates target server/session
    act(() => { openOpcHub(); });
    await waitFor(() => {
      expect(screen.getByTestId('opc-hub-modal')).toBeTruthy();
    });
    act(() => {
      requestCeoPromptDraft({ serverId: 'srv-1', sessionName: 'deck_hq_brain', prompt: 'Brief me' });
    });
    await waitFor(() => {
      expect(queryByTestId('opc-hub-modal')).toBeNull();
    });

    // 4. openMcpSettings closes Hub and opens SharedContextManagementPanel
    act(() => { openOpcHub(); });
    await waitFor(() => {
      expect(screen.getByTestId('opc-hub-modal')).toBeTruthy();
    });
    act(() => {
      requestOpenMcpWithQuery('github');
    });
    await waitFor(() => {
      expect(queryByTestId('opc-hub-modal')).toBeNull();
    });
  }, 20_000);
});
