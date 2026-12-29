/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { PcCaptureDeliveryAck, PcCaptureDeliveryRequest, PcCaptureTargetSession } from '@shared/pc-screen-capture.js';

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

const { apiFetchMock, useSubSessionsState } = appShellMocks;

describe('App shell PC screen capture cross-server sub-session routing & ack', () => {
  let deliverListener: ((req: PcCaptureDeliveryRequest) => void) | null = null;
  let syncTargetSessions: ReturnType<typeof vi.fn>;
  let ackDelivery: ReturnType<typeof vi.fn>;
  let reportDeliveryProgress: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setupAppShellBeforeEach();
    setupKeyboardShortcutsBeforeEach();
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
    deliverListener = null;
    syncTargetSessions = vi.fn();
    ackDelivery = vi.fn(async (_ack: PcCaptureDeliveryAck) => true);
    reportDeliveryProgress = vi.fn();

    const remoteSubs = [
      {
        id: 'sub-r2',
        serverId: 'srv-2',
        sessionName: 'deck_sub_sub-r2',
        type: 'claude-code-sdk',
        runtimeType: 'transport',
        label: 'Remote Target Sub',
        parentSession: 'deck_remote_main',
        state: 'idle',
        closedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'sub-other',
        serverId: 'srv-2',
        sessionName: 'deck_sub_sub-other',
        type: 'claude-code-sdk',
        runtimeType: 'transport',
        label: 'Other Remote Sub',
        parentSession: 'deck_remote_main',
        state: 'idle',
        closedAt: null,
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    useSubSessionsState.subSessions = [];
    useSubSessionsState.visibleSubSessions = [];
    useSubSessionsState.loadedServerId = 'srv-1';

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://app.im.codes' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11', accountUserId: 'user-1' },
            { id: 'srv-2', name: 'Beta', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11', accountUserId: 'user-1' },
          ],
        };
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
      if (path === '/api/server/srv-2/sessions') {
        useSubSessionsState.subSessions = remoteSubs;
        useSubSessionsState.visibleSubSessions = remoteSubs;
        useSubSessionsState.loadedServerId = 'srv-2';
        return {
          sessions: [
            {
              name: 'deck_remote_main',
              project_name: 'Remote',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              agent_version: '5.0',
              state: 'idle',
              project_dir: '/work/remote',
              runtime_type: 'transport',
              label: 'Remote Main',
            },
          ],
        };
      }
      if (path === '/api/server/srv-2/sub-sessions') {
        return { subSessions: remoteSubs };
      }
      if (path === '/api/server/srv-1/sub-sessions') {
        return { subSessions: [] };
      }
      return {};
    });

    (window as Window & { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      screenCapture: {
        syncTargetSessions,
        ackDelivery,
        reportDeliveryProgress,
        onDeliverCapture: (listener: (req: PcCaptureDeliveryRequest) => void) => {
          deliverListener = listener;
          return () => {
            if (deliverListener === listener) deliverListener = null;
          };
        },
      },
    };
  });

  afterEach(() => {
    delete (window as Window & { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    cleanup();
    setupAppShellAfterEach();
  });

  it('switches server on bridge delivery, opens target sub-session window, routes queue exclusively to it, and acks delivery', async () => {
    const { App } = await importApp();
    render(<App />);

    // Initial mount on srv-1 main session.
    await screen.findByTestId('session-pane-deck_alpha_brain');
    await waitFor(() => {
      expect(deliverListener).not.toBeNull();
    });

    const target: PcCaptureTargetSession = {
      serverId: 'srv-2',
      serverName: 'Beta',
      sessionName: 'deck_sub_sub-r2',
      label: 'Remote Target Sub',
      isSub: true,
      subSessionId: 'sub-r2',
      parentSessionName: 'deck_remote_main',
      accountUserId: 'user-1',
    };

    // Trigger real bridge delivery event targeting a sub-session on another server.
    await act(async () => {
      deliverListener!({
        requestId: 'req-app-shell-sub',
        kind: 'text',
        mode: 'send_now',
        target,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Cross-server App shell OCR',
      });
    });

    // App switches to srv-2, mounts deck_remote_main, opens sub-r2, and delivers exclusively to sub-r2.
    await waitFor(() => {
      expect(screen.getByTestId('sub-window-pending-capture-sub-r2')).toBeTruthy();
    });
    const pendingEl = screen.getByTestId('sub-window-pending-capture-sub-r2');
    expect(pendingEl.getAttribute('data-request-id')).toBe('req-app-shell-sub');
    expect(pendingEl.getAttribute('data-server-id')).toBe('srv-2');
    expect(pendingEl.getAttribute('data-session-name')).toBe('deck_sub_sub-r2');

    // Main session pane and unrelated sub-session window must NOT receive the queued capture.
    expect(screen.getByTestId('session-pane-deck_remote_main').getAttribute('data-pending-capture-request')).toBe('');
    expect(screen.queryByTestId('sub-window-pending-capture-sub-other')).toBeNull();

    // Consuming in the mounted target sub-session clears the queue and acks the PC App bridge.
    fireEvent.click(screen.getByTestId('sub-window-consume-capture-sub-r2'));
    await waitFor(() => {
      expect(screen.queryByTestId('sub-window-pending-capture-sub-r2')).toBeNull();
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'req-app-shell-sub',
        ok: true,
      }));
    });
  });
});
