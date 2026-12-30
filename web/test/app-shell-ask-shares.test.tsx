/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { P2P_MSG } from '@shared/p2p-messages.js';
import { DAEMON_STATS_MSG } from '@shared/daemon-stats.js';
import { PROVIDER_AUTH_MSG, PROVIDER_AUTH_STATUS } from '@shared/provider-auth.js';
import { WORKSPACE_AGGREGATE_PREF_KEY } from '@shared/workspace-aggregate.js';
import { APP_THEME_MODE, APP_THEME_STORAGE_KEY } from '@shared/theme.js';
import { CHAT_MESSAGE_ORIGINS } from '@shared/chat-message-origin.js';
import { PUSH_TIMELINE_EVENT_MAX_AGE_MS, TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';
import { clearAllSupervisionTaskConsoleCaches } from '../src/supervision-task-console-cache.js';
import { SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY } from '../src/supervision-task-console-preferences.js';
import {
  SUBSESSION_DESKTOP_DOCK_SIDE,
  SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY,
  SUBSESSION_DESKTOP_LAYOUT,
  SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY,
} from '../src/subsession-desktop-layout-preference.js';
import {
  TEAM_DISCUSSION_LAYOUT,
  TEAM_DISCUSSION_LAYOUT_STORAGE_KEY,
} from '../src/team-discussion-layout-preference.js';
import { serverSessionStorageKey } from '../src/server-tab-state.js';
import { MACHINE_TERMINAL_MSG } from '@shared/machine-terminal.js';
import {
  readPendingMachineTerminalCloses,
  recordPendingMachineTerminalClose,
  resolveMachineTerminalAccountScope,
} from '../src/controlled-node-terminal.js';
import { readCachedServerSessions, writeCachedServerSessions } from '../src/session-list-cache.js';

import { collectHistoryAskQuestionSnapshot, findTrailingAskQuestion } from '../src/find-pending-question.js';
import {
  buildAskQuestionDismissScope,
  getPendingQuestionIdentityKey,
  loadPersistedAskDismissals,
} from '../src/ask-question-dismiss.js';
import { __resetExternalDeepLinkStateForTests } from '../src/native-deep-link.js';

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
  mutableState,
  pushTypeListeners,
  nonDevMockState,
  auditStableT,
  getPersistedOpenSubs,
  getPersistedMaximizedSubs,
  importApp,
  serverList,
  sessionList,
  sharedMainOpenResult,
  getActiveWsClient,
  ensureMobileSidebarServerListExpanded,
  setupAppShellBeforeEach,
  setupAppShellAfterEach,
  setupKeyboardShortcutsBeforeEach,
} from './helpers/app-shell-harness.js';

const {
  apiFetchMock,
  autoRegisterChatScrollState,
  chatScrollMock,
  clearApiKeyMock,
  clearAuthKeyMock,
  clearAuthKeyIdMock,
  clearServerUrlMock,
  configureApiKeyMock,
  discoverSharedEntriesMock,
  fetchMeMock,
  getAuthKeyMock,
  getAuthKeyIdMock,
  getServerUrlMock,
  initializeServerScopedAuthMock,
  listManagedSharesForServerMock,
  listP2pRunsMock,
  nativeState,
  openSharedEntryMock,
  openSharedEntryOptionsMock,
  wsInstances,
  useSubSessionsState,
  updateSubLocalMock,
  authExpiredState,
  loginAttemptState,
  loginState,
  syncedPrefs,
  apiConfigState,
  enterpriseMockState,
  auditI18nKeys,
  capacitorAppState,
  machineTerminalHarnessState,
} = appShellMocks;

beforeEach(() => setupAppShellBeforeEach());
afterEach(() => setupAppShellAfterEach());

