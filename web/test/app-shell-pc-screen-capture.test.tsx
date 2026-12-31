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

const { apiFetchMock, discoverSharedEntriesMock, openSharedEntryMock, openSharedEntryOptionsMock, useSubSessionsState } = appShellMocks;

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
    useSubSessionsState.enableReactiveHydrateShared = false;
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
  }, 20_000);

  it('routes unvisited primary (missing accountUserId) and companion shared entries via openSharedEntry, rejecting mismatched account and viewer shares', async () => {
    const primaryShare = {
      id: 'share-primary-1',
      serverId: 'srv-shared-primary',
      serverName: 'Primary Shared',
      role: 'participant' as const,
      status: 'active' as const,
      target: { kind: 'main' as const, sessionName: 'deck_shared_main' },
      targetLabel: 'Shared Main',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
      // Intentionally omit accountUserId to match real web/src/api.ts:2949 primary share records.
    };
    const companionShare = {
      id: 'share-companion-2',
      serverId: 'srv-shared-companion',
      serverName: 'Companion Shared',
      accountUserId: 'user-companion-2',
      role: 'participant' as const,
      status: 'active' as const,
      target: { kind: 'subsession' as const, subSessionId: 'sub-comp-1' },
      targetLabel: 'Companion Sub',
      parentSessionName: 'deck_comp_main',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
    };
    const viewerShare = {
      id: 'share-viewer-3',
      serverId: 'srv-shared-viewer',
      serverName: 'Viewer Only',
      role: 'viewer' as const,
      status: 'active' as const,
      target: { kind: 'main' as const, sessionName: 'deck_viewer_main' },
      targetLabel: 'Viewer Main',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
    };

    discoverSharedEntriesMock.mockResolvedValue([primaryShare, companionShare, viewerShare]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; sessionName?: string; subSessionId?: string }) => {
      const isCompanion = target.kind === 'subsession' && target.subSessionId === 'sub-comp-1';
      const serverId = isCompanion ? 'srv-shared-companion' : 'srv-shared-primary';
      const shareId = isCompanion ? 'share-companion-2' : 'share-primary-1';
      return {
        server: { id: serverId, name: serverId, status: 'online', lastHeartbeatAt: Date.now() },
        target: {
          ...target,
          serverId,
        },
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [shareId],
          primaryShareId: shareId,
          authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: target.sessionName ?? 'deck_comp_main', title: 'Shared Session', state: 'idle', agentType: 'claude-code-sdk' }],
        subSessions: target.kind === 'subsession' && target.subSessionId
          ? [{
              subSessionId: target.subSessionId,
              sessionName: `deck_sub_${target.subSessionId}`,
              type: 'claude-code-sdk',
              title: 'Companion Sub',
              parentSessionName: 'deck_comp_main',
              state: 'idle',
            }]
          : [],
      };
    });

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    await waitFor(() => {
      expect(deliverListener).not.toBeNull();
      expect(syncTargetSessions).toHaveBeenCalled();
    });

    // Wait for sharedEntries discovery to populate synced catalog.
    await waitFor(() => {
      const latest = syncTargetSessions.mock.calls.at(-1)?.[0] as PcCaptureTargetSession[] | undefined;
      expect(latest?.some((t) => t.serverId === 'srv-shared-primary' && t.accountUserId === 'user-1')).toBe(true);
      expect(latest?.some((t) => t.serverId === 'srv-shared-companion' && t.accountUserId === 'user-companion-2')).toBe(true);
    });
    const synced = syncTargetSessions.mock.calls.at(-1)![0] as PcCaptureTargetSession[];
    expect(synced.some((t) => t.serverId === 'srv-shared-viewer')).toBe(false);

    // 1. Viewer share delivery is rejected without opening.
    await act(async () => {
      deliverListener!({
        requestId: 'req-share-viewer',
        kind: 'text',
        mode: 'send_now',
        target: {
          serverId: 'srv-shared-viewer',
          sessionName: 'deck_viewer_main',
          label: 'Viewer Main',
          accountUserId: 'user-1',
        },
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Must fail',
      });
    });
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'req-share-viewer',
        ok: false,
      }));
    });
    expect(openSharedEntryMock).not.toHaveBeenCalled();

    // 2. Wrong accountUserId targeting companion share is rejected with account_mismatch.
    await act(async () => {
      deliverListener!({
        requestId: 'req-share-wrong-acct',
        kind: 'text',
        mode: 'send_now',
        target: {
          serverId: 'srv-shared-companion',
          sessionName: 'deck_sub_sub-comp-1',
          label: 'Companion Sub',
          isSub: true,
          parentSessionName: 'deck_comp_main',
          accountUserId: 'user-wrong',
        },
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Must fail',
      });
    });
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'req-share-wrong-acct',
        ok: false,
        error: 'target_server_not_found',
      }));
    });
    expect(openSharedEntryMock).not.toHaveBeenCalled();

    // 3. Unvisited primary-account share (missing raw accountUserId) opens via openSharedEntryMock.
    const primaryTarget = synced.find((t) => t.serverId === 'srv-shared-primary')!;
    await act(async () => {
      deliverListener!({
        requestId: 'req-share-primary-ok',
        kind: 'text',
        mode: 'send_now',
        target: primaryTarget,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Primary share OCR',
      });
    });
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledWith({
        kind: 'main',
        sessionName: 'deck_shared_main',
      });
    });

    // Clear first queued upload by consuming the primary share window, then verify companion share opens too.
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-consume-capture-deck_shared_main')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('session-pane-consume-capture-deck_shared_main'));
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'req-share-primary-ok',
        ok: true,
      }));
    });

    openSharedEntryMock.mockClear();
    openSharedEntryOptionsMock.mockClear();
    const companionTarget = synced.find((t) => t.serverId === 'srv-shared-companion')!;
    await act(async () => {
      deliverListener!({
        requestId: 'req-share-companion-ok',
        kind: 'text',
        mode: 'send_now',
        target: companionTarget,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Companion share OCR',
      });
    });
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledWith({
        kind: 'subsession',
        subSessionId: 'sub-comp-1',
      });
      expect(openSharedEntryOptionsMock).toHaveBeenCalledWith(
        { kind: 'subsession', subSessionId: 'sub-comp-1' },
        expect.objectContaining({ accountUserId: 'user-companion-2' }),
      );
    });
  });

  it('switches between two independent shared sub-sessions on the same server and same account without stalling on wait_sub', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    const shareA = {
      id: 'share-same-a',
      serverId: 'srv-shared-same',
      serverName: 'Same Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      target: { kind: 'subsession' as const, subSessionId: 'sub-same-a' },
      targetLabel: 'Shared Sub A',
      parentSessionName: 'deck_same_main',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
    };
    const shareB = {
      id: 'share-same-b',
      serverId: 'srv-shared-same',
      serverName: 'Same Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      target: { kind: 'subsession' as const, subSessionId: 'sub-same-b' },
      targetLabel: 'Shared Sub B',
      parentSessionName: 'deck_same_main',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
    };

    discoverSharedEntriesMock.mockResolvedValue([shareA, shareB]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; subSessionId?: string }) => {
      const subId = target.subSessionId === 'sub-same-b' ? 'sub-same-b' : 'sub-same-a';
      const shareId = subId === 'sub-same-b' ? 'share-same-b' : 'share-same-a';
      const title = subId === 'sub-same-b' ? 'Shared Sub B' : 'Shared Sub A';
      return {
        server: { id: 'srv-shared-same', name: 'Same Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: { kind: 'subsession', serverId: 'srv-shared-same', subSessionId: subId },
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [shareId],
          primaryShareId: shareId,
          authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_same_main', title: 'Same Main', state: 'idle', agentType: 'claude-code-sdk' }],
        subSessions: [{
          subSessionId: subId,
          sessionName: `deck_sub_${subId}`,
          type: 'claude-code-sdk',
          title,
          parentSessionName: 'deck_same_main',
          state: 'idle',
        }],
      };
    });

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    await waitFor(() => {
      const latest = syncTargetSessions.mock.calls.at(-1)?.[0] as PcCaptureTargetSession[] | undefined;
      expect(latest?.some((t) => t.serverId === 'srv-shared-same' && t.sessionName === 'deck_sub_sub-same-a')).toBe(true);
      expect(latest?.some((t) => t.serverId === 'srv-shared-same' && t.sessionName === 'deck_sub_sub-same-b')).toBe(true);
    });
    const synced = syncTargetSessions.mock.calls.at(-1)![0] as PcCaptureTargetSession[];
    const targetA = synced.find((t) => t.serverId === 'srv-shared-same' && t.sessionName === 'deck_sub_sub-same-a')!;
    const targetB = synced.find((t) => t.serverId === 'srv-shared-same' && t.sessionName === 'deck_sub_sub-same-b')!;

    // 1. Open and consume independent shared sub-session A first.
    await act(async () => {
      deliverListener!({
        requestId: 'req-same-a',
        kind: 'text',
        mode: 'send_now',
        target: targetA,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Hello A',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('sub-window-pending-capture-sub-same-a')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('sub-window-consume-capture-sub-same-a'));
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-same-a', ok: true }));
    });

    // 2. While still inside shared sub-session A's scope (same server & same account),
    // deliver to independent shared sub-session B -> must switch via openSharedEntry(B), NOT stall in wait_sub.
    openSharedEntryMock.mockClear();
    await act(async () => {
      deliverListener!({
        requestId: 'req-same-b-1',
        kind: 'text',
        mode: 'send_now',
        target: targetB,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Hello B',
      });
    });
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledWith({
        kind: 'subsession',
        subSessionId: 'sub-same-b',
      });
      expect(screen.getByTestId('sub-window-pending-capture-sub-same-b')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('sub-window-consume-capture-sub-same-b'));
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-same-b-1', ok: true }));
    });
    const acksForB = ackDelivery.mock.calls.filter(([a]) => a.requestId === 'req-same-b-1');
    expect(acksForB).toHaveLength(1);

    // 3. Delivering again while B is already open must NOT re-open B's share entry.
    openSharedEntryMock.mockClear();
    await act(async () => {
      deliverListener!({
        requestId: 'req-same-b-2',
        kind: 'text',
        mode: 'send_now',
        target: targetB,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Hello B again',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('sub-window-pending-capture-sub-same-b')).toBeTruthy();
    });
    expect(openSharedEntryMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('sub-window-consume-capture-sub-same-b'));
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-same-b-2', ok: true }));
    });
  });

  it('upgrades from a viewer main share to an independent participant sub-session share even when the sub-session is already loaded', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    const viewerMainShare = {
      id: 'share-viewer-main',
      serverId: 'srv-shared-upgrade',
      serverName: 'Upgrade Server',
      role: 'viewer' as const,
      status: 'active' as const,
      target: { kind: 'main' as const, sessionName: 'deck_upgrade_main' },
      targetLabel: 'Upgrade Main (Viewer)',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
    };
    const participantSubShare = {
      id: 'share-part-sub',
      serverId: 'srv-shared-upgrade',
      serverName: 'Upgrade Server',
      role: 'participant' as const,
      status: 'active' as const,
      target: { kind: 'subsession' as const, subSessionId: 'sub-child-priv' },
      targetLabel: 'Child Sub (Participant)',
      parentSessionName: 'deck_upgrade_main',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      statusObservedAt: Date.now(),
    };

    discoverSharedEntriesMock.mockResolvedValue([viewerMainShare, participantSubShare]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; sessionName?: string; subSessionId?: string }) => {
      if (target.kind === 'main') {
        return {
          server: { id: 'srv-shared-upgrade', name: 'Upgrade Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared-upgrade', sessionName: 'deck_upgrade_main' },
          coverage: {
            effectiveRole: 'viewer',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-viewer-main'],
            primaryShareId: 'share-viewer-main',
            authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_upgrade_main', title: 'Upgrade Main', state: 'idle', agentType: 'claude-code-sdk' }],
          // Server includes sub-child-priv inside the viewer main share's loaded sub-session list.
          subSessions: [{
            subSessionId: 'sub-child-priv',
            sessionName: 'deck_sub_sub-child-priv',
            type: 'claude-code-sdk',
            title: 'Child Sub',
            parentSessionName: 'deck_upgrade_main',
            state: 'idle',
          }],
        };
      }
      return {
        server: { id: 'srv-shared-upgrade', name: 'Upgrade Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: { kind: 'subsession', serverId: 'srv-shared-upgrade', subSessionId: 'sub-child-priv' },
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-part-sub'],
          primaryShareId: 'share-part-sub',
          authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_upgrade_main', title: 'Upgrade Main', state: 'idle', agentType: 'claude-code-sdk' }],
        subSessions: [{
          subSessionId: 'sub-child-priv',
          sessionName: 'deck_sub_sub-child-priv',
          type: 'claude-code-sdk',
          title: 'Child Sub',
          parentSessionName: 'deck_upgrade_main',
          state: 'idle',
        }],
      };
    });

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    await waitFor(() => {
      const latest = syncTargetSessions.mock.calls.at(-1)?.[0] as PcCaptureTargetSession[] | undefined;
      expect(latest?.some((t) => t.serverId === 'srv-shared-upgrade' && t.sessionName === 'deck_sub_sub-child-priv')).toBe(true);
    });
    const synced = syncTargetSessions.mock.calls.at(-1)![0] as PcCaptureTargetSession[];
    // Viewer main session must stay excluded from writable capture targets.
    expect(synced.some((t) => t.serverId === 'srv-shared-upgrade' && t.sessionName === 'deck_upgrade_main')).toBe(false);
    const childTarget = synced.find((t) => t.serverId === 'srv-shared-upgrade' && t.sessionName === 'deck_sub_sub-child-priv')!;

    // First, open the viewer main share so sub-child-priv is already loaded under a viewer connection.
    fireEvent.click(screen.getByTestId('server-icon-srv-shared-upgrade'));
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledWith({
        kind: 'main',
        sessionName: 'deck_upgrade_main',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_upgrade_main').getAttribute('data-share-role')).toBe('viewer');
    });

    // Deliver capture to sub-child-priv: despite already being in subSessions, the active connection
    // is only viewer -> App MUST switch to the participant sub-session share before consuming!
    openSharedEntryMock.mockClear();
    await act(async () => {
      deliverListener!({
        requestId: 'req-upgrade-sub',
        kind: 'text',
        mode: 'send_now',
        target: childTarget,
        fileName: 'ocr.txt',
        mimeType: 'text/plain',
        text: 'Upgrade to participant',
      });
    });
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledWith({
        kind: 'subsession',
        subSessionId: 'sub-child-priv',
      });
      const win = screen.getByTestId('sub-session-window-sub-child-priv');
      expect(win.getAttribute('data-share-role')).toBe('participant');
      expect(screen.getByTestId('sub-window-pending-capture-sub-child-priv')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('sub-window-consume-capture-sub-child-priv'));
    await waitFor(() => {
      expect(ackDelivery).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-upgrade-sub', ok: true }));
    });
  });
});