describe('App shell (ask delivery & shared routes)', () => {
  it('subscribes sdk sub-sessions to transport live events even when runtimeType is missing', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [
      {
        id: 'sub-sdk',
        sessionName: 'deck_sub_alpha_sdk',
        parentSession: 'deck_alpha_brain',
        label: 'SDK',
        description: 'SDK session',
        cwd: '/work/alpha',
        type: 'claude-code-sdk',
        runtimeType: undefined,
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-process',
        sessionName: 'deck_sub_alpha_process',
        parentSession: 'deck_alpha_brain',
        label: 'Process',
        description: 'Process session',
        cwd: '/work/alpha',
        type: 'claude-code',
        runtimeType: undefined,
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0];
    expect(await screen.findByText('session-tabs')).toBeTruthy();

    // The production client announces connection asynchronously. The mock's
    // connect() only flips its own field, so drive the app-level connected
    // state explicitly before asserting subscription side effects.
    await act(async () => {
      ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
    });

    await waitFor(() => {
      expect(ws.subscribeTransportSession).toHaveBeenCalledWith('deck_sub_alpha_sdk', { replayHistory: false });
    });
    expect(ws.subscribeTransportSession).not.toHaveBeenCalledWith('deck_sub_alpha_process', expect.anything());
  }, 20_000);

  it('keeps cached P2P progress until an explicit status lookup confirms the run is missing', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();

    await act(async () => {
      ws.emit({
        type: P2P_MSG.RUN_UPDATE,
        run: {
          id: 'run-status-bar',
          status: 'running',
          mode_key: 'discuss',
          current_round: 1,
          total_rounds: 1,
          total_hops: 2,
          active_phase: 'hop',
          initiator_session: 'deck_alpha_brain',
          all_nodes: [
            { label: 'Cx1', agentType: 'codex-sdk', status: 'completed', phase: 'hop' },
            { label: 'Cu1', agentType: 'cursor-headless', status: 'running', phase: 'hop' },
          ],
        },
      });
    });

    const row = await screen.findByTestId('app-shell-p2p-discussion-p2p_run-status-bar');
    expect(row.getAttribute('data-state')).toBe('running');
    expect(screen.getByTestId('app-shell-p2p-node-p2p_run-status-bar-Cx1').textContent).toBe('Cx1:done');
    expect(screen.getByTestId('app-shell-subsession-bar').getAttribute('data-running-discussions')).toBe('1');

    await act(async () => {
      ws.emit({
        type: P2P_MSG.STATUS_RESPONSE,
        requestId: 'p2p-status-empty',
        runs: [],
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('app-shell-p2p-discussion-p2p_run-status-bar')).toBeTruthy();
      expect(screen.getByTestId('app-shell-subsession-bar').getAttribute('data-running-discussions')).toBe('1');
    });

    await act(async () => {
      ws.emit({
        type: P2P_MSG.STATUS_RESPONSE,
        requestId: 'p2p-status-missing',
        runId: 'run-status-bar',
        run: null,
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('app-shell-p2p-discussion-p2p_run-status-bar')).toBeNull();
      expect(screen.getByTestId('app-shell-subsession-bar').getAttribute('data-running-discussions')).toBe('0');
    });
  }, 20_000);

  it('restores scoped team discussion cards immediately when returning to a main tab before visible sub-sessions refresh', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            ...sessionList().sessions,
            { ...sessionList().sessions[0], name: 'deck_beta_brain', project_name: 'Beta', label: 'Beta Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const alphaSub = {
      id: 'sub-alpha-a1',
      sessionName: 'deck_sub_alpha_a1',
      parentSession: 'deck_alpha_brain',
      label: 'A1',
      description: '',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    };
    const betaSub = {
      id: 'sub-beta-b1',
      sessionName: 'deck_sub_beta_b1',
      parentSession: 'deck_beta_brain',
      label: 'B1',
      description: '',
      cwd: '/work/beta',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    };
    useSubSessionsState.subSessions = [alphaSub, betaSub];
    useSubSessionsState.visibleSubSessions = [alphaSub];

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();
    await act(async () => {
      ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      ws.emit({
        type: P2P_MSG.RUN_UPDATE,
        run: {
          id: 'run-alpha-sub-only',
          status: 'running',
          mode_key: 'discuss',
          current_round: 1,
          total_rounds: 1,
          total_hops: 1,
          active_phase: 'hop',
          current_target_session: 'deck_sub_alpha_a1',
          all_nodes: [
            { label: 'A1', agentType: 'codex-sdk', status: 'running', phase: 'hop' },
          ],
        },
      });
    });
    expect(await screen.findByTestId('app-shell-p2p-discussion-p2p_run-alpha-sub-only')).toBeTruthy();

    ws.p2pListDiscussions.mockClear();
    ws.p2pStatus.mockClear();
    useSubSessionsState.visibleSubSessions = [betaSub];
    fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('app-shell-p2p-discussion-p2p_run-alpha-sub-only')).toBeNull();
    });
    expect(ws.p2pListDiscussions).toHaveBeenCalledWith({ sessionName: 'deck_beta_brain' });
    expect(ws.p2pStatus).toHaveBeenCalledWith({ sessionName: 'deck_beta_brain' });

    ws.p2pListDiscussions.mockClear();
    ws.p2pStatus.mockClear();
    fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));

    await waitFor(() => {
      expect(screen.getByTestId('app-shell-p2p-discussion-p2p_run-alpha-sub-only')).toBeTruthy();
    });
    expect(ws.p2pListDiscussions).toHaveBeenCalledWith({ sessionName: 'deck_alpha_brain' });
    expect(ws.p2pStatus).toHaveBeenCalledWith({ sessionName: 'deck_alpha_brain' });
  }, 20_000);

  it('keeps a sub-session fullscreen state scoped to its main tab when switching tabs', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            ...sessionList().sessions,
            { ...sessionList().sessions[0], name: 'deck_beta_brain', project_name: 'Beta', label: 'Beta Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const alphaSub = {
      id: 'sub-alpha-fullscreen',
      sessionName: 'deck_sub_alpha_fullscreen',
      parentSession: 'deck_alpha_brain',
      label: 'Alpha child',
      description: '',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    };
    const betaSub = {
      id: 'sub-beta-fullscreen',
      sessionName: 'deck_sub_beta_fullscreen',
      parentSession: 'deck_beta_brain',
      label: 'Beta child',
      description: '',
      cwd: '/work/beta',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    };
    useSubSessionsState.subSessions = [alphaSub, betaSub];
    useSubSessionsState.visibleSubSessions = [alphaSub];

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));

    fireEvent.click(await screen.findByText('subbar-open-sub-alpha-fullscreen'));
    const alphaWindow = await screen.findByTestId('sub-session-window-sub-alpha-fullscreen');
    fireEvent.click(screen.getByText('sub-window-toggle-max-sub-alpha-fullscreen'));
    await waitFor(() => expect(alphaWindow.getAttribute('data-maximized')).toBe('true'));
    expect(getPersistedMaximizedSubs('srv-1', 'deck_alpha_brain')).toBe(JSON.stringify(['sub-alpha-fullscreen']));

    localStorage.setItem('rcc_open_subs_deck_beta_brain', JSON.stringify(['sub-beta-fullscreen']));
    localStorage.setItem('rcc_maximized_subs_srv-1_deck_beta_brain', '{malformed');
    useSubSessionsState.visibleSubSessions = [betaSub];
    fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
    await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-beta-fullscreen')).toBeTruthy());
    expect(screen.getByTestId('sub-session-window-sub-beta-fullscreen').getAttribute('data-maximized')).toBe('false');

    useSubSessionsState.visibleSubSessions = [alphaSub];
    fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
    await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-alpha-fullscreen').getAttribute('data-maximized')).toBe('true'));
    expect(screen.getByTestId('sub-session-window-sub-beta-fullscreen').getAttribute('data-maximized')).toBe('false');
  }, 20_000);

  it('nudges browser WebSocket recovery when daemon heartbeat is fresh but the tab is disconnected', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-05-31T12:00:00Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      expect(await screen.findByText('session-tabs')).toBeTruthy();
      const ws = wsInstances[wsInstances.length - 1];
      expect(ws.reconnectNow).not.toHaveBeenCalled();

      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });

      expect(wsInstances.some((instance) => instance.reconnectNow.mock.calls.some((call) => call[0] === true))).toBe(true);

      const activeWs = wsInstances.find((instance) => instance.reconnectNow.mock.calls.length > 0) ?? ws;
      const callsBeforeSlowHandshake = activeWs.reconnectNow.mock.calls.length;
      activeWs.connectionAttemptInFlight = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(activeWs.reconnectNow).toHaveBeenCalledTimes(callsBeforeSlowHandshake);
      activeWs.connectionAttemptInFlight = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(activeWs.reconnectNow.mock.calls.length).toBeGreaterThan(callsBeforeSlowHandshake);
      act(() => {
        activeWs.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });

      const callsAfterConnect = activeWs.reconnectNow.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(activeWs.reconnectNow).toHaveBeenCalledTimes(callsAfterConnect);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('brings a newly opened sub-session window above restored open sub-session windows', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_reviewer',
        parentSession: 'deck_alpha_brain',
        label: 'Reviewer',
        description: 'Reviewer session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const restored = await screen.findByTestId('sub-session-window-sub-1');
    await waitFor(() => expect(restored.getAttribute('data-active')).toBe('true'));

    fireEvent.click(screen.getByText('subbar-open-sub-2'));

    const opened = await screen.findByTestId('sub-session-window-sub-2');
    await waitFor(() => {
      expect(opened.getAttribute('data-active')).toBe('true');
      const restoredZ = Number((restored as HTMLElement).style.zIndex);
      const openedZ = Number((opened as HTMLElement).style.zIndex);
      expect(restoredZ).toBeGreaterThan(0);
      expect(openedZ).toBeGreaterThan(restoredZ);
    });
  }, 20_000);

  it('keeps multiple desktop sub-session windows open and fronts the latest click', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_reviewer',
        parentSession: 'deck_alpha_brain',
        label: 'Reviewer',
        description: 'Reviewer session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));

    fireEvent.click(screen.getByText('subbar-open-sub-1'));
    const first = await screen.findByTestId('sub-session-window-sub-1');

    fireEvent.click(screen.getByText('subbar-open-sub-2'));
    const second = await screen.findByTestId('sub-session-window-sub-2');

    await waitFor(() => {
      expect(screen.queryByTestId('sub-session-window-sub-1')).toBeTruthy();
      expect(screen.queryByTestId('sub-session-window-sub-2')).toBeTruthy();
      expect(getPersistedOpenSubs('deck_alpha_brain')).toBe(JSON.stringify(['sub-1', 'sub-2']));
      expect(Number((second as HTMLElement).style.zIndex)).toBeGreaterThan(Number((first as HTMLElement).style.zIndex));
    });
  }, 20_000);

  it('opens a pinned sub-session as a floating window without closing other desktop sub-session windows', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_reviewer',
        parentSession: 'deck_alpha_brain',
        label: 'Reviewer',
        description: 'Reviewer session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));

    fireEvent.click(screen.getByText('subbar-open-sub-1'));
    expect(await screen.findByTestId('sub-session-window-sub-1')).toBeTruthy();

    fireEvent.click(screen.getByText('sidebar-drop-sub-2'));

    fireEvent.click(screen.getByText('subbar-open-sub-2'));

    await waitFor(() => {
      expect(screen.queryByTestId('sub-session-window-sub-1')).toBeTruthy();
      expect(screen.queryByTestId('sub-session-window-sub-2')).toBeTruthy();
    });
  }, 20_000);

  it('brings an already-open repository panel above a sub-session when the sub-session branch action opens it', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const subWindow = await screen.findByTestId('sub-session-window-sub-1');

    fireEvent.click(screen.getByText('subbar-repo'));
    expect(await screen.findByText('repo-page')).toBeTruthy();

    const repoZ = () => Number((screen.getByTestId('floating-panel-repo') as HTMLElement).style.zIndex);
    const subZ = () => Number((subWindow as HTMLElement).style.zIndex);

    await waitFor(() => expect(repoZ()).toBeGreaterThan(subZ()));

    fireEvent.mouseDown(subWindow);
    await waitFor(() => expect(subZ()).toBeGreaterThan(repoZ()));

    fireEvent.click(screen.getByText('sub-window-repo-sub-1'));
    await waitFor(() => expect(repoZ()).toBe(subZ() + 1));
  }, 20_000);

  it('keeps an existing sub-session window open when selecting its session-tree button', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    expect(await screen.findByTestId('sub-session-window-sub-1')).toBeTruthy();

    fireEvent.click(screen.getByText('tree-select-sub'));

    await waitFor(() => {
      expect(screen.queryByTestId('sub-session-window-sub-1')).toBeTruthy();
      expect(localStorage.getItem('rcc_open_subs_deck_alpha_brain')).toBe(JSON.stringify(['sub-1']));
    });
  }, 20_000);

  it('restores open sub-session windows from the tab-local hash session after refresh', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    // Simulate another browser tab having most recently written the shared
    // fallback while this tab remains on Alpha through its own URL hash.
    localStorage.setItem('rcc_session', 'deck_other_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
    localStorage.setItem('rcc_open_subs_deck_other_brain', JSON.stringify(['sub-other']));
    history.replaceState(null, '', '/#/srv-1/deck_alpha_brain');
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    expect(await screen.findByTestId('sub-session-window-sub-1')).toBeTruthy();
    expect(localStorage.getItem('rcc_open_subs_deck_alpha_brain')).toBe(JSON.stringify(['sub-1']));
    expect(localStorage.getItem('rcc_open_subs_deck_other_brain')).toBe(JSON.stringify(['sub-other']));
  }, 20_000);

  it('keeps this browser tab on its tab-local server and session when another tab changed the shared fallback', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    // localStorage represents the most recently used route in another browser
    // tab. This tab's URL is its independent, authoritative navigation state.
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const { writeHashState } = await import('../src/hooks/useHashState.js');
    writeHashState('srv-2', 'deck_beta_brain');
    // A reload/navigation boundary may reach the SPA without the hash. The
    // tab-local snapshot must still beat another page's shared fallback.
    history.replaceState(null, '', '/');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            ...serverList().servers,
            {
              id: 'srv-2',
              name: 'Beta Server',
              status: 'online',
              lastHeartbeatAt: Date.now(),
              createdAt: Date.now(),
              daemonVersion: '2026.8.25',
            },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [{
            name: 'deck_beta_brain',
            project_name: 'Beta',
            role: 'brain',
            agent_type: 'codex-sdk',
            state: 'running',
            project_dir: '/work/beta',
            runtime_type: 'transport',
            label: 'Beta Brain',
          }],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/server/srv-2/sessions',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(window.location.hash).toBe('#/srv-2/deck_beta_brain');
  }, 20_000);

  it('toggles a mobile bottom sub-session button open and closed', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_alpha_helper',
          parentSession: 'deck_alpha_brain',
          label: 'Helper',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      expect(screen.queryByTestId('sub-session-window-sub-1')).toBeNull();

      fireEvent.click(screen.getByText('subbar-open-sub-1'));

      await waitFor(() => {
        expect(screen.queryByTestId('sub-session-window-sub-1')).toBeTruthy();
        expect(getPersistedOpenSubs('deck_alpha_brain')).toBe(JSON.stringify(['sub-1']));
      });

      fireEvent.click(screen.getByText('subbar-open-sub-1'));

      await waitFor(() => {
        expect(screen.queryByTestId('sub-session-window-sub-1')).toBeNull();
        expect(getPersistedOpenSubs('deck_alpha_brain')).toBeNull();
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('activates exactly the mobile window targeted by a notification tap', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_alpha_helper',
          parentSession: 'deck_alpha_brain',
          label: 'Helper',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
        {
          id: 'sub-2',
          sessionName: 'deck_sub_alpha_reviewer',
          parentSession: 'deck_alpha_brain',
          label: 'Reviewer',
          description: 'Reviewer session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));

      // Start on the second full-screen sub-session overlay.
      fireEvent.click(screen.getByText('subbar-open-sub-2'));
      expect(await screen.findByTestId('sub-session-window-sub-2')).toBeTruthy();
      expect(screen.queryByTestId('sub-session-window-sub-1')).toBeNull();

      // A notification for the first sub-session must replace, not merely add
      // to, the mobile open set. Both overlays have the same mobile z-index,
      // so retaining sub-2 would let DOM order cover the requested target.
      act(() => window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-1', session: 'deck_sub_alpha_helper' },
      })));

      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-1')).toBeTruthy();
        expect(screen.queryByTestId('sub-session-window-sub-2')).toBeNull();
        expect(getPersistedOpenSubs('deck_alpha_brain')).toBe(JSON.stringify(['sub-1']));
      });

      // A notification for the parent main chat must also dismiss the mobile
      // full-screen sub-session overlay so the requested chat is visible.
      act(() => window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-1', session: 'deck_alpha_brain' },
      })));

      await waitFor(() => {
        // Quick collapse intentionally retains the live chat node to avoid a
        // cold remount, but it must no longer cover the main-session target.
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
        expect(localStorage.getItem('rcc_open_subs_deck_alpha_brain')).toBeNull();
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('keeps the mobile Team discussions page above an open sub-session window', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_alpha_helper',
          parentSession: 'deck_alpha_brain',
          label: 'Helper',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      fireEvent.click(screen.getByText('subbar-open-sub-1'));

      const subWindow = await screen.findByTestId('sub-session-window-sub-1');
      fireEvent.click(screen.getByText('subbar-discussions'));
      const discussionsPanel = await screen.findByTestId('floating-panel-discussions');

      await waitFor(() => {
        expect(Number((discussionsPanel as HTMLElement).style.zIndex)).toBeGreaterThan(Number((subWindow as HTMLElement).style.zIndex));
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('reuses the AskQuestion dialog UI for Auto Deliver needs_human handoff questions', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const { watchProjectionStore } = await import('../src/watch-projection.js');
    render(<App />);

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();
    await act(async () => {
      ws.emit({
        type: 'timeline.event',
        event: {
          id: 'evt-auto-ask',
          ts: Date.now(),
          sessionId: 'deck_alpha_brain',
          type: 'ask.question',
          payload: {
            toolUseId: 'auto-run-1:needs-human:2',
            waitMs: 300_000,
            questions: [{
              header: 'OpenSpec Auto Deliver',
              question: 'Auto Deliver stopped with reason "missing_authoritative_json". What should happen next in this session?',
              options: [
                { label: 'Review the failure and continue manually' },
                { label: 'Stop here and summarize the current state' },
              ],
            }],
          },
        },
      });
    });

    expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
    expect(screen.getByText('OpenSpec Auto Deliver')).toBeTruthy();
    expect(screen.getByText(/missing_authoritative_json/)).toBeTruthy();
    expect(screen.getByText('Review the failure and continue manually')).toBeTruthy();
    await waitFor(() => {
      expect(vi.mocked(watchProjectionStore.pushDurableEvent)).toHaveBeenCalledWith(expect.objectContaining({
        type: 'ask.question',
        session: 'deck_alpha_brain',
        serverId: 'srv-1',
        message: 'Auto Deliver stopped with reason "missing_authoritative_json". What should happen next in this session?',
      }));
    });

    fireEvent.click(screen.getByText('ask-submit'));
    expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { toolUseId: 'auto-run-1:needs-human:2' });
    expect(screen.queryByText('ask-question-dialog')).toBeNull();
  }, 20_000);

  it('opens AskQuestionDialog and pushes durable notification for raw "Run ask_question" tool.call events', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_sub_alpha_hidden');

    const { App } = await importApp();
    const { watchProjectionStore } = await import('../src/watch-projection.js');
    render(<App />);

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();
    await act(async () => {
      ws.emit({
        type: 'timeline.event',
        event: {
          id: 'evt-agy-run-ask',
          ts: Date.now(),
          sessionId: 'deck_alpha_brain',
          type: 'tool.call',
          payload: {
            tool: 'Run ask_question',
            toolCallId: 'tc-agy-live-1',
            input: {
              question: 'Select deployment mode?',
              options: ['Canary', 'Full'],
            },
          },
        },
      });
    });

    expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
    expect(screen.getByText('Select deployment mode?')).toBeTruthy();
    await waitFor(() => {
      expect(vi.mocked(watchProjectionStore.pushDurableEvent)).toHaveBeenCalledWith(expect.objectContaining({
        type: 'ask.question',
        session: 'deck_alpha_brain',
        serverId: 'srv-1',
        message: 'Select deployment mode?',
      }));
    });
  }, 20_000);

  describe('AskUserQuestion answer delivery', () => {
    const askEvent = (toolUseId: string) => ({
      type: 'timeline.event',
      event: {
        id: `evt-${toolUseId}`,
        ts: Date.now(),
        sessionId: 'deck_alpha_brain',
        type: 'ask.question',
        payload: { toolUseId, waitMs: 60_000, questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }] },
      },
    });

    async function openQuestion(toolUseId: string) {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByText('session-tabs')).toBeTruthy();
      const ws = await getActiveWsClient();
      await act(async () => { ws.emit(askEvent(toolUseId)); });
      expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
      return ws;
    }

    it('keeps multiple async cards for the same session after idle and replay, closing only the chosen card', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_sub_alpha_hidden');
      const { App } = await importApp();
      const { watchProjectionStore } = await import('../src/watch-projection.js');
      render(<App />);
      expect(await screen.findByText('session-tabs')).toBeTruthy();
      const ws = await getActiveWsClient();
      const makeAsync = (id: string, question: string) => {
        const toolUseId = 'codex-async-question:' + id;
        const message = askEvent(toolUseId);
        return { ...message, event: { ...message.event, payload: {
          toolUseId, questions: [{ question }], nonBlocking: true,
        } } };
      };
      const first = makeAsync('first', 'First optional question?');
      const second = makeAsync('second', 'Second optional question?');
      await act(async () => {
        ws.emit(first);
        ws.emit(second);
        ws.emit(first);
        ws.emit({ type: 'timeline.event', event: {
          id: 'async-idle', ts: Date.now() + 10_000, sessionId: 'deck_alpha_brain',
          type: 'session.state', payload: { state: 'idle' },
        } });
      });
      expect(screen.getByText('First optional question?')).toBeTruthy();
      expect(screen.getByText('Second optional question?')).toBeTruthy();
      expect(vi.mocked(watchProjectionStore.pushDurableEvent).mock.calls
        .filter(([event]) => event.type === 'ask.question' && event.message === 'First optional question?')).toHaveLength(1);
      const firstCard = screen.getAllByTestId('ask-question-dialog')
        .find(card => card.getAttribute('data-tool-use-id') === 'codex-async-question:first')!;
      fireEvent.click(within(firstCard).getByText('ask-dismiss'));
      expect(ws.askAnswer).not.toHaveBeenCalled();
      expect(ws.sendAskCancel).toHaveBeenCalledExactlyOnceWith('deck_alpha_brain', {
        toolUseId: 'codex-async-question:first',
      });
      expect(screen.queryByText('First optional question?')).toBeNull();
      expect(screen.getByText('Second optional question?')).toBeTruthy();
      await act(async () => ws.emit(first));
      expect(screen.queryByText('First optional question?')).toBeNull();
      fireEvent.click(screen.getByText('ask-submit'));
      expect(ws.askAnswer).toHaveBeenCalledExactlyOnceWith('deck_alpha_brain', 'answer', { toolUseId: 'codex-async-question:second' });
    }, 20_000);

    it('suppresses AskQuestionDialog and durable push for stale or suppressPush live timeline.event prompts (including raw tool.call) even when history/cache reconcile fires in terminal mode', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const { App } = await importApp();
      const { watchProjectionStore } = await import('../src/watch-projection.js');
      const { ingestTimelineEventForCache } = await import('../src/hooks/useTimeline.js');
      const ingestMock = vi.mocked(ingestTimelineEventForCache);
      ingestMock.mockClear();
      {
        render(<App />);
        expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
        const ws = await getActiveWsClient();
        const now = Date.now();

        const suppressedBlocking = {
          eventId: 'evt-suppressed-flag',
          id: 'evt-suppressed-flag',
          ts: now,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          sessionId: 'deck_alpha_brain',
          type: 'ask.question',
          payload: {
            toolUseId: 'tu_suppressed_flag',
            [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
            questions: [{ question: 'Suppressed replay question?' }],
          },
        };
        const staleBlocking = {
          eventId: 'evt-stale-blocking',
          id: 'evt-stale-blocking',
          ts: now - PUSH_TIMELINE_EVENT_MAX_AGE_MS - 10_000,
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          sessionId: 'deck_alpha_brain',
          type: 'ask.question',
          payload: {
            toolUseId: 'tu_stale_blocking',
            questions: [{ question: 'Expired blocking question?' }],
          },
        };
        const staleAsync = {
          eventId: 'evt-stale-async',
          id: 'evt-stale-async',
          ts: now - PUSH_TIMELINE_EVENT_MAX_AGE_MS - 10_000,
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          sessionId: 'deck_alpha_brain',
          type: 'ask.question',
          payload: {
            toolUseId: 'codex-async-question:stale-live',
            nonBlocking: true,
            questions: [{ question: 'Expired live async question?' }],
          },
        };
        const suppressedRaw = {
          eventId: 'evt-suppressed-raw',
          id: 'evt-suppressed-raw',
          ts: now,
          seq: 4,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          sessionId: 'deck_alpha_brain',
          type: 'tool.call',
          payload: {
            tool: 'Run ask_question',
            toolCallId: 'tc_suppressed_raw',
            [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
            input: { question: 'Suppressed raw tool question?', options: ['A', 'B'] },
          },
        };
        const staleRaw = {
          eventId: 'evt-stale-raw',
          id: 'evt-stale-raw',
          ts: now - PUSH_TIMELINE_EVENT_MAX_AGE_MS - 10_000,
          seq: 5,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          sessionId: 'deck_alpha_brain',
          type: 'tool.call',
          payload: {
            tool: 'Run ask_question',
            toolCallId: 'tc_stale_raw',
            input: { question: 'Expired raw tool question?', options: ['A', 'B'] },
          },
        };

        await act(async () => {
          for (const event of [suppressedBlocking, staleBlocking, staleAsync, suppressedRaw, staleRaw]) {
            ws.emit({ type: 'timeline.event', event });
          }
        });

        // Timeline cache still ingested all events so inline ChatView remains complete.
        expect(ingestMock).toHaveBeenCalledTimes(5);
        expect(screen.queryByTestId('ask-question-dialog')).toBeNull();
        expect(
          vi.mocked(watchProjectionStore.pushDurableEvent).mock.calls
            .filter(([ev]) => ev.type === 'ask.question'),
        ).toHaveLength(0);

        // Simulate cache-subscription history recovery on the active terminal-mode SessionPane:
        // neither reconcile nor legacy pending callback may resurrect any of the suppressed/stale live asks.
        for (const ev of [suppressedBlocking, staleBlocking, staleAsync, suppressedRaw, staleRaw]) {
          mutableState.mockReconcileHistoryEvents = [ev];
          fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
          fireEvent.click(screen.getByText('pane-pending-events-deck_alpha_brain'));
        }
        expect(screen.queryByTestId('ask-question-dialog')).toBeNull();

        // A normal historical blocking prompt (not suppressPush, not rejected as stale live delivery) still recovers,
        // and a fresh unsuppressed live ask still opens and pushes.
        mutableState.mockReconcileHistoryEvents = [
          {
            eventId: 'evt-hist-valid',
            ts: now - PUSH_TIMELINE_EVENT_MAX_AGE_MS - 60_000,
            sessionId: 'deck_alpha_brain',
            type: 'ask.question',
            payload: {
              toolUseId: 'tu_hist_valid',
              questions: [{ question: 'Valid historical blocking question?', options: [{ label: 'Go' }] }],
            },
          },
        ];
        fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
        expect(await screen.findByText('Valid historical blocking question?')).toBeTruthy();

        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-fresh-live',
              ts: now,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: {
                toolUseId: 'tu_fresh_live',
                questions: [{ question: 'Fresh live question?', options: [{ label: 'Yes' }] }],
              },
            },
          });
        });
        expect(await screen.findByText('Fresh live question?')).toBeTruthy();
        expect(
          vi.mocked(watchProjectionStore.pushDurableEvent).mock.calls
            .filter(([ev]) => ev.type === 'ask.question' && ev.message === 'Fresh live question?'),
        ).toHaveLength(1);
      }
    }, 20_000);

    it('keeps the card open when the answer could not leave the browser', async () => {
      const ws = await openQuestion('toolu_offline');
      ws.askAnswer.mockReturnValue({ ok: false, reason: 'not_connected' });

      fireEvent.click(screen.getByText('ask-submit'));

      expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { toolUseId: 'toolu_offline' });
      // Not dismissed: the user can retry once the connection is back.
      expect(screen.queryByText('ask-question-dialog')).toBeTruthy();
      expect(await screen.findByText('askQuestion.answerNotSent')).toBeTruthy();
    }, 20_000);

    it('shows the preserved answer and offers to resend it when the daemon refuses it', async () => {
      const ws = await openQuestion('toolu_refused');
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-refused' });

      fireEvent.click(screen.getByText('ask-submit'));
      expect(screen.queryByText('ask-question-dialog')).toBeNull();

      await act(async () => {
        ws.emit({ type: 'command.ack', commandId: 'ans-refused', status: 'error', error: 'ask_answer_delivery_failed', session: 'deck_alpha_brain' });
      });
      const failed = await screen.findByTestId('ask-answer-failed');
      expect(failed.textContent).toContain('answer');
      expect(failed.textContent).toContain('askQuestion.answerFailed.failed');

      fireEvent.click(screen.getByText('askQuestion.answerFailed.sendAsMessage'));
      expect(ws.sendSessionMessage).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { askToolUseId: 'toolu_refused' });
      expect(screen.queryByTestId('ask-answer-failed')).toBeNull();
    }, 20_000);

    it('synchronizes inline non-blocking ChatView card immediately from floating AskQuestionDialog submit, rolls back on delivery failure, and resolves via AskAnswerFailedDialog sendAsMessage', async () => {
      mutableState.inlineAskChatView = (await import('../src/components/ChatView.js')).ChatView;
      const now = Date.now();
      const nonBlockingAskEvent = {
        eventId: 'evt-nb-sync-flow',
        ts: now,
        seq: 1,
        epoch: 1,
        sessionId: 'deck_alpha_brain',
        source: 'daemon',
        confidence: 'high',
        type: 'ask.question',
        payload: {
          toolUseId: 'toolu_nb_sync',
          nonBlocking: true,
          mcpAskUser: true,
          questions: [{ header: 'Deploy', question: 'Confirm deploy?', options: [{ label: 'Staging' }] }],
        },
      };
      mutableState.inlineAskFixtureEvents = [nonBlockingAskEvent];
      const ws = await openQuestion('toolu_nb_sync', { nonBlocking: true });
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-nb-sync' });

      const inlinePane = screen.getByTestId('inline-ask-deck_alpha_brain');
      const cardBefore = inlinePane.querySelector('[data-event-id="evt-nb-sync-flow"]') as HTMLElement;
      expect(cardBefore?.getAttribute('data-ask-state')).toBe('pending');

      // Submit via floating AskQuestionDialog -> inline card immediately becomes answered with text
      fireEvent.click(screen.getByText('ask-submit'));
      expect(screen.queryByText('ask-question-dialog')).toBeNull();
      await waitFor(() => {
        const cardAfter = inlinePane.querySelector('[data-event-id="evt-nb-sync-flow"]') as HTMLElement;
        expect(cardAfter?.getAttribute('data-ask-state')).toBe('answered');
        expect(cardAfter?.querySelector('.ask-question-compact-answer')?.textContent).toBe('answer');
      });

      // Delivery failure rolls back optimistic closure + answer so inline card becomes interactive again
      await act(async () => {
        ws.emit({ type: 'command.ack', commandId: 'ans-nb-sync', status: 'error', error: 'ask_answer_delivery_failed', session: 'deck_alpha_brain' });
      });
      await screen.findByTestId('ask-answer-failed');
      await waitFor(() => {
        const cardRolledBack = inlinePane.querySelector('[data-event-id="evt-nb-sync-flow"]') as HTMLElement;
        expect(cardRolledBack?.getAttribute('data-ask-state')).toBe('pending');
      });

      // Disconnected "Send as message" must NOT mark answered or close AskAnswerFailedDialog
      ws.sendSessionMessage.mockReturnValueOnce(false);
      fireEvent.click(screen.getByText('askQuestion.answerFailed.sendAsMessage'));
      expect(ws.sendSessionMessage).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { askToolUseId: 'toolu_nb_sync' });
      expect(screen.getByTestId('ask-answer-failed')).toBeTruthy();
      expect(await screen.findByText('askQuestion.answerNotSent')).toBeTruthy();
      expect((inlinePane.querySelector('[data-event-id="evt-nb-sync-flow"]') as HTMLElement)?.getAttribute('data-ask-state')).toBe('pending');

      // Send as message once connected marks answered with askToolUseId and settles the inline card cleanly
      ws.sendSessionMessage.mockReturnValueOnce(true);
      fireEvent.click(screen.getByText('askQuestion.answerFailed.sendAsMessage'));
      expect(ws.sendSessionMessage).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { askToolUseId: 'toolu_nb_sync' });
      await waitFor(() => {
        const cardResent = inlinePane.querySelector('[data-event-id="evt-nb-sync-flow"]') as HTMLElement;
        expect(cardResent?.getAttribute('data-ask-state')).toBe('answered');
        expect(cardResent?.querySelector('.ask-question-compact-answer')?.textContent).toBe('answer');
      });
    }, 20_000);

    it('does not offer a resend when another device already answered the question', async () => {
      const ws = await openQuestion('toolu_second');
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-second' });

      fireEvent.click(screen.getByText('ask-submit'));
      await act(async () => {
        ws.emit({ type: 'command.ack', commandId: 'ans-second', status: 'error', error: 'ask_answer_already_answered', session: 'deck_alpha_brain' });
      });
      expect(await screen.findByText('askQuestion.answerFailed.already_answered')).toBeTruthy();
      expect(screen.queryByText('askQuestion.answerFailed.sendAsMessage')).toBeNull();
    }, 20_000);

    it('stays quiet when the daemon confirms the answer', async () => {
      const ws = await openQuestion('toolu_ok');
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-ok' });

      fireEvent.click(screen.getByText('ask-submit'));
      await act(async () => {
        ws.emit({ type: 'command.ack', commandId: 'ans-ok', status: 'accepted', session: 'deck_alpha_brain', delivery: 'in_place' });
      });
      expect(screen.queryByTestId('ask-answer-failed')).toBeNull();
      expect(screen.queryByText('ask-question-dialog')).toBeNull();
    }, 20_000);

    it("closes this device's card only when a human answer's timeline echo names the question", async () => {
      const ws = await openQuestion('toolu_elsewhere');

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-agent-message',
            ts: Date.now(),
            sessionId: 'deck_alpha_brain',
            type: 'user.message',
            payload: { text: 'Agent update', askToolUseId: 'toolu_elsewhere', messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT },
          },
        });
      });
      expect(screen.queryByText('ask-question-dialog')).toBeTruthy();

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-echo',
            ts: Date.now(),
            sessionId: 'deck_alpha_brain',
            type: 'user.message',
            payload: { text: 'B', askToolUseId: 'toolu_elsewhere', askAnswerCommandId: 'ans-other-device' },
          },
        });
      });
      expect(screen.queryByText('ask-question-dialog')).toBeNull();
    }, 20_000);

    it('dismisses blocking pending questions and clears notifications/Live Activity on plain human user.message or tool.result while preserving newer and non-blocking async prompts', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'terminal' }));
      const prevNative = nativeState.value;
      nativeState.value = true;
      getServerUrlMock.mockResolvedValue('http://localhost');
      getAuthKeyMock.mockResolvedValue('secret-api-key');
      const updateLiveActivitySpy = vi.fn(async () => ({ ok: true }));
      const origCapacitor = (globalThis as Record<string, unknown>).Capacitor as Record<string, unknown> | undefined;
      (globalThis as Record<string, unknown>).Capacitor = {
        ...(origCapacitor ?? {}),
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ...((origCapacitor?.Plugins as Record<string, unknown> | undefined) ?? {}),
          ImcodesPro: {
            updateLiveActivity: updateLiveActivitySpy,
          },
        },
      };
      let view: ReturnType<typeof render> | null = null;
      try {
        const { App } = await importApp();
        const pushMod = await import('../src/push-notifications.js');
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
        view = render(<App />);
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const ws = await getActiveWsClient();
        const t0 = Date.now();

        // Open a blocking question AND a nonBlocking async question on the same session
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-block-1',
              ts: t0,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'toolu_block_plain', waitMs: 60_000, questions: [{ question: 'Blocking plain?', options: [{ label: 'Yes' }] }] },
            },
          });
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-async-keep',
              ts: t0 + 10,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'codex-async-question:keep', nonBlocking: true, waitMs: 60_000, questions: [{ question: 'Async keep?', options: [{ label: 'Ok' }] }] },
            },
          });
        });
        expect(screen.getByText('Blocking plain?')).toBeTruthy();
        expect(screen.getByText('Async keep?')).toBeTruthy();

        await waitFor(() => {
          expect(updateLiveActivitySpy).toHaveBeenCalledWith(expect.objectContaining({
            waitingCount: 1,
            urgentPrompt: 'Blocking plain?',
          }));
        });
        updateLiveActivitySpy.mockClear();

        // 1. Reordered pre-ask human user.message (ts <= t0) must NOT dismiss Blocking plain
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-preask-user',
              ts: t0,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Earlier message' },
            },
          });
        });
        expect(screen.getByText('Blocking plain?')).toBeTruthy();
        expect(screen.getByText('Async keep?')).toBeTruthy();
        // Pre-ask human message passes bounded replyTs=t0 and excludes BOTH open questions
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          replyTs: t0,
          excludeToolUseIds: new Set(['toolu_block_plain', 'codex-async-question:keep']),
        });
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();

        // 2. Non-human user.message (ts > t0) must NOT dismiss Blocking plain
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-agent-after',
              ts: t0 + 50,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Agent note', messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT },
            },
          });
        });
        expect(screen.getByText('Blocking plain?')).toBeTruthy();
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        // 3. Plain human user.message (no askToolUseId, ts > t0) dismisses Blocking plain & clears its notification,
        // while preserving the nonBlocking async prompt!
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-human-plain',
              ts: t0 + 100,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Yes go ahead' },
            },
          });
        });
        await waitFor(() => {
          expect(screen.queryByText('Blocking plain?')).toBeNull();
        });
        expect(screen.getByText('Async keep?')).toBeTruthy();
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          toolUseIds: new Set(['toolu_block_plain']),
          replyTs: t0 + 100,
          excludeToolUseIds: new Set(['codex-async-question:keep']),
        });
        await waitFor(() => {
          expect(updateLiveActivitySpy).toHaveBeenCalledWith(expect.objectContaining({
            waitingCount: 1,
            urgentPrompt: 'Async keep?',
          }));
        });
        updateLiveActivitySpy.mockClear();

        // 4. Matching tool.result closes the remaining question immediately & resets Live Activity waitingCount to 0
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-tr-async',
              ts: t0 + 200,
              sessionId: 'deck_alpha_brain',
              type: 'tool.result',
              payload: { toolUseId: 'codex-async-question:keep', output: 'Ok' },
            },
          });
        });
        await waitFor(() => {
          expect(screen.queryByText('Async keep?')).toBeNull();
        });
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          toolUseId: 'codex-async-question:keep',
        });
        await waitFor(() => {
          expect(updateLiveActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ waitingCount: 0 }));
          const lastCall = updateLiveActivitySpy.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
          expect(lastCall?.urgentPrompt).toBeUndefined();
        });
      } finally {
        view?.unmount();
        nativeState.value = prevNative;
        if (origCapacitor === undefined) {
          delete (globalThis as Record<string, unknown>).Capacitor;
        } else {
          (globalThis as Record<string, unknown>).Capacitor = origCapacitor;
        }
      }
    }, 20_000);

    it('suppresses AskQuestionDialog when already viewing that session in chat mode and routes inline answers through ws.askAnswer', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'chat' }));
      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByText('session-tabs')).toBeTruthy();
      const ws = await getActiveWsClient();

      await act(async () => {
        ws.emit(askEvent('toolu_same_session'));
      });
      expect(screen.queryByText('ask-question-dialog')).toBeNull();

      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-inline' });
      fireEvent.click(screen.getByText('pane-ask-inline-deck_alpha_brain'));
      expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'inline answer', { toolUseId: 'toolu_inline' });

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-other-session',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_other_session', waitMs: 60_000, questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] },
          },
        });
      });
      expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
    }, 20_000);

    it('clears delivered ask.question notifications when answering via plain chat reply or tool.result while viewing chat mode', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'chat' }));
      const { App } = await importApp();
      const pushMod = await import('../src/push-notifications.js');
      vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
      render(<App />);
      expect(await screen.findByText('session-tabs')).toBeTruthy();
      const ws = await getActiveWsClient();
      const t0 = Date.now();

      // In chat mode, AskQuestionDialog is suppressed, so pendingQuestions stays empty
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-chat-ask',
            ts: t0,
            sessionId: 'deck_alpha_brain',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_chat_visible', waitMs: 60_000, questions: [{ question: 'Chat visible?', options: [{ label: 'Yes' }] }] },
          },
        });
      });
      expect(screen.queryByText('ask-question-dialog')).toBeNull();

      // Reordered pre-ask human user.message must NOT clear notification
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-chat-pre',
            ts: t0,
            sessionId: 'deck_alpha_brain',
            type: 'user.message',
            payload: { text: 'Before ask' },
          },
        });
      });
      expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
        serverId: 'srv-1',
        session: 'deck_alpha_brain',
        replyTs: t0,
        excludeToolUseIds: new Set(['toolu_chat_visible']),
      });
      vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();

      // Plain human reply in chat clears delivered notifications for known older blocking ask(s) & replyTs
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-chat-reply',
            ts: t0 + 100,
            sessionId: 'deck_alpha_brain',
            type: 'user.message',
            payload: { text: 'Yes' },
          },
        });
      });
      await waitFor(() => {
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          toolUseIds: new Set(['toolu_chat_visible']),
          replyTs: t0 + 100,
        });
      });

      vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
      // tool.result for a pending chat-visible question (e.g. nonBlocking async question untouched by user.message)
      // clears exact toolUseId notification immediately
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-chat-ask-tr',
            ts: t0 + 150,
            sessionId: 'deck_alpha_brain',
            type: 'ask.question',
            payload: {
              toolUseId: 'codex-async-question:chat-tr',
              nonBlocking: true,
              waitMs: 60_000,
              questions: [{ question: 'Chat async tool result?', options: [{ label: 'Ok' }] }],
            },
          },
        });
      });
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-chat-tr',
            ts: t0 + 200,
            sessionId: 'deck_alpha_brain',
            type: 'tool.result',
            payload: { toolCallId: 'codex-async-question:chat-tr', output: 'Ok' },
          },
        });
      });
      await waitFor(() => {
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          toolUseId: 'codex-async-question:chat-tr',
        });
      });
    }, 20_000);

    it('preserves newer blocking and async ask.question prompts & notifications when an older plain human user.message arrives', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'terminal' }));
      const { App } = await importApp();
      const pushMod = await import('../src/push-notifications.js');
      vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
      const view = render(<App />);
      try {
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const ws = await getActiveWsClient();
        const t0 = Date.now();

        // Part A: older blocking ask (t0) + newer non-blocking async ask (t0 + 200) on the same session
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-older-ask',
              ts: t0,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'toolu_older', waitMs: 60_000, questions: [{ question: 'Older ask?', options: [{ label: 'Yes' }] }] },
            },
          });
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-newer-async',
              ts: t0 + 200,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'codex-async-question:newer', nonBlocking: true, waitMs: 60_000, questions: [{ question: 'Newer async?', options: [{ label: 'Yes' }] }] },
            },
          });
        });
        expect(screen.getByText('Older ask?')).toBeTruthy();
        expect(screen.getByText('Newer async?')).toBeTruthy();

        // Plain human reply at t0 + 100 closes toolu_older, passes replyTs for older-than-reply pruning,
        // and excludes the newer async prompt
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-mid-reply',
              ts: t0 + 100,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Answer older' },
            },
          });
        });
        await waitFor(() => expect(screen.queryByText('Older ask?')).toBeNull());
        expect(screen.getByText('Newer async?')).toBeTruthy();
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          toolUseIds: new Set(['toolu_older']),
          replyTs: t0 + 100,
          excludeToolUseIds: new Set(['codex-async-question:newer']),
        });

        // Part B: newer blocking ask (t0 + 200) followed by an older user.message (t0 + 100)
        // must preserve Newer blocking? and pass bounded replyTs + excludeToolUseIds so APNs-only
        // older notifications still clear while tu-newer is never removed.
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-newer-block',
              ts: t0 + 200,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'toolu_newer', waitMs: 60_000, questions: [{ question: 'Newer blocking?', options: [{ label: 'Yes' }] }] },
            },
          });
        });
        expect(screen.getByText('Newer blocking?')).toBeTruthy();

        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-reordered-reply',
              ts: t0 + 100,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Earlier message reordered' },
            },
          });
        });
        expect(screen.getByText('Newer blocking?')).toBeTruthy();
        await waitFor(() => {
          expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            replyTs: t0 + 100,
            excludeToolUseIds: new Set(['codex-async-question:newer', 'toolu_newer']),
          });
        });
      } finally {
        view.unmount();
      }
    }, 20_000);

    it('dismisses history-recovered ask.questions even when reply ts < client recovery time (both terminal and chat views) and persists answered state', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'terminal' }));
      const prevNative = nativeState.value;
      nativeState.value = true;
      getServerUrlMock.mockResolvedValue('http://localhost');
      getAuthKeyMock.mockResolvedValue('secret-api-key');
      const updateLiveActivitySpy = vi.fn(async () => ({ ok: true }));
      const origCapacitor = (globalThis as Record<string, unknown>).Capacitor as Record<string, unknown> | undefined;
      (globalThis as Record<string, unknown>).Capacitor = {
        ...(origCapacitor ?? {}),
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ...((origCapacitor?.Plugins as Record<string, unknown> | undefined) ?? {}),
          ImcodesPro: {
            updateLiveActivity: updateLiveActivitySpy,
          },
        },
      };

      let view: ReturnType<typeof render> | null = null;
      try {
        const { App } = await importApp();
        const pushMod = await import('../src/push-notifications.js');
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
        view = render(<App />);
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const ws = await getActiveWsClient();

        const clientNow = Date.now();
        const askTs = clientNow - 5_000;
        const replyTs = clientNow - 2_000; // askTs < replyTs < clientRecoveryTime

        mutableState.mockReconcileHistoryEvents = [
          {
            eventId: 'evt-hist-skew',
            ts: askTs,
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: { toolUseId: 'toolu_hist_skew', waitMs: 60_000, questions: [{ question: 'History clock skew?', options: [{ label: 'Yes' }] }] },
          },
        ];

        await act(async () => {
          fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
        });
        expect(await screen.findByText('History clock skew?')).toBeTruthy();
        updateLiveActivitySpy.mockClear();

        // Boundary: pre-ask or equal-ts user.message (<= askTs) must NOT dismiss
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-hist-eq',
              ts: askTs,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Not newer than ask' },
            },
          });
        });
        expect(screen.getByText('History clock skew?')).toBeTruthy();
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          replyTs: askTs,
          excludeToolUseIds: new Set(['toolu_hist_skew']),
        });
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();

        // Plain human reply whose daemon ts is between askTs and clientNow must close immediately & persist 'answered'
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-hist-reply',
              ts: replyTs,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Answered in chat' },
            },
          });
        });
        await waitFor(() => expect(screen.queryByText('History clock skew?')).toBeNull());
        expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
          serverId: 'srv-1',
          session: 'deck_alpha_brain',
          toolUseIds: new Set(['toolu_hist_skew']),
          replyTs,
        });
        await waitFor(() => {
          expect(updateLiveActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ waitingCount: 0 }));
        });

        // Subsequent stale history reconcile without the user.message must NOT resurrect it
        await act(async () => {
          fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
        });
        expect(screen.queryByText('History clock skew?')).toBeNull();

        // Chat-visible history recovery (where modal was never popped): replyTs < clientRecoveryTime
        // still prunes notifications AND records 'answered' so switching to terminal view keeps it closed
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
        view.unmount();
        localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'chat' }));
        view = render(<App />);
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const wsChat = await getActiveWsClient();

        const chatAskTs = Date.now() - 5_000;
        const chatReplyTs = Date.now() - 2_000;
        mutableState.mockReconcileHistoryEvents = [
          {
            eventId: 'evt-chat-hist-skew',
            ts: chatAskTs,
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: { toolUseId: 'toolu_chat_hist_skew', waitMs: 60_000, questions: [{ question: 'Chat hist skew?', options: [{ label: 'Yes' }] }] },
          },
        ];
        await act(async () => {
          fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
        });
        expect(screen.queryByText('ask-question-dialog')).toBeNull();

        await act(async () => {
          wsChat.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-chat-hist-reply',
              ts: chatReplyTs,
              sessionId: 'deck_alpha_brain',
              type: 'user.message',
              payload: { text: 'Chat reply' },
            },
          });
        });
        await waitFor(() => {
          expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            toolUseIds: new Set(['toolu_chat_hist_skew']),
            replyTs: chatReplyTs,
          });
        });

        // Switch to terminal view & reconcile same stale history -> stays closed because 'answered' was persisted
        view.unmount();
        localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'terminal' }));
        view = render(<App />);
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        await act(async () => {
          fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
        });
        expect(screen.queryByText('Chat hist skew?')).toBeNull();
      } finally {
        mutableState.mockReconcileHistoryEvents = [];
        view?.unmount();
        nativeState.value = prevNative;
        if (origCapacitor === undefined) {
          delete (globalThis as Record<string, unknown>).Capacitor;
        } else {
          (globalThis as Record<string, unknown>).Capacitor = origCapacitor;
        }
      }
    }, 20_000);

    it('defers delivered notification removal on card submit until daemon confirmation (never on error ACK or command.failed)', async () => {
      const { App } = await importApp();
      const pushMod = await import('../src/push-notifications.js');
      vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'terminal' }));

      const view = render(<App />);
      try {
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const ws = await getActiveWsClient();

        // 1. Error ACK after optimistic submit must NOT clear delivered notification
        await act(async () => {
          ws.emit(askEvent('toolu_card_ack_err'));
        });
        expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
        ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-card-err' });
        fireEvent.click(screen.getByText('ask-submit'));
        await waitFor(() => expect(screen.queryByText('ask-question-dialog')).toBeNull());
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        await act(async () => {
          ws.emit({ type: 'command.ack', commandId: 'ans-card-err', status: 'error', error: 'ask_answer_not_found', session: 'deck_alpha_brain' });
        });
        expect(await screen.findByTestId('ask-answer-failed')).toBeTruthy();
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        // 2. command.failed after optimistic submit must NOT clear delivered notification
        await act(async () => {
          ws.emit(askEvent('toolu_card_cmd_fail'));
        });
        expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
        ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-card-fail' });
        fireEvent.click(screen.getByText('ask-submit'));
        await waitFor(() => expect(screen.queryByText('ask-question-dialog')).toBeNull());
        await act(async () => {
          ws.emit({ type: 'command.failed', commandId: 'ans-card-fail', session: 'deck_alpha_brain', reason: 'ack_timeout', retryable: true });
        });
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        // 3. Accepted ACK DOES clear delivered notification for that exact question
        await act(async () => {
          ws.emit(askEvent('toolu_card_ack_ok'));
        });
        expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
        ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-card-ok' });
        fireEvent.click(screen.getByText('ask-submit'));
        await waitFor(() => expect(screen.queryByText('ask-question-dialog')).toBeNull());
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        await act(async () => {
          ws.emit({ type: 'command.ack', commandId: 'ans-card-ok', status: 'accepted', session: 'deck_alpha_brain', delivery: 'in_place' });
        });
        await waitFor(() => {
          expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            toolUseId: 'toolu_card_ack_ok',
          });
        });

        // 4. Matching tool.result arriving BEFORE ACK (or without ACK) clears delivered notification
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
        await act(async () => {
          ws.emit(askEvent('toolu_card_tr_first'));
        });
        expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
        ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-card-tr-first' });
        fireEvent.click(screen.getByText('ask-submit'));
        await waitFor(() => expect(screen.queryByText('ask-question-dialog')).toBeNull());
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-card-tr-first',
              ts: Date.now(),
              sessionId: 'deck_alpha_brain',
              type: 'tool.result',
              payload: { toolUseId: 'toolu_card_tr_first', output: 'answer' },
            },
          });
        });
        await waitFor(() => {
          expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            toolUseId: 'toolu_card_tr_first',
          });
        });

        // 5. Legacy daemon omiting commandId: optimistic submit stays unpruned until matching tool.result arrives
        vi.mocked(pushMod.clearDeliveredAskQuestionNotifications).mockClear();
        await act(async () => {
          ws.emit(askEvent('toolu_card_legacy_tr'));
        });
        expect(await screen.findByText('ask-question-dialog')).toBeTruthy();
        ws.askAnswer.mockReturnValue({ ok: true });
        fireEvent.click(screen.getByText('ask-submit'));
        await waitFor(() => expect(screen.queryByText('ask-question-dialog')).toBeNull());
        expect(pushMod.clearDeliveredAskQuestionNotifications).not.toHaveBeenCalled();

        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-card-legacy-tr',
              ts: Date.now(),
              sessionId: 'deck_alpha_brain',
              type: 'tool.result',
              payload: { toolCallId: 'toolu_card_legacy_tr', output: 'answer' },
            },
          });
        });
        await waitFor(() => {
          expect(pushMod.clearDeliveredAskQuestionNotifications).toHaveBeenCalledWith({
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            toolUseId: 'toolu_card_legacy_tr',
          });
        });
      } finally {
        view.unmount();
      }
    }, 20_000);

    it('suppresses AskQuestionDialog on desktop for transport main sessions without rcc_viewModes and routes inline answers', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [{
              ...sessionList().sessions[0],
              agent_type: 'agy-sdk',
              runtime_type: 'transport',
            }],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByText('session-tabs')).toBeTruthy();
      const ws = await getActiveWsClient();

      await act(async () => {
        ws.emit(askEvent('toolu_transport_desktop'));
      });
      expect(screen.queryByText('ask-question-dialog')).toBeNull();

      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-transport-inline' });
      fireEvent.click(screen.getByText('pane-ask-inline-deck_alpha_brain'));
      expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'inline answer', { toolUseId: 'toolu_inline' });
    }, 20_000);

    it('suppresses AskQuestionDialog for visible pinned sub-session panels on desktop and threads onAskAnswer through ctx', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_alpha_helper',
          parentSession: 'deck_alpha_brain',
          label: 'Helper',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByText('sidebar-drop')).toBeTruthy();
      fireEvent.click(screen.getByText('sidebar-drop'));
      expect(await screen.findByTestId('pinned-ask-inline-deck_sub_alpha_helper')).toBeTruthy();
      const ws = await getActiveWsClient();

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-pinned-sub',
            ts: Date.now(),
            sessionId: 'deck_sub_alpha_helper',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_pinned_sub', waitMs: 60_000, questions: [{ question: 'Pinned question?', options: [{ label: 'Yes' }] }] },
          },
        });
      });
      expect(screen.queryByText('ask-question-dialog')).toBeNull();

      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-pinned-inline' });
      fireEvent.click(screen.getByTestId('pinned-ask-inline-deck_sub_alpha_helper'));
      expect(ws.askAnswer).toHaveBeenCalledWith('deck_sub_alpha_helper', 'pinned inline answer', { toolUseId: 'toolu_pinned_inline' });
    }, 20_000);

    it('keeps promoted and MCP prompts answerable across post-idle unrelated user messages, remount, and tool.result guards', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_beta_sub');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_beta_sub: 'terminal' }));
      const { App } = await importApp();
      let view = render(<App />);
      try {
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const ws = await getActiveWsClient();
        const t0 = Date.now();

        // 1a. Pre-idle unrelated user.message suppresses only the blocking UI (never writes to persistent closure table),
        //     so after idle + same-ID promotion to nonBlocking: true it remains interactive both live and after remount
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-preidle',
              ts: t0 - 50,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-preidle', waitMs: 60_000, questions: [{ question: 'Pre-idle block?', options: [{ label: 'Ok' }] }] },
            },
          });
        });
        expect(await screen.findByText('Pre-idle block?')).toBeTruthy();
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-preidle-u', ts: t0 - 10, sessionId: 'deck_alpha_brain', type: 'user.message', payload: { text: 'Unrelated pre-idle' } },
          });
        });
        await waitFor(() => expect(screen.queryByText('Pre-idle block?')).toBeNull());
        expect(localStorage.getItem('imcodes_ask_question_closed_v1')).toBeNull();

        // Advance to early idle and promote the SAME evt-p0-preidle / tu-p0-preidle to nonBlocking: true
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-preidle-idle', ts: t0 - 5, sessionId: 'deck_alpha_brain', type: 'session.state', payload: { state: 'idle' } },
          });
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-preidle',
              ts: t0 - 50,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-preidle', nonBlocking: true, questions: [{ question: 'Pre-idle block?', options: [{ label: 'Ok' }] }] },
            },
          });
        });
        expect(await screen.findByText('Pre-idle block?')).toBeTruthy();

        // Also verify a live-answered promoted prompt after pre-idle unrelated user.message calls ws.askAnswer directly
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-preidle-live',
              ts: t0 - 40,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-preidle-live', waitMs: 60_000, questions: [{ question: 'Pre-idle live submit?', options: [{ label: 'Go' }] }] },
            },
          });
        });
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-preidle-live-u', ts: t0 - 30, sessionId: 'deck_alpha_brain', type: 'user.message', payload: { text: 'Unrelated 2' } },
          });
          ws.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-preidle-live-idle', ts: t0 - 20, sessionId: 'deck_alpha_brain', type: 'session.state', payload: { state: 'idle' } },
          });
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-preidle-live',
              ts: t0 - 40,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-preidle-live', nonBlocking: true, questions: [{ question: 'Pre-idle live submit?', options: [{ label: 'Go' }] }] },
            },
          });
        });
        expect(await screen.findByText('Pre-idle live submit?')).toBeTruthy();
        ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-p0-preidle-live' });
        const preIdleLiveCard = document.querySelector('[data-tool-use-id="tu-p0-preidle-live"]');
        expect(preIdleLiveCard).toBeTruthy();
        fireEvent.click([...preIdleLiveCard!.querySelectorAll('button')].find((b) => b.textContent === 'ask-submit')!);
        expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { toolUseId: 'tu-p0-preidle-live' });

        // Genuine explicit Cancel (ask-dismiss) on tu-p0-cancel MUST persist 'd' and stay closed across promotion & remount
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-cancel',
              ts: t0 + 100,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-cancel', nonBlocking: true, questions: [{ question: 'Explicitly cancelled?', options: [{ label: 'No' }] }] },
            },
          });
        });
        expect(await screen.findByText('Explicitly cancelled?')).toBeTruthy();
        const cancelCard = document.querySelector('[data-tool-use-id="tu-p0-cancel"]');
        expect(cancelCard).toBeTruthy();
        fireEvent.click([...cancelCard!.querySelectorAll('button')].find((b) => b.textContent === 'ask-dismiss')!);
        await waitFor(() => expect(screen.queryByText('Explicitly cancelled?')).toBeNull());
        expect(localStorage.getItem('imcodes_ask_question_closed_v1') ?? '').toContain('tu-p0-cancel');
        await act(async () => {
          ws.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-cancel',
              ts: t0 + 100,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-cancel', nonBlocking: true, questions: [{ question: 'Explicitly cancelled?', options: [{ label: 'No' }] }] },
            },
          });
        });
        expect(screen.queryByText('Explicitly cancelled?')).toBeNull();

        // Remount right after pre-idle unrelated user.message + early idle + same-ID promotion -> tu-p0-preidle remains answerable, tu-p0-cancel stays closed
        view.unmount();
        mutableState.mockReconcileHistoryEvents = [
          {
            eventId: 'evt-p0-preidle',
            ts: t0 - 50,
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: { toolUseId: 'tu-p0-preidle', nonBlocking: true, questions: [{ question: 'Pre-idle block?', options: [{ label: 'Ok' }] }] },
          },
          { eventId: 'evt-p0-preidle-u', ts: t0 - 10, type: 'user.message', payload: { text: 'Unrelated pre-idle' } },
          {
            eventId: 'evt-p0-cancel',
            ts: t0 + 100,
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: { toolUseId: 'tu-p0-cancel', nonBlocking: true, questions: [{ question: 'Explicitly cancelled?', options: [{ label: 'No' }] }] },
          },
        ];
        const viewPreIdleRemount = render(<App />);
        try {
          expect(await screen.findByText('session-tabs')).toBeTruthy();
          await act(async () => {
            fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
          });
          expect(await screen.findByText('Pre-idle block?')).toBeTruthy();
          expect(screen.queryByText('Explicitly cancelled?')).toBeNull();
          const wsRemountPre = await getActiveWsClient();
          wsRemountPre.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-p0-preidle-remount' });
          const preIdleCard2 = document.querySelector('[data-tool-use-id="tu-p0-preidle"]');
          expect(preIdleCard2).toBeTruthy();
          fireEvent.click([...preIdleCard2!.querySelectorAll('button')].find((b) => b.textContent === 'ask-submit')!);
          expect(wsRemountPre.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { toolUseId: 'tu-p0-preidle' });
        } finally {
          mutableState.mockReconcileHistoryEvents = [];
          viewPreIdleRemount.unmount();
        }

        // Remount cleanly for post-idle unrelated message + failed native tool.result + MCP guards
        view = render(<App />);
        expect(await screen.findByText('session-tabs')).toBeTruthy();
        const wsPost = await getActiveWsClient();

        // 1b. Live blocking ask.question -> pre-ask flush text -> idle -> unrelated user.message must NOT dismiss or persist closure
        await act(async () => {
          wsPost.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-block',
              ts: t0,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-promo', waitMs: 120_000, questions: [{ question: 'Post-idle protect?', options: [{ label: 'Keep' }] }] },
            },
          });
        });
        expect(await screen.findByText('Post-idle protect?')).toBeTruthy();
        await act(async () => {
          wsPost.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-text', ts: t0 + 4, sessionId: 'deck_alpha_brain', type: 'assistant.text', payload: { text: 'Flushed', streaming: false } },
          });
          wsPost.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-idle', ts: t0 + 8, sessionId: 'deck_alpha_brain', type: 'session.state', payload: { state: 'idle' } },
          });
          wsPost.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-unrelated', ts: t0 + 5_000, sessionId: 'deck_alpha_brain', type: 'user.message', payload: { text: 'Check status' } },
          });
        });
        expect(screen.getByText('Post-idle protect?')).toBeTruthy();
        expect(localStorage.getItem('imcodes_ask_question_closed_v1') ?? '').not.toContain('tu-p0-promo');

        // 2. Promote same ID to nonBlocking: true + verify failed native tool.result (is_error / status=error) keeps card open & submittable
        await act(async () => {
          wsPost.emit({
            type: 'timeline.event',
            event: {
              id: 'evt-p0-block',
              ts: t0,
              sessionId: 'deck_alpha_brain',
              type: 'ask.question',
              payload: { toolUseId: 'tu-p0-promo', nonBlocking: true, questions: [{ question: 'Post-idle protect?', options: [{ label: 'Keep' }] }] },
            },
          });
          wsPost.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-nat-err-1', ts: t0 + 6_000, sessionId: 'deck_alpha_brain', type: 'tool.result', payload: { toolCallId: 'tu-p0-promo', is_error: true, output: 'aborted' } },
          });
          wsPost.emit({
            type: 'timeline.event',
            event: { id: 'evt-p0-nat-err-2', ts: t0 + 6_100, sessionId: 'deck_alpha_brain', type: 'tool.result', payload: { toolCallId: 'tu-p0-promo', status: 'error', output: 'aborted' } },
          });
        });
        expect(screen.getByText('Post-idle protect?')).toBeTruthy();

        // Simulate remount with promoted async history + unrelated user message -> card remains open and submits via ws.askAnswer
        view.unmount();
        mutableState.mockReconcileHistoryEvents = [
          {
            eventId: 'evt-p0-block',
            ts: t0,
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: { toolUseId: 'tu-p0-promo', nonBlocking: true, questions: [{ question: 'Post-idle protect?', options: [{ label: 'Keep' }] }] },
          },
          { eventId: 'evt-p0-unrelated', ts: t0 + 5_000, type: 'user.message', payload: { text: 'Check status' } },
        ];
        const view2 = render(<App />);
        try {
          expect(await screen.findByText('session-tabs')).toBeTruthy();
          await act(async () => {
            fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
          });
          expect(await screen.findByText('Post-idle protect?')).toBeTruthy();
          const ws2 = await getActiveWsClient();
          ws2.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-p0-remount' });
          const promoCard2 = document.querySelector('[data-tool-use-id="tu-p0-promo"]');
          expect(promoCard2).toBeTruthy();
          fireEvent.click([...promoCard2!.querySelectorAll('button')].find((b) => b.textContent === 'ask-submit')!);
          expect(ws2.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'answer', { toolUseId: 'tu-p0-promo' });

          // 3. MCP ask_user + tool.result { surfaced: true } stays open; MCP fallback stays open on non-error, closes on error as dismissed
          await act(async () => {
            ws2.emit({
              type: 'timeline.event',
              event: {
                id: 'evt-p0-mcp',
                ts: t0 + 7_000,
                sessionId: 'deck_alpha_brain',
                type: 'ask.question',
                payload: { toolUseId: 'tu-p0-mcp', nonBlocking: true, mcpAskUser: true, questions: [{ question: 'MCP surfaced live?', options: [{ label: 'Ok' }] }] },
              },
            });
            ws2.emit({
              type: 'timeline.event',
              event: { id: 'evt-p0-mcp-tr', ts: t0 + 7_050, sessionId: 'deck_alpha_brain', type: 'tool.result', payload: { toolCallId: 'tu-p0-mcp', output: JSON.stringify({ status: 'ok', surfaced: true }) } },
            });
            ws2.emit({
              type: 'timeline.event',
              event: {
                id: 'evt-p0-fb',
                ts: t0 + 7_080,
                sessionId: 'deck_alpha_brain',
                type: 'tool.call',
                payload: { tool: 'Run mcp_imcodes-memory_ask_user', toolCallId: 'tu-p0-fb', input: { questions: [{ question: 'MCP fallback live?', options: [{ label: 'Go' }] }] } },
              },
            });
            ws2.emit({
              type: 'timeline.event',
              event: { id: 'evt-p0-fb-ok', ts: t0 + 7_090, sessionId: 'deck_alpha_brain', type: 'tool.result', payload: { toolCallId: 'tu-p0-fb', output: JSON.stringify({ status: 'ok', surfaced: true }) } },
            });
            ws2.emit({
              type: 'timeline.event',
              event: {
                id: 'evt-p0-nat-ok',
                ts: t0 + 7_100,
                sessionId: 'deck_alpha_brain',
                type: 'ask.question',
                payload: { toolUseId: 'tu-p0-nat-ok', nonBlocking: true, questions: [{ question: 'Native answered live?', options: [{ label: 'Yes' }] }] },
              },
            });
          });
          expect(await screen.findByText('MCP surfaced live?')).toBeTruthy();
          expect(screen.getByText('MCP fallback live?')).toBeTruthy();
          expect(screen.getByText('Native answered live?')).toBeTruthy();

          await act(async () => {
            ws2.emit({
              type: 'timeline.event',
              event: { id: 'evt-p0-nat-ok-tr', ts: t0 + 7_200, sessionId: 'deck_alpha_brain', type: 'tool.result', payload: { toolCallId: 'tu-p0-nat-ok', output: 'Yes' } },
            });
            ws2.emit({
              type: 'timeline.event',
              event: { id: 'evt-p0-fb-err', ts: t0 + 7_210, sessionId: 'deck_alpha_brain', type: 'tool.result', payload: { toolCallId: 'tu-p0-fb', error: 'validation_failed' } },
            });
          });
          await waitFor(() => expect(screen.queryByText('Native answered live?')).toBeNull());
          await waitFor(() => expect(screen.queryByText('MCP fallback live?')).toBeNull());
          expect(screen.getByText('MCP surfaced live?')).toBeTruthy();
        } finally {
          mutableState.mockReconcileHistoryEvents = [];
          view2.unmount();
        }
      } finally {
        mutableState.mockReconcileHistoryEvents = [];
        view.unmount();
      }
    }, 20_000);

    it('shows cross-tab source label without hijacking the active tab, jumps on click, and auto-closes when switching to target tab', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              { ...sessionList().sessions[0], agent_type: 'agy-sdk', runtime_type: 'transport' },
              {
                name: 'deck_beta_brain',
                project_name: 'Beta',
                role: 'brain',
                agent_type: 'claude-code',
                agent_version: '2.0',
                state: 'running',
                project_dir: '/work/beta',
                runtime_type: 'transport',
                label: 'Beta Tab',
                description: 'Beta main session',
              },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();

      // Cross-tab ask.question from Beta must NOT yank the user out of Alpha.
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-beta-ask-1',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_beta_1', waitMs: 60_000, questions: [{ question: 'Beta question?', options: [{ label: 'Go' }] }] },
          },
        });
      });

      const dialog = await screen.findByTestId('ask-question-dialog');
      expect(dialog.getAttribute('data-source-server-label')).toBe('Alpha Server');
      expect(dialog.getAttribute('data-source-kind')).toBe('tab');
      expect(dialog.getAttribute('data-source-label')).toBe('Beta Tab');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // Clicking "Go to chat" switches to Beta, closes modal, and leaves inline card interactive.
      fireEvent.click(screen.getByText('ask-jump'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-beta-inline' });
      fireEvent.click(screen.getByText('pane-ask-inline-deck_beta_brain'));
      expect(ws.askAnswer).toHaveBeenCalledWith('deck_beta_brain', 'inline answer', { toolUseId: 'toolu_inline' });

      // Switch back to Alpha and trigger another Beta modal, then switch manually via SessionTree -> auto-closes modal.
      fireEvent.click(screen.getByText('tree-select-session-deck_alpha_brain'));
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-beta-ask-2',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_beta_2', waitMs: 60_000, questions: [{ question: 'Second Beta question?', options: [{ label: 'Yes' }] }] },
          },
        });
      });
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();

      fireEvent.click(screen.getByText('tree-select-session-deck_beta_brain'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());
    }, 20_000);

    it('shows parent › sub-session label for hidden sub-sessions and jumps to open the sub-session window', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [{ ...sessionList().sessions[0], agent_type: 'agy-sdk', runtime_type: 'transport' }],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        {
          id: 'sub-hidden',
          sessionName: 'deck_sub_alpha_hidden',
          parentSession: 'deck_alpha_brain',
          label: 'Helper Worker',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-hidden-sub',
            ts: Date.now(),
            sessionId: 'deck_sub_alpha_hidden',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_hidden_sub', waitMs: 60_000, questions: [{ question: 'Worker question?', options: [{ label: 'Proceed' }] }] },
          },
        });
      });

      const dialog = await screen.findByTestId('ask-question-dialog');
      expect(dialog.getAttribute('data-source-server-label')).toBe('Alpha Server');
      expect(dialog.getAttribute('data-source-kind')).toBe('subsession');
      expect(dialog.getAttribute('data-source-parent-label')).toBe('Alpha Brain');
      expect(dialog.getAttribute('data-source-label')).toBe('Helper Worker');

      fireEvent.click(screen.getByText('ask-jump'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());
      const subWindow = await screen.findByTestId('sub-session-window-sub-hidden');
      expect(subWindow.getAttribute('data-visible')).toBe('true');
    }, 20_000);

    it('auto-closes AskQuestionDialog when an obscuring settings overlay closes to reveal the active session', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [{
              ...sessionList().sessions[0],
              agent_type: 'agy-sdk',
              runtime_type: 'transport',
            }],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();

      // Open Settings overlay so active chat view is obscured
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByText('settings-back')).toBeTruthy();

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-alpha-obscured',
            ts: Date.now(),
            sessionId: 'deck_alpha_brain',
            type: 'ask.question',
            payload: {
              toolUseId: 'toolu_alpha_obscured',
              waitMs: 60_000,
              questions: [{ question: 'Obscured session question?', options: [{ label: 'Proceed' }] }],
            },
          },
        });
      });

      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();

      // Closing Settings reveals deck_alpha_brain and must auto-close AskQuestionDialog
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());
    }, 20_000);

    it('keeps concurrent AskQuestion prompts from multiple background sessions simultaneously and dismisses/answers each independently', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        {
          id: 'sub-hidden',
          sessionName: 'deck_sub_alpha_hidden',
          parentSession: 'deck_alpha_brain',
          label: 'Helper Worker',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-beta-1',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: {
              toolUseId: 'shared-call-1',
              waitMs: 60_000,
              questions: [{ question: 'Beta prompt?' }],
            },
          },
        });
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-sub-1',
            ts: Date.now(),
            sessionId: 'deck_sub_alpha_hidden',
            type: 'ask.question',
            payload: {
              toolUseId: 'shared-call-1',
              waitMs: 60_000,
              questions: [{ question: 'Sub prompt?' }],
            },
          },
        });
      });

      expect(await screen.findByTestId('ask-question-deck')).toBeTruthy();
      let cards = screen.getAllByTestId('ask-question-dialog');
      expect(cards.length).toBe(2);
      expect(screen.getByText('Beta prompt?')).toBeTruthy();
      expect(screen.getByText('Sub prompt?')).toBeTruthy();

      // Cross-device user.message echo with shared toolUseId for Beta closes ONLY Beta card
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-beta-echo',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'user.message',
            payload: { text: 'answered elsewhere', askToolUseId: 'shared-call-1' },
          },
        });
      });
      await waitFor(() => {
        expect(screen.queryByText('Beta prompt?')).toBeNull();
        expect(screen.getByText('Sub prompt?')).toBeTruthy();
      });

      // Tool.call arrives for Beta -> user dismisses -> canonical ask.question for same (Beta, call-tc-canon) must NOT reopen!
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-beta-tc',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'tool.call',
            payload: {
              tool: 'Run ask_question',
              toolCallId: 'call-tc-canon',
              input: { question: 'Beta canon question?' },
            },
          },
        });
      });
      expect(await screen.findByText('Beta canon question?')).toBeTruthy();
      cards = screen.getAllByTestId('ask-question-dialog');
      const betaCanonCard = cards.find((el) => el.getAttribute('data-tool-use-id') === 'call-tc-canon')!;
      fireEvent.click(betaCanonCard.querySelector('button:last-child')!);
      await waitFor(() => expect(screen.queryByText('Beta canon question?')).toBeNull());

      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-beta-canon-dup',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: {
              toolUseId: 'call-tc-canon',
              waitMs: 60_000,
              questions: [{ question: 'Beta canon question?' }],
            },
          },
        });
      });
      expect(screen.queryByText('Beta canon question?')).toBeNull();
      expect(screen.getByText('Sub prompt?')).toBeTruthy();

      // Empty toolUseId with distinct eventIds: dismissing event A keeps A dismissed,
      // does NOT block a subsequent independent empty-toolUseId prompt B, and answering B
      // forwards raw empty toolUseId while leaving subsequent event C unblocked.
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-beta-empty-a',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: {
              toolUseId: '',
              waitMs: 60_000,
              questions: [{ question: 'Beta empty A?' }],
            },
          },
        });
      });
      expect(await screen.findByText('Beta empty A?')).toBeTruthy();
      expect(screen.getByText('Sub prompt?')).toBeTruthy();

      const betaEmptyACard = screen
        .getAllByTestId('ask-question-dialog')
        .find((el) => el.textContent?.includes('Beta empty A?'))!;
      fireEvent.click(betaEmptyACard.querySelector('button:last-child')!);
      await waitFor(() => expect(screen.queryByText('Beta empty A?')).toBeNull());

      // Replay of dismissed evt-beta-empty-a must NOT reopen
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-beta-empty-a',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: {
              toolUseId: '',
              waitMs: 60_000,
              questions: [{ question: 'Beta empty A?' }],
            },
          },
        });
      });
      expect(screen.queryByText('Beta empty A?')).toBeNull();

      // New independent empty-toolUseId event B DOES surface while Sub card remains visible
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-beta-empty-b',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: {
              toolUseId: '',
              waitMs: 60_000,
              questions: [{ question: 'Beta empty B?' }],
            },
          },
        });
      });
      expect(await screen.findByText('Beta empty B?')).toBeTruthy();
      expect(screen.getByText('Sub prompt?')).toBeTruthy();

      // Answering empty-toolUseId card B sends raw { toolUseId: '' } and closes only B
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-beta-empty-b' });
      const betaEmptyBCard = screen
        .getAllByTestId('ask-question-dialog')
        .find((el) => el.textContent?.includes('Beta empty B?'))!;
      const betaEmptyBSubmit = Array.from(betaEmptyBCard.querySelectorAll('button')).find((b) => b.textContent === 'ask-submit')!;
      fireEvent.click(betaEmptyBSubmit);
      await waitFor(() => {
        expect(ws.askAnswer).toHaveBeenCalledWith('deck_beta_brain', 'answer', { toolUseId: '' });
        expect(screen.queryByText('Beta empty B?')).toBeNull();
      });

      // Third independent empty-toolUseId event C still surfaces cleanly
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-beta-empty-c',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: {
              toolUseId: '',
              waitMs: 60_000,
              questions: [{ question: 'Beta empty C?' }],
            },
          },
        });
      });
      expect(await screen.findByText('Beta empty C?')).toBeTruthy();
      expect(screen.getByText('Sub prompt?')).toBeTruthy();

      // Jump closes Sub card cleanly while Beta empty C stays open
      const subCard = screen.getAllByTestId('ask-question-dialog').find((el) => el.textContent?.includes('Sub prompt?'))!;
      fireEvent.click(subCard.querySelector('button:first-of-type')!);
      await waitFor(() => expect(screen.queryByText('Sub prompt?')).toBeNull());
      expect(screen.getByText('Beta empty C?')).toBeTruthy();
    }, 20_000);

    it.each(['answer', 'cancel'])('does not re-surface inline asks after %s with empty toolUseId across main, sub-session, and pinned views', async (action) => {
      if (action === 'cancel') mutableState.inlineAskChatView = (await import('../src/components/ChatView.js')).ChatView;
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'chat' }));
      localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-inline-1']));
      useSubSessionsState.subSessions = [
        {
          id: 'sub-1',
          sessionName: 'deck_sub_alpha_helper',
          parentSession: 'deck_alpha_brain',
          label: 'Helper',
          description: 'Helper session',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
        {
          id: 'sub-inline-1',
          sessionName: 'deck_sub_alpha_inline',
          parentSession: 'deck_alpha_brain',
          label: 'Inline Sub',
          description: 'Inline Sub',
          cwd: '/work/alpha',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(await screen.findByTestId('sub-session-window-sub-inline-1')).toBeTruthy();
      expect(await screen.findByText('sidebar-drop')).toBeTruthy();
      fireEvent.click(screen.getByText('sidebar-drop'));
      expect(await screen.findByTestId('pinned-ask-inline-empty-deck_sub_alpha_helper')).toBeTruthy();
      const ws = await getActiveWsClient();
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-inline-empty' });

      // 1. Live empty-toolUseId ask arrives for visible main session, sub-session, and pinned panel -> suppressed as modal
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-alpha-inline-a',
            ts: Date.now(),
            sessionId: 'deck_alpha_brain',
            type: 'ask.question',
            payload: { toolUseId: '', waitMs: 60_000, questions: [{ question: 'Alpha inline A?' }] },
          },
        });
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-sub-inline-a',
            ts: Date.now(),
            sessionId: 'deck_sub_alpha_inline',
            type: 'ask.question',
            payload: { toolUseId: '', waitMs: 60_000, questions: [{ question: 'Sub inline A?' }] },
          },
        });
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-pinned-inline-a',
            ts: Date.now(),
            sessionId: 'deck_sub_alpha_helper',
            type: 'ask.question',
            payload: { toolUseId: '', waitMs: 60_000, questions: [{ question: 'Pinned inline A?' }] },
          },
        });
      });
      expect(screen.queryByTestId('ask-question-dialog')).toBeNull();

      if (action === 'cancel') {
        for (const sessionId of ['deck_alpha_brain', 'deck_sub_alpha_inline', 'deck_sub_alpha_helper']) {
          const paneId = `inline-ask-${sessionId}`;
          const [paneToCancel] = screen.getAllByTestId(paneId);
          await act(async () => fireEvent.click(within(paneToCancel!).getByRole('button', { name: 'common.cancel' })));
          for (const pane of screen.getAllByTestId(paneId)) {
            expect(within(pane).queryByTestId('chat-pending-ask-dock')).toBeNull();
            expect(within(pane).queryByRole('textbox')).toBeNull();
          }
        }
        expect(ws.askAnswer).not.toHaveBeenCalled();
      } else {
        fireEvent.click(screen.getByText('pane-ask-inline-empty-a-deck_alpha_brain'));
        fireEvent.click(screen.getByText('sub-ask-inline-empty-a-sub-inline-1'));
        fireEvent.click(screen.getByTestId('pinned-ask-inline-empty-deck_sub_alpha_helper'));
        expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'inline empty answer A', { toolUseId: '' });
        expect(ws.askAnswer).toHaveBeenCalledWith('deck_sub_alpha_inline', 'sub inline empty A', { toolUseId: '' });
        expect(ws.askAnswer).toHaveBeenCalledWith('deck_sub_alpha_helper', 'pinned empty answer A', { toolUseId: '' });
      }

      // 3. Open task-mode overlay so visible sessions become obscured by full-screen overlay,
      // then re-project the same history events. The settled inline prompts stay closed.
      fireEvent.click(screen.getByTestId('desktop-task-mode-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('false');
      });
      fireEvent.click(screen.getByText('pane-history-ask-empty-a-deck_alpha_brain'));
      fireEvent.click(screen.getByText('sub-history-ask-empty-a-sub-inline-1'));
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-pinned-inline-a',
            ts: Date.now(),
            sessionId: 'deck_sub_alpha_helper',
            type: 'ask.question',
            payload: { toolUseId: '', waitMs: 60_000, questions: [{ question: 'Pinned inline A?' }] },
          },
        });
      });
      expect(screen.queryByText('Alpha inline A?')).toBeNull();
      expect(screen.queryByText('Sub inline A?')).toBeNull();
      expect(screen.queryByText('Pinned inline A?')).toBeNull();
      expect(screen.queryByTestId('ask-question-dialog')).toBeNull();

      // 4. Subsequent independent empty-toolUseId events B MUST still surface when projected/emitted
      fireEvent.click(screen.getByText('pane-history-ask-empty-b-deck_alpha_brain'));
      fireEvent.click(screen.getByText('sub-history-ask-empty-b-sub-inline-1'));
      expect(await screen.findByText('Alpha inline B?')).toBeTruthy();
      expect(await screen.findByText('Sub inline B?')).toBeTruthy();
    }, 20_000);

    it('persists dismissed and answered ask.questions across reload so reopening an old sub-session never re-opens AskQuestionDialog', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const closedSub = {
        id: 'sub-old-1',
        sessionName: 'deck_sub_old_reopen',
        parentSession: 'deck_alpha_brain',
        label: 'Old Helper',
        description: 'Old sub-session',
        cwd: '/work/alpha',
        type: 'claude-code-sdk',
        runtimeType: 'transport' as const,
        state: 'idle',
        serverId: 'srv-1',
      };
      useSubSessionsState.subSessions = [closedSub];
      useSubSessionsState.visibleSubSessions = [];

      const { App } = await importApp();
      const firstMount = render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();

      // Receive two questions for the closed sub-session: dismiss Q1, answer Q2
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-old-dismiss',
            ts: Date.now(),
            sessionId: closedSub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_old_dismiss', waitMs: 60_000, questions: [{ question: 'Dismissed Q1?', options: [{ label: 'A' }] }] },
          },
        });
      });
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();
      fireEvent.click(screen.getByText('ask-dismiss'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-old-q2' });
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-old-answer',
            ts: Date.now(),
            sessionId: closedSub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_old_answer', waitMs: 60_000, questions: [{ question: 'Answered Q2?', options: [{ label: 'B' }] }] },
          },
        });
      });
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();
      fireEvent.click(screen.getByText('ask-submit'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      // Full page reload / unmount while preserving localStorage, then open the old sub-session window
      // (with default terminal viewMode so AskQuestionDialog would open if persisted dismissals failed)
      firstMount.unmount();
      cleanup();
      localStorage.setItem('rcc_subsession_default_view_mode', 'terminal');
      useSubSessionsState.subSessions = [closedSub];
      useSubSessionsState.visibleSubSessions = [closedSub];

      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      fireEvent.click(screen.getByText('subbar-open-sub-old-1'));
      expect(await screen.findByTestId('sub-session-window-sub-old-1')).toBeTruthy();
      // Even when sub-session viewMode is terminal (so an unresolved question WOULD pop up AskQuestionDialog),
      // persisted dismissal/answer entries keep AskQuestionDialog closed cleanly on history reconcile
      fireEvent.click(screen.getByText('sub-view-mode-terminal-sub-old-1'));

      // Reconcile the reopened old sub-session's history containing the previously dismissed & answered questions;
      // persisted dismissal/answer entries keep AskQuestionDialog closed cleanly
      await act(async () => {
        fireEvent.click(screen.getByText('sub-reconcile-old-pair-sub-old-1'));
      });
      expect(screen.queryByTestId('ask-question-dialog')).toBeNull();
    }, 20_000);

    it('keeps inline ChatView ask card interactive and upgrades persisted "d" to "a" after AskQuestionDialog auto-expiry (onExpire) + reconcile', async () => {
      mutableState.inlineAskChatView = (await import('../src/components/ChatView.js')).ChatView;
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      // Start in terminal viewMode so live ask.question opens AskQuestionDialog
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_alpha_brain: 'terminal' }));

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'cmd-after-popup-dismiss' });

      const askEvent = {
        eventId: 'evt-alpha-inline-a',
        ts: Date.now(),
        sessionId: 'deck_alpha_brain',
        type: 'ask.question',
        payload: { toolUseId: '', waitMs: 60_000, questions: [{ question: 'Fixture question?' }] },
      };

      await act(async () => {
        ws.emit({ type: 'timeline.event', event: askEvent });
      });
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();

      // Auto-expiry (onExpire) closes popup dialog and persists 'd', never sends ask.cancel, never re-pops on reconcile
      fireEvent.click(screen.getByText('ask-expire'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());
      expect(ws.sendAskCancel).not.toHaveBeenCalled();
      expect(localStorage.getItem('imcodes_ask_question_closed_v1')).toContain('"d"');

      mutableState.mockReconcileHistoryEvents = [{
        eventId: 'evt-alpha-inline-a',
        ts: askEvent.ts,
        sessionId: 'deck_alpha_brain',
        type: 'ask.question',
        payload: askEvent.payload,
      }];
      await act(async () => {
        fireEvent.click(screen.getByText('pane-reconcile-events-deck_alpha_brain'));
        fireEvent.click(screen.getByText('pane-pending-events-deck_alpha_brain'));
      });
      expect(screen.queryByTestId('ask-question-dialog')).toBeNull();

      // Inline ChatView card + dock stay interactive despite persisted 'd'
      const inlinePane = screen.getByTestId('inline-ask-deck_alpha_brain');
      expect(within(inlinePane).getByTestId('chat-pending-ask-dock')).toBeTruthy();
      const timelineCard = inlinePane.querySelector('[data-event-id="evt-alpha-inline-a"]') as HTMLElement;
      expect(timelineCard.getAttribute('data-ask-state')).toBe('pending');
      fireEvent.input(within(inlinePane).getByRole('textbox'), { target: { value: 'answered after popup cancel' } });
      fireEvent.click(within(inlinePane).getByRole('button', { name: 'askQuestion.answer' }));

      expect(ws.askAnswer).toHaveBeenCalledWith('deck_alpha_brain', 'answered after popup cancel', { toolUseId: '' });
      const stored = localStorage.getItem('imcodes_ask_question_closed_v1') ?? '';
      expect(stored).toContain('evt-alpha-inline-a');
      expect(stored).toContain('"a"');
      expect(stored).not.toContain('"d"');
    }, 20_000);

    it('reconciles stale cached history without pruning un-arrived live WS ask.questions, and honors chat viewMode override when defaultViewMode is terminal', async () => {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      // Force default sub-session viewMode to terminal; SubSessionWindow in chat mode must still register 'chat' first
      localStorage.setItem('rcc_subsession_default_view_mode', 'terminal');

      const closedSub = {
        id: 'sub-reconcile-1',
        sessionName: 'deck_sub_reconcile_1',
        parentSession: 'deck_alpha_brain',
        label: 'Reconcile Worker',
        description: 'Reconcile sub-session',
        cwd: '/work/alpha',
        type: 'claude-code-sdk',
        runtimeType: 'transport' as const,
        state: 'idle',
        serverId: 'srv-1',
      };
      useSubSessionsState.subSessions = [closedSub];
      useSubSessionsState.visibleSubSessions = [closedSub];

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      fireEvent.click(screen.getByText('subbar-open-sub-reconcile-1'));
      expect(await screen.findByTestId('sub-session-window-sub-reconcile-1')).toBeTruthy();
      const ws = await getActiveWsClient();

      // Switch viewMode to terminal so history-surfaced questions pop the modal unless resolved/chat
      fireEvent.click(screen.getByText('sub-view-mode-terminal-sub-reconcile-1'));

      // 1. Stale cached history surfaces a pending question while in terminal view, then fresh history clears it
      fireEvent.click(screen.getByText('sub-reconcile-stale-sub-reconcile-1'));
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();

      fireEvent.click(screen.getByText('sub-reconcile-fresh-sub-reconcile-1'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      // 2. Live WS ask.question whose identity is NOT yet in history survives stale->fresh reconciliation
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-live-ws-only',
            ts: Date.now(),
            sessionId: closedSub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_live_ws_only', waitMs: 60_000, questions: [{ question: 'Live WS only?', options: [{ label: 'Keep' }] }] },
          },
        });
      });
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();
      fireEvent.click(screen.getByText('sub-reconcile-fresh-sub-reconcile-1'));
      expect(screen.getByTestId('ask-question-dialog')).toBeTruthy();
      expect(screen.getByText('Live WS only?')).toBeTruthy();

      // Clear live WS question by submitting
      ws.askAnswer.mockReturnValue({ ok: true, commandId: 'ans-live-ws' });
      fireEvent.click(screen.getByText('ask-submit'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      // 3. Explicit onPendingQuestion(session, null) removes stale non-reconcile history prompt too
      fireEvent.click(screen.getByText('sub-history-ask-empty-b-sub-reconcile-1'));
      expect(await screen.findByTestId('ask-question-dialog')).toBeTruthy();
      fireEvent.click(screen.getByText('sub-history-ask-null-sub-reconcile-1'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      // 4. Setting viewMode to chat when defaultViewMode === 'terminal' suppresses modal for subsequent history prompts
      fireEvent.click(screen.getByText('sub-view-mode-chat-sub-reconcile-1'));
      fireEvent.click(screen.getByText('sub-history-ask-empty-b-sub-reconcile-1'));
      expect(screen.queryByTestId('ask-question-dialog')).toBeNull();
    }, 20_000);

    it('closes live WS pending questions when fresh answer-only or terminal history arrives without the original ask event, while keeping unresolved async questions', async () => {
      mutableState.mockReconcileHistoryEvents = [];
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const sub = {
        id: 'sub-answer-only-1',
        sessionName: 'deck_sub_answer_only_1',
        parentSession: 'deck_alpha_brain',
        label: 'AnswerOnly Worker',
        description: 'Truncated history sub-session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport' as const,
        state: 'idle',
        serverId: 'srv-1',
      };
      useSubSessionsState.subSessions = [sub];
      useSubSessionsState.visibleSubSessions = [sub];

      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      fireEvent.click(screen.getByText('subbar-open-sub-answer-only-1'));
      expect(await screen.findByTestId('sub-session-window-sub-answer-only-1')).toBeTruthy();
      fireEvent.click(screen.getByText('sub-view-mode-terminal-sub-answer-only-1'));
      const ws = await getActiveWsClient();

      // 1. Receive two live WS nonBlocking async questions (neither ask event will appear in truncated history)
      const baseTs = Date.now();
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-async-missing-1',
            ts: baseTs,
            sessionId: sub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_async_missing_1', nonBlocking: true, waitMs: 60_000, questions: [{ question: 'Async Q1?', options: [{ label: 'Yes' }] }] },
          },
        });
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-async-missing-2',
            ts: baseTs + 10,
            sessionId: sub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_async_missing_2', nonBlocking: true, waitMs: 60_000, questions: [{ question: 'Async Q2?', options: [{ label: 'No' }] }] },
          },
        });
      });
      expect(screen.getAllByTestId('ask-question-dialog')).toHaveLength(2);

      // 2. Unrelated human user.message + assistant.text (no askToolUseId) must NOT close either nonBlocking async question
      mutableState.mockReconcileHistoryEvents = [
        { eventId: 'evt-unrel-user', type: 'user.message', ts: baseTs + 5_000, payload: { text: 'Unrelated message' } },
        { eventId: 'evt-unrel-asst', type: 'assistant.text', ts: baseTs + 6_000, payload: { text: 'Assistant update', streaming: false } },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      expect(screen.getAllByTestId('ask-question-dialog')).toHaveLength(2);

      // 3. Answer-only history (user.message with askToolUseId for Async Q1, still WITHOUT Async Q1 ask event) closes Q1 while keeping Q2
      mutableState.mockReconcileHistoryEvents = [
        { eventId: 'evt-answer-only-q1', type: 'user.message', ts: baseTs + 7_000, payload: { text: 'Yes', askToolUseId: 'toolu_async_missing_1' } },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      await waitFor(() => expect(screen.getAllByTestId('ask-question-dialog')).toHaveLength(1));
      expect(screen.queryByText('Async Q1?')).toBeNull();
      expect(screen.getByText('Async Q2?')).toBeTruthy();
      const scope = buildAskQuestionDismissScope('user-1', 'srv-1');
      expect(scope).toBeTruthy();
      const persistedAfterSlice = loadPersistedAskDismissals(scope!);
      expect(persistedAfterSlice.get(getPendingQuestionIdentityKey(sub.sessionName, 'toolu_async_missing_1', 'evt-async-missing-1'))).toBe('answered');
      expect(persistedAfterSlice.has(`${sub.sessionName}\0tool:toolu_async_missing_1`)).toBe(false);

      // Answer-only slice for an unknown tool ID must not persist a bare tool: key
      mutableState.mockReconcileHistoryEvents = [
        { eventId: 'evt-answer-only-ghost', type: 'user.message', ts: baseTs + 7_500, payload: { text: 'Ghost', askToolUseId: 'toolu_ghost_slice' } },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      expect(loadPersistedAskDismissals(scope!).has(`${sub.sessionName}\0tool:toolu_ghost_slice`)).toBe(false);

      // And subsequent stale history containing Async Q1 ask event (without its answer) still never re-opens Q1 because answer closure persisted
      mutableState.mockReconcileHistoryEvents = [
        {
          eventId: 'evt-async-missing-1',
          type: 'ask.question',
          ts: baseTs,
          payload: { toolUseId: 'toolu_async_missing_1', nonBlocking: true, questions: [{ question: 'Async Q1?', options: [{ label: 'Yes' }] }] },
        },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      expect(screen.queryByText('Async Q1?')).toBeNull();
      expect(screen.getByText('Async Q2?')).toBeTruthy();

      // Dismiss Async Q2 to test blocking missing-ask terminal evidence
      fireEvent.click(screen.getByText('ask-dismiss'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      // 4. Live WS blocking ask.question never seen in truncated events: pre-window/older events keep it, later terminal closes it
      const blockTs = Date.now();
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-block-missing',
            ts: blockTs,
            sessionId: sub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_block_missing', waitMs: 60_000, questions: [{ question: 'Blocking missing?', options: [{ label: 'Run' }] }] },
          },
        });
      });
      expect(await screen.findByText('Blocking missing?')).toBeTruthy();

      // Earlier user.message (ts < blockTs) & assistant.text within 2000ms reorder window (blockTs + 500) + unrelated tool.result preserve live prompt
      mutableState.mockReconcileHistoryEvents = [
        { eventId: 'evt-old-u', type: 'user.message', ts: blockTs - 100_000, payload: { text: 'Earlier' } },
        { eventId: 'evt-pre-asst', type: 'assistant.text', ts: blockTs + 500, payload: { text: 'Pre-ask flush', streaming: false } },
        { eventId: 'evt-other-tr', type: 'tool.result', ts: blockTs + 5_000, payload: { toolCallId: 'toolu_unrelated' } },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      expect(screen.getByText('Blocking missing?')).toBeTruthy();

      // Fresh assistant.text past the reorder window (blockTs + 5_000) closes the truncated blocking prompt immediately
      mutableState.mockReconcileHistoryEvents = [
        { eventId: 'evt-later-asst', type: 'assistant.text', ts: blockTs + 5_000, payload: { text: 'Continued on my own', streaming: false } },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());

      // 5. Matching tool.result closes a missing blocking ask.question even without timestamps
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-block-tr',
            sessionId: sub.sessionName,
            type: 'ask.question',
            payload: { toolUseId: 'toolu_block_tr', waitMs: 60_000, questions: [{ question: 'Tool result missing ask?', options: [{ label: 'Ok' }] }] },
          },
        });
      });
      expect(await screen.findByText('Tool result missing ask?')).toBeTruthy();
      mutableState.mockReconcileHistoryEvents = [
        { eventId: 'evt-tr-match', type: 'tool.result', payload: { toolCallId: 'toolu_block_tr' } },
      ];
      fireEvent.click(screen.getByText('sub-reconcile-events-sub-answer-only-1'));
      await waitFor(() => expect(screen.queryByTestId('ask-question-dialog')).toBeNull());
    }, 20_000);
  });

  it('quick-collapses and restores all sub-session windows without unmounting their chat state', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1', 'sub-2']));
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_reviewer',
        parentSession: 'deck_alpha_brain',
        label: 'Reviewer',
        description: 'Reviewer session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const first = await screen.findByTestId('sub-session-window-sub-1');
    const second = await screen.findByTestId('sub-session-window-sub-2');
    await waitFor(() => {
      expect(first.getAttribute('data-active')).toBe('false');
      expect(second.getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByText('subbar-quick-close'));

    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-1')).toBe(first);
      expect(screen.getByTestId('sub-session-window-sub-2')).toBe(second);
      expect(first.getAttribute('data-visible')).toBe('false');
      expect(second.getAttribute('data-visible')).toBe('false');
      expect(localStorage.getItem('rcc_open_subs_deck_alpha_brain')).toBeNull();
    });

    // The arrow's bulk restore uses the exact retained nodes instead of
    // reconstructing two timelines concurrently (the production blank-pane
    // race reported by users).
    fireEvent.click(screen.getByText('subbar-quick-restore'));
    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-1')).toBe(first);
      expect(screen.getByTestId('sub-session-window-sub-2')).toBe(second);
      expect(first.getAttribute('data-visible')).toBe('true');
      expect(second.getAttribute('data-visible')).toBe('true');
    });
  }, 20_000);

  it('does not mount closed sub-session windows after sub-sessions load', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_reviewer',
        parentSession: 'deck_alpha_brain',
        label: 'Reviewer',
        description: 'Reviewer session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    expect(await screen.findByText('session-tabs')).toBeTruthy();
    expect(screen.queryByTestId('sub-session-window-sub-1')).toBeNull();
    expect(screen.queryByTestId('sub-session-window-sub-2')).toBeNull();

    fireEvent.click(screen.getByText('subbar-open-sub-2'));
    expect(await screen.findByTestId('sub-session-window-sub-2')).toBeTruthy();
    expect(screen.queryByTestId('sub-session-window-sub-1')).toBeNull();
  }, 20_000);

  it('keeps both open sub-session window instances mounted while switching main tabs', async () => {
    // Regression: main SessionPane components stay mounted across tab switches,
    // but floating sub-session windows used to be filtered out by
    // visibleSubSessions. Returning to a main tab rebuilt both ChatViews at
    // once; their cache/IDB bootstrap raced and one window intermittently
    // rendered blank until a manual refresh. The exact DOM nodes must survive
    // the round trip — hidden while inactive, visible again on return.
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-a1', 'sub-a2']));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            ...sessionList().sessions,
            { ...sessionList().sessions[0], name: 'deck_beta_brain', project_name: 'Beta', label: 'Beta Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const alphaSubs = ['a1', 'a2'].map((suffix) => ({
      id: `sub-${suffix}`,
      sessionName: `deck_sub_alpha_${suffix}`,
      parentSession: 'deck_alpha_brain',
      label: suffix.toUpperCase(),
      description: '',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    }));
    const betaSub = {
      id: 'sub-b1',
      sessionName: 'deck_sub_beta_b1',
      parentSession: 'deck_beta_brain',
      label: 'B1',
      description: '',
      cwd: '/work/beta',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    };
    useSubSessionsState.subSessions = [...alphaSubs, betaSub];
    useSubSessionsState.visibleSubSessions = alphaSubs;

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));

    const firstA = await screen.findByTestId('sub-session-window-sub-a1');
    const secondA = await screen.findByTestId('sub-session-window-sub-a2');
    expect(firstA.getAttribute('data-visible')).toBe('true');
    expect(secondA.getAttribute('data-visible')).toBe('true');

    useSubSessionsState.visibleSubSessions = [betaSub];
    fireEvent.click(await screen.findByText('tabs-select-deck_beta_brain'));
    await waitFor(() => {
      expect(firstA.getAttribute('data-visible')).toBe('false');
      expect(secondA.getAttribute('data-visible')).toBe('false');
    });

    useSubSessionsState.visibleSubSessions = alphaSubs;
    fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-a1')).toBe(firstA);
      expect(screen.getByTestId('sub-session-window-sub-a2')).toBe(secondA);
      expect(firstA.getAttribute('data-visible')).toBe('true');
      expect(secondA.getAttribute('data-visible')).toBe('true');
    });
  }, 20_000);

  it('isolates split executor panel visits from auditor, third window, task switches and split exit', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = ['a', 'b', 'c'].map((suffix, index) => ({
      id: `sub-${index + 1}`, sessionName: `deck_sub_alpha_${suffix}`, parentSession: 'deck_alpha_brain',
      label: 'Same label', description: '', cwd: '/work/alpha', type: 'codex-sdk', runtimeType: 'transport', state: 'idle', serverId: 'srv-1',
    }));
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    const { App } = await importApp(); render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    await screen.findByText('session-tabs');
    for (const id of ['sub-1', 'sub-2', 'sub-3']) fireEvent.click(screen.getByText(`subbar-open-${id}`));
    await screen.findByTestId('sub-session-window-sub-3');
    const visit = (id: string) => screen.getByTestId(`sub-session-window-${id}`).getAttribute('data-task-pair-visit');
    const split = (taskId: string, action = 'open') => act(() => window.dispatchEvent(new CustomEvent('deck:pair-split', {
      detail: { taskId, executor: 'deck_sub_alpha_a', auditor: 'deck_sub_alpha_b', action },
    })));
    for (const taskId of ['task-A', 'task-B', 'task-A']) {
      split(taskId);
      await waitFor(() => expect(visit('sub-1')).toBe(taskId));
      expect(visit('sub-2')).toBe(''); expect(visit('sub-3')).toBe('');
      act(() => window.dispatchEvent(new Event('resize')));
      expect(visit('sub-1')).toBe(taskId);
    }
    for (const roleId of ['sub-1', 'sub-2']) {
      split('task-A');
      await waitFor(() => expect(visit('sub-1')).toBe('task-A'));
      expect(screen.getByText('sub-window-close-split-sub-1')).toBeTruthy();
      expect(screen.getByText('sub-window-close-split-sub-2')).toBeTruthy();
      expect(screen.queryByText('sub-window-close-split-sub-3')).toBeNull();
      fireEvent.click(screen.getByText(`sub-window-close-split-${roleId}`));
      await waitFor(() => expect(visit('sub-1')).toBe(''));
      expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('false');
      expect(screen.getByTestId('sub-session-window-sub-2').getAttribute('data-visible')).toBe('false');
      expect(screen.getByTestId('sub-session-window-sub-3').getAttribute('data-visible')).toBe('true');
      expect(screen.queryByText('sub-window-close-split-sub-1')).toBeNull();
      expect(visit('sub-2')).toBe(''); expect(visit('sub-3')).toBe('');
    }
  });

  it('marks the most-recently opened sub-session window active, regardless of how many are open', async () => {
    // Regression: opening a 3rd (or Nth) window left it inactive (dashed accent,
    // un-closable) because the active sub was re-derived from the mutable window
    // stack and lost a race with background churn. The active sub is now set
    // explicitly on open, so the just-opened window is always the active one.
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = ['a', 'b', 'c'].map((suffix, i) => ({
      id: `sub-${i + 1}`,
      sessionName: `deck_sub_alpha_${suffix}`,
      parentSession: 'deck_alpha_brain',
      label: suffix.toUpperCase(),
      description: '',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    }));
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    expect(await screen.findByText('session-tabs')).toBeTruthy();

    fireEvent.click(screen.getByText('subbar-open-sub-1'));
    fireEvent.click(screen.getByText('subbar-open-sub-2'));
    fireEvent.click(screen.getByText('subbar-open-sub-3'));

    // The just-opened sub-3 is active; the earlier two are open but inactive.
    // Windows mount one animation frame apart (useProgressiveMount), so wait
    // for all three to exist before comparing their active flags — otherwise
    // this races the mount schedule rather than testing it.
    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-1')).toBeTruthy();
      expect(screen.getByTestId('sub-session-window-sub-2')).toBeTruthy();
      expect(screen.getByTestId('sub-session-window-sub-3').getAttribute('data-active')).toBe('true');
    });
    expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-active')).toBe('false');
    expect(screen.getByTestId('sub-session-window-sub-2').getAttribute('data-active')).toBe('false');

    const windowDomOrder = () => screen.getAllByTestId(/^sub-session-window-sub-/)
      .map((node) => node.getAttribute('data-testid'));
    const orderBeforeFocusChange = windowDomOrder();

    // Re-activating an older window flips active over to it (and only it), but
    // must not move either live window in the DOM. Reordering keyed siblings
    // makes Blink/WebKit re-anchor the chat scrollers and visibly jolts the
    // window that just lost focus.
    fireEvent.mouseDown(screen.getByTestId('sub-session-window-sub-1'));
    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-active')).toBe('true');
    });
    expect(screen.getByTestId('sub-session-window-sub-3').getAttribute('data-active')).toBe('false');
    expect(windowDomOrder()).toEqual(orderBeforeFocusChange);
  }, 20_000);

  it('keeps the third outgoing shared window writable and exactly routed across role and subscription refresh', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const makeSubs = () => ['a', 'b', 'c'].map((suffix, index) => ({
      id: `sub-${index + 1}`,
      sessionName: `deck_sub_alpha_${suffix}`,
      parentSession: 'deck_alpha_brain',
      label: suffix.toUpperCase(),
      description: '',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    }));
    const outgoingShares = (role: 'viewer' | 'participant') => makeSubs().map((sub, index) => ({
      id: `share-${index + 1}`,
      targetUserId: `recipient-${index + 1}`,
      targetUserDisplayName: `Recipient ${index + 1}`,
      role,
      status: 'active',
      target: { kind: 'subsession', serverId: 'srv-1', subSessionId: sub.id },
    }));
    useSubSessionsState.subSessions = makeSubs();
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    listManagedSharesForServerMock.mockResolvedValue(outgoingShares('viewer'));

    const { App } = await importApp();
    render(<App />);
    const ws = await getActiveWsClient();
    await waitFor(() => expect(listManagedSharesForServerMock).toHaveBeenCalledWith('srv-1'));

    fireEvent.click(screen.getByText('subbar-open-sub-1'));
    fireEvent.click(screen.getByText('subbar-open-sub-2'));
    fireEvent.click(screen.getByText('subbar-open-sub-3'));

    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-1')).toBeTruthy();
      expect(screen.getByTestId('sub-session-window-sub-2')).toBeTruthy();
      expect(screen.getByTestId('sub-session-window-sub-3').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('sub-session-window-sub-3').getAttribute('data-shared-outgoing')).toBe('true');
    });
    const thirdComposer = screen.getByLabelText('sub-window-composer-sub-3') as HTMLInputElement;
    expect(thirdComposer.disabled).toBe(false);
    fireEvent.click(screen.getByText('sub-window-send-sub-3'));
    expect(ws.sendSessionCommand).toHaveBeenLastCalledWith(
      'deck_sub_alpha_c',
      'message-for-sub-3',
      {},
    );

    // Recreate the hook snapshots like a background sub-session subscription
    // refresh, and refresh the managed grants at the same time. Neither fresh
    // object identities nor a recipient role change may turn the owner's third
    // composer into an incoming viewer surface or move focus away from it.
    useSubSessionsState.subSessions = makeSubs();
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    listManagedSharesForServerMock.mockResolvedValue(outgoingShares('participant'));
    fireEvent.click(screen.getByText('sub-window-share-sub-3'));
    fireEvent.click(await screen.findByText('share-session-refresh'));
    await act(async () => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'deck_alpha_brain',
          project: 'Alpha',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
          runtimeType: 'process',
        }],
      });
    });

    await waitFor(() => {
      const third = screen.getByTestId('sub-session-window-sub-3');
      expect(third.getAttribute('data-active')).toBe('true');
      expect(third.getAttribute('data-shared-outgoing')).toBe('true');
      expect(third.getAttribute('data-share-role')).toBe('participant');
      expect((screen.getByLabelText('sub-window-composer-sub-3') as HTMLInputElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByText('sub-window-send-sub-3'));
    expect(ws.sendSessionCommand).toHaveBeenLastCalledWith(
      'deck_sub_alpha_c',
      'message-for-sub-3',
      {},
    );

    // The inverse authority boundary remains fail-closed: when the parent is
    // an incoming viewer surface rather than an outgoing owner grant, every
    // child composer is read-only, including the focused third window.
    listManagedSharesForServerMock.mockResolvedValue([]);
    fireEvent.click(screen.getByText('share-session-refresh'));
    await act(async () => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'deck_alpha_brain',
          project: 'Alpha',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
          runtimeType: 'process',
          sharedState: { status: 'active', effectiveRole: 'viewer' },
        }],
      });
    });
    await waitFor(() => {
      expect((screen.getByLabelText('sub-window-composer-sub-1') as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByLabelText('sub-window-composer-sub-2') as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByLabelText('sub-window-composer-sub-3') as HTMLInputElement).disabled).toBe(true);
    });
  }, 20_000);

  it('executes app-level shell callbacks and websocket message reducers', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [{
      id: 'sub-1',
      sessionName: 'deck_sub_alpha_helper',
      parentSession: 'deck_alpha_brain',
      label: 'Helper',
      description: 'Helper session',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      serverId: 'srv-1',
    }];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0];
    expect(await screen.findByText('session-tabs')).toBeTruthy();

    fireEvent.click(screen.getByTitle('picker.files'));
    expect(await screen.findByText('file-browser')).toBeTruthy();
    fireEvent.click(screen.getByText('file-confirm'));
    fireEvent.click(screen.getByText('file-preview-state'));
    fireEvent.click(screen.getByText('file-close'));

    fireEvent.click(screen.getByText('pane-preview-upload'));
    const previewFb = await screen.findByTestId('file-browser-preview');
    expect(previewFb.getAttribute('data-scope-to-session-root')).toBe('false');
    expect(previewFb.getAttribute('data-can-share')).toBe('true');
    expect(previewFb.getAttribute('data-read-only')).toBe('false');
    fireEvent.click(screen.getByText('file-close'));

    fireEvent.click(screen.getByText('subbar-repo'));
    expect(await screen.findByText('repo-page')).toBeTruthy();
    fireEvent.click(screen.getByText('repo-ci'));
    fireEvent.click(screen.getByText('repo-back'));

    fireEvent.click(screen.getByText('subbar-cron'));
    expect(await screen.findByText('cron-manager')).toBeTruthy();
    fireEvent.click(screen.getByText('cron-back'));
    fireEvent.click(screen.getByText('subbar-cron'));
    expect(await screen.findByText('cron-manager')).toBeTruthy();
    fireEvent.click(screen.getByText('cron-discussion'));
    fireEvent.click(screen.getByText('subbar-cron'));
    expect(await screen.findByText('cron-manager')).toBeTruthy();
    fireEvent.click(screen.getByText('cron-navigate'));

    fireEvent.click(screen.getByText('subbar-discussions'));
    await waitFor(() => expect(view.container.textContent).toContain('discussions-page'));
    fireEvent.click(screen.getAllByText('floating-close')[0]);

    fireEvent.click(screen.getAllByTitle('localWebPreview.title')[0]);
    expect(await screen.findByText('local-web-preview')).toBeTruthy();
    fireEvent.click(screen.getByText('preview-draft'));

    fireEvent.click(screen.getByText('pane-preview-loopback'));
    const loopbackPreview = await screen.findByTestId('local-web-preview');
    expect(loopbackPreview.getAttribute('data-port')).toBe('8787');
    expect(loopbackPreview.getAttribute('data-path')).toBe('/docs?q=1#intro');

    for (const label of [
      'pane-fit-ref',
      'pane-scroll-ref',
      'pane-focus-ref',
      'pane-chat-ref',
      'pane-input-ref',
      'pane-diff-ref',
      'pane-history-ref',
      'pane-config',
      'pane-after-action',
      'pane-close-mobile-files',
      'pane-prefill-applied',
      'tabs-select',
      'tabs-dismiss',
      'tabs-rename-handled',
      'tabs-rename',
      'tree-select-session',
      'tree-select-sub',
      'subbar-collapse',
      'subbar-open',
      'subbar-open-max',
      'subbar-stop-p2p',
      'subbar-stop-discussion',
      'maximize-button',
      'server-toggle-sidebar',
    ]) {
      fireEvent.click(screen.getByText(label));
    }

    await act(async () => {
      ws.emit({ type: 'session.event', event: 'connected', session: 'deck_alpha_brain', state: 'running' });
      ws.emit({ type: 'session.event', event: 'started', session: 'deck_alpha_worker', state: 'running' });
      ws.emit({ type: 'session_list', sessions: sessionList().sessions, daemonVersion: '2026.5.12-dev.1' });
      ws.emit({ type: 'terminal.diff', diff: { sessionName: 'deck_alpha_brain', lines: [[0, 'model gpt-5.4']] } });
      ws.emit({ type: 'terminal.history', sessionName: 'deck_alpha_brain', content: 'history' });
      ws.emit({
        type: 'timeline.event',
        event: {
          id: 'evt-1',
          ts: Date.now(),
          sessionId: 'deck_alpha_brain',
          type: 'session.state',
          payload: { state: 'queued', pendingMessages: ['queued prompt'] },
        },
      });
      ws.emit({
        type: 'timeline.event',
        event: {
          id: 'evt-2',
          ts: Date.now(),
          sessionId: 'deck_alpha_brain',
          type: 'session.state',
          payload: { state: 'running' },
        },
      });
      ws.emit({
        type: 'timeline.event',
        event: {
          id: 'evt-3',
          ts: Date.now(),
          sessionId: 'deck_alpha_brain',
          type: 'ask.question',
          payload: { toolUseId: 'tool-1', questions: [{ id: 'q1', question: 'Proceed?' }] },
        },
      });
    });
    await act(async () => {
      ws.emit({ type: 'session.idle', session: 'deck_alpha_brain', project: 'Alpha', agentType: 'codex-sdk' });
      ws.emit({ type: 'session.notification', session: 'deck_alpha_brain', project: 'Alpha', title: 'Done', message: 'ok' });
      ws.emit({ type: 'discussion.started', discussionId: 'discussion-1', topic: 'Topic', maxRounds: 2, totalHops: 3 });
      ws.emit({ type: 'discussion.update', discussionId: 'discussion-1', state: 'running', currentRound: 1, maxRounds: 2, completedHops: 1 });
      ws.emit({ type: 'discussion.done', discussionId: 'discussion-1', conclusion: 'done', filePath: '/work/alpha/discussion.md' });
      ws.emit({ type: 'discussion.error', discussionId: 'discussion-1', error: 'failed' });
      ws.emit({ type: 'discussion.list', discussions: [{ id: 'discussion-2', topic: 'Listed', state: 'done' }] });
      ws.emit({ type: 'p2p.run_update', run: { id: 'run-1', state: 'running', currentRound: 1, maxRounds: 2, completedHops: 0, totalHops: 2 } });
      ws.emit({ type: 'p2p.status_response', runs: [{ id: 'run-1', state: 'done', currentRound: 2, maxRounds: 2 }] });
      ws.emit({ type: 'p2p.cancel_response', ok: true, runId: 'run-1' });
      ws.emit({ type: 'repo.detected', projectDir: '/work/alpha', context: { status: 'ok', owner: 'im', repo: 'codes' } });
      ws.emit({ type: 'repo.error', projectDir: '/work/alpha', error: 'cli_missing' });
      ws.emit({ type: 'daemon.upgrade_blocked', reason: 'transport_busy' });
      ws.emit({ type: 'daemon.disconnected' });
      ws.emit({ type: 'daemon.reconnected' });
      ws.emit({ type: 'daemon.offline' });
      ws.emit({ type: 'daemon.error', kind: 'uncaught', message: 'boom', stack: 'stack' });
      ws.emit({ type: 'command.ack', status: 'error', error: 'no_saved_config' });
      ws.emitLatency(42);
    });

    fireEvent.click(screen.getByText('server-settings'));
    expect(await screen.findByText('settings-page')).toBeTruthy();
    const settingsOverlay = screen.getByTestId('settings-page-overlay');
    expect(settingsOverlay.style.display).toBe('flex');
    expect(settingsOverlay.style.flexDirection).toBe('column');
    expect(settingsOverlay.style.height).toBe('var(--vvh, var(--imcodes-ui-dvh))');
    expect(settingsOverlay.style.overflow).toBe('hidden');
    fireEvent.click(screen.getByText('settings-display'));
    fireEvent.click(screen.getByText('settings-auth'));
    fireEvent.click(screen.getByText('settings-back'));

    fireEvent.click(screen.getByText('server-admin'));
    fireEvent.click(await screen.findByText('admin-page'));

    fireEvent.click(screen.getByText('tree-new-session'));
    expect(await screen.findByText('new-session-dialog')).toBeTruthy();
    fireEvent.click(screen.getByText('new-session-start'));

    fireEvent.click(screen.getByText('tree-new-sub'));
    expect(await screen.findByText('start-sub-session-dialog')).toBeTruthy();
    fireEvent.click(screen.getByText('start-sub-start'));

    fireEvent.click(screen.getByText('pane-settings'));
    expect(await screen.findByText('session-settings-dialog')).toBeTruthy();
    fireEvent.click(screen.getByText('settings-pool-add'));
    const poolLauncher = await screen.findByText('start-sub-session-dialog');
    expect(poolLauncher.getAttribute('data-allowed-agent-types')).toBe('claude-code-sdk,codex-sdk,agy-sdk,opencode-sdk,openclaw');
    expect(poolLauncher.getAttribute('data-overlay-class')).toBe('session-settings-child-overlay');
    expect(screen.getByText('session-settings-dialog').getAttribute('data-child-dialog-open')).toBe('true');
    fireEvent.click(screen.getByText('start-sub-close'));
    fireEvent.click(screen.getByText('settings-save'));
    fireEvent.click(screen.getByText('settings-close'));

    fireEvent.click(screen.getByText('tabs-settings'));
    expect(await screen.findByText('session-settings-dialog')).toBeTruthy();
    fireEvent.click(screen.getByText('settings-close'));

    fireEvent.click(screen.getByText('tabs-clone'));
    expect(await screen.findByText('clone-session-group-dialog')).toBeTruthy();
    fireEvent.click(screen.getByText('clone-close'));

    fireEvent.click(screen.getByText('server-menu'));
    expect(await screen.findByText('server-context-menu')).toBeTruthy();
    fireEvent.click(screen.getByText('server-menu-delete'));
    expect(await screen.findByText('delete-server-dialog')).toBeTruthy();
    fireEvent.click(screen.getByText('delete-cancel'));

    expect(view.container.textContent).toContain('sub-session-bar');
  }, 30_000);

  it('guides the user back to their previous server after opening shared content', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-1',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-1'],
        primaryShareId: 'share-1',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Shared Beta',
        state: 'running',
        agentType: 'codex-sdk',
        activeDispatchId: 'dispatch-open-1',
        supervisionMode: 'supervised_audit',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);

    const ownServerWsCount = wsInstances.length;
    const entryLabel = await screen.findByText('Shared Beta');
    fireEvent.click(entryLabel.closest('button')!);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedEntry.target));
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    expect(readSharedTabRestoreMarker()).toEqual({
      version: 1,
      entryId: 'share-1',
      serverId: 'srv-shared',
      targetKey: 'main:srv-shared:deck_beta_brain',
    });
    await waitFor(() => {
      expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-1');
    });
    const sharedPane = await screen.findByTestId('session-pane-deck_beta_brain');
    expect(sharedPane.getAttribute('data-active-dispatch-id')).toBe('dispatch-open-1');
    expect(sharedPane.getAttribute('data-supervision-mode')).toBe('supervised_audit');
    expect(sharedPane.getAttribute('data-share-target-kind')).toBe('main');
    expect(sharedPane.getAttribute('data-can-share')).toBe('false');
    expect(screen.getByTestId('app-shell-session-tabs').getAttribute('data-can-new-session')).toBe('false');
    expect(screen.getByTestId('app-shell-session-tabs').getAttribute('data-can-stop-project')).toBe('false');
    fireEvent.click(within(sharedPane).getByRole('button', { name: 'pane-settings' }));
    const settings = await screen.findByTestId('session-settings-dialog');
    expect(settings.getAttribute('data-supervision-mode')).toBe('supervised_audit');
    expect(settings.getAttribute('data-can-control-supervision')).toBe('true');
    fireEvent.click(within(settings).getByRole('button', { name: 'settings-close' }));
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(ownServerWsCount));
    await waitFor(() => expect(wsInstances.some((instance) => instance.options?.shareTarget === sharedEntry.target)).toBe(true));
    const sharedWs = wsInstances.findLast((instance) => instance.options?.shareTarget === sharedEntry.target)!;
    await waitFor(() => expect(sharedWs.messageHandlers.length).toBeGreaterThan(0));
    act(() => {
      sharedWs.emit({
        type: 'command.ack',
        commandId: 'dispatch-live-2',
        status: 'accepted',
        session: 'deck_beta_brain',
        activeDispatchId: 'dispatch-live-2',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active-dispatch-id')).toBe('dispatch-live-2');
    });
    expect(screen.queryByTestId('shared-return-guide')).toBeNull();
    expect(screen.getByTestId('server-icon-bar').getAttribute('data-return-hint-server-id')).toBe('srv-1');

    fireEvent.click(screen.getByText('server-select-srv-1'));
    await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(screen.queryByTestId('shared-return-guide')).toBeNull();
    expect(screen.getByTestId('server-icon-bar').getAttribute('data-return-hint-server-id')).toBe('');
  }, 20_000);

  it.each([false, true])('retains the previous shared server after dismiss and inventory refresh (mobile=%s)', async (mobile) => {
    const originalUserAgent = navigator.userAgent;
    if (mobile) Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const intervals = vi.spyOn(globalThis, 'setInterval');
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const entries = ['local', 'other'].map((id) => ({
        id: `share-${id}`, serverId: `srv-${id}`, serverName: id === 'local' ? '本机' : 'Other Server',
        role: 'participant', status: 'active', targetLabel: `Project ${id}`,
        target: { kind: 'main', serverId: `srv-${id}`, sessionName: `deck_${id}_brain` },
      }));
      discoverSharedEntriesMock.mockResolvedValue(entries);
      openSharedEntryMock.mockImplementation(async (target: typeof entries[number]['target']) => ({
        ...sharedMainOpenResult(`share-${target.serverId.slice(4)}`, 'dispatch-nav'),
        server: { id: target.serverId, name: entries.find((entry) => entry.serverId === target.serverId)!.serverName,
          status: 'online', lastHeartbeatAt: Date.now() },
        target,
        sessions: [{ sessionName: target.sessionName, title: target.sessionName, state: 'running', agentType: 'codex-sdk' }],
      }));
      const { App } = await importApp();
      const view = render(<App />);
      const openProject = async (label: string) => {
        if (mobile) {
          fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
          await waitFor(() => expect(screen.getByTitle('Server bar')).toBeTruthy());
          ensureMobileSidebarServerListExpanded(view.container);
        }
        fireEvent.click((await screen.findByText(label)).closest('button')!);
      };
      await screen.findByTestId('session-pane-deck_alpha_brain');
      await openProject('Project local');
      await screen.findByTestId('session-pane-deck_local_brain');
      await openProject('Project other');
      await screen.findByTestId('session-pane-deck_other_brain');
      expect(screen.queryByTestId('shared-return-guide')).toBeNull();
      if (mobile) {
        expect(view.container.querySelector('.mobile-server-btn.mobile-server-btn-return-hint')).toBeTruthy();
        expect(screen.getByTestId('shared-return-quick-btn')).toBeTruthy();
      }
      const refresh = intervals.mock.calls.find(([, ms]) => ms === (mobile ? 120_000 : 30_000))![0] as () => void;
      await act(async () => { refresh(); await Promise.resolve(); });
      if (mobile) {
        fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        const menu = view.container.querySelector('.mobile-server-menu')!;
        expect(within(menu as HTMLElement).getByText('本机', { selector: '.mobile-server-menu-name' })).toBeTruthy();
        expect(within(menu as HTMLElement).getByText('Alpha Server', { selector: '.mobile-server-menu-name' })).toBeTruthy();
      } else {
        expect(screen.getByText('server-select-srv-local')).toBeTruthy();
        expect(screen.getByText('server-select-srv-1')).toBeTruthy();
      }
      // The preserved entry remains navigation only: revisiting must ask for share coverage again.
      const count = openSharedEntryMock.mock.calls.length;
      await navigateExternally('/#/srv-local/deck_local_brain?shared=share-local');
      await waitFor(() => expect(openSharedEntryMock.mock.calls.length).toBe(count + 1));
      expect(await screen.findByTestId('session-pane-deck_local_brain')).toBeTruthy();
      discoverSharedEntriesMock.mockResolvedValue(entries.filter((entry) => entry.id !== 'share-local'));
      if (mobile) {
        fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        ensureMobileSidebarServerListExpanded(view.container);
      }
      fireEvent.click(screen.getAllByRole('button', { name: 'share.sharedWithMe.refresh' })[0]!);
      await waitFor(() => expect(screen.queryByText('Project local')).toBeNull());
      if (mobile) {
        fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        expect(view.container.querySelector('.mobile-server-menu')!.textContent).not.toContain('本机');
      } else {
        expect(screen.queryByText('server-select-srv-local')).toBeNull();
      }
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('gives a shared-server participant owner operations while keeping every re-share entry absent', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-server-operator',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Whole Shared Server',
      target: { kind: 'server', serverId: 'srv-shared' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: [sharedEntry.id],
        primaryShareId: sharedEntry.id,
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Shared Beta',
        state: 'running',
        agentType: 'codex-sdk',
        supervisionMode: 'supervised_audit',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);
    fireEvent.click((await screen.findByText('Whole Shared Server')).closest('button')!);

    const pane = await screen.findByTestId('session-pane-deck_beta_brain');
    expect(pane.getAttribute('data-share-target-kind')).toBe('server');
    expect(pane.getAttribute('data-can-share')).toBe('false');
    expect(screen.getByTestId('app-shell-session-tabs').getAttribute('data-can-new-session')).toBe('true');
    expect(screen.getByTestId('app-shell-session-tabs').getAttribute('data-can-stop-project')).toBe('true');

    // The ordinary server-management menu is available for the delegated
    // operator. Share/invite is intentionally absent from both this menu and
    // the session surface above.
    fireEvent.click(screen.getByText('server-menu'));
    expect(await screen.findByText('server-context-menu')).toBeTruthy();
    expect(screen.queryByText('share-session-dialog')).toBeNull();
  }, 20_000);

  it('keeps an explicit server choice authoritative after a shared route has settled', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-settled-switch',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult(
      'share-settled-switch',
      'dispatch-settled-switch',
    ));

    const { App } = await importApp();
    render(<App />);

    fireEvent.click((await screen.findByText('Shared Beta')).closest('button')!);
    await screen.findByTestId('session-pane-deck_beta_brain');
    await waitFor(() => {
      expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-settled-switch');
    });

    expect(screen.queryByTestId('shared-return-guide')).toBeNull();
    expect(screen.getByTestId('server-icon-bar').getAttribute('data-return-hint-server-id')).toBe('srv-1');
    fireEvent.click(screen.getByText('server-select-srv-1'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(window.location.hash).toBe('#/srv-1/deck_alpha_brain');
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    const { readTabRouteState } = await import('../src/hooks/useHashState.js');
    expect(readSharedTabRestoreMarker()).toBeNull();
    expect(readTabRouteState()).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
      sharedEntryId: null,
    });
  }, 20_000);

  it('shows pulsing mobile header return hint and inline quick-return button instead of floating popover, and clears them on return', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const sharedEntry = {
        id: 'share-mobile-quick-return',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant',
        status: 'active',
        targetLabel: 'Shared Beta',
        target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      } as const;
      discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
      openSharedEntryMock.mockResolvedValue(sharedMainOpenResult(
        'share-mobile-quick-return',
        'dispatch-mobile-quick-return',
      ));

      const { App } = await importApp();
      const view = render(<App />);

      await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(view.container.querySelector('.mobile-server-btn')).toBeTruthy();
      expect(view.container.querySelector('.mobile-server-btn.mobile-server-btn-return-hint')).toBeNull();
      expect(screen.queryByTestId('shared-return-quick-btn')).toBeNull();

      // Open mobile sidebar and enter shared workspace
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      await waitFor(() => expect(screen.getByTitle('Server bar')).toBeTruthy());
      ensureMobileSidebarServerListExpanded(view.container);
      fireEvent.click((await screen.findByText('Shared Beta')).closest('button')!);
      await screen.findByTestId('session-pane-deck_beta_brain');

      // Floating popover must never render; header button pulses and inline quick-return button renders in .mobile-server-bar
      expect(screen.queryByTestId('shared-return-guide')).toBeNull();
      const mobileBar = view.container.querySelector('.mobile-server-bar')!;
      expect(mobileBar.classList.contains('has-shared-return')).toBe(true);
      expect(mobileBar.querySelector('.mobile-server-btn.mobile-server-btn-return-hint')).toBeTruthy();
      const quickBtn = within(mobileBar as HTMLElement).getByTestId('shared-return-quick-btn');
      expect(quickBtn.classList.contains('mobile-shared-return-btn')).toBe(true);
      expect(quickBtn.getAttribute('aria-label')).toContain('share.sharedWithMe.guideReturn');
      expect(quickBtn.getAttribute('title')).toContain('share.sharedWithMe.guideReturn');

      // Origin server inside mobile server menu also retains .server-return-hint
      fireEvent.click(mobileBar.querySelector('.mobile-server-btn')!);
      const menu = view.container.querySelector('.mobile-server-menu')!;
      expect(menu.querySelector('.mobile-server-menu-server.server-return-hint')).toBeTruthy();

      // Tapping inline quick-return button switches back to origin server and clears all return hints
      fireEvent.click(quickBtn);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(window.location.hash).toBe('#/srv-1/deck_alpha_brain');
      expect(view.container.querySelector('.mobile-server-bar')!.classList.contains('has-shared-return')).toBe(false);
      expect(view.container.querySelector('.mobile-server-btn.mobile-server-btn-return-hint')).toBeNull();
      expect(screen.queryByTestId('shared-return-quick-btn')).toBeNull();
      expect(screen.queryByTestId('shared-return-guide')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('does not let a pending shared open undo Back to dashboard', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-pending-back',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    let resolveOpen!: (value: ReturnType<typeof sharedMainOpenResult>) => void;
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveOpen = resolve;
    }));

    const { App } = await importApp();
    render(<App />);

    const entryLabel = await screen.findByText('Shared Beta');
    fireEvent.click(entryLabel.closest('button')!);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'server-home' }));
    expect(await screen.findByText('dashboard-page')).toBeTruthy();

    await act(async () => {
      resolveOpen(sharedMainOpenResult('share-pending-back', 'dispatch-must-not-return'));
      await Promise.resolve();
    });

    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    expect(screen.getByText('dashboard-page')).toBeTruthy();
    expect(window.location.hash).toBe('');
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    const { readTabRouteState } = await import('../src/hooks/useHashState.js');
    expect(readSharedTabRestoreMarker()).toBeNull();
    expect(readTabRouteState()).toEqual({ serverId: null, sessionName: null, sharedEntryId: null });
    expect(wsInstances.some((instance) => instance.options?.shareTarget)).toBe(false);
  }, 20_000);

  /**
   * RED — the existing guards cover "Back to dashboard" and "Logout", but not
   * the case the user actually reports: while a shared open is still in flight,
   * explicitly navigating to ANOTHER AUTHORIZED SERVER must win.
   *
   * Both the URL and the canonical selection have to land on the newer
   * destination. Asserting only one of them would let a stale write move the
   * other half and still pass.
   */
  it('does not let a pending shared open undo selecting another authorized server', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-pending-switch',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    let resolveOpen!: (value: ReturnType<typeof sharedMainOpenResult>) => void;
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveOpen = resolve;
    }));

    const { App } = await importApp();
    render(<App />);

    const entryLabel = await screen.findByText('Shared Beta');
    fireEvent.click(entryLabel.closest('button')!);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));

    // The user changes their mind and picks one of their own servers while the
    // shared open is still pending.
    fireEvent.click(screen.getByRole('button', { name: 'server-select' }));
    await waitFor(() => expect(window.location.hash).toContain('srv-1'));

    // The stale shared open now settles.
    await act(async () => {
      resolveOpen(sharedMainOpenResult('share-pending-switch', 'dispatch-must-not-return'));
      await Promise.resolve();
    });

    // URL must stay on the user's newer destination...
    expect(window.location.hash).toContain('srv-1');
    expect(window.location.hash).not.toContain('srv-shared');
    // ...and so must the canonical selection: no shared pane, no share-scoped
    // socket resurrected by the late response.
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    expect(readSharedTabRestoreMarker()).toBeNull();
    const { readTabRouteState } = await import('../src/hooks/useHashState.js');
    expect(readTabRouteState().serverId).not.toBe('srv-shared');
  }, 20_000);

  it('does not let a pending shared open undo Logout while the logout request is pending', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-pending-logout',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    let resolveOpen!: (value: ReturnType<typeof sharedMainOpenResult>) => void;
    let resolveLogout!: () => void;
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveOpen = resolve;
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/auth/logout') {
        return new Promise<void>((resolve) => { resolveLogout = resolve; });
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    const entryLabel = await screen.findByText('Shared Beta');
    fireEvent.click(entryLabel.closest('button')!);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/logout', { method: 'POST' }));

    await act(async () => {
      resolveOpen(sharedMainOpenResult('share-pending-logout', 'dispatch-must-not-return'));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    expect(wsInstances.some((instance) => instance.options?.shareTarget)).toBe(false);

    await act(async () => {
      resolveLogout();
      await Promise.resolve();
    });
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(window.location.hash).toBe('');
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    const { readTabRouteState } = await import('../src/hooks/useHashState.js');
    expect(readSharedTabRestoreMarker()).toBeNull();
    expect(readTabRouteState()).toEqual({ serverId: null, sessionName: null, sharedEntryId: null });
  }, 20_000);

  /**
   * RED — an external URL change must not be silently reverted.
   *
   * `writeHashState` publishes routes with `history.replaceState`, and nothing
   * in web/src subscribes to `popstate` or `hashchange` (verified: zero matches
   * across the source tree). So when the URL changes underneath the app — the
   * user edits the address bar, follows a direct link into the same tab, or the
   * browser restores a session — the app never learns about it, while the
   * unconditional hash-sync effect at app.tsx:1606 keeps republishing the
   * in-memory selection.
   *
   * Net effect for a user sitting in a shared session: navigating to another
   * authorized server by URL is undone, and the tab snaps back to the shared
   * session. That is exactly the reported regression, and it needs no reload
   * and no restore race to happen.
   */
  it('does not revert an explicit direct-URL navigation to another authorized server', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-direct-url',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-direct-url', 'dispatch-direct-url'));

    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    // The user navigates this tab to one of their OWN servers by URL.
    await act(async () => {
      history.replaceState(null, '', '/#/srv-1/deck_alpha_brain');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    // The URL itself survives — the hash-sync effect only republishes when the
    // in-memory selection changes, so it does not stomp an external edit.
    expect(window.location.hash).toContain('srv-1');

    // But the app must actually FOLLOW that navigation. Nothing in web/src
    // subscribes to popstate/hashchange, so the shared pane stays mounted and
    // the tab keeps talking to the shared server while the address bar claims
    // otherwise. A URL that no longer describes the session on screen is the
    // user-visible half of "it forced me back to the shared session".
    expect(
      screen.queryByTestId('session-pane-deck_beta_brain'),
      'the shared pane is still mounted after the user navigated away by URL',
    ).toBeNull();
    expect(
      screen.queryByTestId('session-pane-deck_alpha_brain'),
      'the app did not follow the explicit URL navigation to the owned server',
    ).not.toBeNull();
  }, 20_000);

  const navigateExternally = async (hash: string) => {
    await act(async () => {
      history.replaceState(null, '', hash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
  };

  it('lets an explicit session click retire an older shared-route promise', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const serverEntry = {
      id: 'share-whole-server',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Whole Shared Server',
      target: { kind: 'server', serverId: 'srv-shared' },
    } as const;
    const lateEntry = {
      id: 'share-late-session-route',
      serverId: 'srv-late',
      serverName: 'Late Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Late Session',
      target: { kind: 'main', serverId: 'srv-late', sessionName: 'deck_late_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([serverEntry, lateEntry]);
    let resolveLate!: (value: unknown) => void;
    openSharedEntryMock.mockImplementation((target: { kind: string; serverId: string }) => {
      if (target.serverId === 'srv-late') {
        return new Promise((resolve) => { resolveLate = resolve; });
      }
      return Promise.resolve({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: serverEntry.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [serverEntry.id],
          primaryShareId: serverEntry.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Shared Beta', state: 'running', agentType: 'codex-sdk' },
          { sessionName: 'deck_gamma_brain', title: 'Shared Gamma', state: 'running', agentType: 'codex-sdk' },
        ],
        subSessions: [],
      });
    });

    const { App } = await importApp();
    render(<App />);
    fireEvent.click((await screen.findByText('Whole Shared Server')).closest('button')!);
    await waitFor(() => expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-whole-server',
    ));
    fireEvent.click(screen.getByText('subbar-cron'));
    const cronAccess = await screen.findByTestId('cron-manager-access');
    expect(cronAccess.getAttribute('data-read-only')).toBe('false');
    expect(cronAccess.getAttribute('data-shared-scope')).toBe('true');
    fireEvent.click(screen.getByText('cron-back'));

    await navigateExternally('/#/srv-late/deck_late_brain?shared=share-late-session-route');
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(lateEntry.target));

    fireEvent.click(screen.getByText('tabs-select-deck_gamma_brain'));
    await waitFor(() => expect(window.location.hash).toBe(
      '#/srv-shared/deck_gamma_brain?shared=share-whole-server',
    ));

    await act(async () => {
      resolveLate({
        server: { id: 'srv-late', name: 'Late Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: lateEntry.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [lateEntry.id],
          primaryShareId: lateEntry.id,
          authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_late_brain', title: 'Late Session', state: 'running', agentType: 'codex-sdk' }],
        subSessions: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(window.location.hash).toBe('#/srv-shared/deck_gamma_brain?shared=share-whole-server');
    expect(screen.queryByTestId('session-pane-deck_late_brain')).toBeNull();
  }, 20_000);

  it('retires a main-share route when the desktop SessionTree selects another session on that server', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-main-desktop',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue({
      ...sharedMainOpenResult(sharedEntry.id, 'dispatch-main-desktop'),
      sessions: [
        { sessionName: 'deck_beta_brain', title: 'Shared Beta', state: 'running', agentType: 'codex-sdk' },
        { sessionName: 'deck_gamma_brain', title: 'Shared Gamma', state: 'running', agentType: 'codex-sdk' },
      ],
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);
    fireEvent.click((await screen.findByText('Shared Beta')).closest('button')!);
    await waitFor(() => expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-main-desktop',
    ));

    fireEvent.click(screen.getByText('tree-select-session-deck_gamma_brain'));

    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_gamma_brain'));
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    const { readTabRouteState } = await import('../src/hooks/useHashState.js');
    expect(readSharedTabRestoreMarker()).toBeNull();
    expect(readTabRouteState()).toEqual({
      serverId: 'srv-shared',
      sessionName: 'deck_gamma_brain',
      sharedEntryId: null,
    });
    await waitFor(() => expect(wsInstances.at(-1)?.options?.shareTarget ?? null).toBeNull());
  }, 20_000);

  it('makes the mobile SessionTree click outrank a stale shared open and closes its sidebar', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const serverEntry = {
        id: 'share-mobile-server',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant',
        status: 'active',
        targetLabel: 'Whole Mobile Server',
        target: { kind: 'server', serverId: 'srv-shared' },
      } as const;
      const lateEntry = {
        id: 'share-mobile-late',
        serverId: 'srv-late',
        serverName: 'Late Server',
        role: 'participant',
        status: 'active',
        targetLabel: 'Late Mobile Session',
        target: { kind: 'main', serverId: 'srv-late', sessionName: 'deck_late_brain' },
      } as const;
      discoverSharedEntriesMock.mockResolvedValue([serverEntry, lateEntry]);
      let resolveLate!: (value: unknown) => void;
      openSharedEntryMock.mockImplementation((target: { serverId: string }) => {
        if (target.serverId === 'srv-late') {
          return new Promise((resolve) => { resolveLate = resolve; });
        }
        return Promise.resolve({
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: serverEntry.target,
          coverage: {
            effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [serverEntry.id], primaryShareId: serverEntry.id, authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Shared Beta', state: 'running', agentType: 'codex-sdk' },
            { sessionName: 'deck_gamma_brain', title: 'Shared Gamma', state: 'running', agentType: 'codex-sdk' },
          ],
          subSessions: [],
        });
      });

      const { App } = await importApp();
      const view = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-toggle')).toBeTruthy());
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
      ensureMobileSidebarServerListExpanded(view.container);
      fireEvent.click((await screen.findByText('Whole Mobile Server')).closest('button')!);
      await waitFor(() => expect(window.location.hash).toBe(
        '#/srv-shared/deck_beta_brain?shared=share-mobile-server',
      ));

      await navigateExternally('/#/srv-late/deck_late_brain?shared=share-mobile-late');
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(lateEntry.target));
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
      fireEvent.click(screen.getByText('tree-select-session-deck_gamma_brain'));
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull());
      await waitFor(() => expect(window.location.hash).toBe(
        '#/srv-shared/deck_gamma_brain?shared=share-mobile-server',
      ));

      await act(async () => {
        resolveLate({
          server: { id: 'srv-late', name: 'Late Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: lateEntry.target,
          coverage: {
            effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [lateEntry.id], primaryShareId: lateEntry.id, authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_late_brain', title: 'Late Session', state: 'running', agentType: 'codex-sdk' }],
          subSessions: [],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(window.location.hash).toBe('#/srv-shared/deck_gamma_brain?shared=share-mobile-server');
      expect(screen.queryByTestId('session-pane-deck_late_brain')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('treats duplicate hashchange/popstate for one navigation as a single idempotent move', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-idem',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-idem', 'dispatch-idem'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');
    const openCallsAfterRestore = openSharedEntryMock.mock.calls.length;

    await navigateExternally('/#/srv-1/deck_alpha_brain');
    // Fire the pair again for the SAME route: must be a no-op.
    await navigateExternally('/#/srv-1/deck_alpha_brain');

    expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    // No extra share-open was attempted by the repeated events.
    expect(openSharedEntryMock.mock.calls.length).toBe(openCallsAfterRestore);
  }, 20_000);

  it('fails closed on an unauthorized route and does not keep the privileged shared pane', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-unauth',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-unauth', 'dispatch-unauth'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    // A server this account has neither ownership of nor a share for.
    await navigateExternally('/#/srv-not-mine/deck_secret');

    expect(
      screen.queryByTestId('session-pane-deck_beta_brain'),
      'a privileged shared pane survived a route that does not authorize it',
    ).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_secret')).toBeNull();
  }, 20_000);

  /**
   * RED — opening a share must not turn its server into an owned one.
   *
   * `handleOpenSharedEntry` merges the shared server into `servers`
   * ([nextServer, ...prev]), so after one successful open that id is
   * indistinguishable from a server this account actually owns. Any ownership
   * check written as `servers.find(...)` therefore starts returning a hit for a
   * shared server, and a later visit to that route takes the owned branch and
   * never calls /api/shares/open — the coverage check is skipped entirely, so a
   * revoked or expired share still renders.
   *
   * The assertion that matters is the AUTHORITY CALL, not the pane: checking
   * only that a pane is absent is satisfied by merely having navigated
   * elsewhere, which is how the previous version of this test passed while the
   * bypass was live.
   */
  it('re-checks share authority when revisiting a previously opened shared server', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-revoked',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-revoked', 'dispatch-revoked'));

    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    // Leave for an owned server. srv-shared is now sitting in `servers`.
    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await screen.findByTestId('session-pane-deck_alpha_brain');

    // The share is revoked server-side.
    openSharedEntryMock.mockClear();
    openSharedEntryMock.mockRejectedValue(new Error('share_revoked'));

    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-revoked');

    expect(
      openSharedEntryMock.mock.calls.length,
      'revisiting a shared route must re-run the /api/shares/open coverage check exactly once',
    ).toBe(1);
    expect(
      screen.queryByTestId('session-pane-deck_beta_brain'),
      'a revoked share must not render',
    ).toBeNull();
  }, 20_000);

  it('re-checks authority for a viewer role revisit, and fails closed when it expires', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-viewer',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-viewer', 'dispatch-viewer'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await screen.findByTestId('session-pane-deck_alpha_brain');

    openSharedEntryMock.mockClear();
    openSharedEntryMock.mockRejectedValue(new Error('share_expired'));
    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-viewer');

    expect(openSharedEntryMock.mock.calls.length).toBe(1);
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
  }, 20_000);

  it('re-checks authority for a cross-user share id on a previously opened server', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-mine',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-mine', 'dispatch-mine'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await screen.findByTestId('session-pane-deck_alpha_brain');

    // Someone else's share id, aimed at a server this tab has already opened.
    openSharedEntryMock.mockClear();
    openSharedEntryMock.mockRejectedValue(new Error('not_covered'));
    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-someone-else');

    expect(
      openSharedEntryMock.mock.calls.length,
      'a foreign share id must still be adjudicated by the server, exactly once',
    ).toBe(1);
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
  }, 20_000);

  it('does not let a late authority result for an abandoned shared route render', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-race',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValueOnce(sharedMainOpenResult('share-race', 'dispatch-race'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await screen.findByTestId('session-pane-deck_alpha_brain');

    // Revisit the shared route but hold the authority response open...
    let resolveLate!: (v: ReturnType<typeof sharedMainOpenResult>) => void;
    openSharedEntryMock.mockClear();
    openSharedEntryMock.mockImplementationOnce(() => new Promise((r) => { resolveLate = r; }));
    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-race');
    expect(openSharedEntryMock.mock.calls.length).toBe(1);

    // ...and move away again before it settles.
    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await act(async () => {
      resolveLate?.(sharedMainOpenResult('share-race', 'dispatch-race-late'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.queryByTestId('session-pane-deck_beta_brain'),
      'a late authority result for an abandoned route must not render',
    ).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).not.toBeNull();
  }, 20_000);

  it('converges on the final route through a rapid A to B to A sequence', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-rapid',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-rapid', 'dispatch-rapid'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-rapid');
    await navigateExternally('/#/srv-1/deck_alpha_brain');

    expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    expect(window.location.hash).toContain('srv-1');
  }, 20_000);

  it('does not let a late share-open settle over a newer external navigation', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedEntry = {
      id: 'share-late',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    let resolveLate!: (value: ReturnType<typeof sharedMainOpenResult>) => void;
    openSharedEntryMock.mockResolvedValueOnce(sharedMainOpenResult('share-late', 'dispatch-late'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    // Navigate back to the shared route, but hold the share-open open.
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));
    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-late');
    // ...then move on to an owned server before it settles.
    await navigateExternally('/#/srv-1/deck_alpha_brain');
    await screen.findByTestId('session-pane-deck_alpha_brain');

    await act(async () => {
      resolveLate?.(sharedMainOpenResult('share-late', 'dispatch-late-2'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.queryByTestId('session-pane-deck_beta_brain'),
      'a stale share-open won over a newer explicit navigation',
    ).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).not.toBeNull();
  }, 20_000);

  it('restores a shared tab from the URL hash instead of falling back to an owned tab', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem(SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY, JSON.stringify({ version: 1, open: true, width: 584 }));
    const sharedEntry = {
      id: 'share-refresh-1',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };
    let resolveSharedEntries!: (entries: unknown[]) => void;
    discoverSharedEntriesMock.mockImplementation(() => new Promise((resolve) => {
      resolveSharedEntries = resolve;
    }));
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-refresh-1'],
        primaryShareId: 'share-refresh-1',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Shared Beta',
        state: 'running',
        agentType: 'codex-sdk',
        activeDispatchId: 'dispatch-refresh-1',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/server'));
    await waitFor(() => expect(discoverSharedEntriesMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain');
    expect(openSharedEntryMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveSharedEntries([sharedEntry]);
      await Promise.resolve();
    });
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));
    expect(openSharedEntryMock).toHaveBeenCalledWith(sharedEntry.target);
    const sharedPane = await screen.findByTestId('session-pane-deck_beta_brain');
    expect(sharedPane.getAttribute('data-active-dispatch-id')).toBe('dispatch-refresh-1');
    expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-refresh-1');
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(screen.queryByTestId('shared-return-guide')).toBeNull();
    expect(screen.queryByTestId('shared-return-quick-btn')).toBeNull();
    await waitFor(() => {
      expect(wsInstances.some((instance) => instance.options?.shareTarget === sharedEntry.target)).toBe(true);
    });
    expect(screen.getByRole('complementary', { name: 'supervision_task_console.title' }).getAttribute('data-read-only')).toBe('false');
    expect(apiFetchMock).not.toHaveBeenCalledWith('/api/server/srv-shared/sessions', expect.anything());
  }, 20_000);

  it('keeps the shared-main task console visible but read-only for a viewer', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem(SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY, JSON.stringify({ version: 1, open: true, width: 584 }));
    const sharedEntry = {
      id: 'share-task-console-viewer',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Shared Viewer Brain',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult(
      'share-task-console-viewer',
      'dispatch-task-console-viewer',
      'viewer',
    ));

    const { App } = await importApp();
    render(<App />);

    fireEvent.click((await screen.findByText('Shared Viewer Brain')).closest('button')!);
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'supervision_task_console.title' }).getAttribute('data-read-only')).toBe('true');
    });
    expect(screen.queryByRole('button', { name: 'supervision_task_console.toggle' })).toBeNull();
  }, 20_000);

  it('restores the exact shared tab after refresh even when its server is also in the server list', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-refresh-exact');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-shared');
    localStorage.setItem('rcc_server_name', 'Shared Server');
    localStorage.setItem('rcc_session', 'deck_beta_brain');
    const sharedEntry = {
      id: 'share-refresh-exact',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    const otherEntry = {
      id: 'share-refresh-server',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Whole Shared Server',
      target: { kind: 'server', serverId: 'srv-shared' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([otherEntry, sharedEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-refresh-exact'],
        primaryShareId: 'share-refresh-exact',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Shared Beta',
        state: 'running',
        agentType: 'codex-sdk',
        activeDispatchId: 'dispatch-refresh-exact',
      }],
      subSessions: [],
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            ...serverList().servers,
            {
              id: 'srv-shared',
              name: 'Shared Server',
              status: 'online',
              lastHeartbeatAt: Date.now(),
              createdAt: Date.now(),
              daemonVersion: '2026.8.24',
            },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server/srv-shared/sessions') return sessionList();
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));
    expect(openSharedEntryMock).toHaveBeenCalledWith(sharedEntry.target);
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalledWith('/api/server/srv-shared/sessions', expect.anything());
    await waitFor(() => {
      expect(wsInstances.some((instance) => instance.options?.shareTarget === sharedEntry.target)).toBe(true);
    });
  }, 20_000);

  it('restores an explicit shared URL even when the shared inventory is temporarily empty', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-url-only');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-url-only'],
        primaryShareId: 'share-url-only',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Shared Beta',
        state: 'running',
        agentType: 'codex-sdk',
        activeDispatchId: 'dispatch-url-only',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith({
      kind: 'main',
      serverId: 'srv-shared',
      sessionName: 'deck_beta_brain',
    }));
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-url-only');
    expect(screen.queryByText('dashboard-page')).toBeNull();
  }, 20_000);

  it('keeps the explicit shared URL instead of jumping home when restore temporarily fails', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-retry');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockRejectedValue(new Error('temporary shared restore failure'));

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('temporary shared restore failure')).toBeTruthy();
    expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-retry');
    expect(screen.queryByText('dashboard-page')).toBeNull();
  }, 20_000);

  it('does not wait for shared-entry discovery when the hash points to an owned server', async () => {
    history.replaceState(null, '', '/#/srv-1/deck_alpha_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    discoverSharedEntriesMock.mockImplementation(() => new Promise(() => {}));

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    await waitFor(() => expect(wsInstances.some((instance) => !instance.options?.shareTarget)).toBe(true));
    expect(window.location.hash).toBe('#/srv-1/deck_alpha_brain');
    expect(openSharedEntryMock).not.toHaveBeenCalled();
  }, 20_000);

  it('unblocks switching between shared entries: clicking entry B supersedes in-flight entry A and opens B', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entrySlow = {
      id: 'share-slow-a',
      serverId: 'srv-slow',
      serverName: 'Slow Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Slow Workspace',
      target: { kind: 'main', serverId: 'srv-slow', sessionName: 'deck_slow_brain' },
    } as const;

    const entryBeta = {
      id: 'share-settled-switch',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;

    discoverSharedEntriesMock.mockResolvedValue([entrySlow, entryBeta]);

    let resolveSlow!: (val: unknown) => void;
    openSharedEntryMock.mockImplementation((target: any) => {
      if (target.serverId === 'srv-slow') {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (target.serverId === 'srv-shared') {
        return Promise.resolve(sharedMainOpenResult('share-settled-switch', 'dispatch-settled-switch'));
      }
      return Promise.reject(new Error(`unknown target: ${JSON.stringify(target)}`));
    });

    const { App } = await importApp();
    render(<App />);

    const slowBtn = (await screen.findByText('Slow Workspace')).closest('button')!;

    // 1. Click Slow Workspace: initiates open, in flight
    fireEvent.click(slowBtn);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(entrySlow.target));
    const slowCall = openSharedEntryOptionsMock.mock.calls.find(([t]) => t === entrySlow.target);
    const slowSignal = (slowCall?.[1] as { signal?: AbortSignal })?.signal;
    expect(slowSignal?.aborted).toBe(false);

    // 2. User clicks Shared Beta while Slow Workspace is still in flight:
    // Slow in-flight request is aborted, generation is bumped, and Shared Beta opens!
    const betaBtn = (await screen.findByText('Shared Beta')).closest('button')!;
    fireEvent.click(betaBtn);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(entryBeta.target));
    expect(slowSignal?.aborted).toBe(true);

    // Verify Shared Beta session pane is displayed and URL updated
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    await waitFor(() => {
      expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-settled-switch');
    });

    // 3. Resolve Slow Workspace late: must NOT override Shared Beta
    await act(async () => {
      resolveSlow({
        server: { id: 'srv-slow', name: 'Slow Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: entrySlow.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-slow-a'],
          primaryShareId: 'share-slow-a',
          authorizedAt: Date.now(),
        },
        sessions: [{
          sessionName: 'deck_slow_brain',
          title: 'Slow Session',
          state: 'running',
          agentType: 'codex-sdk',
          activeDispatchId: 'dispatch-slow',
        }],
        subSessions: [],
      });
      await Promise.resolve();
    });

    expect(screen.queryByTestId('session-pane-deck_slow_brain')).toBeNull();
    expect(screen.getByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-settled-switch');
  }, 20_000);

  it('debounces duplicate clicks on the exact same in-flight shared entry', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entryBeta = {
      id: 'share-debounced',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entryBeta]);

    let resolveBeta!: (val: unknown) => void;
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveBeta = resolve;
    }));

    const { App } = await importApp();
    render(<App />);

    const betaBtn = (await screen.findByText('Shared Beta')).closest('button')!;
    fireEvent.click(betaBtn);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));

    // Second click on the exact same entry while in-flight is debounced
    fireEvent.click(betaBtn);
    expect(openSharedEntryMock).toHaveBeenCalledTimes(1);

    // Settle
    await act(async () => {
      resolveBeta(sharedMainOpenResult('share-debounced', 'dispatch-debounced'));
      await Promise.resolve();
    });
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
  }, 20_000);

  it('recovers from shared entry open timeout, displays localized error, and unblocks subsequent opens', async () => {
    const { SharedOpenTimeoutError } = await import('../src/api.js');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entrySlow = {
      id: 'share-timeout-slow',
      serverId: 'srv-slow',
      serverName: 'Slow Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Slow Workspace',
      target: { kind: 'main', serverId: 'srv-slow', sessionName: 'deck_slow_brain' },
    } as const;
    const entryBeta = {
      id: 'share-settled-beta',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entrySlow, entryBeta]);

    openSharedEntryMock.mockImplementation((target: any) => {
      if (target.serverId === 'srv-slow') {
        return Promise.reject(new SharedOpenTimeoutError('Shared entry open timed out'));
      }
      if (target.serverId === 'srv-shared') {
        return Promise.resolve(sharedMainOpenResult('share-settled-beta', 'dispatch-settled-beta'));
      }
      return Promise.reject(new Error(`unexpected target: ${JSON.stringify(target)}`));
    });

    const { App } = await importApp();
    render(<App />);

    const slowBtn = (await screen.findByText('Slow Workspace')).closest('button')!;
    const betaBtn = (await screen.findByText('Shared Beta')).closest('button')!;

    fireEvent.click(slowBtn);

    // Timeout error is formatted with localized key share.sharedWithMe.openTimeout
    expect(await screen.findByText('share.sharedWithMe.openTimeout')).toBeTruthy();

    // User is NOT stuck! Clicking Shared Beta now succeeds immediately
    fireEvent.click(betaBtn);
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
  }, 20_000);

  it('aborts in-flight shared open request when navigating to owned server, dashboard, or logout', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entrySlow = {
      id: 'share-abort-test',
      serverId: 'srv-slow',
      serverName: 'Slow Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Slow Workspace',
      target: { kind: 'main', serverId: 'srv-slow', sessionName: 'deck_slow_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entrySlow]);

    openSharedEntryMock.mockImplementation(() => new Promise(() => {}));

    const { App } = await importApp();
    render(<App />);

    const slowBtn = (await screen.findByText('Slow Workspace')).closest('button')!;
    fireEvent.click(slowBtn);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(entrySlow.target));

    const call1 = openSharedEntryOptionsMock.mock.calls.find(([t]) => t === entrySlow.target);
    const signal1 = (call1?.[1] as { signal?: AbortSignal })?.signal;
    expect(signal1?.aborted).toBe(false);

    // User clicks owned server
    fireEvent.click(screen.getByRole('button', { name: 'server-select' }));
    await waitFor(() => expect(signal1?.aborted).toBe(true));
  }, 20_000);

  it('a late external-route result cannot undo a newer shared menu choice', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const a = { id: 'share-audit-a', serverId: 'srv-slow', serverName: 'Slow Server', role: 'participant', status: 'active', targetLabel: 'Audit Slow A', target: { kind: 'main', serverId: 'srv-slow', sessionName: 'deck_slow_brain' } } as const;
    const b = { id: 'share-audit-b', serverId: 'srv-shared', serverName: 'Shared Server', role: 'participant', status: 'active', targetLabel: 'Audit Fast B', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' } } as const;
    discoverSharedEntriesMock.mockResolvedValue([a, b]);
    let finishA!: (x: unknown) => void;
    openSharedEntryMock.mockImplementation((t: any) => t.serverId === 'srv-slow' ? new Promise(r => { finishA = r; }) : Promise.resolve(sharedMainOpenResult(b.id, 'dispatch-b')));
    const { App } = await importApp();
    render(<App />);
    await screen.findByText('Audit Fast B');
    await navigateExternally('/#/srv-slow/deck_slow_brain?shared=share-audit-a');
    expect(openSharedEntryMock).toHaveBeenCalledWith(a.target);
    fireEvent.click(screen.getByText('Audit Fast B').closest('button')!);
    await screen.findByTestId('session-pane-deck_beta_brain');
    await act(async () => {
      finishA({
        server: { id: 'srv-slow', name: 'Slow Server' },
        target: a.target,
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: [a.id], primaryShareId: a.id, authorizedAt: Date.now() },
        sessions: [{ sessionName: 'deck_slow_brain', state: 'running', agentType: 'codex-sdk' }],
        subSessions: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(window.location.hash, 'new explicit B selection must survive old A completion').toBe('#/srv-shared/deck_beta_brain?shared=share-audit-b');
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).not.toBeNull();
  }, 20_000);

  it('same share id with a different preferred session is a new route intent', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const a = { id: 'share-audit-whole', serverId: 'srv-shared', serverName: 'Shared Server', role: 'participant', status: 'active', targetLabel: 'Audit Whole Server', target: { kind: 'server', serverId: 'srv-shared' } } as const;
    discoverSharedEntriesMock.mockResolvedValue([a]);
    openSharedEntryMock.mockImplementation(() => new Promise(() => {}));
    const { App } = await importApp();
    render(<App />);
    await screen.findByText('Audit Whole Server');
    await navigateExternally('/#/srv-shared/deck_beta_brain?shared=share-audit-whole');
    expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
    const firstSignal = (openSharedEntryOptionsMock.mock.calls[0][1] as any).signal;
    await navigateExternally('/#/srv-shared/deck_gamma_brain?shared=share-audit-whole');
    expect(firstSignal.aborted).toBe(true);
    expect(openSharedEntryMock, 'different preferred session must start its own authorized open').toHaveBeenCalledTimes(2);
  }, 20_000);

  it('audit-tag-only-visited must never dispatch an ordinary server selection', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const entry = {
      id: 'audit-main-only',
      serverId: 'srv-shared',
      serverName: 'Scoped shared server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Audit restricted tab',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entry]);
    openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('audit-main-only', 'audit-dispatch'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_alpha_brain');
    fireEvent.click((await screen.findByText('Audit restricted tab')).closest('button')!);
    await screen.findByTestId('session-pane-deck_beta_brain');
    await waitFor(() => expect(window.location.hash).toContain('shared=audit-main-only'));
    const count = openSharedEntryMock.mock.calls.length;
    const row = screen.queryByText('server-select-srv-shared');
    if (row) {
      fireEvent.click(row);
      expect(window.location.hash, 're-clicking a non-owned row must not clear its share proof and dispatch the ordinary reload path').toContain('shared=audit-main-only');
      await waitFor(() => expect(openSharedEntryMock, 'non-owned navigation must preserve scoped share proof').toHaveBeenCalledTimes(count + 1));
      expect(openSharedEntryMock.mock.calls.at(-1)?.[0]).toEqual(entry.target);
    } else {
      expect(screen.getByText('Audit restricted tab')).toBeTruthy();
    }
  }, 20_000);

  it('owned server having a whole-server grant preserves owner identity and uses ordinary selection', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-2');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    // srv-1 is owned (in default mock servers). Also grant whole-server share for srv-1:
    const grant = {
      id: 'share-owned-conflict',
      serverId: 'srv-1',
      serverName: 'Server 1 Shared',
      role: 'participant',
      status: 'active',
      targetLabel: 'Server 1 Shared Copy',
      target: { kind: 'server', serverId: 'srv-1' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([grant]);
    const { App } = await importApp();
    render(<App />);
    // Clicking srv-1 must use ordinary server selection (not openSharedEntry)
    const srv1Btn = await screen.findByText('server-select-srv-1');
    fireEvent.click(srv1Btn);
    expect(openSharedEntryMock).not.toHaveBeenCalled();
  }, 20_000);

  it('multiple whole-server grants on same server stably pick participant over viewer', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const viewerGrant = {
      id: 'share-viewer-first',
      serverId: 'srv-multi-grant',
      serverName: 'Multi Server',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Multi Server Viewer',
      target: { kind: 'server', serverId: 'srv-multi-grant' },
    } as const;
    const participantGrant = {
      id: 'share-participant-better',
      serverId: 'srv-multi-grant',
      serverName: 'Multi Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Multi Server Participant',
      target: { kind: 'server', serverId: 'srv-multi-grant' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([viewerGrant, participantGrant]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-multi-grant', name: 'Multi Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: participantGrant.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: [participantGrant.id],
        primaryShareId: participantGrant.id,
        authorizedAt: Date.now(),
      },
      sessions: [{ sessionName: 'deck_multi_brain', state: 'running', agentType: 'codex-sdk' }],
      subSessions: [],
    });
    const { App } = await importApp();
    render(<App />);
    const sharedBtn = (await screen.findByText('Multi Server Participant')).closest('button')!;
    fireEvent.click(sharedBtn);
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(participantGrant.target));
  }, 20_000);

  it('whole-to-restricted downgrade or failed discovery does not invent fake whole-server entries', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    // Discovery fails or only returns restricted grant
    discoverSharedEntriesMock.mockRejectedValue(new Error('discovery failure'));
    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_alpha_brain');
    // Only owned servers exist; no unowned server exists
    expect(screen.queryByText('server-select-srv-shared')).toBeNull();
  }, 20_000);

  it('audit-owned-context-menu: mobile server dropdown opens full menu for owned server and pin and fold for shared-in server (plus pin/unpin reorder & indicators)', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const sharedGrant = {
        id: 'share-ctx-test',
        serverId: 'srv-shared-ctx',
        serverName: 'Shared Server Ctx',
        role: 'participant',
        status: 'active',
        targetLabel: 'Shared Server Ctx',
        target: { kind: 'server', serverId: 'srv-shared-ctx' },
      } as const;
      discoverSharedEntriesMock.mockResolvedValue([sharedGrant]);
      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');

      // 1. Open mobile server dropdown
      const mobileBtn = await waitFor(() => {
        const btn = view.container.querySelector('.mobile-server-btn');
        if (!btn) throw new Error('no mobile-server-btn');
        return btn;
      });
      fireEvent.click(mobileBtn);

      // 2. Owned server contextmenu opens full management menu
      const menu = view.container.querySelector('.mobile-server-menu')!;
      const alphaBtn = within(menu as HTMLElement).getByText('Alpha Server').closest('button')!;
      fireEvent.contextMenu(alphaBtn);
      expect(await screen.findByText('server-context-menu')).toBeTruthy();
      expect(screen.getByText('server-menu-pin')).toBeTruthy();
      expect(screen.getByText('server-menu-fold')).toBeTruthy();
      expect(screen.getByText('server-menu-rename')).toBeTruthy();
      expect(screen.getByText('server-menu-share')).toBeTruthy();
      expect(screen.getByText('server-menu-upgrade')).toBeTruthy();
      expect(screen.getByText('server-menu-delete')).toBeTruthy();
      fireEvent.click(screen.getByText('server-menu-close'));
      expect(screen.queryByText('server-context-menu')).toBeNull();

      // 3. Shared-in server contextmenu opens Pin and Fold without owner actions
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const menuAgain = view.container.querySelector('.mobile-server-menu')!;
      const sharedItemBtn = within(menuAgain as HTMLElement).getByText('Shared Server Ctx').closest('button')!;
      fireEvent.contextMenu(sharedItemBtn);
      expect(await screen.findByText('server-context-menu')).toBeTruthy();
      const pinBtn = screen.getByText('server-menu-pin');
      expect(pinBtn.getAttribute('data-pinned')).toBe('false');
      expect(screen.getByText('server-menu-fold')).toBeTruthy();
      expect(screen.queryByText('server-menu-push-mute')).toBeNull();
      expect(screen.queryByText('server-menu-rename')).toBeNull();
      expect(screen.queryByText('server-menu-share')).toBeNull();
      expect(screen.queryByText('server-menu-upgrade')).toBeNull();
      expect(screen.queryByText('server-menu-upgrade-all')).toBeNull();
      expect(screen.queryByText('server-menu-delete')).toBeNull();

      // 4. Click Pin -> shared-in server moves to the top and shows pinned state in mobile dropdown and mobile drawer
      fireEvent.click(pinBtn);
      fireEvent.click(screen.getByText('server-menu-close'));

      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      await waitFor(() => {
        const pinnedMenuItems = Array.from(view.container.querySelectorAll('.mobile-server-menu .mobile-server-menu-server'));
        expect(pinnedMenuItems[0]?.textContent).toContain('Shared Server Ctx');
        expect(pinnedMenuItems[0]?.classList.contains('pinned')).toBe(true);
      });
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);

      // Check mobile sidebar drawer shows server-item-pin and context menu on shared-in item
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      ensureMobileSidebarServerListExpanded(view.container);
      const sharedDrawerBtn = await waitFor(() => {
        const btns = Array.from(view.container.querySelectorAll('.mobile-sidebar-body .server-item'));
        const shared = btns.find((el) => el.textContent?.includes('Shared Server Ctx'));
        if (!shared) throw new Error('no shared drawer button');
        expect(btns[0]).toBe(shared);
        expect(shared.querySelector('.server-item-pin')?.textContent).toBe('📌');
        return shared;
      });
      fireEvent.contextMenu(sharedDrawerBtn);
      expect(await screen.findByText('server-context-menu')).toBeTruthy();
      const unpinBtn = screen.getByText('server-menu-pin');
      expect(unpinBtn.getAttribute('data-pinned')).toBe('true');
      expect(screen.queryByText('server-menu-rename')).toBeNull();
      expect(screen.queryByText('server-menu-share')).toBeNull();

      // Fold the pinned share from the drawer; reopen the switcher and unfold it.
      fireEvent.click(screen.getByText('server-menu-fold'));
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      const drawer = view.container.querySelector('.mobile-sidebar-body')!;
      expect(drawer.querySelector('.server-folded-toggle')?.getAttribute('aria-expanded')).toBe('false');
      expect(within(drawer as HTMLElement).queryByText('Shared Server Ctx')).toBeNull();

      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const foldedMenu = view.container.querySelector('.mobile-server-menu')!;
      expect(foldedMenu.querySelector('[data-server-id="srv-shared-ctx"]')).toBeNull();
      fireEvent.click(foldedMenu.querySelector('.server-folded-toggle')!);
      const foldedItem = foldedMenu.querySelector('.mobile-server-menu-folded [data-server-id="srv-shared-ctx"]')!;
      expect(foldedItem).toBeTruthy();
      expect(foldedItem.classList.contains('pinned')).toBe(false);
      fireEvent.contextMenu(foldedItem);
      fireEvent.click(await screen.findByText('server-menu-unfold'));
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      expect(view.container.querySelector('.mobile-server-menu .server-folded-toggle')).toBeNull();
      expect(view.container.querySelectorAll('.mobile-server-menu .mobile-server-menu-server')).toHaveLength(2);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('desktop ServerIconBar opens pin and fold context menu on shared-in server and moves it to top', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const sharedGrant = {
      id: 'share-desktop-pin',
      serverId: 'srv-shared-desktop',
      serverName: 'Desktop Shared',
      role: 'participant',
      status: 'active',
      targetLabel: 'Desktop Shared',
      target: { kind: 'server', serverId: 'srv-shared-desktop' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([sharedGrant]);
    const { App } = await importApp();
    const view = render(<App />);
    await screen.findByTestId('session-pane-deck_alpha_brain');

    const sharedIcon = await waitFor(() => view.getByTestId('server-icon-srv-shared-desktop'));
    expect(sharedIcon.getAttribute('data-pinned')).toBe('false');
    fireEvent.contextMenu(sharedIcon);

    expect(await screen.findByText('server-context-menu')).toBeTruthy();
    const pinBtn = screen.getByText('server-menu-pin');
    expect(pinBtn.getAttribute('data-pinned')).toBe('false');
    expect(screen.queryByText('server-menu-push-mute')).toBeNull();
    expect(screen.queryByText('server-menu-rename')).toBeNull();
    expect(screen.queryByText('server-menu-share')).toBeNull();
    expect(screen.queryByText('server-menu-upgrade')).toBeNull();
    expect(screen.queryByText('server-menu-upgrade-all')).toBeNull();
    expect(screen.queryByText('server-menu-delete')).toBeNull();

    fireEvent.click(pinBtn);
    fireEvent.click(screen.getByText('server-menu-close'));
    await waitFor(() => {
      const iconButtons = Array.from(view.container.querySelectorAll('[data-testid^="server-icon-srv-"]'));
      expect(iconButtons.map((el) => el.getAttribute('data-testid'))).toEqual([
        'server-icon-srv-shared-desktop',
        'server-icon-srv-1',
      ]);
      expect(view.getByTestId('server-icon-srv-shared-desktop').getAttribute('data-pinned')).toBe('true');
    });

    fireEvent.contextMenu(view.getByTestId('server-icon-srv-shared-desktop'));
    expect(await screen.findByText('server-context-menu')).toBeTruthy();
    const unpinBtn = screen.getByText('server-menu-pin');
    expect(unpinBtn.getAttribute('data-pinned')).toBe('true');
    fireEvent.click(unpinBtn);
    fireEvent.click(screen.getByText('server-menu-close'));

    await waitFor(() => {
      const iconButtons = Array.from(view.container.querySelectorAll('[data-testid^="server-icon-srv-"]'));
      expect(iconButtons.map((el) => el.getAttribute('data-testid'))).toEqual([
        'server-icon-srv-1',
        'server-icon-srv-shared-desktop',
      ]);
      expect(view.getByTestId('server-icon-srv-shared-desktop').getAttribute('data-pinned')).toBe('false');
    });
  }, 20_000);

  it('audit-owned-context-menu: mobile sidebar drawer opens ServerContextMenu for owned server', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');

      // Open mobile drawer
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      const sidebarServer = await waitFor(() => {
        const item = view.container.querySelector('.server-list .server-item');
        if (!item) throw new Error('no sidebar server item');
        return item;
      });
      fireEvent.contextMenu(sidebarServer);
      expect(await screen.findByText('server-context-menu')).toBeTruthy();
      fireEvent.click(screen.getByText('server-menu-rename'));
      const dialog = screen.getByRole('dialog', { name: 'server.rename_title' });
      fireEvent.keyDown(within(dialog).getByRole('textbox'), { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'server.rename_title' })).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('audit-presence: fresh online grant recovers an older offline visited snapshot', async () => {
    const { projectUnifiedServerList } = await import('../src/unified-server-projection.js');
    const now = Date.now();
    const visited = { id: 'audit-presence-server', name: 'Presence Server', status: 'offline', lastHeartbeatAt: now - 120000 };
    const grant = { id: 'audit-presence-grant', serverId: visited.id, serverName: visited.name, role: 'viewer', status: 'active', targetLabel: 'Presence Server', target: { kind: 'server', serverId: visited.id }, serverStatus: 'online', lastHeartbeatAt: now - 1000 } as const;
    expect(projectUnifiedServerList([visited], [grant], new Set())[0].online, 'fresh authoritative recovery must not be latched offline by an older cached status').toBe(true);
  });

  it('audit-presence: an older poll cannot resurrect a grant removed by a later poll', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1'); localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const grant = { id: 'audit-poll-grant', serverId: 'audit-shared-server', serverName: 'Audit Poll Shared', targetLabel: 'Audit Poll Shared', role: 'viewer', status: 'active', target: { kind: 'server', serverId: 'audit-shared-server' }, serverStatus: 'online', lastHeartbeatAt: Date.now() } as const;
    discoverSharedEntriesMock.mockResolvedValue([grant]);
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const { App } = await importApp(); render(<App />);
    await screen.findByText('Audit Poll Shared');
    let resolveOld!: (entries: any[]) => void;
    const oldPromise = new Promise<any[]>((resolve) => { resolveOld = resolve; });
    discoverSharedEntriesMock.mockImplementationOnce(() => oldPromise).mockResolvedValue([]);
    const refresh = intervals.mock.calls.find(([fn, ms]) => ms === 30000 && String(fn).includes('refreshSharedEntries'))?.[0] as () => void;
    expect(refresh).toBeTruthy();
    await act(async () => { refresh(); await Promise.resolve(); });
    await act(async () => { refresh(); await Promise.resolve(); });
    await waitFor(() => expect(screen.queryByText('Audit Poll Shared')).toBeNull());
    await act(async () => { resolveOld([grant]); await oldPromise; await Promise.resolve(); });
    expect(screen.queryByText('Audit Poll Shared'), 'late old active-grant response must not undo the newer revoke result').toBeNull();
  }, 15000);

  it('audit-presence: pending discovery from account A cannot populate account B', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1'); localStorage.setItem('rcc_session', 'deck_alpha_brain');
    let resolveOld!: (entries: any[]) => void;
    const oldPromise = new Promise<any[]>((resolve) => { resolveOld = resolve; });
    discoverSharedEntriesMock.mockImplementationOnce(() => oldPromise).mockResolvedValue([]);
    const { App } = await importApp(); render(<App />);
    await screen.findByTestId('session-pane-deck_alpha_brain');
    fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
    const login = await screen.findByRole('button', { name: 'login-page' });
    loginState.userId = 'audit-user-B';
    fetchMeMock.mockResolvedValue({ id: 'audit-user-B', is_admin: false });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'audit-user-B' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] }; return {};
    });
    fireEvent.click(login);
    await waitFor(() => expect(JSON.parse(localStorage.getItem('rcc_auth')!).userId).toBe('audit-user-B'));
    await waitFor(() => expect(discoverSharedEntriesMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    const grant = { id: 'audit-A-private', serverId: 'audit-A-private-server', serverName: 'Account A Private Share', targetLabel: 'Account A Private Share', role: 'viewer', status: 'active', target: { kind: 'server', serverId: 'audit-A-private-server' } };
    await act(async () => { resolveOld([grant]); await oldPromise; await Promise.resolve(); });
    expect(screen.queryByText('Account A Private Share'), 'old account response must not leak its share name and navigation into the new account').toBeNull();
  }, 15000);

  it('audit-presence: transient discovery network failure preserves last known good shared entries', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1'); localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const grant = { id: 'audit-resilient-grant', serverId: 'audit-resilient-server', serverName: 'Audit Resilient Shared', targetLabel: 'Audit Resilient Shared', role: 'viewer', status: 'active', target: { kind: 'server', serverId: 'audit-resilient-server' }, serverStatus: 'online', lastHeartbeatAt: Date.now() } as const;
    discoverSharedEntriesMock.mockResolvedValue([grant]);
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const { App } = await importApp(); render(<App />);
    await screen.findByText('Audit Resilient Shared');

    // Subsequent background poll fails with network error
    discoverSharedEntriesMock.mockRejectedValueOnce(new Error('network error'));
    const refresh = intervals.mock.calls.find(([fn, ms]) => ms === 30000 && String(fn).includes('refreshSharedEntries'))?.[0] as () => void;
    expect(refresh).toBeTruthy();
    await act(async () => { refresh(); await Promise.resolve(); });

    // Server must still be present and not wiped to empty
    expect(screen.queryByText('Audit Resilient Shared')).toBeTruthy();
  }, 15000);

  it('audit-presence: mobile server menu toolbar binds real callbacks and respects native platform gating', async () => {
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    try {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });

      // 1. Non-native web mode: Switch Cloud Server is suppressed, Home and AI Desk function
      nativeState.value = false;
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);

      await screen.findByTestId('session-pane-deck_alpha_brain');
      const mobileBtn = view.container.querySelector('.mobile-server-btn');
      expect(mobileBtn).toBeTruthy();
      fireEvent.click(mobileBtn!);

      // Menu is open
      expect(view.container.querySelector('.mobile-server-menu')).toBeTruthy();
      expect(view.container.querySelector('.mobile-server-menu-home')).toBeTruthy();
      expect(view.container.querySelector('.mobile-server-menu-change')).toBeNull(); // suppressed in non-native
      const aiDeskBtn = view.container.querySelector('.mobile-server-menu-controlled-nodes');
      expect(aiDeskBtn).toBeTruthy();

      // Tap AI Desk closes menu and opens controlled nodes floating panel
      fireEvent.click(aiDeskBtn!);
      expect(view.container.querySelector('.mobile-server-menu')).toBeNull();
      expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();

      // Open menu again, test Home button closes menu and navigates to dashboard
      fireEvent.click(mobileBtn!);
      expect(view.container.querySelector('.mobile-server-menu')).toBeTruthy();
      const homeBtn = view.container.querySelector('.mobile-server-menu-home');
      expect(homeBtn).toBeTruthy();
      fireEvent.click(homeBtn!);
      expect(view.container.querySelector('.mobile-server-menu')).toBeNull();
      expect(localStorage.getItem('rcc_server')).toBeNull(); // cleared by handleBackToDashboard

      cleanup();

      // 2. Native mode: Switch Cloud Server is present and executes real credential/picker reset
      nativeState.value = true;
      getServerUrlMock.mockResolvedValue('http://localhost');
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const nativeView = render(<App />);
      await waitFor(() => expect(nativeView.container.querySelector('.mobile-server-btn')).toBeTruthy());
      const nativeMobileBtn = nativeView.container.querySelector('.mobile-server-btn');
      fireEvent.click(nativeMobileBtn!);

      expect(nativeView.container.querySelector('.mobile-server-menu')).toBeTruthy();
      const changeServerBtn = nativeView.container.querySelector('.mobile-server-menu-change');
      expect(changeServerBtn).toBeTruthy();

      // Tap Switch Cloud Server closes menu and triggers change server
      fireEvent.click(changeServerBtn!);
      expect(nativeView.container.querySelector('.mobile-server-menu')).toBeNull();
      await waitFor(() => expect(clearServerUrlMock).toHaveBeenCalled());
    } finally {
      nativeState.value = false;
      getServerUrlMock.mockResolvedValue(null);
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20000);

  it('audit-r2: actual markServerOffline event must beat the preceding grant observation', async () => {
    const { projectUnifiedServerList } = await import('../src/unified-server-projection.js');
    const { markServerOffline } = await import('../src/server-online-state.js');
    const now = Date.now();
    const live = { id: 'audit-r2-shared', name: 'R2 Shared', status: 'online', lastHeartbeatAt: now - 5000 };
    const grant = {
      id: 'r2-grant',
      serverId: live.id,
      serverName: live.name,
      targetLabel: live.name,
      role: 'viewer',
      status: 'active',
      target: { kind: 'server', serverId: live.id },
      serverStatus: 'online',
      lastHeartbeatAt: live.lastHeartbeatAt,
    } as const;
    const offline = markServerOffline([live], live.id)[0];
    expect(offline.status).toBe('offline');
    expect(
      projectUnifiedServerList([offline], [grant], new Set())[0].presence,
      'a real explicit offline event cannot be hidden by the prior same-heartbeat grant',
    ).toBe('offline');
  });

  it('audit-r2: a silent replacement must finish an aborted foreground discovery loading lifecycle', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    let finishOld!: (entries: any[]) => void;
    const oldPromise = new Promise<any[]>((resolve) => { finishOld = resolve; });
    discoverSharedEntriesMock.mockResolvedValue([]);
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const { App } = await importApp();
    const view = render(<App />);
    await screen.findByTestId('session-pane-deck_alpha_brain');
    await waitFor(() => expect(view.container.querySelector<HTMLButtonElement>('.shared-entries-refresh')?.disabled).toBe(false));
    discoverSharedEntriesMock.mockImplementationOnce(() => oldPromise).mockResolvedValue([]);
    fireEvent.click(view.container.querySelector('.shared-entries-refresh')!);
    await waitFor(() => expect(view.container.querySelector<HTMLButtonElement>('.shared-entries-refresh')?.disabled).toBe(true));
    const refresh = intervals.mock.calls.find(([fn, ms]) => ms === 30000 && String(fn).includes('refreshSharedEntries'))?.[0] as () => void;
    expect(refresh).toBeTruthy();
    expect(view.container.querySelector<HTMLButtonElement>('.shared-entries-refresh')?.disabled).toBe(true);
    await act(async () => { refresh(); await Promise.resolve(); });
    await act(async () => { finishOld([]); await oldPromise; await Promise.resolve(); });
    await waitFor(() => expect(
      view.container.querySelector<HTMLButtonElement>('.shared-entries-refresh')?.disabled,
      'latest valid silent completion must release loading/loaded state inherited from its foreground predecessor',
    ).toBe(false));
  }, 15000);

  it('audit-r2: fresh online grant recovers offline server after markServerOffline', async () => {
    const { projectUnifiedServerList } = await import('../src/unified-server-projection.js');
    const { markServerOffline } = await import('../src/server-online-state.js');
    const now = Date.now();
    const live = { id: 'audit-recover-shared', name: 'Recover Shared', status: 'online', lastHeartbeatAt: now - 10000 };
    const offline = markServerOffline([live], live.id, now - 5000)[0];
    const freshGrant = {
      id: 'fresh-grant',
      serverId: live.id,
      serverName: live.name,
      targetLabel: live.name,
      role: 'viewer',
      status: 'active',
      target: { kind: 'server', serverId: live.id },
      serverStatus: 'online',
      lastHeartbeatAt: now - 1000,
      statusObservedAt: now - 1000,
    } as const;
    const projected = projectUnifiedServerList([offline], [freshGrant], new Set());
    expect(projected[0].presence).toBe('online');
    expect(projected[0].online).toBe(true);
  });

  it('audit-r3-legacy: opening a share with missing presence does not invent a daemon heartbeat', async () => {
    const originalUA = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const grant = {
        id: 'legacy-open',
        serverId: 'srv-shared',
        serverName: 'Legacy Shared',
        targetLabel: 'Legacy Shared',
        role: 'viewer',
        status: 'active',
        target: { kind: 'server', serverId: 'srv-shared' },
      } as const;
      discoverSharedEntriesMock.mockResolvedValue([grant]);
      openSharedEntryMock.mockResolvedValue({
        ...sharedMainOpenResult(grant.id, 'legacy-open-dispatch', 'viewer'),
        server: { id: 'srv-shared', name: 'Legacy Shared', status: null, lastHeartbeatAt: null },
        target: grant.target,
      });
      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const initialRow = within(view.container.querySelector('.mobile-server-menu')! as HTMLElement).getByText('Legacy Shared').closest('button')!;
      expect(initialRow.querySelector('.mobile-server-menu-dot-unknown')).toBeTruthy();
      fireEvent.click(initialRow);
      await screen.findByTestId('session-pane-deck_beta_brain');
      expect(openSharedEntryMock).toHaveBeenCalledWith(grant.target);
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const visitedRow = within(view.container.querySelector('.mobile-server-menu')! as HTMLElement).getByText('Legacy Shared').closest('button')!;
      expect(visitedRow.querySelector('.mobile-server-menu-dot-unknown'), 'a successful share authorization with null presence is not a daemon heartbeat and must remain unknown').toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
    }
  }, 15000);

  it('audit-r3-positive: opening a share with genuine heartbeat transitions to online', async () => {
    const originalUA = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const grant = {
        id: 'live-open',
        serverId: 'srv-shared-live',
        serverName: 'Live Shared',
        targetLabel: 'Live Shared',
        role: 'viewer',
        status: 'active',
        target: { kind: 'server', serverId: 'srv-shared-live' },
      } as const;
      discoverSharedEntriesMock.mockResolvedValue([grant]);
      openSharedEntryMock.mockResolvedValue({
        ...sharedMainOpenResult(grant.id, 'live-open-dispatch', 'viewer'),
        server: { id: 'srv-shared-live', name: 'Live Shared', status: 'online', lastHeartbeatAt: Date.now() },
        target: grant.target,
      });
      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const initialRow = within(view.container.querySelector('.mobile-server-menu')! as HTMLElement).getByText('Live Shared').closest('button')!;
      expect(initialRow.querySelector('.mobile-server-menu-dot-unknown')).toBeTruthy();
      fireEvent.click(initialRow);
      await screen.findByTestId('session-pane-deck_beta_brain');
      expect(openSharedEntryMock).toHaveBeenCalledWith(grant.target);
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const visitedRow = within(view.container.querySelector('.mobile-server-menu')! as HTMLElement).getByText('Live Shared').closest('button')!;
      expect(visitedRow.querySelector('.mobile-server-menu-dot-online'), 'a successful share authorization with genuine heartbeat transitions to online').toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
    }
  }, 15000);

  it('wires FileBrowser onOpenNodeGroups to open ControlledNodesPanel floating window', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();

    fireEvent.click(screen.getByTitle('picker.files'));
    const fbPanel = await screen.findByTestId('floating-panel-filebrowser');
    fireEvent.click(within(fbPanel).getByText('file-open-node-groups'));

    const nodesPanel = await screen.findByTestId('floating-panel-controlled-nodes');
    expect(nodesPanel.textContent).toContain('controlled-nodes-panel');
  }, 15000);

  it('closes mobile file browser overlay and opens ControlledNodesPanel via NodeGroupsNavContext', async () => {
    const originalUA = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      const pane = await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(pane.getAttribute('data-mobile-fb-open')).toBe('false');

      fireEvent.click(screen.getByTitle('Files'));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-mobile-fb-open')).toBe('true'));

      fireEvent.click(within(screen.getByTestId('session-pane-deck_alpha_brain')).getByText('pane-mobile-open-node-groups'));

      const nodesPanel = await screen.findByTestId('floating-panel-controlled-nodes');
      expect(nodesPanel.textContent).toContain('controlled-nodes-panel');
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-mobile-fb-open')).toBe('false'));
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
    }
  }, 15000);

});
