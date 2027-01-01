/**
 * @vitest-environment jsdom
 */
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
import { readStylesheetWithImports } from './helpers/read-css.js';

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

describe('App shell', () => {
  it('folding the selected server keeps its session open and shortcuts visit only unfolded servers', async () => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const foldKey = 'rcc_sync_user-1:server_folded';
    const pinKey = 'rcc_sync_user-1:server_pinned';
    localStorage.setItem(foldKey, JSON.stringify({ v: ['unavailable'], t: 100 }));
    localStorage.setItem(pinKey, JSON.stringify({ v: ['srv-1', 'offline-pin'], t: 100 }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        const base = serverList().servers[0];
        return { servers: [base, { ...base, id: 'srv-2', name: 'Bravo' }, { ...base, id: 'srv-3', name: 'Charlie' }] };
      }
      if (/^\/api\/server\/srv-[123]\/sessions$/.test(path)) {
        return { sessions: sessionList().sessions.map((session) => ({ ...session, runtime_type: 'transport' })) };
      }
      return {};
    });
    const { App } = await importApp();
    const view = render(<App />);
    await screen.findByTestId('session-pane-deck_alpha_brain');

    fireEvent.contextMenu(screen.getByTestId('server-icon-srv-1'));
    fireEvent.click(await screen.findByText('server-menu-fold'));
    expect(JSON.parse(localStorage.getItem(foldKey)!).v).toEqual(['unavailable', 'srv-1']);
    expect(JSON.parse(localStorage.getItem(pinKey)!).v).toEqual(['offline-pin']);
    expect(syncedPrefs.save).toHaveBeenCalledWith('server_folded', expect.stringContaining('srv-1'), expect.anything());
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

    const press = (key: 'i' | 'k') => {
      const event = new KeyboardEvent('keydown', { key, code: key === 'i' ? 'KeyI' : 'KeyK', altKey: true, bubbles: true, cancelable: true });
      const target = screen.queryByTestId('pane-composer-deck_alpha_brain') ?? window;
      act(() => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(press('i')).toBe(true);
    await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-3'));
    // Unfolded rail is [Workspace, srv-2, srv-3]; Alt+K from tail enters Workspace, then Alt+K enters srv-2 (never srv-1).
    expect(press('k')).toBe(true);
    await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
    expect(press('k')).toBe(true);
    await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));

    // An account-sync update can fold every device, including the active one:
    // Alt+K enters Workspace cleanly, and another Alt+K stays there without selecting any folded server.
    const allFolded = JSON.stringify({ v: ['srv-1', 'srv-2', 'srv-3', 'unavailable'], t: Date.now() + 1000 });
    localStorage.setItem(foldKey, allFolded);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: foldKey, newValue: allFolded })); });
    expect(press('k')).toBe(true);
    await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
    expect(localStorage.getItem('rcc_server')).toBe('srv-2');

    // Pinning a folded device removes its fold without dropping unseen IDs.
    fireEvent.click(view.getByTestId('desktop-fold-toggle'));
    fireEvent.contextMenu(view.getByTestId('server-icon-srv-2'));
    fireEvent.click(await screen.findByText('server-menu-pin'));
    expect(JSON.parse(localStorage.getItem(foldKey)!).v).toEqual(['srv-1', 'srv-3', 'unavailable']);
    expect(JSON.parse(localStorage.getItem(pinKey)!).v).toEqual(['offline-pin', 'srv-2']);
    fireEvent.click(screen.getByText('server-menu-close'));
    fireEvent.click(view.getByTestId('server-icon-srv-1'));
    await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-1'));
    // From folded srv-1 with unfolded=[srv-2], Alt+K hits Workspace (#1) then srv-2 (#2), skipping folded srv-1/srv-3.
    expect(press('k')).toBe(true);
    await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
    expect(press('k')).toBe(true);
    await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));
  }, 20_000);

  it.each(['partial', 'empty', 'error'])('pin persistence: retains absent IDs through %s inventory and reload', async (inventory) => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const pinned = ['temporarily-absent', 'srv-1'];
    localStorage.setItem('rcc_sync_user-1:server_pinned', JSON.stringify({ v: pinned, t: 100 }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        if (inventory === 'error') throw new Error('offline');
        return inventory === 'empty' ? { servers: [] } : serverList();
      }
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });
    const { App } = await importApp();
    const view = render(<App />);
    await waitFor(() => expect(syncedPrefs.get.mock.calls.some(([key]) => key === 'server_pinned')).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(JSON.parse(localStorage.getItem('rcc_sync_user-1:server_pinned')!).v).toEqual(pinned);
    expect(syncedPrefs.save.mock.calls.filter(([key, raw]) => key === 'server_pinned' && JSON.parse(raw).v.length !== 2)).toEqual([]);
    view.unmount();
    render(<App />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(JSON.parse(localStorage.getItem('rcc_sync_user-1:server_pinned')!).v).toEqual(pinned);
  }, 20_000);

  it('pin persistence: preserves existing automatic ordinary-order initialization', async () => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(JSON.parse(localStorage.getItem('rcc_sync_user-1:server_order') ?? 'null')?.v).toEqual(['srv-1']));
    expect(syncedPrefs.save.mock.calls.some(([key]) => key === 'server_pinned')).toBe(false);
  }, 20_000);

  it('pin persistence: explicit toggle preserves temporarily absent pins and permits unpin', async () => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_sync_user-1:server_pinned', JSON.stringify({ v: ['temporarily-absent'], t: 100 }));
    const { App } = await importApp();
    render(<App />);
    fireEvent.click(await screen.findByText('server-menu'));
    fireEvent.click(await screen.findByText('server-menu-pin'));
    await waitFor(() => expect(JSON.parse(localStorage.getItem('rcc_sync_user-1:server_pinned')!).v).toEqual(['temporarily-absent', 'srv-1']));
    fireEvent.click(await screen.findByText('server-menu'));
    fireEvent.click(await screen.findByText('server-menu-pin'));
    await waitFor(() => expect(JSON.parse(localStorage.getItem('rcc_sync_user-1:server_pinned')!).v).toEqual(['temporarily-absent']));
  }, 20_000);

  it.each(['partial', 'empty', 'error'])('server_order persistence: retains unseen shared/offline IDs through %s inventory without pruning or empty-writing', async (inventory) => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const existingOrder = ['shared-other-window', 'srv-1', 'hidden-offline'];
    localStorage.setItem('rcc_sync_user-1:server_order', JSON.stringify({ v: existingOrder, t: 100 }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        if (inventory === 'error') throw new Error('offline');
        return inventory === 'empty' ? { servers: [] } : serverList();
      }
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });
    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(syncedPrefs.get.mock.calls.some(([key]) => key === 'server_order')).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(JSON.parse(localStorage.getItem('rcc_sync_user-1:server_order')!).v).toEqual(existingOrder);
    expect(
      syncedPrefs.save.mock.calls.filter(
        ([key, raw]) => key === 'server_order' && JSON.stringify(JSON.parse(raw as string).v) !== JSON.stringify(existingOrder),
      ),
    ).toEqual([]);
  }, 20_000);

  it('server_order persistence: partial shared inventory + multi-window storage updates converge without stripping or ping-pong', async () => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const sharedEntry = {
      id: 'share-x',
      serverId: 'srv-shared-x',
      serverName: 'Shared Server X',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Tab X',
      target: { kind: 'main', serverId: 'srv-shared-x', sessionName: 'deck_x_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared-x', name: 'Shared Server X', status: 'online', lastHeartbeatAt: Date.now() },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-x'],
        primaryShareId: 'share-x',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_x_brain',
        title: 'Shared Tab X',
        state: 'idle',
        agentType: 'codex-sdk',
        activeDispatchId: 'dispatch-open-x',
        supervisionMode: 'supervised_audit',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);
    const entryLabel = await screen.findByText('Shared Tab X');
    fireEvent.click(entryLabel.closest('button')!);
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem('rcc_sync_user-1:server_order') ?? 'null')?.v;
      expect(saved).toEqual(['srv-1', 'srv-shared-x']);
    });

    // Window B (which only has owned srv-1 + shared srv-shared-y) writes ['srv-shared-y', 'srv-1']
    syncedPrefs.save.mockClear();
    const fromWindowB = { v: ['srv-shared-y', 'srv-1'], t: Date.now() + 500 };
    localStorage.setItem('rcc_sync_user-1:server_order', JSON.stringify(fromWindowB));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'rcc_sync_user-1:server_order',
        newValue: JSON.stringify(fromWindowB),
      }));
    });

    // Window A preserves srv-shared-y and appends its own srv-shared-x (never stripping srv-shared-y!)
    await waitFor(() => {
      const converged = JSON.parse(localStorage.getItem('rcc_sync_user-1:server_order') ?? 'null')?.v;
      expect(converged).toEqual(['srv-shared-y', 'srv-1', 'srv-shared-x']);
    });

    // Once converged, alternating storage events from Window B trigger zero additional saves (no ping-pong)
    syncedPrefs.save.mockClear();
    const convergedPayload = { v: ['srv-shared-y', 'srv-1', 'srv-shared-x'], t: Date.now() + 1000 };
    localStorage.setItem('rcc_sync_user-1:server_order', JSON.stringify(convergedPayload));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'rcc_sync_user-1:server_order',
        newValue: JSON.stringify(convergedPayload),
      }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(syncedPrefs.save.mock.calls.filter(([key]) => key === 'server_order')).toEqual([]);
  }, 20_000);

  it('deletes an offline server from the dashboard without a daemon connection', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    let servers = [{ ...serverList().servers[0], status: 'offline', lastHeartbeatAt: null }];
    apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers };
      if (path === '/api/server/srv-1' && options?.method === 'DELETE') { servers = []; return { ok: true }; }
      return {};
    });
    const { App } = await importApp();
    render(<App />);
    fireEvent.click(await screen.findByText('server-home'));
    fireEvent.click(await screen.findByText('dashboard-delete-srv-1'));
    fireEvent.click(await screen.findByText('delete-confirm'));
    await waitFor(() => expect(screen.queryByText('dashboard-delete-srv-1')).toBeNull());
    expect(screen.queryByText('delete-server-dialog')).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledWith('/api/server/srv-1', { method: 'DELETE' });
    expect(wsInstances.every((ws) => ws.sendSessionCommand.mock.calls.length === 0)).toBe(true);
  }, 20_000);

  it('deletes the selected offline server through its menu and does not auto-enter it again', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [{ ...serverList().servers[0], status: 'offline', lastHeartbeatAt: null }] };
      return {};
    });
    const { App } = await importApp();
    render(<App />);
    fireEvent.click(await screen.findByText('server-menu'));
    fireEvent.click(await screen.findByText('server-menu-delete'));
    fireEvent.click(await screen.findByText('delete-confirm'));
    expect(await screen.findByText('dashboard-page')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('dashboard-delete-srv-1')).toBeNull());
    expect(localStorage.getItem('rcc_server')).toBeNull();
    expect(localStorage.getItem('rcc_server_name')).toBeNull();
    expect(localStorage.getItem('rcc_session')).toBeNull();
    expect(screen.queryByText('delete-server-dialog')).toBeNull();
  }, 20_000);

  it('keeps the offline deletion dialog and server visible on failure, then permits retry', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let attempts = 0;
    apiFetchMock.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [{ ...serverList().servers[0], status: 'offline', lastHeartbeatAt: null }] };
      if (path === '/api/server/srv-1' && options?.method === 'DELETE') {
        if (attempts++ === 0) throw new Error('database unavailable');
        return { ok: true };
      }
      return {};
    });
    const { App } = await importApp();
    render(<App />);
    fireEvent.click(await screen.findByText('server-home'));
    fireEvent.click(await screen.findByText('dashboard-delete-srv-1'));
    fireEvent.click(await screen.findByText('delete-confirm'));
    const toast = await screen.findByRole('alert');
    expect(toast.textContent).toContain('server.delete_error');
    expect(alertSpy).not.toHaveBeenCalled();
    expect(screen.getByText('delete-server-dialog')).toBeTruthy();
    expect(screen.getByText('dashboard-delete-srv-1')).toBeTruthy();
    fireEvent.click(screen.getByText('delete-confirm'));
    await waitFor(() => expect(screen.queryByText('dashboard-delete-srv-1')).toBeNull());
    expect(screen.queryByText('delete-server-dialog')).toBeNull();
    alertSpy.mockRestore();
  }, 20_000);

  it('keeps Safari viewport height bounded and corrects it on visual viewport scrolling', async () => {
    const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const originalClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    const visualViewport = new EventTarget() as EventTarget & {
      height: number;
      offsetTop: number;
    };
    visualViewport.height = 1_100;
    visualViewport.offsetTop = 0;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: visualViewport,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(document.documentElement, 'clientHeight', {
      configurable: true,
      value: 780,
    });

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);

      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('780px');
      });

      visualViewport.height = 720;
      visualViewport.dispatchEvent(new Event('scroll'));
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('720px');
      });
      await new Promise((r) => setTimeout(r, 250));

      // Pure offsetTop jitter at unchanged visualViewport.height coalesces scrollTo(0, 0) to one rAF
      // without firing synchronously per scroll event or re-triggering when already at 0.
      const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation((_x?: number | ScrollToOptions, _y?: number) => {
        visualViewport.offsetTop = 0;
      });
      try {
        scrollToSpy.mockClear();
        visualViewport.offsetTop = 0;
        visualViewport.dispatchEvent(new Event('scroll'));
        expect(scrollToSpy).not.toHaveBeenCalled();

        visualViewport.offsetTop = 12;
        visualViewport.dispatchEvent(new Event('scroll'));
        visualViewport.offsetTop = 28;
        visualViewport.dispatchEvent(new Event('scroll'));
        expect(scrollToSpy).not.toHaveBeenCalled();

        await waitFor(() => {
          expect(scrollToSpy).toHaveBeenCalledTimes(1);
          expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
        });
        await new Promise((r) => setTimeout(r, 250));
        expect(scrollToSpy).toHaveBeenCalledTimes(1);
      } finally {
        scrollToSpy.mockRestore();
      }

      // Async offsetTop recovery counterexample: when WebKit leaves offsetTop=30 after scrollTo(0,0)
      // (--kbh subtracts 30px -> 270px on innerHeight=800/vv=500) and later clears offsetTop to 0 via a
      // same-height visualViewport.scroll event, --kbh must refresh cleanly to 300px in one rAF without
      // triggering unnecessary window.scrollTo(0,0) loops.
      const asyncScrollSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      try {
        visualViewport.offsetTop = 30;
        visualViewport.height = 500;
        visualViewport.dispatchEvent(new Event('resize'));
        await waitFor(() => {
          expect(document.documentElement.style.getPropertyValue('--kbh')).toBe('270px');
        });
        await new Promise((r) => setTimeout(r, 250));

        asyncScrollSpy.mockClear();
        visualViewport.offsetTop = 0;
        visualViewport.dispatchEvent(new Event('scroll'));
        await waitFor(() => {
          expect(document.documentElement.style.getPropertyValue('--kbh')).toBe('300px');
        });
        await new Promise((r) => setTimeout(r, 250));
        expect(asyncScrollSpy).not.toHaveBeenCalled();
      } finally {
        asyncScrollSpy.mockRestore();
      }
    } finally {
      view?.unmount();
      document.documentElement.style.removeProperty('--vvh');
      document.documentElement.style.removeProperty('--kbh');
      if (originalVisualViewport) Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      else Reflect.deleteProperty(window, 'visualViewport');
      if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
      if (originalClientHeight) {
        Object.defineProperty(document.documentElement, 'clientHeight', originalClientHeight);
      } else {
        Reflect.deleteProperty(document.documentElement, 'clientHeight');
      }
    }
  }, 20_000);

  it('keeps .kb-open and .input-focused active across Android adjustResize without double-lifting --kbh', async () => {
    const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const originalClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    const visualViewport = new EventTarget() as EventTarget & {
      height: number;
      offsetTop: number;
    };
    visualViewport.height = 900;
    visualViewport.offsetTop = 0;
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: visualViewport });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 900 });

    const focusProbe = document.createElement('input');
    document.body.appendChild(focusProbe);

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);

      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('900px');
      });

      focusProbe.focus();
      fireEvent.focusIn(focusProbe);

      // Frame 1: visualViewport shrinks transiently before Android adjustResize catches up
      visualViewport.height = 550;
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => {
        expect(document.documentElement.classList.contains('kb-open')).toBe(true);
        expect(document.documentElement.classList.contains('input-focused')).toBe(true);
        expect(document.documentElement.style.getPropertyValue('--kbh')).toBe('350px');
      });

      // Frame 2: Android adjustResize shrinks innerHeight to 550 -> .kb-open stays true, --kbh drops to 0px (no double-lift)
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 550 });
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 550 });
      window.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--kbh')).toBe('0px');
        expect(document.documentElement.classList.contains('kb-open')).toBe(true);
        expect(document.documentElement.classList.contains('input-focused')).toBe(true);
      });

      // Dismiss: both heights return to 900 -> .kb-open and .input-focused clear cleanly
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 900 });
      visualViewport.height = 900;
      window.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => {
        expect(document.documentElement.classList.contains('kb-open')).toBe(false);
        expect(document.documentElement.classList.contains('input-focused')).toBe(false);
      });

      // iOS Safari URL-bar collapse/restore (760/760 -> 810/460 -> 760/760):
      // --kbh stays 350px while open and .kb-open/.input-focused do not stay stuck open on 760/760 restore.
      focusProbe.blur();
      fireEvent.focusOut(focusProbe);
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 });
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 760 });
      visualViewport.height = 760;
      window.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('760px');
      });

      focusProbe.focus();
      fireEvent.focusIn(focusProbe);
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 810 });
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 810 });
      visualViewport.height = 460;
      window.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => {
        expect(document.documentElement.classList.contains('kb-open')).toBe(true);
        expect(document.documentElement.classList.contains('input-focused')).toBe(true);
        expect(document.documentElement.style.getPropertyValue('--kbh')).toBe('350px');
      });

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 });
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 760 });
      visualViewport.height = 760;
      window.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--kbh')).toBe('0px');
        expect(document.documentElement.classList.contains('kb-open')).toBe(false);
        expect(document.documentElement.classList.contains('input-focused')).toBe(false);
      });
    } finally {
      view?.unmount();
      focusProbe.remove();
      document.documentElement.classList.remove('kb-open', 'input-focused', 'subcard-input-focused');
      document.documentElement.style.removeProperty('--vvh');
      document.documentElement.style.removeProperty('--kbh');
      if (originalVisualViewport) Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      else Reflect.deleteProperty(window, 'visualViewport');
      if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
      if (originalClientHeight) {
        Object.defineProperty(document.documentElement, 'clientHeight', originalClientHeight);
      } else {
        Reflect.deleteProperty(document.documentElement, 'clientHeight');
      }
    }
  }, 20_000);

  it('skips synchronous scroll-to-0 work on focusin when already at origin and resets non-zero scroll offsets', async () => {
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const origScrollX = Object.getOwnPropertyDescriptor(window, 'scrollX');
    const origScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
    const focusProbe = document.createElement('div');
    focusProbe.setAttribute('contenteditable', 'true');
    focusProbe.tabIndex = 0;
    document.body.appendChild(focusProbe);

    let scrollXVal = 0;
    let scrollYVal = 0;
    Object.defineProperty(window, 'scrollX', { configurable: true, get: () => scrollXVal });
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollYVal });

    const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const visualViewport = new EventTarget() as EventTarget & { height: number; offsetTop: number };
    visualViewport.height = 760;
    visualViewport.offsetTop = 0;
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: visualViewport });

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--vvh')).toBe('760px');
      });

      // 1. When already at scroll (0, 0), focusin skips window.scrollTo(0, 0).
      scrollToSpy.mockClear();
      document.body.scrollTop = 0;
      document.documentElement.scrollTop = 0;
      focusProbe.focus();
      fireEvent.focusIn(focusProbe);
      expect(document.documentElement.classList.contains('input-focused')).toBe(true);
      expect(scrollToSpy).not.toHaveBeenCalled();

      // 2. When visual-viewport push left non-zero scroll offsets, focusin resets all of them to 0.
      scrollXVal = 12;
      scrollYVal = 48;
      document.body.scrollTop = 48;
      document.documentElement.scrollTop = 48;
      expect(window.scrollX).toBe(12);
      expect(window.scrollY).toBe(48);
      focusProbe.blur();
      fireEvent.focusOut(focusProbe);
      focusProbe.focus();
      fireEvent.focusIn(focusProbe);
      expect(document.body.scrollTop).toBe(0);
      expect(document.documentElement.scrollTop).toBe(0);
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    } finally {
      view?.unmount();
      focusProbe.remove();
      scrollToSpy.mockRestore();
      document.documentElement.classList.remove('kb-open', 'input-focused', 'subcard-input-focused');
      document.documentElement.style.removeProperty('--vvh');
      if (origScrollX) Object.defineProperty(window, 'scrollX', origScrollX);
      else Reflect.deleteProperty(window, 'scrollX');
      if (origScrollY) Object.defineProperty(window, 'scrollY', origScrollY);
      else Reflect.deleteProperty(window, 'scrollY');
      if (originalVisualViewport) Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      else Reflect.deleteProperty(window, 'visualViewport');
    }
  }, 20_000);

  it('renders the login page when session verification fails', async () => {
    history.replaceState(
      null,
      '',
      '/#/srv-shared/deck_beta_brain?shared=share-login-route',
    );
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('login-page')).toBeTruthy();
    expect(screen.queryByText('remote_desktop.guest.title')).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me', { skipAuthExpired: true });
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-login-route',
    );
    // A 401 mount verification with no prior local auth state at all is the
    // normal state of every ordinary logged-out visitor -- it must NOT be
    // mistaken for a login that just completed and didn't stick, so no
    // session-not-stuck message should ever appear here.
    expect(screen.queryByText('login.session_not_stuck')).toBeNull();
    expect(sessionStorage.getItem('rcc_login_session_not_stuck')).toBeNull();
  }, 20_000);

  it('never shows a session-not-stuck message on a first cold-start reload for a visitor who never logged in', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-login-route');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);
    expect(await screen.findByText('login-page')).toBeTruthy();
    expect(screen.queryByText('login.session_not_stuck')).toBeNull();
  }, 20_000);

  it('never shows a session-not-stuck message on a second consecutive reload for a visitor who never logged in', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-login-route');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);
    expect(await screen.findByText('login-page')).toBeTruthy();
    expect(screen.queryByText('login.session_not_stuck')).toBeNull();
  }, 20_000);

  it('shows the session-not-stuck message once when a just-completed login does not survive reload', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-login-route');
    sessionStorage.setItem('rcc_login_session_not_stuck', '1');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('login.session_not_stuck')).toBeTruthy();
    expect(sessionStorage.getItem('rcc_login_session_not_stuck')).toBeNull();
  }, 20_000);

  it('shows the session-not-stuck message right away, not one reload late, when a stale local auth record also needs clearing', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-login-route');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    sessionStorage.setItem('rcc_login_session_not_stuck', '1');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // The flag must be consumed and the message shown in this same mount --
    // not swallowed by the stale-`auth` clearAuthState branch and left to
    // surface only on a later reload.
    expect(await screen.findByText('login.session_not_stuck')).toBeTruthy();
    expect(sessionStorage.getItem('rcc_login_session_not_stuck')).toBeNull();
    expect(localStorage.getItem('rcc_auth')).toBeNull();
  }, 20_000);

  it('does not show the session-not-stuck message when a just-completed login does survive reload', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-login-route');
    sessionStorage.setItem('rcc_login_session_not_stuck', '1');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return { id: 'user-1', username: 'alice' };
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(screen.queryByText('login-page')).toBeNull());
    expect(screen.queryByText('login.session_not_stuck')).toBeNull();
  }, 20_000);

  it('keeps and restores an explicit shared tab across an expired-auth login boundary', async () => {
    history.replaceState(
      null,
      '',
      '/#/srv-shared/deck_beta_brain?shared=share-after-login',
    );
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-1',
      baseUrl: 'http://localhost',
    }));
    let sessionVerificationExpired = true;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        if (sessionVerificationExpired) {
          sessionVerificationExpired = false;
          const { ApiError } = await import('../src/api.js');
          throw new ApiError(401, 'expired');
        }
        return { id: 'user-1' };
      }
      if (path === '/api/server') return { servers: [] };
      return {};
    });
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockResolvedValue(
      sharedMainOpenResult('share-after-login', 'dispatch-after-login'),
    );

    const { App } = await importApp();
    render(<App />);

    const login = await screen.findByRole('button', { name: 'login-page' });
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-after-login',
    );
    expect(openSharedEntryMock).not.toHaveBeenCalled();

    fireEvent.click(login);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));
    expect(openSharedEntryMock).toHaveBeenCalledWith({
      kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain',
    });
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-after-login',
    );
    expect(screen.queryByText('dashboard-page')).toBeNull();
  }, 20_000);

  it('ignores a stale logged-out mount verification failure after a fresh login', async () => {
    history.replaceState(
      null,
      '',
      '/#/srv-shared/deck_beta_brain?shared=share-login-race',
    );
    let rejectInitialVerification!: (reason: unknown) => void;
    const initialVerification = new Promise<never>((_resolve, reject) => {
      rejectInitialVerification = reject;
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return initialVerification;
      if (path === '/api/server') return { servers: [] };
      return {};
    });
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockResolvedValue(
      sharedMainOpenResult('share-login-race', 'dispatch-login-race'),
    );

    const { App } = await importApp();
    render(<App />);

    const login = await screen.findByRole('button', { name: 'login-page' });
    expect(openSharedEntryMock).not.toHaveBeenCalled();
    fireEvent.click(login);

    const { ApiError } = await import('../src/api.js');
    await act(async () => {
      rejectInitialVerification(new ApiError(401, 'stale logged-out verification'));
      await Promise.resolve();
    });

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toMatchObject({ userId: 'user-1' });
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-login-race',
    );
  }, 20_000);

  it('lets an explicit Web login claim authority before a stale mount verification succeeds', async () => {
    let resolveInitialVerification!: (value: { id: string }) => void;
    const initialVerification = new Promise<{ id: string }>((resolve) => {
      resolveInitialVerification = resolve;
    });
    let resolveWebLogin!: () => void;
    loginAttemptState.mode = 'web';
    loginAttemptState.pending = new Promise<void>((resolve) => {
      resolveWebLogin = resolve;
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return initialVerification;
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    const login = await screen.findByRole('button', { name: 'login-page' });
    fireEvent.click(login);

    // The user-auth attempt claims a new generation synchronously. The older
    // mount verifier must not install its previous-cookie identity even if it
    // resolves before the explicit Web login finishes and reloads.
    await act(async () => {
      resolveInitialVerification({ id: 'stale-cookie-user' });
      await Promise.resolve();
    });
    expect(localStorage.getItem('rcc_auth')).toBeNull();
    expect(loginAttemptState.webReloads).toBe(0);

    await act(async () => {
      resolveWebLogin();
      await Promise.resolve();
    });
    await waitFor(() => expect(loginAttemptState.webReloads).toBe(1));
    expect(localStorage.getItem('rcc_auth')).toBeNull();
    expect(screen.getByRole('button', { name: 'login-page' })).toBeTruthy();
  }, 20_000);

  it('drops a mount verification success that arrives after auth cleanup starts', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-1',
      baseUrl: 'http://localhost',
    }));
    let resolveVerification!: (value: { id: string }) => void;
    const verification = new Promise<{ id: string }>((resolve) => {
      resolveVerification = resolve;
    });
    let resolveCredentialCleanup!: () => void;
    let resolveKeyIdCleanup!: () => void;
    clearAuthKeyMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveCredentialCleanup = resolve;
    }));
    clearAuthKeyIdMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveKeyIdCleanup = resolve;
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return verification;
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(authExpiredState.handler).not.toBeNull());

    act(() => authExpiredState.handler?.('expire while mount verification is pending'));
    expect(await screen.findByTestId('auth-credential-cleanup-gate')).toBeTruthy();

    await act(async () => {
      resolveVerification({ id: 'stale-success-user' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    expect(localStorage.getItem('rcc_auth')).toBeNull();

    await act(async () => {
      resolveCredentialCleanup();
      await Promise.resolve();
    });
    await waitFor(() => expect(clearAuthKeyIdMock).toHaveBeenCalledWith('http://localhost'));
    expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();

    await act(async () => {
      resolveKeyIdCleanup();
      await Promise.resolve();
    });
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(localStorage.getItem('rcc_auth')).toBeNull();
  }, 20_000);

  it('waits for an invalidated in-flight LoginPage attempt before deleting old credentials', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return new Promise(() => {});
      return {};
    });
    let resolveLoginAttempt!: () => void;
    loginAttemptState.pending = new Promise<void>((resolve) => {
      resolveLoginAttempt = resolve;
    });

    const { App } = await importApp();
    render(<App />);
    const login = await screen.findByRole('button', { name: 'login-page' });
    fireEvent.click(login);
    await waitFor(() => expect(authExpiredState.handler).not.toBeNull());

    act(() => authExpiredState.handler?.('cleanup during active login attempt'));
    expect(await screen.findByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(clearAuthKeyMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveLoginAttempt();
      await Promise.resolve();
    });
    await waitFor(() => expect(clearAuthKeyMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(localStorage.getItem('rcc_auth')).toBeNull();
  }, 20_000);

  it('keeps login gated until overlapping auth cleanups finish out of order', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-1',
      baseUrl: 'http://localhost',
    }));
    let resolveFirstCleanup!: () => void;
    let resolveSecondCleanup!: () => void;
    clearAuthKeyMock
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveFirstCleanup = resolve;
      }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveSecondCleanup = resolve;
      }));

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(authExpiredState.handler).not.toBeNull());
    act(() => {
      authExpiredState.handler?.('first overlapping cleanup');
      authExpiredState.handler?.('second overlapping cleanup');
    });
    await waitFor(() => expect(clearAuthKeyMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('auth-credential-cleanup-gate')).toBeTruthy();

    await act(async () => {
      resolveSecondCleanup();
      await Promise.resolve();
    });
    expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();

    await act(async () => {
      resolveFirstCleanup();
      await Promise.resolve();
    });
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(clearAuthKeyIdMock).toHaveBeenCalledTimes(2);
  }, 20_000);

  it('waits for an active native login and preserves its credentials before changing server', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://old-server.example');
    let resolveLoginAttempt!: () => void;
    loginAttemptState.pending = new Promise<void>((resolve) => {
      resolveLoginAttempt = resolve;
    });
    let resolveServerCleanup!: () => void;
    clearServerUrlMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveServerCleanup = resolve;
    }));

    const { App } = await importApp();
    render(<App />);

    const login = await screen.findByRole('button', { name: 'login-page' });
    fireEvent.click(login);
    fireEvent.click(screen.getByRole('button', { name: 'change-server' }));

    expect(await screen.findByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(clearAuthKeyMock).not.toHaveBeenCalled();
    expect(clearAuthKeyIdMock).not.toHaveBeenCalled();
    expect(clearServerUrlMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveLoginAttempt();
      await Promise.resolve();
    });
    await waitFor(() => expect(clearServerUrlMock).toHaveBeenCalledTimes(1));
    expect(clearAuthKeyMock).not.toHaveBeenCalled();
    expect(clearAuthKeyIdMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('rcc_auth')).toBeNull();
    expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();

    await act(async () => {
      resolveServerCleanup();
      await Promise.resolve();
    });
    expect(await screen.findByText('server-setup-page')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    expect(localStorage.getItem('rcc_auth')).toBeNull();
    expect(sessionStorage.getItem('rcc_tab_route_v1')).toBeNull();
  }, 20_000);

  it('keeps authenticated native server switching gated through server cleanup', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://old-server.example');
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-1',
      baseUrl: 'https://old-server.example',
    }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    let resolveServerCleanup!: () => void;
    clearServerUrlMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveServerCleanup = resolve;
    }));

    try {
      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(initializeServerScopedAuthMock).toHaveBeenCalledWith(
        'https://old-server.example',
      ));
      await waitFor(() => expect(document.querySelector('.mobile-server-btn')).toBeTruthy());
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('⇄ Switch Cloud Server'));

      await waitFor(() => expect(clearServerUrlMock).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
      expect(localStorage.getItem('rcc_auth')).toBeNull();
      expect(sessionStorage.getItem('rcc_tab_route_v1')).toBeNull();
      expect(clearAuthKeyMock).not.toHaveBeenCalled();
      expect(clearAuthKeyIdMock).not.toHaveBeenCalled();

      await act(async () => {
        resolveServerCleanup();
        await Promise.resolve();
      });
      expect(await screen.findByText('server-setup-page')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalUserAgent,
      });
    }
  }, 20_000);

  it('restores the selected native Cloud Server with its isolated saved session', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://old-server.example');
    getAuthKeyMock.mockImplementation(async (serverUrl?: string) => (
      serverUrl === 'https://new-server.example' ? 'new-server-key' : 'old-server-key'
    ));
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'old-user',
      baseUrl: 'https://old-server.example',
    }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const activeKey = configureApiKeyMock.mock.calls.at(-1)?.[0];
        return { id: activeKey === 'new-server-key' ? 'new-user' : 'old-user' };
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    try {
      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(document.querySelector('.mobile-server-btn')).toBeTruthy());
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('⇄ Switch Cloud Server'));
      const setup = await screen.findByRole('button', { name: 'server-setup-page' });

      expect(clearAuthKeyMock).not.toHaveBeenCalled();
      expect(clearAuthKeyIdMock).not.toHaveBeenCalled();
      fireEvent.click(setup);

      await waitFor(() => expect(getAuthKeyMock).toHaveBeenCalledWith('https://new-server.example'));
      await waitFor(() => expect(configureApiKeyMock).toHaveBeenCalledWith('new-server-key'));
      await waitFor(() => {
        expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toEqual({
          userId: 'new-user',
          baseUrl: 'https://new-server.example',
        });
      });
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
      expect(clearAuthKeyMock).not.toHaveBeenCalled();
      expect(clearAuthKeyIdMock).not.toHaveBeenCalled();
      expect(apiFetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/user/me/keys/'),
        expect.anything(),
      );
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalUserAgent,
      });
    }
  }, 20_000);

  it('deletes only the selected Cloud Server credential after an authoritative restore 401', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue(null);
    getAuthKeyMock.mockImplementation(async (serverUrl?: string) => (
      serverUrl === 'https://new-server.example' ? 'expired-server-key' : null
    ));
    const { ApiError } = await import('../src/api.js');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me' && configureApiKeyMock.mock.calls.at(-1)?.[0] === 'expired-server-key') {
        // Match the production Bearer flow: apiFetch announces expiry before
        // its rejected Promise reaches connectNativeServer's catch block.
        authExpiredState.handler?.('selected server credential expired');
        throw new ApiError(401, 'session_expired');
      }
      if (path === '/api/auth/user/me') return new Promise(() => {});
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    const setup = await screen.findByRole('button', { name: 'server-setup-page' });
    await waitFor(() => expect(authExpiredState.handler).not.toBeNull());
    fireEvent.click(setup);

    await waitFor(() => expect(clearAuthKeyMock).toHaveBeenCalledWith('https://new-server.example'));
    await waitFor(() => expect(clearAuthKeyIdMock).toHaveBeenCalledWith('https://new-server.example'));
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(clearAuthKeyMock).not.toHaveBeenCalledWith('https://other-server.example');
    expect(clearAuthKeyIdMock).not.toHaveBeenCalledWith('https://other-server.example');
    expect(localStorage.getItem('rcc_auth')).toBeNull();
  }, 20_000);

  it('revokes and deletes only the active Cloud Server credential on explicit logout', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://active-server.example');
    getAuthKeyIdMock.mockResolvedValue('active-key-id');
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'active-user',
      baseUrl: 'https://active-server.example',
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'active-user' };
      if (path === '/api/server') return { servers: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    fireEvent.click(await screen.findByText('Log Out'));

    await waitFor(() => expect(getAuthKeyIdMock).toHaveBeenCalledWith(
      'https://active-server.example',
    ));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/auth/user/me/keys/active-key-id',
      { method: 'DELETE', bearerToken: 'api-key-1', skipAuthExpired: true },
    ));
    expect(clearAuthKeyMock).toHaveBeenCalledWith('https://active-server.example');
    expect(clearAuthKeyIdMock).toHaveBeenCalledWith('https://active-server.example');
    expect(clearAuthKeyMock).not.toHaveBeenCalledWith('https://other-server.example');
    expect(clearAuthKeyIdMock).not.toHaveBeenCalledWith('https://other-server.example');
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
  }, 20_000);

  it('clears stale shared session authority until re-open succeeds after auth expiry', async () => {
    history.replaceState(
      null,
      '',
      '/#/srv-shared/deck_beta_brain?shared=share-auth-expiry',
    );
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-1',
      baseUrl: 'http://localhost',
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [] };
      return {};
    });
    discoverSharedEntriesMock.mockResolvedValue([]);

    let resolveReauthorizedOpen!: (value: ReturnType<typeof sharedMainOpenResult>) => void;
    openSharedEntryMock
      .mockResolvedValueOnce(sharedMainOpenResult('share-auth-expiry', 'dispatch-old-identity'))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveReauthorizedOpen = resolve;
      }));

    const { App } = await importApp();
    render(<App />);

    const oldPane = await screen.findByTestId('session-pane-deck_beta_brain');
    expect(oldPane.getAttribute('data-active-dispatch-id')).toBe('dispatch-old-identity');
    expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
    expect(authExpiredState.handler).not.toBeNull();

    act(() => authExpiredState.handler?.('expired during shared session'));

    const login = await screen.findByRole('button', { name: 'login-page' });
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-auth-expiry',
    );
    expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
    expect(wsInstances.filter((instance) => instance.options?.shareTarget && instance.connected)).toHaveLength(0);

    loginState.userId = 'user-2';
    fireEvent.click(login);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    expect(wsInstances.filter((instance) => instance.options?.shareTarget && instance.connected)).toHaveLength(0);

    await act(async () => {
      resolveReauthorizedOpen(sharedMainOpenResult('share-auth-expiry', 'dispatch-new-identity'));
      await Promise.resolve();
    });

    const newPane = await screen.findByTestId('session-pane-deck_beta_brain');
    expect(newPane.getAttribute('data-active-dispatch-id')).toBe('dispatch-new-identity');
    expect(openSharedEntryMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toMatchObject({ userId: 'user-2' });
  }, 20_000);

  it('discards a shared open response that settles after its auth generation expires', async () => {
    history.replaceState(
      null,
      '',
      '/#/srv-shared/deck_beta_brain?shared=share-stale-open',
    );
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-1',
      baseUrl: 'http://localhost',
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [] };
      return {};
    });
    discoverSharedEntriesMock.mockResolvedValue([]);
    let resolveOldOpen!: (value: ReturnType<typeof sharedMainOpenResult>) => void;
    let resolveCredentialCleanup!: () => void;
    let resolveKeyIdCleanup!: () => void;
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveOldOpen = resolve;
    }));
    clearAuthKeyMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveCredentialCleanup = resolve;
    }));
    clearAuthKeyIdMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveKeyIdCleanup = resolve;
    }));

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));
    expect(authExpiredState.handler).not.toBeNull();
    act(() => authExpiredState.handler?.('expired with open in flight'));
    // clearAuthState is still blocked on credential I/O. The generation fence
    // and old-authority UI revocation must already be effective synchronously,
    // while fresh login stays unavailable until the unconditional deletion ends.
    await waitFor(() => expect(clearAuthKeyMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();

    await act(async () => {
      resolveOldOpen(sharedMainOpenResult('share-stale-open', 'dispatch-must-not-render'));
      await Promise.resolve();
    });

    expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
    expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-stale-open',
    );
    const { readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    expect(readSharedTabRestoreMarker()).toBeNull();
    expect(wsInstances.filter((instance) => instance.options?.shareTarget && instance.connected)).toHaveLength(0);

    await act(async () => {
      resolveCredentialCleanup();
      await Promise.resolve();
    });
    await waitFor(() => expect(clearAuthKeyIdMock).toHaveBeenCalledWith(
      expect.stringContaining('http://localhost'),
    ));
    expect(screen.getByTestId('auth-credential-cleanup-gate')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();

    await act(async () => {
      resolveKeyIdCleanup();
      await Promise.resolve();
    });
    const login = await screen.findByRole('button', { name: 'login-page' });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    fireEvent.click(login);
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toMatchObject({
        userId: 'user-1',
      });
    });
    expect(clearAuthKeyMock).toHaveBeenCalledTimes(1);
    expect(clearAuthKeyIdMock).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('ignores logged-out web onAuthExpired 401 bursts without showing cleanup gate or remounting LoginPage', async () => {
    history.replaceState(
      null,
      '',
      '#/srv-shared/deck_beta_brain?shared=share-logged-out-burst',
    );
    expect(localStorage.getItem('rcc_auth')).toBeNull();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    const initialLoginButton = await screen.findByRole('button', { name: 'login-page' });
    await waitFor(() => expect(authExpiredState.handler).not.toBeNull());
    expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me', { skipAuthExpired: true });

    act(() => {
      authExpiredState.handler?.('mount-pref-401-1');
      authExpiredState.handler?.('mount-pref-401-2');
      authExpiredState.handler?.('mount-pref-401-3');
    });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    expect(clearAuthKeyMock).not.toHaveBeenCalled();
    expect(clearAuthKeyIdMock).not.toHaveBeenCalled();

    await act(async () => {
      await Promise.resolve();
      authExpiredState.handler?.('mount-pref-401-4');
      await Promise.resolve();
    });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    expect(clearAuthKeyMock).not.toHaveBeenCalled();
    expect(clearAuthKeyIdMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'login-page' })).toBe(initialLoginButton);
    expect(window.location.hash).toBe(
      '#/srv-shared/deck_beta_brain?shared=share-logged-out-burst',
    );
  }, 20_000);

  it('preserves stale-rcc_auth /me expiry cleanup while ignoring subsequent logged-out onAuthExpired callbacks', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'stale-user',
      baseUrl: 'http://localhost',
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        const { ApiError } = await import('../src/api.js');
        throw new ApiError(401, 'expired');
      }
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    const loginButton = await screen.findByRole('button', { name: 'login-page' });
    expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me', { skipAuthExpired: false });
    expect(clearAuthKeyMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('rcc_auth')).toBeNull();

    await act(async () => {
      authExpiredState.handler?.('post-cleanup-401');
      await Promise.resolve();
    });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    expect(clearAuthKeyMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'login-page' })).toBe(loginButton);
  }, 20_000);

  it('loads servers and renders the dashboard when no server is selected', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('dashboard-page')).toBeTruthy();
    expect(fetchMeMock).toHaveBeenCalled();
  }, 20_000);

  it('lets a mobile admin open navigation and the admin page without an associated server', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return { servers: [] };
        return {};
      });

      const { App } = await importApp();
      const view = render(<App />);

      expect(await screen.findByText('dashboard-page')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }));
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
      expect(screen.queryByTitle('sharedContext.management.title')).toBeNull();
      expect(screen.queryByTitle('Server bar')).toBeNull();
      expect(screen.queryByTitle('Session tabs')).toBeNull();
      // Mobile drawer still renders SessionTree without an associated server so the OPC Hub entry remains reachable.
      expect(screen.getByText('session-tree')).toBeTruthy();
      fireEvent.click(screen.getByTitle('admin.title'));

      expect(await screen.findByText('admin-page')).toBeTruthy();
      const overlay = screen.getByTestId('admin-page-overlay');
      expect(overlay.style.display).toBe('flex');
      expect(overlay.style.height).toBe('var(--vvh, var(--imcodes-ui-dvh))');
      expect(overlay.style.overflow).toBe('hidden');
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('lets a mobile user with no owned server open a shared session from the main shell', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const sharedEntry = {
      id: 'share-zero-owned',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      targetLabel: 'Shared Beta',
    };

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return { servers: [] };
        return {};
      });
      discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
      openSharedEntryMock.mockResolvedValue(sharedMainOpenResult('share-zero-owned', 'dispatch-zero-owned'));

      const { App } = await importApp();
      const view = render(<App />);

      expect(await screen.findByText('dashboard-page')).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId('dashboard-shared-count').textContent).toBe('1'));
      fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }));
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
      ensureMobileSidebarServerListExpanded(view.container);
      expect(view.container.querySelector('.mobile-sidebar-body')?.scrollHeight).toBeGreaterThanOrEqual(0);
      fireEvent.click(screen.getByText('Shared Beta'));

      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedEntry.target));
      expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
      expect(screen.queryByText('dashboard-page')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('keeps the admin entry in mobile navigation when a server is selected', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
      expect(screen.getByTitle('admin.title')).toBeTruthy();
      expect(screen.getByTitle('sharedContext.management.title')).toBeTruthy();
      expect(screen.getByText('session-tree')).toBeTruthy();
      fireEvent.click(screen.getByTitle('admin.title'));
      expect(await screen.findByText('admin-page')).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('connects the selected server, merges session_list, and renders the session shell', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0];

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    expect(view.container.textContent).toContain('session-pane:deck_alpha_brain');
    expect(view.container.textContent).toContain('session-tree');
    expect(screen.getByRole('button', { name: 'sharedContext.management.title' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'sharedContext.diagnostics.title' })).toBeNull();
    expect(ws.connect).toHaveBeenCalled();
    expect(screen.getByText('featureAnnouncements.messagePins')).toBeTruthy();
    fireEvent.click(screen.getByText('featureAnnouncements.dismiss'));
    expect(await screen.findByText('featureAnnouncements.cloudDocs')).toBeTruthy();
    fireEvent.click(screen.getByText('featureAnnouncements.dismiss'));
    await waitFor(() => expect(screen.queryByTestId('feature-announcement')).toBeNull());
  }, 20_000);

  it('falls back to the first navigable tab when a saved server tab was removed', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_removed_brain');
    localStorage.setItem('rcc_session', 'deck_removed_brain');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            sessionList().sessions[0],
            {
              ...sessionList().sessions[0],
              name: 'deck_disabled_w1',
              role: 'worker',
              state: 'stopped',
            },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    expect(screen.queryByTestId('session-pane-deck_removed_brain')).toBeNull();
    // The fallback is shown but NOT recorded as the user's last tab: the memory
    // of what they really had open stays, so it is restored if that tab returns.
    expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_removed_brain');
    expect(window.location.hash).toContain('/srv-1/deck_alpha_brain');
  }, 20_000);

  it.each([true, false])('defaults fresh and legacy collapsed=%s desktop sessions to left vertical button rail on the left of main', async (legacyExpanded) => {
    if (legacyExpanded) {
      localStorage.setItem('subsession_bar_collapsed', 'false');
      localStorage.setItem('rcc_subcard_collapsed_default_v2', '1');
    }
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.loadedServerId = 'srv-1';
    useSubSessionsState.subSessions = [{
      id: 'sub-1',
      sessionName: 'deck_sub_alpha_1',
      parentSession: 'deck_alpha_brain',
      label: 'Helper 1',
      type: 'codex-sdk',
      state: 'idle',
    }];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    const { App } = await importApp();
    render(<App />);
    const bar = await screen.findByTestId('app-shell-subsession-bar');
    const host = await screen.findByTestId('subsession-vertical-rail-host');
    expect(host.classList.contains('subsession-vertical-rail-host-left')).toBe(true);
    expect(host.dataset.dockSide).toBe(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT);
    const layout = host.parentElement!;
    const children = Array.from(layout.children);
    expect(children.indexOf(host)).toBeLessThan(children.indexOf(layout.querySelector('.main')!));
    expect(bar.dataset.desktopLayout).toBe(SUBSESSION_DESKTOP_LAYOUT.VERTICAL);
    expect(bar.dataset.desktopDockSide).toBe(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT);
    expect(bar.dataset.collapsed).toBe(String(!legacyExpanded));
    expect(localStorage.getItem(SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY)).toBeNull();
  }, 20_000);

  it('preserves explicit horizontal/right overrides, persists both dock sides, and keeps each as a root flex child', async () => {
    localStorage.setItem(SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY, JSON.stringify({ version: 1, layout: SUBSESSION_DESKTOP_LAYOUT.HORIZONTAL }));
    localStorage.setItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY, JSON.stringify({ version: 1, side: SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT }));
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.loadedServerId = 'srv-1';
    useSubSessionsState.subSessions = [{
      id: 'sub-1',
      sessionName: 'deck_sub_alpha_1',
      parentSession: 'deck_alpha_brain',
      label: 'Helper 1',
      type: 'codex-sdk',
      state: 'idle',
    }];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    const view = render(<App />);
    const toggle = await screen.findByTestId('app-shell-subsession-layout-toggle');
    expect(screen.getByTestId('app-shell-subsession-bar').dataset.desktopLayout).toBe('horizontal');

    fireEvent.click(toggle);

    let host = await screen.findByTestId('subsession-vertical-rail-host');
    expect(await screen.findByTestId('app-shell-subsession-vertical-rail')).toBeTruthy();
    let layout = host.parentElement!;
    let children = Array.from(layout.children);
    expect(host.dataset.dockSide).toBe(SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT);
    expect(children.indexOf(layout.querySelector('.main')!)).toBeLessThan(children.indexOf(host));
    expect(JSON.parse(localStorage.getItem(SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY)!)).toEqual({
      version: 1,
      layout: SUBSESSION_DESKTOP_LAYOUT.VERTICAL,
    });
    expect(JSON.parse(localStorage.getItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY)!)).toEqual({ version: 1, side: SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT });

    fireEvent.click(screen.getByTestId('app-shell-subsession-dock-left'));
    await waitFor(() => expect(screen.getByTestId('subsession-vertical-rail-host').dataset.dockSide)
      .toBe(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT));
    host = screen.getByTestId('subsession-vertical-rail-host');
    layout = host.parentElement!;
    children = Array.from(layout.children);
    expect(children.indexOf(screen.getByTestId('sidebar-panel'))).toBeLessThan(children.indexOf(host));
    expect(children.indexOf(host)).toBeLessThan(children.indexOf(layout.querySelector('.main')!));
    expect(JSON.parse(localStorage.getItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY)!)).toEqual({
      version: 1,
      side: SUBSESSION_DESKTOP_DOCK_SIDE.LEFT,
    });

    view.unmount();
    render(<App />);
    host = await screen.findByTestId('subsession-vertical-rail-host');
    expect(host.dataset.dockSide).toBe(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT);
    expect(screen.getByTestId('app-shell-subsession-bar').dataset.desktopLayout).toBe('vertical');

    fireEvent.click(screen.getByTestId('app-shell-subsession-dock-right'));
    await waitFor(() => expect(screen.getByTestId('subsession-vertical-rail-host').dataset.dockSide)
      .toBe(SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT));
    host = screen.getByTestId('subsession-vertical-rail-host');
    layout = host.parentElement!;
    children = Array.from(layout.children);
    expect(children.indexOf(layout.querySelector('.main')!)).toBeLessThan(children.indexOf(host));
    expect(JSON.parse(localStorage.getItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY)!)).toEqual({
      version: 1,
      side: SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT,
    });
  }, 20_000);

  it('defaults Team discussions right at low height, then preserves a manual bottom choice', async () => {
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 640 });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    try {
      const { App } = await importApp();
      const view = render(<App />);
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({
          type: P2P_MSG.RUN_UPDATE,
          run: {
            id: 'run-team-rail',
            status: 'running',
            current_round: 1,
            total_rounds: 2,
            total_hops: 2,
            active_phase: 'hop',
            initiator_session: 'deck_alpha_brain',
          },
        });
      });

      let host = await screen.findByTestId('team-discussion-rail-host');
      expect(await screen.findByTestId('app-shell-team-discussion-rail')).toBeTruthy();
      expect(screen.getByTestId('app-shell-subsession-bar').dataset.teamDiscussionLayout)
        .toBe(TEAM_DISCUSSION_LAYOUT.RIGHT);
      expect(localStorage.getItem(TEAM_DISCUSSION_LAYOUT_STORAGE_KEY)).toBeNull();
      const layout = host.parentElement!;
      expect(Array.from(layout.children).indexOf(layout.querySelector('.main')!))
        .toBeLessThan(Array.from(layout.children).indexOf(host));

      fireEvent.click(screen.getByTestId('app-shell-team-discussion-bottom'));
      await waitFor(() => expect(screen.queryByTestId('team-discussion-rail-host')).toBeNull());
      expect(JSON.parse(localStorage.getItem(TEAM_DISCUSSION_LAYOUT_STORAGE_KEY)!)).toEqual({
        version: 1,
        layout: TEAM_DISCUSSION_LAYOUT.BOTTOM,
      });

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 500 });
      window.dispatchEvent(new Event('resize'));
      await waitFor(() => expect(screen.getByTestId('app-shell-subsession-bar').dataset.teamDiscussionLayout)
        .toBe(TEAM_DISCUSSION_LAYOUT.BOTTOM));

      view.unmount();
      render(<App />);
      const refreshedWs = await getActiveWsClient();
      await act(async () => {
        refreshedWs.emit({
          type: P2P_MSG.RUN_UPDATE,
          run: {
            id: 'run-team-rail-refresh',
            status: 'running',
            current_round: 1,
            total_rounds: 1,
            total_hops: 1,
            initiator_session: 'deck_alpha_brain',
          },
        });
      });
      await screen.findByTestId('app-shell-p2p-discussion-p2p_run-team-rail-refresh');
      expect(screen.queryByTestId('team-discussion-rail-host')).toBeNull();
      expect(screen.getByTestId('app-shell-subsession-bar').dataset.teamDiscussionLayout)
        .toBe(TEAM_DISCUSSION_LAYOUT.BOTTOM);
    } finally {
      if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
    }
  }, 20_000);

  it.each([true, false])('keeps desktop preferences untouched while mobile uses its original layout (custom=%s)', async (custom) => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    const saved = JSON.stringify({ version: 1, layout: SUBSESSION_DESKTOP_LAYOUT.VERTICAL });
    const savedDockSide = JSON.stringify({ version: 1, side: SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT });
    if (custom) {
      localStorage.setItem(SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY, saved);
      localStorage.setItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY, savedDockSide);
    }
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    try {
      const { App } = await importApp();
      render(<App />);
      await screen.findByTestId('app-shell-subsession-bar');

      expect(screen.queryByTestId('app-shell-subsession-layout-toggle')).toBeNull();
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();
      expect(localStorage.getItem(SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY)).toBe(custom ? saved : null);
      expect(localStorage.getItem(SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY)).toBe(custom ? savedDockSide : null);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('restores the task panel open state, persists close across refreshes, and retires the toolbar toggle button', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem(SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY, JSON.stringify({
      version: 1,
      open: true,
      width: 584,
    }));

    const { App } = await importApp();
    const first = render(<App />);

    expect(await screen.findByRole('complementary', { name: 'supervision_task_console.title' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'supervision_task_console.toggle' })).toBeNull();
    const close = screen.getByRole('button', { name: 'common.close' });
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'supervision_task_console.title' })).toBeNull());
    expect(JSON.parse(localStorage.getItem(SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY)!).open).toBe(false);

    first.unmount();
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByRole('complementary', { name: 'supervision_task_console.title' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'supervision_task_console.toggle' })).toBeNull();
  }, 20_000);

  it('opens the session named by an all-pins navigation request', async () => {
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

    const { App } = await importApp();
    const view = render(<App />);
    await waitFor(() => expect(view.container.textContent).toContain('session-pane:deck_alpha_brain'));

    const { requestMessagePinNavigation } = await import('../src/message-pin-navigation.js');
    act(() => requestMessagePinNavigation({
      id: 'pin-beta',
      serverId: 'srv-1',
      sessionName: 'deck_beta_brain',
      eventId: 'event-beta',
      eventTs: 123,
      eventType: 'assistant.text',
      text: 'Pinned in Beta',
      createdAt: 123,
      updatedAt: 123,
    }));

    await waitFor(() => expect(view.container.textContent).toContain('session-pane:deck_beta_brain'));
  }, 20_000);

  it('opens the sub-session window named by an all-pins navigation request', async () => {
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
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));

    const { requestMessagePinNavigation } = await import('../src/message-pin-navigation.js');
    act(() => requestMessagePinNavigation({
      id: 'pin-sub',
      serverId: 'srv-1',
      sessionName: 'deck_sub_alpha_helper',
      eventId: 'event-sub',
      eventTs: 123,
      eventType: 'user.message',
      text: 'Pinned in Helper',
      createdAt: 123,
      updatedAt: 123,
    }));

    expect(await screen.findByTestId('sub-session-window-sub-1')).toBeTruthy();
  }, 20_000);

  it('writes a confirmed model projection into sub-session local state', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [{
      id: 'sub-model',
      sessionName: 'deck_sub_model_worker',
      parentSession: 'deck_alpha_brain',
      label: 'Model Worker',
      description: '',
      cwd: '/work/alpha',
      type: 'codex-sdk',
      runtimeType: 'transport',
      requestedModel: 'gpt-5.4',
      activeModel: 'gpt-5.4',
      modelDisplay: 'gpt-5.4',
      state: 'idle',
      serverId: 'srv-1',
    }];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    fireEvent.click(screen.getByText('subbar-open-sub-model'));
    fireEvent.click(await screen.findByText('sub-window-settings-sub-model'));
    const dialog = await screen.findByTestId('session-settings-dialog');
    expect(dialog.getAttribute('data-requested-model')).toBe('gpt-5.4');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings-model-confirmed' }));

    expect(updateSubLocalMock).toHaveBeenCalledWith('sub-model', expect.objectContaining({
      requestedModel: 'gpt-5.6',
      activeModel: 'gpt-5.6',
      modelDisplay: 'gpt-5.6',
    }));
  }, 20_000);

  it('clears the old main and sub-session active model as soon as a provider save succeeds', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [{
      id: 'sub-model', sessionName: 'deck_sub_model_worker', parentSession: 'deck_alpha_brain',
      label: 'Model Worker', description: '', cwd: '/work/alpha', type: 'codex-sdk',
      runtimeType: 'transport', requestedModel: 'gpt-5.4', activeModel: 'gpt-5.4',
      modelDisplay: 'gpt-5.4', state: 'idle', serverId: 'srv-1',
    }];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    const { App } = await importApp();
    render(<App />);
    const ws = await getActiveWsClient();
    await act(async () => ws.emit({
      type: 'session_list', sessions: [{ ...sessionList().sessions[0], agentType: 'codex-sdk',
        project: 'Alpha', activeModel: 'gpt-5.4', requestedModel: 'gpt-5.4', modelDisplay: 'gpt-5.4' }],
    }));
    const pane = await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(pane.getAttribute('data-active-model')).toBe('gpt-5.4');
    fireEvent.click(within(pane).getByRole('button', { name: 'pane-settings' }));
    fireEvent.click(within(await screen.findByTestId('session-settings-dialog')).getByRole('button', { name: 'settings-provider-switched' }));
    await waitFor(() => expect(pane.getAttribute('data-requested-model')).toBe('gemini-3.8-flash-high'));
    expect(pane.getAttribute('data-active-model')).toBe('');
    expect(pane.getAttribute('data-model-display')).toBe('');
    fireEvent.click(within(screen.getByTestId('session-settings-dialog')).getByRole('button', { name: 'settings-close' }));
    fireEvent.click(screen.getByText('subbar-open-sub-model'));
    fireEvent.click(await screen.findByText('sub-window-settings-sub-model'));
    fireEvent.click(within(await screen.findByTestId('session-settings-dialog')).getByRole('button', { name: 'settings-provider-switched' }));
    expect(updateSubLocalMock).toHaveBeenCalledWith('sub-model', expect.objectContaining({
      requestedModel: 'gemini-3.8-flash-high', activeModel: null, modelDisplay: null,
    }));
  }, 20_000);

  it('fronts an already-open sub-session selected from another window pin list', async () => {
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
    await waitFor(() => expect(second.getAttribute('data-active')).toBe('true'));

    const { requestMessagePinNavigation } = await import('../src/message-pin-navigation.js');
    act(() => requestMessagePinNavigation({
      id: 'pin-sub-front',
      serverId: 'srv-1',
      sessionName: 'deck_sub_alpha_helper',
      eventId: 'event-sub-front',
      eventTs: 123,
      eventType: 'assistant.text',
      text: 'Pinned in the background helper window',
      createdAt: 123,
      updatedAt: 123,
    }));

    await waitFor(() => {
      const firstNow = screen.getByTestId('sub-session-window-sub-1');
      const secondNow = screen.getByTestId('sub-session-window-sub-2');
      expect(firstNow.getAttribute('data-active')).toBe('true');
      expect(secondNow.getAttribute('data-active')).toBe('false');
      expect(Number((firstNow as HTMLElement).style.zIndex)).toBeGreaterThan(Number((secondNow as HTMLElement).style.zIndex));
    });
  }, 20_000);

  it('hides the source sub-session when its pin list navigates to a main session', async () => {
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
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));

    fireEvent.click(screen.getByText('subbar-open-sub-1'));
    expect(await screen.findByTestId('sub-session-window-sub-1')).toBeTruthy();
    fireEvent.click(screen.getByText('pane-chat-ref'));
    chatScrollMock.mockClear();

    const { requestMessagePinNavigation } = await import('../src/message-pin-navigation.js');
    act(() => requestMessagePinNavigation({
      id: 'pin-main-from-sub',
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
      eventId: 'event-main-from-sub',
      eventTs: 123,
      eventType: 'assistant.text',
      text: 'Pinned in the parent main session',
      createdAt: 123,
      updatedAt: 123,
    }, 'deck_sub_alpha_helper'));

    await waitFor(() => {
      const hiddenSource = screen.getByTestId('sub-session-window-sub-1');
      expect(hiddenSource.getAttribute('data-visible')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(chatScrollMock).not.toHaveBeenCalled();
    });
  }, 20_000);

  it('opens controlled-node management above sub-session windows and re-fronts it from the sidebar', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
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
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    const subWindow = await screen.findByTestId('sub-session-window-sub-1');
    fireEvent.click(await screen.findByText('controlled_nodes.title'));

    const panel = await screen.findByTestId('floating-panel-controlled-nodes');
    expect(panel.textContent).toContain('controlled-nodes-panel');
    const panelZ = () => Number((panel as HTMLElement).style.zIndex);
    const subZ = () => Number((subWindow as HTMLElement).style.zIndex);

    await waitFor(() => expect(panelZ()).toBeGreaterThan(subZ()));

    fireEvent.mouseDown(subWindow);
    await waitFor(() => expect(subZ()).toBeGreaterThan(panelZ()));

    fireEvent.click(screen.getByText('controlled_nodes.title'));
    await waitFor(() => expect(panelZ()).toBeGreaterThan(subZ()));

    fireEvent.click(screen.getByText('controlled-nodes-panel'));
    expect(await screen.findByText('remote-desktop-workspace')).toBeTruthy();

    const closeControlledNodes = Array.from(panel.querySelectorAll('button'))
      .find((button) => button.textContent === 'floating-close');
    expect(closeControlledNodes).toBeTruthy();
    fireEvent.click(closeControlledNodes!);
    await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
    expect(screen.getByText('remote-desktop-workspace')).toBeTruthy();
    expect(screen.getByText('remote-desktop-minimized:false')).toBeTruthy();
    fireEvent.click(screen.getByText('remote-desktop-minimize'));
    expect(await screen.findByText('remote-desktop-minimized:true')).toBeTruthy();
    fireEvent.click(screen.getByText('remote-desktop-restore'));
    expect(await screen.findByText('remote-desktop-minimized:false')).toBeTruthy();
  }, 20_000);

  it('registers desktop machine terminal above AI Desk on open/re-open and removes it from window stack on last-tab and panel close', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    fireEvent.click(await screen.findByText('controlled_nodes.title'));
    const aiDeskPanel = await screen.findByTestId('floating-panel-controlled-nodes');
    const aiDeskZ = () => Number((aiDeskPanel as HTMLElement).style.zIndex);
    await waitFor(() => expect(aiDeskZ()).toBe(7010));

    // Opening terminal while AI Desk is open registers machine-terminal at front above AI Desk (not 5110 fallback)
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    const terminalPanel = await screen.findByTestId('machine-terminal-panel');
    const terminalZ = () => Number((screen.getByTestId('machine-terminal-panel') as HTMLElement).style.zIndex);
    await waitFor(() => {
      expect(aiDeskZ()).toBe(7010);
      expect(terminalZ()).toBeGreaterThan(aiDeskZ());
    });

    // Focusing AI Desk brings AI Desk to front; re-opening terminal brings terminal back to front
    const focusAiDesk = () => {
      const btn = Array.from(aiDeskPanel.querySelectorAll('button')).find((b) => b.textContent === 'floating-focus');
      expect(btn).toBeTruthy();
      fireEvent.click(btn!);
    };
    focusAiDesk();
    await waitFor(() => expect(aiDeskZ()).toBeGreaterThan(terminalZ()));

    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    await waitFor(() => expect(terminalZ()).toBeGreaterThan(aiDeskZ()));

    // Minimizing and restoring via dock callback preserves tabs, and openMachineTerminal clears minimized
    expect(screen.getByText('machine-terminal-minimized:false')).toBeTruthy();
    fireEvent.click(screen.getByText('machine-terminal-minimize'));
    await waitFor(() => expect(screen.getByText('machine-terminal-minimized:true')).toBeTruthy());
    fireEvent.click(screen.getByText('machine-terminal-restore'));
    await waitFor(() => expect(screen.getByText('machine-terminal-minimized:false')).toBeTruthy());

    fireEvent.click(screen.getByText('machine-terminal-minimize'));
    await waitFor(() => expect(screen.getByText('machine-terminal-minimized:true')).toBeTruthy());
    focusAiDesk();
    await waitFor(() => expect(aiDeskZ()).toBeGreaterThan(terminalZ()));
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    await waitFor(() => {
      expect(screen.getByText('machine-terminal-minimized:false')).toBeTruthy();
      expect(terminalZ()).toBeGreaterThan(aiDeskZ());
    });

    // Minimizing then closing the last tab resets minimized state before next open
    fireEvent.click(screen.getByText('machine-terminal-minimize'));
    await waitFor(() => expect(screen.getByText('machine-terminal-minimized:true')).toBeTruthy());

    // Focus AI Desk above terminal, then close last tab: AI Desk rank must drop back from 7020 -> 7010 (entry removed)
    focusAiDesk();
    await waitFor(() => expect(aiDeskZ()).toBe(7020));
    fireEvent.click(screen.getByText('machine-terminal-close-tab'));
    await waitFor(() => {
      expect(screen.queryByTestId('machine-terminal-panel')).toBeNull();
      expect(aiDeskZ()).toBe(7010);
    });

    // Re-open terminal: minimized was reset to false; minimize again, focus AI Desk, then close panel directly -> resets minimized too
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    await waitFor(() => {
      expect(screen.getByText('machine-terminal-minimized:false')).toBeTruthy();
      expect(terminalZ()).toBeGreaterThan(aiDeskZ());
    });
    fireEvent.click(screen.getByText('machine-terminal-minimize'));
    await waitFor(() => expect(screen.getByText('machine-terminal-minimized:true')).toBeTruthy());
    focusAiDesk();
    await waitFor(() => expect({ ai: aiDeskZ(), term: terminalZ() }).toEqual({ ai: 7020, term: 7010 }));
    fireEvent.click(screen.getByText('machine-terminal-close'));
    await waitFor(() => {
      expect(screen.queryByTestId('machine-terminal-panel')).toBeNull();
      expect(aiDeskZ()).toBe(7010);
    });
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    await waitFor(() => expect(screen.getByText('machine-terminal-minimized:false')).toBeTruthy());
    fireEvent.click(screen.getByText('machine-terminal-close'));
    await waitFor(() => expect(screen.queryByTestId('machine-terminal-panel')).toBeNull());
    expect(terminalPanel).toBeTruthy();
  }, 20_000);

  it('reopens closed non-default zsh machine terminal tab from App entry and auto-attaches original zsh sessionId', async () => {
    const actualPanel = await vi.importActual<typeof import('../src/components/MachineTerminalPanel.js')>(
      '../src/components/MachineTerminalPanel.js',
    );
    machineTerminalHarnessState.realComponent = actualPanel.MachineTerminalPanel;
    machineTerminalHarnessState.emitConnectOnConnect = true;
    machineTerminalHarnessState.extraCapabilities = ['machine.terminal.reattach.v1'];
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBe(1));
    fireEvent.click(await screen.findByText('controlled_nodes.title'));
    await screen.findByTestId('floating-panel-controlled-nodes');

    // Open terminal on controlled node term-1 (starts on default shell)
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    const termWs1 = await waitFor(() => {
      const found = wsInstances.slice(1).find((w) => w.openMachineTerminal.mock.calls.length > 0);
      expect(found).toBeTruthy();
      return found!;
    });
    const defaultCall = termWs1.openMachineTerminal.mock.calls[0][0] as { terminalId: string; shell?: string };
    expect(defaultCall.shell).toBe('default');

    // Switch shell to zsh -> detaches default without closing, spawns new WsClient, and opens zsh
    const beforeZshCount = wsInstances.length;
    fireEvent.change(screen.getByTestId('machine-terminal-shell-select'), { target: { value: 'zsh' } });
    const termWsZsh = await waitFor(() => {
      const found = wsInstances.slice(beforeZshCount).find((w) => w.openMachineTerminal.mock.calls.length > 0);
      expect(found).toBeTruthy();
      return found!;
    });
    expect(termWs1.closeMachineTerminal).not.toHaveBeenCalled();
    const zshCall = termWsZsh.openMachineTerminal.mock.calls[0][0] as { terminalId: string; shell?: string };
    expect(zshCall.shell).toBe('zsh');
    act(() => {
      termWsZsh.emitMachineEvent?.(zshCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: zshCall.terminalId,
        sessionId: 'trm_app_zsh_1',
        shell: '/bin/zsh',
        cols: 110,
        rows: 32,
        pid: 8080,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/zsh · PID 8080'));

    // Close the terminal tab (x) -> MUST detach cleanly without closing zsh PTY
    const closeTabBtn = document.querySelector('[data-testid="machine-terminal-tab-term-1"] .machine-terminal-tab-close') as HTMLButtonElement | null;
    expect(closeTabBtn).toBeTruthy();
    fireEvent.click(closeTabBtn!);
    await waitFor(() => expect(screen.queryByTestId('machine-terminal-session-term-1')).toBeNull());
    expect(termWsZsh.closeMachineTerminal).not.toHaveBeenCalled();

    // Reopen same controlled node from ControlledNodesPanel -> restores zsh shell AND attaches trm_app_zsh_1!
    const beforeCount = wsInstances.length;
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    const termWs2 = await waitFor(() => {
      const found = wsInstances.slice(beforeCount).find((w) => w.attachMachineTerminal.mock.calls.length > 0);
      expect(found).toBeTruthy();
      return found!;
    });
    expect(termWs2.openMachineTerminal).not.toHaveBeenCalled();
    expect(termWs2.attachMachineTerminal.mock.calls[0][0]).toMatchObject({
      terminalId: zshCall.terminalId,
      sessionId: 'trm_app_zsh_1',
    });
    expect((screen.getByTestId('machine-terminal-shell-select') as HTMLSelectElement).value).toBe('zsh');
  }, 20_000);

  it('keeps mobile remote desktop workspace above earlier floating surfaces', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      fireEvent.click(screen.getByText('subbar-discussions'));
      const discussionsPanel = await screen.findByTestId('floating-panel-discussions');
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      fireEvent.click(screen.getByText('controlled-nodes-panel'));
      const remoteDesktop = await screen.findByTestId('remote-desktop-workspace');

      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        const remoteZ = Number((remoteDesktop as HTMLElement).style.zIndex);
        expect(remoteZ).toBeGreaterThan(Number((discussionsPanel as HTMLElement).style.zIndex));
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('keeps mobile remote desktop wall above earlier floating surfaces', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      fireEvent.click(screen.getByText('subbar-discussions'));
      const discussionsPanel = await screen.findByTestId('floating-panel-discussions');
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      fireEvent.click(screen.getByText('controlled-nodes-wall'));
      const wall = await screen.findByTestId('remote-desktop-wall');

      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        const wallZ = Number((wall as HTMLElement).style.zIndex);
        expect(wallZ).toBeGreaterThan(Number((discussionsPanel as HTMLElement).style.zIndex));
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('hides mobile chat chrome while remote desktop or wall is the active full-screen surface', async () => {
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
      const view = render(<App />);
      const layout = () => view.container.querySelector('.layout') as HTMLElement;

      await waitFor(() => expect(wsInstances.length).toBe(1));
      expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
      fireEvent.click(screen.getByText('subbar-open-sub-1'));
      const subWindow = await screen.findByTestId('sub-session-window-sub-1');

      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      fireEvent.click(screen.getByText('controlled-nodes-panel'));
      const remoteDesktop = await screen.findByTestId('remote-desktop-workspace');

      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(true);
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('none');
        expect(Number((remoteDesktop as HTMLElement).style.zIndex)).toBeGreaterThan(Number((subWindow as HTMLElement).style.zIndex));
      });

      fireEvent.click(screen.getByText('remote-desktop-minimize'));
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('contents');
      });
      fireEvent.click(screen.getByText('remote-desktop-restore'));
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(true);
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('none');
      });
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('contents');
      });

      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      fireEvent.click(screen.getByText('controlled-nodes-wall'));
      const wall = await screen.findByTestId('remote-desktop-wall');
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(true);
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('none');
        expect(Number((wall as HTMLElement).style.zIndex)).toBeGreaterThan(Number((subWindow as HTMLElement).style.zIndex));
      });
      fireEvent.click(screen.getByText('remote-desktop-wall-close'));
      await waitFor(() => expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false));

      const css = readStylesheetWithImports(process.cwd().split(/[\\/]/).pop() === 'web' ? 'src/styles.css' : 'web/src/styles.css');
      expect(css).toMatch(/\.layout-mobile\.layout-mobile-remote-surface-active\s*>\s*\.main\s*{[^}]*display:\s*none/s);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('opens remote control from the sidebar chevron without opening node management', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));

    const triggers = await screen.findAllByTestId('controlled-node-quick-trigger');
    expect(triggers.length).toBe(2);
    fireEvent.click(triggers[0]!);
    expect(await screen.findByText('remote-desktop-workspace')).toBeTruthy();
    expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
  }, 20_000);

  it('offers remote control once in the desktop sidebar, beside AI Desk, while retaining the toolbar entry', async () => {
    const { buildAccountScope, writeCachedDaemonCapabilities } = await import('../src/daemon-capability-cache.js');
    const { REMOTE_DESKTOP_CAPABILITY } = await import('@shared/remote-desktop.js');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    writeCachedDaemonCapabilities('srv-1', [REMOTE_DESKTOP_CAPABILITY], { accountScope: buildAccountScope('http://localhost', 'user-1') });

    const { App } = await importApp();
    const view = render(<App />);
    const ws = await getActiveWsClient();
    await act(async () => ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' }));

    const toolbar = () => view.container.querySelector('.desktop-view-toggle');
    await waitFor(() => expect(toolbar()).toBeTruthy());
    // Cached capabilities and a browser WebSocket cannot prove daemon liveness.
    expect(toolbar()!.querySelector('.daemon-remote-desktop-btn')).toBeNull();

    await act(async () => {
      // An offline daemon offers nothing, so it has to be heard from first.
      ws.emit({
        type: 'daemon.stats',
        daemonVersion: '2026.8.1',
        cpu: 1, memUsed: 1, memTotal: 2, load1: 0, load5: 0, load15: 0, uptime: 10,
      });
      ws.emitDaemonCapabilities([
        'remote.desktop.windows.installable.v1',
        'remote.desktop.windows.h264.v2',
      ]);
    });

    // The desktop layout has no daemon status bar at all, so without this the
    // button existed on mobile only.
    await waitFor(() => expect(toolbar()!.querySelector('.daemon-remote-desktop-btn')).toBeTruthy());
    // Owner request: exactly one remote-desktop button in the sidebar, placed
    // right after the AI Desk split button (not the old redundant footer one).
    const sidebarButtons = Array.from(screen.getByTestId('sidebar-panel').querySelectorAll('.daemon-remote-desktop-btn'));
    expect(sidebarButtons.length).toBe(1);
    const aiDeskGroup = screen.getByTestId('sidebar-panel').querySelector('.controlled-nodes-shortcut-group');
    expect(aiDeskGroup).toBeTruthy();
    expect(aiDeskGroup!.compareDocumentPosition(sidebarButtons[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens the linked node from the mobile toolbar after daemon offline and keeps remote control out of the sidebar footer', async () => {
    const { __resetMachinesForTests } = await import('../src/hooks/useMachines.js');
    const { MSG_DAEMON_OFFLINE } = await import('@shared/ack-protocol.js');
    const { REMOTE_DESKTOP_CAPABILITY } = await import('@shared/remote-desktop.js');
    __resetMachinesForTests();
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const loadDefault = apiFetchMock.getMockImplementation()!;
      apiFetchMock.mockImplementation(async (path: string) => path === '/api/machines' ? {
        machines: [{
          serverId: 'node-mobile', nodeId: '1000000203', refName: 'mobile-node', displayName: 'Mobile Node',
          online: true, execEnabled: true, accessRole: 'owner',
          capabilities: [REMOTE_DESKTOP_CAPABILITY], hostServerId: 'srv-1',
        }],
      } : loadDefault(path));

      const { App } = await importApp();
      const view = render(<App />);
      const ws = await getActiveWsClient();

      await act(async () => {
        // The production socket reports its connection asynchronously. The
        // test double only flips its own field, while the footer is guarded by
        // App's connection state.
        ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        ws.emit({
          type: 'daemon.stats',
          daemonVersion: '2026.9.4508-dev',
          cpu: 28, memUsed: 1, memTotal: 2, load1: 2.78, load5: 0, load15: 0, uptime: 10,
        });
        ws.emitDaemonCapabilities([
          'remote.desktop.windows.installable.v1',
          'remote.desktop.windows.h264.v2',
        ]);
      });

      await waitFor(() => expect(
        view.container.querySelector('.mobile-server-actions .daemon-remote-desktop-btn'),
      ).toBeTruthy());
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      const footer = await waitFor(() => {
        const openSidebar = view.container.querySelector('.mobile-sidebar-overlay.open');
        expect(openSidebar).toBeTruthy();
        const value = openSidebar?.querySelector('.mobile-sidebar-footer');
        expect(value).toBeTruthy();
        return value!;
      });

      expect(footer.querySelector('.daemon-remote-desktop-btn')).toBeNull();
      // Watch debug button is gated to native iOS/Watch only and must stay hidden on Android/web.
      expect(footer.querySelector('.mobile-sidebar-watch-sync')).toBeNull();
      expect(footer.querySelector('.mobile-sidebar-daemon-status')?.textContent).toContain('CPU 28% · Load 2.78');
      fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
      await act(async () => ws.emit({ type: MSG_DAEMON_OFFLINE }));
      const linked = view.container.querySelector('.mobile-server-actions .daemon-remote-desktop-btn');
      expect(linked?.getAttribute('title')).toBe('remote_desktop.daemon_control_linked');
      fireEvent.click(linked!);
      expect((await screen.findByTestId('remote-desktop-workspace')).getAttribute('data-active-tab')).toBe('node-mobile');
    } finally {
      __resetMachinesForTests();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20_000);

  it('keeps the daemon numbers when liveness-only and number-less frames arrive, and shows the busy hint from liveness', async () => {
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      const ws = await getActiveWsClient();
      const footerStatus = async () => {
        if (!view.container.querySelector('.mobile-sidebar-overlay.open')) {
          fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        }
        return waitFor(() => {
          const node = view.container.querySelector('.mobile-sidebar-overlay.open .mobile-sidebar-daemon-status');
          expect(node).toBeTruthy();
          return node!;
        });
      };

      await act(async () => {
        ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        // Liveness before any full stats: placeholders, never NaN.
        ws.emit({ type: 'daemon.liveness', daemonVersion: '2026.9.4508-dev', mainEventLoopLagMs: 3, mainEventLoopBlockedMs: 40, mainEventLoopBusy: false });
      });
      const early = (await footerStatus()).textContent ?? '';
      expect(early).toContain('CPU — · Load —');
      expect(early).not.toContain('NaN');

      await act(async () => {
        ws.emit({
          type: 'daemon.stats',
          daemonVersion: '2026.9.4508-dev',
          cpu: 28, memUsed: 1, memTotal: 2, load1: 2.78, load5: 0, load15: 0, uptime: 10,
        });
      });
      await waitFor(async () => expect((await footerStatus()).textContent).toContain('CPU 28% · Load 2.78'));

      // The link worker reports the main thread stuck: the hint appears, the
      // numbers stay.
      await act(async () => {
        ws.emit({ type: 'daemon.liveness', daemonVersion: '2026.9.4508-dev', mainEventLoopLagMs: 5, mainEventLoopBlockedMs: 30_000, mainEventLoopBusy: true });
      });
      await waitFor(async () => expect((await footerStatus()).textContent).toContain('CPU 28% · Load 2.78 · Busy 30000ms'));

      // What an older server sent for the same heartbeat: stats with no numbers.
      await act(async () => {
        ws.emit({ type: 'daemon.stats', daemonVersion: '2026.9.4508-dev' });
      });
      const after = (await footerStatus()).textContent ?? '';
      expect(after).toContain('CPU 28% · Load 2.78 · Busy 30000ms');
      expect(after).not.toContain('NaN');

      // Recovery is reported by the next liveness frame.
      await act(async () => {
        ws.emit({ type: 'daemon.liveness', daemonVersion: '2026.9.4508-dev', mainEventLoopLagMs: 2, mainEventLoopBlockedMs: 10, mainEventLoopBusy: false });
      });
      await waitFor(async () => {
        const text = (await footerStatus()).textContent ?? '';
        expect(text).toContain('CPU 28% · Load 2.78');
        expect(text).not.toContain('Busy');
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20_000);

  it('keeps the mobile server menu available on wide-viewport Android browsers', async () => {
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);

      await waitFor(() => expect(wsInstances.length).toBe(1));
      expect(view.container.querySelector('.layout')?.classList.contains('layout-mobile')).toBe(true);
      expect(view.container.querySelector('[title="sharedContext.management.title"]')).toBeTruthy();
      expect(view.container.querySelector('[title="sharedContext.diagnostics.title"]')).toBeNull();
      expect(view.container.textContent).not.toContain('DBG');
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);

      const controlledNodesButton = await screen.findByRole('button', { name: 'controlled_nodes.title' });
      expect(controlledNodesButton.classList.contains('mobile-server-menu-controlled-nodes')).toBe(true);
      fireEvent.click(controlledNodesButton);

      const panel = await screen.findByTestId('floating-panel-controlled-nodes');
      expect(panel.textContent).toContain('controlled-nodes-panel');
      expect(view.container.querySelector('.mobile-server-menu')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20_000);

  it('keeps the final server reachable in a long narrow mobile menu', async () => {
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    const servers = Array.from({ length: 24 }, (_, index) => ({
      id: `srv-${index + 1}`,
      name: index === 0 ? 'Alpha Server' : `Server ${index + 1}`,
      status: 'online',
      lastHeartbeatAt: Date.now(),
      createdAt: Date.now(),
      daemonVersion: '2026.5.11',
    }));
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers };
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    try {
      const { App } = await importApp();
      const view = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);

      const menuPanel = await waitFor(() => {
        const panel = view.container.querySelector('.mobile-server-menu');
        expect(panel).toBeTruthy();
        return panel as HTMLElement;
      });
      const menu = within(menuPanel).getByText('Server 24');
      expect(menuPanel.querySelectorAll('.mobile-server-menu-item')).toHaveLength(26);

      Object.defineProperties(menuPanel, {
        clientHeight: { configurable: true, value: 228 },
        scrollHeight: { configurable: true, value: 1_200 },
      });
      menuPanel.scrollTop = menuPanel.scrollHeight - menuPanel.clientHeight;
      fireEvent.scroll(menuPanel);
      expect(menuPanel.scrollTop + menuPanel.clientHeight).toBe(menuPanel.scrollHeight);
      expect(menuPanel.contains(menu)).toBe(true);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20_000);

  it('refreshes the session list when the daemon reconnects behind an open browser socket', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();

    ws.requestSessionList.mockClear();
    await act(async () => {
      ws.emit({ type: 'daemon.reconnected' });
    });

    expect(ws.requestSessionList).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('releases a main session stuck "working" when the daemon answers an append with the stale-turn error (older daemon), and leaves an accepted ack alone', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    const ws = await getActiveWsClient();
    await act(async () => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'deck_alpha_brain',
          project: 'Alpha',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'running',
          runtimeType: 'transport',
        }],
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-session-state')).toBe('running');
    });

    // The new daemon hands a deferred append to the session queue and acks it
    // as accepted: that must not flip anything.
    await act(async () => {
      ws.emit({ type: 'command.ack', commandId: 'append-1', status: 'accepted', session: 'deck_alpha_brain' });
    });
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-session-state')).toBe('running');

    // An older daemon still answers with the stale-turn error. The browser must
    // not stay "working" with queued rows behind a turn that is gone.
    ws.requestSessionList.mockClear();
    await act(async () => {
      ws.emit({
        type: 'command.ack',
        commandId: 'append-2',
        status: 'error',
        error: 'The active turn already finished',
        session: 'deck_alpha_brain',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-session-state')).toBe('idle');
    });
    expect(ws.requestSessionList).toHaveBeenCalled();
  }, 20_000);

  describe('the last opened tab of each server is restored (per-server memory)', () => {
    const SERVERS = ['srv-1', 'srv-2'] as const;
    const SESSIONS: Record<string, string[]> = {
      'srv-1': ['deck_alpha_brain', 'deck_alpha_notes', 'deck_alpha_review'],
      'srv-2': ['deck_gamma_brain', 'deck_gamma_ops'],
    };

    function listFor(serverId: string) {
      return SESSIONS[serverId].map((name) => ({
        name,
        project_name: name.replace(/^deck_/, '').split('_')[0],
        role: 'brain',
        agent_type: 'codex-sdk',
        agent_version: '5.0',
        state: 'running',
        project_dir: `/work/${name}`,
        runtime_type: 'process',
        label: name,
        description: 'tab',
      }));
    }

    function installApi(overrides: {
      sessions?: (serverId: string) => Promise<unknown> | undefined;
      rename?: (serverId: string) => Promise<unknown>;
    } = {}) {
      apiFetchMock.mockImplementation(async (path: string, init?: { signal?: AbortSignal }) => {
        // A real page reload destroys the old document and aborts its requests;
        // honoring the signal keeps an unmounted instance from acting late.
        const settle = async <T,>(value: T | Promise<T>): Promise<T> => {
          const result = await value;
          if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
          return result;
        };
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return {
            ...serverList(),
            servers: SERVERS.map((id) => ({
              id, name: `Server ${id}`, status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11',
            })),
          };
        }
        const match = /^\/api\/server\/([^/]+)\/sessions$/.exec(path);
        if (match) {
          const custom = overrides.sessions?.(match[1]!);
          if (custom) return settle(custom);
          return settle({ sessions: listFor(match[1]!) });
        }
        const renameMatch = /^\/api\/server\/([^/]+)\/name$/.exec(path);
        if (renameMatch && overrides.rename) return overrides.rename(renameMatch[1]!);
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
    }

    function seedLogin(serverId: string) {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', serverId);
    }

    /** A full page reload keeps the URL hash and both storages, and nothing else. */
    async function reloadApp(App: () => any) {
      cleanup();
      wsInstances.length = 0;
      return render(<App />);
    }

    /** The one main session the app currently has selected. */
    const activePaneName = (): string | null => {
      const active = Array.from(document.querySelectorAll('[data-testid^="session-pane-"][data-is-active="true"]'));
      expect(active.length).toBeLessThanOrEqual(1);
      return active[0]?.getAttribute('data-testid')?.replace('session-pane-', '') ?? null;
    };
    const expectActive = async (name: string) => {
      await waitFor(() => expect(activePaneName()).toBe(name));
    };

    it('switching to another server and back returns to the last opened tab, each server remembering its own', async () => {
      seedLogin('srv-1');
      installApi();
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_alpha_brain');
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_notes'));
      await expectActive('deck_alpha_notes');

      // Away to srv-2 (the app reloads into it) and open ITS second tab.
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await reloadApp(App);
      await expectActive('deck_gamma_brain');
      fireEvent.click(screen.getByText('tabs-select-deck_gamma_ops'));
      await expectActive('deck_gamma_ops');

      // Back to srv-1: its last tab, not its first / Brain.
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await reloadApp(App);
      await expectActive('deck_alpha_notes');

      // And srv-2 still remembers its own.
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await reloadApp(App);
      await expectActive('deck_gamma_ops');
    }, 30_000);

    it('a plain reload with no hash returns to the last tab of the remembered server', async () => {
      seedLogin('srv-1');
      installApi();
      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_review'));
      await expectActive('deck_alpha_review');

      history.replaceState(null, '', window.location.pathname);
      sessionStorage.clear(); // a brand-new browser tab / returning from the background
      await reloadApp(App);

      await expectActive('deck_alpha_review');
    }, 30_000);

    it('restores the last tab even when the REST list fails and only the websocket session_list arrives', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_review');
      installApi({ sessions: () => Promise.reject(new Error('rest unavailable')) });
      const { App } = await importApp();
      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      const ws = wsInstances[0];
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: listFor('srv-1').map((s) => ({
            name: s.name, project: s.project_name, role: 'brain', agentType: 'codex-sdk', state: 'running', runtimeType: 'process',
          })),
        });
      });

      await expectActive('deck_alpha_review');
    }, 30_000);

    const wsSessionList = (serverId: string) => ({
      type: 'session_list',
      sessions: listFor(serverId).map((row) => ({
        name: row.name, project: row.project_name, role: 'brain', agentType: 'codex-sdk', state: 'running', runtimeType: 'process',
      })),
    });

    it('a server-only hash (what a server switch writes) with a failed REST list still restores the tab from the websocket list', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_review');
      history.replaceState(null, '', '#/srv-1');
      installApi({ sessions: () => Promise.reject(new Error('rest unavailable')) });
      const { App } = await importApp();
      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      expect(activePaneName()).toBeNull();

      await act(async () => { wsInstances[0].emit(wsSessionList('srv-1')); });

      await expectActive('deck_alpha_review');
      // Restoring is not a new choice: the memory is untouched and still correct.
      expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_alpha_review');
    }, 30_000);

    it('booting into a server before its tab is resolved never erases the remembered tab', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_notes');
      history.replaceState(null, '', '#/srv-1');
      let releaseRest!: () => void;
      const restGate = new Promise<void>((resolve) => { releaseRest = resolve; });
      installApi({ sessions: async () => { await restGate; return { sessions: listFor('srv-1') }; } });
      const { App } = await importApp();
      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Nothing is selected yet; the memory must survive this window.
      expect(activePaneName()).toBeNull();
      expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_alpha_notes');

      await act(async () => { releaseRest(); await Promise.resolve(); });
      await expectActive('deck_alpha_notes');
    }, 30_000);

    it('leaving a server with nothing selected keeps what was remembered for it', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_notes');
      history.replaceState(null, '', '#/srv-1');
      installApi({ sessions: () => new Promise(() => { /* never resolves: still loading */ }) });
      const { App } = await importApp();
      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      // The daemon reports no tab at all (e.g. it is still starting): nothing to select.
      await act(async () => { wsInstances[0].emit({ type: 'session_list', sessions: [] }); });
      expect(activePaneName()).toBeNull();

      fireEvent.click(await screen.findByText('server-select-srv-2'));

      expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_alpha_notes');
    }, 30_000);

    it('a fallback tab is shown but never recorded as the last tab; the remembered one returns when it exists again', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_gone');
      installApi();
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_alpha_brain'); // explicit fallback, no error
      expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_alpha_gone');

      // The tab comes back (e.g. the session was recreated): it is restored.
      SESSIONS['srv-1'] = ['deck_alpha_brain', 'deck_alpha_gone', 'deck_alpha_review'];
      try {
        // Later, in a fresh browser tab (no hash / tab route): the memory decides.
        history.replaceState(null, '', window.location.pathname);
        sessionStorage.clear();
        await reloadApp(App);
        await expectActive('deck_alpha_gone');
      } finally {
        SESSIONS['srv-1'] = ['deck_alpha_brain', 'deck_alpha_notes', 'deck_alpha_review'];
      }
    }, 30_000);

    it('migrates an older build\'s single global tab: it becomes the server\'s memory and survives a server switch', async () => {
      seedLogin('srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_review'); // all an older build ever stored
      installApi();
      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_review');
      expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_alpha_review');

      fireEvent.click(screen.getByText('server-select-srv-2'));
      await reloadApp(App);
      await expectActive('deck_gamma_brain');
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await reloadApp(App);
      await expectActive('deck_alpha_review');
    }, 30_000);

    it('a global tab left by ANOTHER server is ignored when the server being entered does not have it', async () => {
      seedLogin('srv-2');
      localStorage.setItem('rcc_session', 'deck_alpha_review'); // belongs to srv-1
      installApi();
      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_gamma_brain');
      expect(localStorage.getItem(serverSessionStorageKey('srv-2'))).toBeNull(); // the fallback is not remembered
    }, 30_000);

    it('entering with no server selected returns to the last server and tab instead of the most recently active one', async () => {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      // No rcc_server (e.g. after a re-login): the remembered-tab index knows where the user was.
      localStorage.setItem(serverSessionStorageKey('srv-2'), 'deck_gamma_ops');
      localStorage.setItem('rcc_session_index_v1', JSON.stringify(['srv-2', 'srv-1']));
      installApi();
      const baseApi = apiFetchMock.getMockImplementation()!;
      apiFetchMock.mockImplementation(async (path: string, init?: { signal?: AbortSignal }) => {
        if (path.startsWith('/api/watch/sessions')) {
          const serverId = new URL(path, 'http://x').searchParams.get('serverId');
          // srv-1 has the freshest activity; srv-2's remembered tab is older.
          return serverId === 'srv-1'
            ? { sessions: [{ serverId, sessionName: 'deck_alpha_review', previewUpdatedAt: Date.now() }] }
            : { sessions: [{ serverId, sessionName: 'deck_gamma_ops', previewUpdatedAt: Date.now() - 86_400_000 }, { serverId, sessionName: 'deck_gamma_brain', previewUpdatedAt: Date.now() - 90_000_000 }] };
        }
        return baseApi(path, init);
      });
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_gamma_ops');
      expect(localStorage.getItem('rcc_server')).toBe('srv-2');
    }, 30_000);

    it('a tab the user clicked before the late restore finished is not overridden by it', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_review');
      let releaseRest!: () => void;
      const restGate = new Promise<void>((resolve) => { releaseRest = resolve; });
      installApi({
        sessions: async () => { await restGate; return { sessions: listFor('srv-1') }; },
      });
      const { App } = await importApp();
      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      const ws = wsInstances[0];
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: listFor('srv-1').map((s) => ({
            name: s.name, project: s.project_name, role: 'brain', agentType: 'codex-sdk', state: 'running', runtimeType: 'process',
          })),
        });
      });

      // The tabs are visible; the user picks one before the REST restore lands.
      fireEvent.click(await screen.findByText('tabs-select-deck_alpha_notes'));
      await expectActive('deck_alpha_notes');
      await act(async () => { releaseRest(); await Promise.resolve(); });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(activePaneName()).toBe('deck_alpha_notes');
      expect(localStorage.getItem(serverSessionStorageKey('srv-1'))).toBe('deck_alpha_notes');
    }, 30_000);

    it('switches owned servers in-app without reloading, preserves loading spinner while sessions load, and restores each server tab', async () => {
      seedLogin('srv-1');
      let releaseSrv2!: () => void;
      const srv2Gate = new Promise<void>((resolve) => { releaseSrv2 = resolve; });
      installApi({
        sessions: async (serverId) => {
          if (serverId === 'srv-2') {
            await srv2Gate;
          }
          return { sessions: listFor(serverId) };
        },
      });
      const { App } = await importApp();
      const view = render(<App />);

      await expectActive('deck_alpha_brain');
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_notes'));
      await expectActive('deck_alpha_notes');
      expect(wsInstances.length).toBe(1);

      // Switch to srv-2 in-app (no reloadApp): ws1 disconnects, ws2 starts, shell stays interactive, loading spinner shows while srv-2 REST/WS loads
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await waitFor(() => {
        expect(wsInstances[0].disconnect).toHaveBeenCalledTimes(1);
        expect(wsInstances.length).toBe(2);
      });
      expect(screen.getByTestId('server-icon-bar')).toBeTruthy();
      expect(screen.queryByText('common.reconnecting')).toBeNull();
      expect(activePaneName()).toBeNull();
      expect(view.container.querySelector('.spinner')).toBeTruthy();

      await act(async () => {
        releaseSrv2();
        await Promise.resolve();
      });
      await expectActive('deck_gamma_brain');
      expect(view.container.querySelector('.spinner')).toBeNull();

      fireEvent.click(screen.getByText('tabs-select-deck_gamma_ops'));
      await expectActive('deck_gamma_ops');

      // Switch back to srv-1 in-app -> restores remembered deck_alpha_notes
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await waitFor(() => expect(wsInstances[1].disconnect).toHaveBeenCalledTimes(1));
      await expectActive('deck_alpha_notes');
    }, 30_000);

    it('renames an owned sidebar server in-app when window.prompt is unavailable', async () => {
      vi.stubGlobal('prompt', undefined);
      try {
        seedLogin('srv-1');
        installApi();
        const { App } = await importApp();
        render(<App />);
        await expectActive('deck_alpha_brain');

        fireEvent.contextMenu(screen.getByTestId('server-icon-srv-1'));
        fireEvent.click(screen.getByText('server-menu-rename'));
        const dialog = screen.getByRole('dialog', { name: 'server.rename_title' });
        const textbox = within(dialog).getByRole<HTMLInputElement>('textbox');
        expect(textbox.value).toBe('Server srv-1');
        fireEvent.input(textbox, { target: { value: '  Build host  ' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));

        await waitFor(() => {
          expect(apiFetchMock).toHaveBeenCalledWith('/api/server/srv-1/name', {
            method: 'PATCH',
            body: JSON.stringify({ name: 'Build host' }),
          });
          expect(screen.getByTestId('server-icon-srv-1').textContent).toContain('Build host');
          expect(localStorage.getItem('rcc_server_name')).toBe('Build host');
          expect(screen.queryByRole('dialog', { name: 'server.rename_title' })).toBeNull();
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }, 20_000);

    it('keeps the newly selected server name when an earlier sidebar rename settles', async () => {
      seedLogin('srv-1');
      let finishRename!: (value: unknown) => void;
      installApi({ rename: () => new Promise((resolve) => { finishRename = resolve; }) });
      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');

      fireEvent.contextMenu(screen.getByTestId('server-icon-srv-1'));
      fireEvent.click(screen.getByText('server-menu-rename'));
      const dialog = screen.getByRole('dialog', { name: 'server.rename_title' });
      fireEvent.input(within(dialog).getByRole('textbox'), { target: { value: 'Renamed host' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));

      fireEvent.click(screen.getByTestId('server-icon-srv-2'));
      await expectActive('deck_gamma_brain');
      await act(async () => { finishRename({ ok: true }); });

      expect(localStorage.getItem('rcc_server_name')).toBe('Server srv-2');
      await waitFor(() => expect(screen.getByTestId('server-icon-srv-1').textContent).toContain('Renamed host'));
    }, 20_000);

    it('opens fixed server collaboration for the non-selected sidebar server', async () => {
      seedLogin('srv-1');
      installApi();
      listManagedSharesForServerMock.mockResolvedValue([{
        id: 'share-for-srv-1',
        role: 'viewer',
        status: 'active',
        target: { kind: 'server', serverId: 'srv-1' },
      }]);
      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');

      fireEvent.contextMenu(screen.getByTestId('server-icon-srv-2'));
      fireEvent.click(screen.getByText('server-menu-share'));
      const dialog = screen.getByTestId('share-session-dialog');
      expect(dialog.getAttribute('data-server-id')).toBe('srv-2');
      expect(dialog.getAttribute('data-tab-label')).toBe('Server srv-2');
      expect(JSON.parse(dialog.getAttribute('data-fixed-target')!)).toEqual({ kind: 'server', serverId: 'srv-2' });
      expect(dialog.getAttribute('data-shares-loaded')).toBe('false');
      expect(dialog.getAttribute('data-shares-count')).toBe('0');
      expect(localStorage.getItem('rcc_server')).toBe('srv-1');
      expect(activePaneName()).toBe('deck_alpha_brain');
    }, 20_000);

    it('resets subSessions, pendingQuestion, daemonStats, and context menu cleanly across server switch', async () => {
      seedLogin('srv-1');
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [{
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_1',
        parentSession: 'deck_alpha_brain',
        label: 'Helper 1',
        type: 'codex-sdk',
        state: 'running',
      }];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      installApi();
      const { App } = await importApp();
      const view = render(<App />);

      await expectActive('deck_alpha_brain');
      const ws1 = await getActiveWsClient();

      // Surface server-1 sub-session, ask-question card, daemon stats, and server context menu
      expect(screen.getByText('subbar-open-sub-1')).toBeTruthy();
      fireEvent.click(screen.getByText('server-menu'));
      expect(screen.getByText('server-context-menu')).toBeTruthy();

      await act(async () => {
        ws1.emit({
          type: 'timeline.event',
          event: {
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: {
              toolUseId: 'q-srv-1',
              questions: [{ header: 'H1', question: 'Question on srv-1?', options: [] }],
            },
          },
        });
        ws1.emit({
          type: DAEMON_STATS_MSG,
          daemonVersion: '2026.5.99',
          uptimeSec: 120,
          cpuPct: 12,
          memUsedMb: 256,
          memTotalMb: 1024,
        });
      });
      expect(screen.getByText('Question on srv-1?')).toBeTruthy();

      // Switch to srv-2 while loadedServerId still points to srv-1: old server state must vanish immediately
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await waitFor(() => expect(ws1.disconnect).toHaveBeenCalled());
      expect(screen.queryByText('Question on srv-1?')).toBeNull();
      expect(screen.queryByText('server-context-menu')).toBeNull();
      expect(screen.queryByText('subbar-open-sub-1')).toBeNull();
      expect(view.container.querySelector('.daemon-stats-card')).toBeNull();
    }, 30_000);

    it('skips InternalMainApp re-renders on numeric daemon.stats heartbeats while updating leaf stats and metadata changes', async () => {
      const { options } = await import('preact');
      seedLogin('srv-1');
      installApi();
      const { App } = await importApp();
      const view = render(<App />);

      await expectActive('deck_alpha_brain');
      const ws = await getActiveWsClient();

      // Warm up online status, heartbeat timestamp, and daemonStatsMeta.
      await act(async () => {
        ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        ws.emit({
          type: DAEMON_STATS_MSG,
          daemonVersion: '2026.5.99',
          latestDaemonVersion: '2026.5.99',
          cpu: 12,
          memUsed: 256,
          memTotal: 1024,
          load1: 0.5,
          load5: 0.4,
          load15: 0.3,
          uptime: 120,
          autoUpgrade: null,
        });
      });

      await waitFor(() => {
        expect(view.container.querySelector('.sidebar-stats')?.textContent).toContain('CPU 12%');
      });
      expect(view.container.querySelector('.daemon-upgrade-icon')).toBeNull();

      // Instrument Preact's public diffed hook to count InternalMainApp renders.
      let rootRenders = 0;
      const prevDiffed = options.diffed;
      options.diffed = (vnode) => {
        if (typeof vnode.type === 'function' && vnode.type.name === 'InternalMainApp') {
          rootRenders += 1;
        }
        prevDiffed?.(vnode);
      };

      try {
        // Pure numeric heartbeats within SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS:
        // root must stay idle while the visible desktop sidebar leaf reflects fresh numbers.
        await act(async () => {
          ws.emit({
            type: DAEMON_STATS_MSG,
            daemonVersion: '2026.5.99',
            latestDaemonVersion: '2026.5.99',
            cpu: 25,
            memUsed: 512,
            memTotal: 1024,
            load1: 1.2,
            load5: 0.8,
            load15: 0.5,
            uptime: 130,
            autoUpgrade: null,
          });
          ws.emit({
            type: DAEMON_STATS_MSG,
            daemonVersion: '2026.5.99',
            latestDaemonVersion: '2026.5.99',
            cpu: 48,
            memUsed: 768,
            memTotal: 1024,
            load1: 2.4,
            load5: 1.5,
            load15: 1.0,
            uptime: 140,
            autoUpgrade: null,
          });
          ws.emit({
            type: DAEMON_STATS_MSG,
            daemonVersion: '2026.5.99',
            latestDaemonVersion: '2026.5.99',
            cpu: 77,
            memUsed: 900,
            memTotal: 1024,
            load1: 3.6,
            load5: 2.2,
            load15: 1.4,
            uptime: 150,
            autoUpgrade: null,
          });
        });

        expect(rootRenders).toBe(0);
        await waitFor(() => {
          expect(view.container.querySelector('.sidebar-stats')?.textContent).toContain('CPU 77%');
        });

        // Upgrade metadata change MUST still trigger a root render and refresh DaemonStatusCard.
        const { CONTROLLED_NODE_UPGRADE_STATUS } = await import('@shared/daemon-upgrade.js');
        await act(async () => {
          ws.emit({
            type: DAEMON_STATS_MSG,
            daemonVersion: '2026.5.99',
            latestDaemonVersion: '2026.6.0',
            cpu: 77,
            memUsed: 900,
            memTotal: 1024,
            load1: 3.6,
            load5: 2.2,
            load15: 1.4,
            uptime: 160,
            autoUpgrade: {
              status: CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
              reason: 'p2p_running',
              targetVersion: '2026.6.0',
              nextRetryAt: 123_456,
            },
          });
        });

        expect(rootRenders).toBeGreaterThan(0);
        const upgradeBtn = await waitFor(() => {
          const btn = view.container.querySelector('.daemon-upgrade-icon');
          expect(btn).toBeTruthy();
          return btn!;
        });
        fireEvent.click(upgradeBtn);
        await waitFor(() => {
          expect(view.container.querySelector('.daemon-status-card-content')?.textContent).toContain('v2026.6.0');
          expect(view.container.querySelector('.daemon-auto-upgrade-state')).toBeTruthy();
        });
      } finally {
        options.diffed = prevDiffed;
      }
    }, 30_000);

    it('does not render or flash the desktop vertical rail with zero or unsettled sub-sessions across session and server switches', async () => {
      seedLogin('srv-1');
      useSubSessionsState.loadedServerId = null;
      useSubSessionsState.subSessions = [{
        id: 'sub-unsettled',
        sessionName: 'deck_sub_alpha_unsettled',
        parentSession: 'deck_alpha_brain',
        label: 'Unsettled Helper',
        type: 'codex-sdk',
        state: 'idle',
      }];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      let gateSrv2Sessions = false;
      let releaseSrv2Sessions!: () => void;
      const srv2SessionsGate = new Promise<void>((resolve) => { releaseSrv2Sessions = resolve; });
      installApi({
        sessions: async (serverId) => {
          if (gateSrv2Sessions && serverId === 'srv-2') await srv2SessionsGate;
          return { sessions: listFor(serverId) };
        },
      });

      const { App } = await importApp();
      const view = render(<App />);

      await expectActive('deck_alpha_brain');
      // Unsettled server scope (loadedServerId === null) must never render the vertical rail host
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();

      // Settling with 0 visible sub-sessions also keeps the vertical rail host unmounted
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      view.rerender(<App />);
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();

      // Creating a stable sub-session mounts the vertical rail host cleanly
      useSubSessionsState.subSessions = [{
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_1',
        parentSession: 'deck_alpha_brain',
        label: 'Helper 1',
        type: 'codex-sdk',
        state: 'running',
      }];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      view.rerender(<App />);
      expect(await screen.findByTestId('subsession-vertical-rail-host')).toBeTruthy();
      expect(screen.getByTestId('app-shell-subsession-vertical-rail')).toBeTruthy();

      // Switching sessions on the same server to a session with 0 sub-sessions unmounts the rail immediately
      useSubSessionsState.visibleSubSessions = [];
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_notes'));
      await expectActive('deck_alpha_notes');
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();

      // Switching back to deck_alpha_brain mounts it again, then switching to srv-2 never flashes even while loadedServerId is stale/null
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await expectActive('deck_alpha_brain');
      expect(await screen.findByTestId('subsession-vertical-rail-host')).toBeTruthy();

      // Switching to srv-2 while sessions API is still pending (activeSession === null) must never flash the rail,
      // even if listSubSessions resolves first (loadedServerId === 'srv-2' with rawVisibleSubSessions non-empty)
      gateSrv2Sessions = true;
      fireEvent.click(screen.getByText('server-select-srv-2'));
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      useSubSessionsState.loadedServerId = 'srv-2';
      view.rerender(<App />);
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();

      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      releaseSrv2Sessions();
      await expectActive('deck_gamma_brain');
      expect(screen.queryByTestId('subsession-vertical-rail-host')).toBeNull();
      expect(screen.queryByTestId('app-shell-subsession-vertical-rail')).toBeNull();
    }, 30_000);

    it('gates auto-shell bootstrap on authoritativeLoadedServerId, passes autoBootstrap, and avoids duplicate creates across rerenders and server roundtrips', async () => {
      seedLogin('srv-1');
      let resolveCreate!: (val: any) => void;
      const pendingCreate = new Promise<any>((resolve) => { resolveCreate = resolve; });
      const createMock = vi.fn().mockReturnValueOnce(pendingCreate);
      useSubSessionsState.createMock = createMock;
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.authoritativeLoadedServerId = null;
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      installApi();

      const { App } = await importApp();
      const view = render(<App />);

      await expectActive('deck_alpha_brain');
      const ws1 = await getActiveWsClient();
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });
      await new Promise((r) => setTimeout(r, 20));
      // Optimistic cache hit (loadedServerId === 'srv-1', authoritativeLoadedServerId === null) must NOT auto-create Sh1
      expect(createMock).not.toHaveBeenCalled();

      // Once authoritative load confirms empty visibleSubSessions on srv-1, auto-bootstrap fires once with autoBootstrap: true
      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      view.rerender(<App />);
      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
      expect(createMock).toHaveBeenCalledWith('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true, rethrowRetryable: true });

      // While first auto-create is still in-flight, rerendering App must not duplicate createSubSession
      view.rerender(<App />);
      await new Promise((r) => setTimeout(r, 20));
      expect(createMock).toHaveBeenCalledTimes(1);

      resolveCreate(null);
      await act(async () => { await Promise.resolve(); });

      // Switch to srv-2 (already has an existing worker sub-session -> no auto-create)
      useSubSessionsState.loadedServerId = 'srv-2';
      useSubSessionsState.authoritativeLoadedServerId = 'srv-2';
      useSubSessionsState.subSessions = [{
        id: 'gamma-sub-1',
        sessionName: 'deck_sub_gamma_1',
        parentSession: 'deck_gamma_brain',
        label: 'Cx1',
        type: 'codex-sdk',
        state: 'running',
      }];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await expectActive('deck_gamma_brain');
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      const ws2 = await getActiveWsClient();
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });
      expect(createMock).toHaveBeenCalledTimes(1);

      // Switch back to srv-1 with initially stale empty cache (authoritativeLoadedServerId: null), then resolve existing sub-session:
      // must NOT create a duplicate shell while waiting or after resolving!
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.authoritativeLoadedServerId = null;
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await expectActive('deck_alpha_brain');
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(3));
      const ws3 = await getActiveWsClient();
      await act(async () => {
        ws3.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(createMock).toHaveBeenCalledTimes(1);

      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [{
        id: 'alpha-sub-1',
        sessionName: 'deck_sub_alpha_1',
        parentSession: 'deck_alpha_brain',
        label: 'Sh1',
        type: 'shell',
        state: 'running',
      }];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      view.rerender(<App />);
      await new Promise((r) => setTimeout(r, 20));
      expect(createMock).toHaveBeenCalledTimes(1);
    }, 30_000);

    it('recovers empty-session auto-shell on daemon.reconnected after retryable 503 failure without duplicating while waiting, and cancels pending retry on session switch', async () => {
      seedLogin('srv-1');
      const retryErr = Object.assign(new Error('subsession_start_unavailable'), { status: 503 });
      const createdSub = {
        id: 'alpha-sub-recovered',
        sessionName: 'deck_sub_alpha_rec',
        parentSession: 'deck_alpha_brain',
        label: 'Sh1',
        type: 'shell',
        state: 'running',
      };
      const createMock = vi.fn()
        .mockRejectedValueOnce(retryErr)
        .mockResolvedValueOnce(createdSub);
      useSubSessionsState.createMock = createMock;
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      installApi();

      const { App } = await importApp();
      const view = render(<App />);

      await expectActive('deck_alpha_brain');
      const ws1 = await getActiveWsClient();
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });

      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));

      // Unrelated rerenders while waiting for retry timer or daemon.reconnected must not stampede
      view.rerender(<App />);
      await new Promise((r) => setTimeout(r, 20));
      expect(createMock).toHaveBeenCalledTimes(1);

      // Daemon reconnects while still on the empty alpha session -> retries cleanly and succeeds
      await act(async () => {
        ws1.emit({ type: 'daemon.reconnected' });
      });
      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));

      // Switch to server 2 (empty), let it fail with 503 -> schedules timer -> immediately switch back to srv-1
      // before 1000ms timer fires; pending retry for srv-2 must be cancelled and never fire for srv-2!
      createMock.mockRejectedValueOnce(retryErr);
      useSubSessionsState.loadedServerId = 'srv-2';
      useSubSessionsState.authoritativeLoadedServerId = 'srv-2';
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await expectActive('deck_gamma_brain');
      const ws2 = await getActiveWsClient();
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });
      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(3));

      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [createdSub];
      useSubSessionsState.visibleSubSessions = [createdSub];
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await expectActive('deck_alpha_brain');
      await new Promise((r) => setTimeout(r, 1_150));
      expect(createMock).toHaveBeenCalledTimes(3);
    }, 30_000);

    it('closes mobile sidebar and mobile server menu immediately when switching servers on mobile', async () => {
      const originalUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        seedLogin('srv-1');
        installApi();
        const { App } = await importApp();
        const view = render(<App />);

        await expectActive('deck_alpha_brain');
        fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        ensureMobileSidebarServerListExpanded(view.container);

        const mobileSrv2 = Array.from(view.container.querySelectorAll('.mobile-sidebar-panel .server-item'))
          .find((el) => el.textContent?.includes('Server srv-2')) as HTMLElement;
        expect(mobileSrv2).toBeTruthy();
        fireEvent.click(mobileSrv2);

        await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull());
        await expectActive('deck_gamma_brain');

        // Also verify MobileServerMenu closes immediately when selecting srv-1
        fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-server-menu')).toBeTruthy());
        const menuSrv1 = Array.from(view.container.querySelectorAll('.mobile-server-menu .mobile-server-menu-server'))
          .find((el) => el.textContent?.includes('Server srv-1')) as HTMLElement;
        fireEvent.click(menuSrv1);

        await waitFor(() => expect(view.container.querySelector('.mobile-server-menu')).toBeNull());
        await expectActive('deck_alpha_brain');
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
      }
    }, 30_000);

    it.each([true, false])('resets the mobile folded drawer without changing the desktop preference (%s)', async (desktopOpen) => {
      const originalUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        seedLogin('srv-1');
        installApi();
        syncedPrefs.enabled = true;
        const desktopKey = 'rcc_sync_user-1:server_folded_open';
        const membershipKey = 'rcc_sync_user-1:server_folded';
        localStorage.setItem(desktopKey, JSON.stringify({ v: desktopOpen, t: 100 }));
        localStorage.setItem(membershipKey, JSON.stringify({ v: ['srv-2'], t: 100 }));
        localStorage.setItem('mobile_hide_server_bar', '0');
        const { App } = await importApp();
        const view = render(<App />);
        await expectActive('deck_alpha_brain');

        const menu = () => view.container.querySelector('.mobile-server-menu')!;
        const sidebar = () => view.container.querySelector('.mobile-sidebar-overlay.open .mobile-sidebar-body')!;
        const toggle = (surface: Element) => surface.querySelector('.server-folded-toggle')!;
        const openMenu = () => fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        const openSidebar = () => fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        const foldedMenuItem = () => menu().querySelector('.mobile-server-menu-folded [data-server-id="srv-2"]');

        openMenu();
        expect(toggle(menu()).getAttribute('aria-expanded')).toBe('false');
        expect(foldedMenuItem()).toBeNull();
        fireEvent.click(toggle(menu()));
        expect(foldedMenuItem()).toBeTruthy();
        fireEvent.click(view.container.querySelector('.mobile-server-backdrop')!);
        openMenu();
        expect(toggle(menu()).getAttribute('aria-expanded')).toBe('false');
        expect(foldedMenuItem()).toBeNull();

        fireEvent.click(toggle(menu()));
        expect(toggle(menu()).getAttribute('aria-expanded')).toBe('true');
        fireEvent.click(foldedMenuItem()!);
        await expectActive('deck_gamma_brain');
        openMenu();
        expect(toggle(menu()).getAttribute('aria-expanded')).toBe('false');
        expect(toggle(menu()).classList.contains('server-folded-toggle-active')).toBe(true);
        openMenu();

        openSidebar();
        expect(toggle(sidebar()).getAttribute('aria-expanded')).toBe('false');
        expect(within(sidebar() as HTMLElement).queryByText('Server srv-2')).toBeNull();
        fireEvent.click(toggle(sidebar()));
        expect(within(sidebar() as HTMLElement).getByText('Server srv-2')).toBeTruthy();
        fireEvent.click(view.container.querySelector('.mobile-sidebar-close')!);
        openSidebar();
        expect(toggle(sidebar()).getAttribute('aria-expanded')).toBe('false');
        expect(within(sidebar() as HTMLElement).queryByText('Server srv-2')).toBeNull();
        expect(toggle(view.container.querySelector('.sidebar .server-list')!).getAttribute('aria-expanded')).toBe('false');
        expect(JSON.parse(localStorage.getItem(desktopKey)!).v).toBe(desktopOpen);
        expect(JSON.parse(localStorage.getItem(membershipKey)!).v).toEqual(['srv-2']);

        view.unmount();
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
        render(<App />);
        const desktopToggle = await screen.findByTestId('desktop-fold-toggle');
        expect(Boolean(screen.queryByTestId('server-icon-srv-2'))).toBe(desktopOpen);
        fireEvent.click(desktopToggle);
        expect(Boolean(screen.queryByTestId('server-icon-srv-2'))).toBe(!desktopOpen);
        expect(JSON.parse(localStorage.getItem(desktopKey)!).v).toBe(!desktopOpen);
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
      }
    }, 20_000);

    it('hides mobile sidebar server list by default and persists explicit Server bar toggle across remount', async () => {
      const originalUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        seedLogin('srv-1');
        installApi();
        const { App } = await importApp();

        // 1. Fresh install (unset mobile_hide_server_bar): server list hidden, button inactive, tab bar unaffected
        let view = render(<App />);
        await expectActive('deck_alpha_brain');
        fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());

        const getServerBarBtn = () => view.container.querySelector('.mobile-sidebar-header .mobile-sidebar-hdr-btn[title="Server bar"]') as HTMLButtonElement;
        const getTabBarBtn = () => view.container.querySelector('.mobile-sidebar-header .mobile-sidebar-hdr-btn[title="Session tabs"]') as HTMLButtonElement;

        expect(getServerBarBtn()).toBeTruthy();
        expect(getServerBarBtn().classList.contains('active')).toBe(false);
        expect(getServerBarBtn().getAttribute('aria-pressed')).toBe('false');
        expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item')).toHaveLength(0);
        expect(getTabBarBtn().classList.contains('active')).toBe(true);
        expect(screen.getByText('session-tree')).toBeTruthy();

        // 2. Toggle Server bar on -> reveals server list, sets .active, writes '0' to localStorage
        fireEvent.click(getServerBarBtn());
        await waitFor(() => expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item').length).toBeGreaterThan(0));
        expect(getServerBarBtn().classList.contains('active')).toBe(true);
        expect(getServerBarBtn().getAttribute('aria-pressed')).toBe('true');
        expect(localStorage.getItem('mobile_hide_server_bar')).toBe('0');

        // 3. Remount / reload -> stays visible because '0' is persisted
        view.unmount();
        view = render(<App />);
        await expectActive('deck_alpha_brain');
        fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        expect(getServerBarBtn().classList.contains('active')).toBe(true);
        expect(getServerBarBtn().getAttribute('aria-pressed')).toBe('true');
        expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item').length).toBeGreaterThan(0);

        // 4. Toggle Server bar off again -> hides server list and writes '1' to localStorage
        fireEvent.click(getServerBarBtn());
        await waitFor(() => expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item')).toHaveLength(0));
        expect(getServerBarBtn().classList.contains('active')).toBe(false);
        expect(getServerBarBtn().getAttribute('aria-pressed')).toBe('false');
        expect(localStorage.getItem('mobile_hide_server_bar')).toBe('1');

        // 5. Remount with '1' persisted -> starts hidden
        view.unmount();
        view = render(<App />);
        await expectActive('deck_alpha_brain');
        fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        expect(getServerBarBtn().classList.contains('active')).toBe(false);
        expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item')).toHaveLength(0);
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
      }
    }, 30_000);

    it('handles restricted localStorage errors gracefully when loading or toggling mobile sidebar server list', async () => {
      const originalUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      const origGetItem = Storage.prototype.getItem;
      const origSetItem = Storage.prototype.setItem;
      try {
        seedLogin('srv-1');
        installApi();
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
          if (key === 'mobile_hide_server_bar') throw new DOMException('SecurityError', 'SecurityError');
          return origGetItem.call(this, key);
        });
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
          if (key === 'mobile_hide_server_bar') throw new DOMException('SecurityError', 'SecurityError');
          return origSetItem.call(this, key, value);
        });

        const { App } = await importApp();
        const view = render(<App />);
        await expectActive('deck_alpha_brain');

        fireEvent.click(view.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        const serverBarBtn = view.container.querySelector('.mobile-sidebar-header .mobile-sidebar-hdr-btn[title="Server bar"]') as HTMLButtonElement;
        expect(serverBarBtn.classList.contains('active')).toBe(false);
        expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item')).toHaveLength(0);

        fireEvent.click(serverBarBtn);
        await waitFor(() => expect(view.container.querySelectorAll('.mobile-sidebar-body .server-item').length).toBeGreaterThan(0));
        expect(serverBarBtn.classList.contains('active')).toBe(true);
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
      }
    }, 30_000);

    it('opens Dashboard API Keys from desktop ServerIconBar + button (including overlays and repeat clicks), clears on Home, and closes mobile drawer', async () => {
      seedLogin('srv-1');
      installApi();
      const { App } = await importApp();

      // 1. Desktop flow: start on active server -> open Settings overlay -> click + -> closes Settings and opens Dashboard keys:1
      const view = render(<App />);
      await expectActive('deck_alpha_brain');

      fireEvent.click(screen.getByText('server-settings'));
      await waitFor(() => expect(screen.getByText('settings-page')).toBeTruthy());

      fireEvent.click(screen.getByTestId('server-icon-add-api-key'));
      await waitFor(() => {
        expect(screen.queryByText('settings-page')).toBeNull();
        const dash = screen.getByTestId('dashboard-page-root');
        expect(dash.getAttribute('data-requested-tab')).toBe('keys:1');
      });

      // Clicking + again while already on Dashboard bumps nonce -> keys:2
      fireEvent.click(screen.getByTestId('server-icon-add-api-key'));
      await waitFor(() => {
        expect(screen.getByTestId('dashboard-page-root').getAttribute('data-requested-tab')).toBe('keys:2');
      });

      // Clicking Home resets requestedDashboardTab so normal dashboard default does not stay pinned to keys
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => {
        expect(screen.getByTestId('dashboard-page-root').getAttribute('data-requested-tab')).toBe('');
      });

      // Desktop .server-list add button also triggers API keys jump
      fireEvent.click(screen.getByTestId('sidebar-add-api-key'));
      await waitFor(() => {
        expect(screen.getByTestId('dashboard-page-root').getAttribute('data-requested-tab')).toBe('keys:3');
      });
      view.unmount();

      // 2. Mobile drawer flow: expand server list -> click bottom + -> closes drawer and opens Dashboard keys
      const origUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      localStorage.setItem('mobile_hide_server_bar', '0');
      try {
        seedLogin('srv-1');
        installApi();
        const mobileView = render(<App />);
        await expectActive('deck_alpha_brain');

        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());

        const mobileAddBtn = mobileView.container.querySelector('[data-testid="mobile-sidebar-add-api-key"]') as HTMLButtonElement;
        expect(mobileAddBtn).toBeTruthy();
        expect(mobileAddBtn.classList.contains('server-add-action')).toBe(true);
        fireEvent.click(mobileAddBtn);

        await waitFor(() => {
          expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
          expect(screen.getByTestId('dashboard-page-root').getAttribute('data-requested-tab')).toBe('keys:1');
        });
        mobileView.unmount();

        // 3. Mobile 0-bound-servers + shared-list-loaded + default collapsed server-bar boundary
        localStorage.clear();
        localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://test.example.com' }));
        apiFetchMock.mockImplementation(async (path: string) => {
          if (path === '/api/auth/user/me') return { id: 'user-1' };
          if (path === '/api/server') return { servers: [] };
          if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
          return { entries: [] };
        });
        const emptyMobileView = render(<App />);
        await waitFor(() => {
          expect(emptyMobileView.container.querySelector('.mobile-dashboard-menu-button')).toBeTruthy();
          expect(emptyMobileView.container.querySelector('[data-testid="dashboard-page-root"]')?.getAttribute('data-requested-tab')).toBe('');
        });
        fireEvent.click(emptyMobileView.container.querySelector('.mobile-dashboard-menu-button')!);
        await waitFor(() => {
          expect(emptyMobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy();
          // Confirms shared list finished loading empty with 0 servers (Server bar toggle hidden)
          expect(emptyMobileView.container.querySelector('.mobile-sidebar-header .mobile-sidebar-hdr-btn[title="Server bar"]')).toBeNull();
        });

        // Real bound-server list remains hidden when mobile_hide_server_bar is default/hidden, yet + stays visible
        expect(emptyMobileView.container.querySelectorAll('.mobile-sidebar-body .server-item')).toHaveLength(0);
        const emptyMobileAddBtn = emptyMobileView.container.querySelector('[data-testid="mobile-sidebar-add-api-key"]') as HTMLButtonElement;
        expect(emptyMobileAddBtn).toBeTruthy();
        fireEvent.click(emptyMobileAddBtn);
        await waitFor(() => {
          expect(emptyMobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
          expect(screen.getByTestId('dashboard-page-root').getAttribute('data-requested-tab')).toBe('keys:1');
        });
        emptyMobileView.unmount();
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: origUA });
      }
    }, 30_000);

    it('shows Workspace Aggregate first and lets mobile/desktop sidebars return to Workspace Aggregate or servers from Home and Settings even when mobile_hide_server_bar is default/restricted', async () => {
      const originalUA = navigator.userAgent;
      const origGetItem = Storage.prototype.getItem;
      const installMultiServerApi = () => {
        apiFetchMock.mockImplementation(async (path: string) => {
          if (path === '/api/auth/user/me') return { id: 'user-1' };
          if (path === '/api/server') {
            const base = serverList().servers[0];
            return { servers: [base, { ...base, id: 'srv-2', name: 'Bravo Server' }] };
          }
          if (path === '/api/server/srv-1/sessions') return sessionList();
          if (path === '/api/server/srv-2/sessions') {
            return {
              sessions: [{
                name: 'deck_beta_brain',
                project_name: 'beta',
                role: 'brain',
                agent_type: 'claude-code',
                state: 'running',
              }],
            };
          }
          if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
          return { entries: [] };
        });
      };
      const seedAggregatePref = () => {
        syncedPrefs.enabled = true;
        const aggPrefPayload = JSON.stringify({
          v: {
            version: 1,
            items: [{
              serverId: 'srv-2',
              sessionName: 'deck_beta_brain',
              serverName: 'Bravo Server',
              label: 'Beta',
              project: 'beta',
              agentType: 'claude-code',
              addedAt: 1,
            }],
          },
          t: Date.now(),
        });
        syncedPrefs.get.mockImplementation(async (key: string) => (
          key === WORKSPACE_AGGREGATE_PREF_KEY ? { value: aggPrefPayload } : null
        ));
        localStorage.setItem(`rcc_sync_user-1:${WORKSPACE_AGGREGATE_PREF_KEY}`, aggPrefPayload);
      };

      // 1. Mobile: Home + Settings with default unset mobile_hide_server_bar + SecurityError storage boundary
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        seedLogin('srv-1');
        seedAggregatePref();
        installMultiServerApi();
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
          if (key === 'mobile_hide_server_bar') throw new DOMException('SecurityError', 'SecurityError');
          return origGetItem.call(this, key);
        });

        const { App } = await importApp();
        const mobileView = render(<App />);
        await expectActive('deck_alpha_brain');

        // Go to Home (manualDashboard=true): mobile sidebar shows Workspace Aggregate FIRST + servers even without toggling ≡
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-header button[title="Home"]')!);
        await waitFor(() => expect(screen.getByTestId('dashboard-page-root')).toBeTruthy());

        fireEvent.click(mobileView.container.querySelector('.mobile-dashboard-menu-button')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());

        const homeSwitcherChildren = Array.from(
          mobileView.container.querySelectorAll('.mobile-sidebar-body [data-testid="mobile-sidebar-workspace-entry"], .mobile-sidebar-body .server-item'),
        );
        expect(homeSwitcherChildren.length).toBeGreaterThanOrEqual(3);
        expect(homeSwitcherChildren[0]!.getAttribute('data-testid')).toBe('mobile-sidebar-workspace-entry');
        expect(homeSwitcherChildren[1]!.textContent).toContain('Alpha Server');

        // Returning to Workspace Aggregate exits Home and closes drawer
        fireEvent.click(mobileView.getByTestId('mobile-sidebar-workspace-entry'));
        await waitFor(() => {
          expect(screen.queryByTestId('dashboard-page-root')).toBeNull();
          expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
          expect(mobileView.container.querySelector('.mobile-server-btn.is-workspace-active')).toBeTruthy();
        });
        await expectActive('deck_beta_brain');

        // Back to Home -> return directly to Alpha Server (exits Workspace Aggregate + Home)
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-header button[title="Home"]')!);
        await waitFor(() => expect(screen.getByTestId('dashboard-page-root')).toBeTruthy());

        fireEvent.click(mobileView.container.querySelector('.mobile-dashboard-menu-button')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        const alphaFromHome = Array.from(mobileView.container.querySelectorAll('.mobile-sidebar-body .server-item'))
          .find((el) => el.textContent?.includes('Alpha Server')) as HTMLButtonElement;
        fireEvent.click(alphaFromHome);
        await waitFor(() => expect(screen.queryByTestId('dashboard-page-root')).toBeNull());
        await expectActive('deck_alpha_brain');

        // Open Settings while on active server srv-1 -> Settings exposes mobile sidebar toggle layered cleanly under sidebar overlay
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-header button[title="Settings"]')!);
        await waitFor(() => expect(screen.getByTestId('settings-page-overlay')).toBeTruthy());
        expect(Number(screen.getByTestId('settings-page-overlay').style.zIndex)).toBeLessThan(9998);
        expect(screen.getByTestId('settings-page-overlay').style.left).toBe('0px');

        fireEvent.click(screen.getByTestId('settings-sidebar-toggle'));
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        const settingsSwitcherChildren = Array.from(
          mobileView.container.querySelectorAll('.mobile-sidebar-body [data-testid="mobile-sidebar-workspace-entry"], .mobile-sidebar-body .server-item'),
        );
        expect(settingsSwitcherChildren[0]!.getAttribute('data-testid')).toBe('mobile-sidebar-workspace-entry');

        // Boundary: clicking the SAME active server srv-1 from Settings must close Settings & return cleanly (no alreadyOnOwnedServer trap)
        const sameAlphaFromSettings = Array.from(mobileView.container.querySelectorAll('.mobile-sidebar-body .server-item'))
          .find((el) => el.textContent?.includes('Alpha Server')) as HTMLButtonElement;
        fireEvent.click(sameAlphaFromSettings);
        await waitFor(() => {
          expect(screen.queryByTestId('settings-page-overlay')).toBeNull();
          expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
        });
        await expectActive('deck_alpha_brain');

        // Open Settings again -> click Workspace Aggregate entry -> closes Settings & enters Workspace Aggregate
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-header button[title="Settings"]')!);
        await waitFor(() => expect(screen.getByTestId('settings-page-overlay')).toBeTruthy());
        fireEvent.click(screen.getByTestId('settings-sidebar-toggle'));
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        fireEvent.click(mobileView.getByTestId('mobile-sidebar-workspace-entry'));
        await waitFor(() => {
          expect(screen.queryByTestId('settings-page-overlay')).toBeNull();
          expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
          expect(mobileView.container.querySelector('.mobile-server-btn.is-workspace-active')).toBeTruthy();
        });
        await expectActive('deck_beta_brain');

        getItemSpy.mockRestore();
        mobileView.unmount();
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
      }
    }, 30_000);

    it('keeps desktop ServerIconBar uncovered beside Settings with Workspace Aggregate first and returns cleanly from Home and Settings', async () => {
      seedLogin('srv-1');
      syncedPrefs.enabled = true;
      const aggPrefPayload = JSON.stringify({
        v: {
          version: 1,
          items: [{
            serverId: 'srv-2',
            sessionName: 'deck_beta_brain',
            serverName: 'Bravo Server',
            label: 'Beta',
            project: 'beta',
            agentType: 'claude-code',
            addedAt: 1,
          }],
        },
        t: Date.now(),
      });
      syncedPrefs.get.mockImplementation(async (key: string) => (
        key === WORKSPACE_AGGREGATE_PREF_KEY ? { value: aggPrefPayload } : null
      ));
      localStorage.setItem(`rcc_sync_user-1:${WORKSPACE_AGGREGATE_PREF_KEY}`, aggPrefPayload);
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          const base = serverList().servers[0];
          return { servers: [base, { ...base, id: 'srv-2', name: 'Bravo Server' }] };
        }
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path === '/api/server/srv-2/sessions') {
          return {
            sessions: [{
              name: 'deck_beta_brain',
              project_name: 'beta',
              role: 'brain',
              agent_type: 'claude-code',
              state: 'running',
            }],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return { entries: [] };
      });

      const { App } = await importApp();
      const desktopView = render(<App />);
      await expectActive('deck_alpha_brain');

      const barNavItems = Array.from(
        desktopView.container.querySelectorAll('[data-testid="server-icon-bar"] [data-testid="server-icon-workspace"], [data-testid="server-icon-bar"] [data-testid^="server-icon-srv-"]'),
      );
      expect(barNavItems.length).toBeGreaterThanOrEqual(3);
      expect(barNavItems[0]!.getAttribute('data-testid')).toBe('server-icon-workspace');
      expect(barNavItems[1]!.getAttribute('data-testid')).toBe('server-icon-srv-1');

      // Open Settings -> desktop overlay leaves 48px ServerIconBar uncovered; clicking same srv-1 closes Settings
      fireEvent.click(screen.getByText('server-settings'));
      const desktopSettingsOverlay = await screen.findByTestId('settings-page-overlay');
      expect(desktopSettingsOverlay.style.left).toBe('calc(48px + var(--sal, 0px))');
      expect(screen.queryByTestId('settings-sidebar-toggle')).toBeNull();

      fireEvent.click(screen.getByTestId('server-icon-srv-1'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      await expectActive('deck_alpha_brain');

      // Open Settings -> click Workspace Aggregate -> closes Settings & enters Workspace Aggregate
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.queryByTestId('settings-page-overlay')).toBeNull();
        expect(desktopView.container.querySelector('[data-testid="sidebar-workspace-entry"]')?.classList.contains('active')).toBe(true);
      });
      await expectActive('deck_beta_brain');

      // Go Home -> click server from desktop ServerIconBar -> exits Home
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.getByTestId('dashboard-page-root')).toBeTruthy());
      fireEvent.click(screen.getByTestId('server-icon-srv-1'));
      await waitFor(() => expect(screen.queryByTestId('dashboard-page-root')).toBeNull());
      await expectActive('deck_alpha_brain');
      desktopView.unmount();
    }, 30_000);

    it('closes Settings on explicit shared-entry sidebar clicks but keeps Settings open on background revocation fallback and background workspace startup restore', async () => {
      seedLogin('srv-1');
      const sharedServerEntry = {
        id: 'share-srv-explicit',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Server',
        target: { kind: 'server' as const, serverId: 'srv-shared' },
      };
      const restrictedMainEntry = {
        id: 'share-main-explicit',
        serverId: 'srv-restricted',
        serverName: 'Restricted Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Restricted Beta',
        target: { kind: 'main' as const, serverId: 'srv-restricted', sessionName: 'deck_beta_brain' },
      };
      discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry, restrictedMainEntry]);
      openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
        if (target.serverId === 'srv-restricted') {
          return {
            server: { id: 'srv-restricted', name: 'Restricted Server', status: 'online', lastHeartbeatAt: Date.now() },
            target: restrictedMainEntry.target,
            coverage: {
              effectiveRole: 'participant',
              historyCutoffAt: 0,
              nextCoverageRecheckAt: null,
              coveringShareIds: ['share-main-explicit'],
              primaryShareId: 'share-main-explicit',
              authorizedAt: Date.now(),
            },
            sessions: [
              { sessionName: 'deck_beta_brain', title: 'Restricted Beta', state: 'running', agentType: 'claude-code' },
            ],
            subSessions: [],
          };
        }
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: sharedServerEntry.target,
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-srv-explicit'],
            primaryShareId: 'share-srv-explicit',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Shared Beta', state: 'running', agentType: 'claude-code' },
          ],
          subSessions: [],
        };
      });
      installApi();

      const { App } = await importApp();
      const view = render(<App />);
      await expectActive('deck_alpha_brain');
      await screen.findByText('Restricted Beta');

      // 1. Explicit desktop ServerIconBar click on shared server while Settings is open -> closes Settings & opens shared server
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      await expectActive('deck_beta_brain');

      // 2. Explicit click on restricted SharedEntriesPanel item while Settings is open -> closes Settings
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByText('Restricted Beta').closest('button')!);
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      expect(openSharedEntryMock).toHaveBeenCalledWith(restrictedMainEntry.target);

      // 3. Re-clicking the same active shared server from Settings closes Settings; then background revocation fallback (commitOwnedServerSwitch) preserves Settings!
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      await expectActive('deck_beta_brain');

      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      discoverSharedEntriesMock.mockResolvedValue([]);
      const realDateNow = Date.now;
      let fakeNow = realDateNow() + 20_000;
      Date.now = () => fakeNow;
      try {
        await act(async () => {
          window.dispatchEvent(new Event('focus'));
        });
      } finally {
        Date.now = realDateNow;
      }

      // Underlying session silently returned to srv-1 via exitRevokedSharedServer -> commitOwnedServerSwitch, while Settings stayed open
      await expectActive('deck_alpha_brain');
      expect(screen.getByTestId('settings-page-overlay')).toBeTruthy();
      view.unmount();

      // 4. Mobile explicit shared-entry click from Settings sidebar drawer closes both Settings and drawer
      const origUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        seedLogin('srv-1');
        discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry, restrictedMainEntry]);
        installApi();
        const mobileView = render(<App />);
        await expectActive('deck_alpha_brain');

        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-header button[title="Settings"]')!);
        await waitFor(() => expect(screen.getByTestId('settings-page-overlay')).toBeTruthy());

        fireEvent.click(screen.getByTestId('settings-sidebar-toggle'));
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        const mobileSharedBtn = Array.from(mobileView.container.querySelectorAll('.mobile-sidebar-body .server-item'))
          .find((el) => el.textContent?.includes('Shared Server')) as HTMLButtonElement;
        expect(mobileSharedBtn).toBeTruthy();
        fireEvent.click(mobileSharedBtn);
        await waitFor(() => {
          expect(screen.queryByTestId('settings-page-overlay')).toBeNull();
          expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull();
        });
        await expectActive('deck_beta_brain');
        mobileView.unmount();
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: origUA });
      }

      // 5. Background Workspace Aggregate startup restore preserves Settings opened before hydration settles
      seedLogin('srv-1');
      syncedPrefs.enabled = true;
      let resolveAggPref!: (val: { value: string } | null) => void;
      const aggPrefPayload = JSON.stringify({
        v: {
          version: 1,
          items: [{
            serverId: 'srv-2',
            sessionName: 'deck_beta_brain',
            serverName: 'Bravo Server',
            label: 'Beta',
            project: 'beta',
            agentType: 'claude-code',
            addedAt: 1,
          }],
        },
        t: Date.now(),
      });
      syncedPrefs.get.mockImplementation(async (key: string) => {
        if (key === WORKSPACE_AGGREGATE_PREF_KEY) {
          return new Promise((resolve) => { resolveAggPref = resolve; });
        }
        return null;
      });
      localStorage.setItem('rcc_workspace_aggregate_active_user-1', '1');
      discoverSharedEntriesMock.mockResolvedValue([]);
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          const base = serverList().servers[0];
          return { servers: [base, { ...base, id: 'srv-2', name: 'Bravo Server' }] };
        }
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path === '/api/server/srv-2/sessions') {
          return {
            sessions: [{
              name: 'deck_beta_brain',
              project_name: 'beta',
              role: 'brain',
              agent_type: 'claude-code',
              state: 'running',
            }],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return { entries: [] };
      });

      const aggRestoreView = render(<App />);
      await waitFor(() => expect(typeof resolveAggPref).toBe('function'));
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:open-settings'));
      });
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      await act(async () => {
        resolveAggPref({ value: aggPrefPayload });
        await Promise.resolve();
      });
      await expectActive('deck_beta_brain');
      expect(screen.getByTestId('settings-page-overlay')).toBeTruthy();
      aggRestoreView.unmount();
    }, 30_000);

    it('preserves newly opened or re-opened Settings across late-settling async shared opens and forwards overlay epoch through coalescing and fallback', async () => {
      const { ApiError } = await import('../src/api.js');
      const sharedServerEntry = {
        id: 'share-srv-late',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Server',
        target: { kind: 'server' as const, serverId: 'srv-shared' },
      };
      const sharedMainFallbackEntry = {
        id: 'share-main-fallback',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Beta',
        target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      };
      const makeSharedResult = (entry: typeof sharedServerEntry | typeof sharedMainFallbackEntry) => ({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: entry.target,
        coverage: {
          effectiveRole: 'participant' as const,
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [entry.id],
          primaryShareId: entry.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Shared Beta', state: 'running', agentType: 'claude-code' },
        ],
        subSessions: [],
      });

      // 1. Click shared server from normal server (Settings closed) -> open Settings mid-flight -> late open completes without closing Settings
      seedLogin('srv-1');
      discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);
      installApi();
      let resolveLateOpen!: (value: ReturnType<typeof makeSharedResult>) => void;
      openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
        resolveLateOpen = resolve;
      }));

      const { App } = await importApp();
      const view = render(<App />);
      await expectActive('deck_alpha_brain');
      await screen.findByTestId('server-icon-srv-shared');

      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      await act(async () => {
        resolveLateOpen(makeSharedResult(sharedServerEntry));
        await Promise.resolve();
      });
      await expectActive('deck_beta_brain');
      expect(screen.getByTestId('settings-page-overlay')).toBeTruthy();

      // 2. Open Settings (epoch N) -> click shared server -> close and re-open Settings mid-flight (epoch N+1) -> late open keeps re-opened Settings open
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      fireEvent.click(screen.getByTestId('server-icon-srv-1'));
      await expectActive('deck_alpha_brain');

      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      let resolveReopenRace!: (value: ReturnType<typeof makeSharedResult>) => void;
      openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => {
        resolveReopenRace = resolve;
      }));
      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(2));

      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      await act(async () => {
        resolveReopenRace(makeSharedResult(sharedServerEntry));
        await Promise.resolve();
      });
      await expectActive('deck_beta_brain');
      expect(screen.getByTestId('settings-page-overlay')).toBeTruthy();
      view.unmount();
    }, 30_000);

    it('forwards overlay dismissal epoch through coalesced explicit click into 404 fallback', async () => {
      const { ApiError } = await import('../src/api.js');
      const sharedServerEntry = {
        id: 'share-srv-late',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Server',
        target: { kind: 'server' as const, serverId: 'srv-shared' },
      };
      const sharedMainFallbackEntry = {
        id: 'share-main-fallback',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Beta',
        target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      };
      const makeSharedResult = (entry: typeof sharedServerEntry | typeof sharedMainFallbackEntry) => ({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: entry.target,
        coverage: {
          effectiveRole: 'participant' as const,
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [entry.id],
          primaryShareId: entry.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Shared Beta', state: 'running', agentType: 'claude-code' },
        ],
        subSessions: [],
      });

      // Background external route open (no overlay intent) -> user opens Settings -> explicit click coalesces & upgrades intent -> 404 fallback still closes Settings
      seedLogin('srv-1');
      discoverSharedEntriesMock.mockResolvedValue([sharedMainFallbackEntry, sharedServerEntry]);
      installApi();
      let rejectPrimaryOpen!: (err: Error) => void;
      openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => {
        if (target.kind === 'server') {
          return new Promise((_, reject) => {
            rejectPrimaryOpen = reject;
          });
        }
        return makeSharedResult(sharedMainFallbackEntry);
      });

      const { App } = await importApp();
      const viewFallback = render(<App />);
      await expectActive('deck_alpha_brain');
      await screen.findByTestId('server-icon-srv-shared');

      // Start background external open without dismissOverlayEpoch
      await act(async () => {
        history.replaceState(null, '', '/#/srv-shared?shared=share-srv-late');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedServerEntry.target));

      // Open Settings and click the same shared server to coalesce & attach the active Settings overlay epoch
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      expect(openSharedEntryMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        rejectPrimaryOpen(new ApiError(404, 'not_found'));
        await Promise.resolve();
      });
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedMainFallbackEntry.target));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      await expectActive('deck_beta_brain');
      viewFallback.unmount();
    }, 30_000);

    it('forwards overlay dismissal epoch through coalesced explicit click into 400 invalid_body fallback while blocking stale epoch on re-opened Settings', async () => {
      const { ApiError } = await import('../src/api.js');
      const sharedServerEntry = {
        id: 'share-srv-400',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Server',
        target: { kind: 'server' as const, serverId: 'srv-shared' },
      };
      const sharedMainFallbackEntry = {
        id: 'share-main-400-fallback',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Restricted Beta',
        target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      };
      const makeSharedResult = (entry: typeof sharedServerEntry | typeof sharedMainFallbackEntry) => ({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: entry.target,
        coverage: {
          effectiveRole: 'participant' as const,
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [entry.id],
          primaryShareId: entry.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Restricted Beta', state: 'running', agentType: 'claude-code' },
        ],
        subSessions: [],
      });

      seedLogin('srv-1');
      discoverSharedEntriesMock.mockResolvedValue([sharedMainFallbackEntry]);
      installApi();
      openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => {
        if (target.kind === 'main') return makeSharedResult(sharedMainFallbackEntry);
        return makeSharedResult(sharedServerEntry);
      });

      const { App } = await importApp();
      const view = render(<App />);
      await expectActive('deck_alpha_brain');

      // 1. Open restricted main share first so lastSharedEntryIdByServerRef remembers share-main-400-fallback, then return to srv-1
      const restrictedBtn = (await screen.findByText('Restricted Beta')).closest('button')!;
      fireEvent.click(restrictedBtn);
      await expectActive('deck_beta_brain');
      fireEvent.click(screen.getByTestId('server-icon-srv-1'));
      await expectActive('deck_alpha_brain');

      // 2. Discover whole-server share via focus refresh
      discoverSharedEntriesMock.mockResolvedValue([sharedMainFallbackEntry, sharedServerEntry]);
      const realDateNow = Date.now;
      let fakeNow = realDateNow() + 20_000;
      Date.now = () => fakeNow;
      try {
        await act(async () => {
          window.dispatchEvent(new Event('focus'));
        });
      } finally {
        Date.now = realDateNow;
      }
      await screen.findByTestId('server-icon-srv-shared');

      // 3. External hash route opens whole-server share with fallbackEntry=sharedMainFallbackEntry -> open Settings -> coalesce click -> 400 invalid_body fallback closes Settings
      openSharedEntryMock.mockClear();
      let rejectPrimary400!: (err: Error) => void;
      openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => {
        if (target.kind === 'server') {
          return new Promise((_, reject) => {
            rejectPrimary400 = reject;
          });
        }
        return makeSharedResult(sharedMainFallbackEntry);
      });

      await act(async () => {
        history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedServerEntry.target));

      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      expect(openSharedEntryMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        rejectPrimary400(new ApiError(400, JSON.stringify({ error: 'invalid_body' })));
        await Promise.resolve();
      });
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedMainFallbackEntry.target));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      await expectActive('deck_beta_brain');

      // 4. Repeat coalesced 400 fallback while closing & re-opening Settings mid-flight -> stale epoch is blocked so re-opened Settings stays open
      fireEvent.click(screen.getByTestId('server-icon-srv-1'));
      await expectActive('deck_alpha_brain');
      openSharedEntryMock.mockClear();
      let rejectReopen400!: (err: Error) => void;
      openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => {
        if (target.kind === 'server') {
          return new Promise((_, reject) => {
            rejectReopen400 = reject;
          });
        }
        return makeSharedResult(sharedMainFallbackEntry);
      });

      await act(async () => {
        history.replaceState(null, '', '/#/srv-shared/deck_beta_brain');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedServerEntry.target));

      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByTestId('server-icon-srv-shared'));
      expect(openSharedEntryMock).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      fireEvent.click(screen.getByText('server-settings'));
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      await act(async () => {
        rejectReopen400(new ApiError(400, JSON.stringify({ error: 'invalid_body' })));
        await Promise.resolve();
      });
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedMainFallbackEntry.target));
      await expectActive('deck_beta_brain');
      expect(screen.getByTestId('settings-page-overlay')).toBeTruthy();
      view.unmount();
    }, 30_000);

    it('defaults mobile server dropdown to Servers on every open and connects direct remote desktop nodes from the Remote tab', async () => {
      const originalUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      const { __resetMachinesForTests } = await import('../src/hooks/useMachines.js');
      const { REMOTE_DESKTOP_CAPABILITY } = await import('@shared/remote-desktop.js');
      __resetMachinesForTests();
      try {
        seedLogin('srv-1');
        installApi();
        const prevImpl = apiFetchMock.getMockImplementation()!;
        apiFetchMock.mockImplementation(async (path: string, init?: { signal?: AbortSignal }) => {
          if (path === '/api/machines') {
            return {
              machines: [
                {
                  serverId: 'rd-win',
                  nodeId: '1000000101',
                  refName: 'win-desk',
                  displayName: 'Studio Desktop',
                  os: 'windows',
                  online: true,
                  execEnabled: true,
                  accessRole: 'owner',
                  capabilities: [REMOTE_DESKTOP_CAPABILITY],
                },
                {
                  serverId: 'rd-off',
                  nodeId: '1000000102',
                  refName: 'off-box',
                  displayName: 'Offline Laptop',
                  os: 'macos',
                  online: false,
                  execEnabled: true,
                  accessRole: 'owner',
                  capabilities: [],
                },
              ],
            };
          }
          return prevImpl(path, init);
        });

        const { App } = await importApp();
        const view = render(<App />);
        await expectActive('deck_alpha_brain');

        // 1. Open menu -> server list renders directly without server/remote tabs, while top-right remote desktop group remains present
        fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-server-menu')).toBeTruthy());
        expect(screen.queryByTestId('mobile-menu-tab-servers')).toBeNull();
        expect(screen.queryByTestId('mobile-menu-tab-remote')).toBeNull();
        expect(screen.queryByTestId('mobile-menu-panel-remote')).toBeNull();
        expect(view.container.querySelectorAll('.mobile-server-menu .mobile-server-menu-server').length).toBeGreaterThan(0);
        expect(view.container.querySelector('.mobile-remote-desktop-group')).toBeTruthy();

        // 2. Close via backdrop and reopen -> server list still renders directly without remote tab/panel
        fireEvent.click(view.container.querySelector('.mobile-server-backdrop')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-server-menu')).toBeNull());

        fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        await waitFor(() => expect(view.container.querySelector('.mobile-server-menu')).toBeTruthy());
        expect(screen.queryByTestId('mobile-menu-tab-servers')).toBeNull();
        expect(screen.queryByTestId('mobile-menu-tab-remote')).toBeNull();
        expect(screen.queryByTestId('mobile-menu-panel-remote')).toBeNull();
        expect(view.container.querySelectorAll('.mobile-server-menu .mobile-server-menu-server').length).toBeGreaterThan(0);
      } finally {
        __resetMachinesForTests();
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
      }
    }, 30_000);

    it('ignores delayed REST responses and closing WS events across rapid A -> B -> A switches', async () => {
      seedLogin('srv-2');
      let srv1RestCount = 0;
      let releaseFirstSrv1!: () => void;
      const firstSrv1Gate = new Promise<void>((resolve) => { releaseFirstSrv1 = resolve; });
      installApi({
        sessions: async (serverId) => {
          if (serverId === 'srv-1') {
            srv1RestCount += 1;
            if (srv1RestCount === 1) {
              await firstSrv1Gate;
              return { sessions: listFor('srv-1').slice(0, 1) };
            }
          }
          return { sessions: listFor(serverId) };
        },
      });
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_gamma_brain');
      const initialWs = wsInstances[0];

      // Rapidly switch B -> A (first srv-1 REST hangs), then back A -> B before first srv-1 resolves
      fireEvent.click(await screen.findByText('server-select-srv-1'));
      await waitFor(() => expect(srv1RestCount).toBe(1));
      const ws1 = wsInstances[1];
      expect(screen.getByTestId('server-icon-bar')).toBeTruthy();

      fireEvent.click(screen.getByText('server-select-srv-2'));
      await expectActive('deck_gamma_brain');
      const ws2 = wsInstances[2];

      // Closing WS A event firing late cannot inject srv-1 question or sessions into srv-2
      await act(async () => {
        initialWs.emit(wsSessionList('srv-2'));
        ws1.emit({
          type: 'timeline.event',
          event: {
            type: 'ask.question',
            sessionId: 'deck_alpha_brain',
            payload: { toolUseId: 'q-stale-ws1', questions: [{ header: 'Stale', question: 'Stale WS1 question?', options: [] }] },
          },
        });
        ws1.emit(wsSessionList('srv-1'));
      });
      expect(screen.queryByText('Stale WS1 question?')).toBeNull();
      expect(activePaneName()).toBe('deck_gamma_brain');

      // Rapidly switch B -> A (second A REST completes with all 3 tabs)
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await expectActive('deck_alpha_brain');
      expect(screen.getByText('tabs-select-deck_alpha_notes')).toBeTruthy();

      // Late closing WS B event & first A REST settling late must both be ignored
      await act(async () => {
        ws2.emit(wsSessionList('srv-2'));
        releaseFirstSrv1();
        await Promise.resolve();
      });
      expect(screen.queryByText('tabs-select-deck_gamma_brain')).toBeNull();
      expect(screen.getByText('tabs-select-deck_alpha_notes')).toBeTruthy();
      expect(activePaneName()).toBe('deck_alpha_brain');
    }, 30_000);

    it('keeps active session intact on already-active owned server click and clears shared UI when returning from share', async () => {
      seedLogin('srv-1');
      installApi();
      const sharedEntry = {
        id: 'share-ret-1',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant',
        status: 'active',
        targetLabel: 'Shared Beta',
        target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      } as const;
      discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
      openSharedEntryMock.mockResolvedValue(sharedMainOpenResult(sharedEntry.id, 'dispatch-shared'));

      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_notes'));
      await expectActive('deck_alpha_notes');

      // Clicking already-active owned srv-1 must NOT wipe activeSession or disconnect WS
      fireEvent.click(screen.getByText('server-select-srv-1'));
      expect(wsInstances.length).toBe(1);
      expect(wsInstances[0].disconnect).not.toHaveBeenCalled();
      expect(activePaneName()).toBe('deck_alpha_notes');

      // Open shared entry -> shows shared pane without floating shared-return-guide, marks origin in ServerIconBar
      fireEvent.click((await screen.findByText('Shared Beta')).closest('button')!);
      await expectActive('deck_beta_brain');
      expect(screen.queryByTestId('shared-return-guide')).toBeNull();
      expect(screen.getByTestId('server-icon-bar').getAttribute('data-return-hint-server-id')).toBe('srv-1');

      // Return to owned server via origin server icon -> clears shared state and return hint in-app without reload
      fireEvent.click(screen.getByText('server-select-srv-1'));
      expect(screen.queryByTestId('shared-return-guide')).toBeNull();
      expect(screen.getByTestId('server-icon-bar').getAttribute('data-return-hint-server-id')).toBe('');
      await expectActive('deck_alpha_notes');
    }, 30_000);

    it('isolates server-bound and follow-current pinned panels across server switch without dropping srv-1 pins', async () => {
      seedLogin('srv-1');
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [{
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_1',
        parentSession: 'deck_alpha_brain',
        label: 'Helper 1',
        type: 'codex-sdk',
        state: 'running',
      }];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      let releaseSrv2!: () => void;
      const srv2Gate = new Promise<void>((resolve) => { releaseSrv2 = resolve; });
      installApi({
        sessions: async (serverId) => {
          if (serverId === 'srv-2') {
            await srv2Gate;
          }
          return { sessions: listFor(serverId) };
        },
      });
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_alpha_brain');
      // Wait for auto-pinned follow-current panels on srv-1
      await waitFor(() => {
        expect(screen.getByTestId('sidebar-pinned-filebrowser:deck_alpha_brain')).toBeTruthy();
        expect(screen.getByTestId('sidebar-pinned-cronmanager:deck_alpha_brain')).toBeTruthy();
      });

      // Pin repopage, local-web-preview, shared-context-management, and subsession on srv-1
      fireEvent.click(screen.getByText('subbar-repo'));
      const repoWin = await screen.findByTestId('floating-panel-repo');
      fireEvent.click(within(repoWin).getByText('floating-pin'));
      await waitFor(() => expect(screen.getByTestId('sidebar-pinned-repopage:deck_alpha_brain')).toBeTruthy());

      fireEvent.click(within(screen.getByTestId('session-pane-deck_alpha_brain')).getByText('pane-preview-loopback'));
      const previewWin = await screen.findByTestId('floating-panel-local-web-preview-srv-1');
      fireEvent.click(within(previewWin).getByText('floating-pin'));
      const previewPin = await screen.findByTestId('sidebar-pinned-local-web-preview:srv-1:8787:/docs?q=1#intro');
      expect(previewPin).toBeTruthy();

      fireEvent.click(screen.getByText('sharedContext.management.title'));
      const scMgmtWin = await screen.findByTestId('floating-panel-shared-context-management');
      fireEvent.click(within(scMgmtWin).getByText('floating-pin'));
      expect(await screen.findByTestId('sidebar-pinned-shared-context-management:srv-1')).toBeTruthy();

      fireEvent.click(screen.getByText('sidebar-drop'));
      expect(await screen.findByTestId('sidebar-pinned-subsession:deck_sub_alpha_1')).toBeTruthy();

      // Switch to srv-2 while srv-2 REST is pending: server-bound pins hide, follow-current pins see sessionsLoading=true
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await waitFor(() => {
        expect(screen.getByTestId('sidebar-pinned-filebrowser:deck_alpha_brain').getAttribute('data-ctx-server')).toBe('srv-2');
      });
      expect(screen.queryByTestId('sidebar-pinned-subsession:deck_sub_alpha_1')).toBeNull();
      expect(screen.queryByTestId('sidebar-pinned-local-web-preview:srv-1:8787:/docs?q=1#intro')).toBeNull();
      expect(screen.queryByTestId('sidebar-pinned-shared-context-management:srv-1')).toBeNull();

      for (const id of ['filebrowser:deck_alpha_brain', 'repopage:deck_alpha_brain', 'cronmanager:deck_alpha_brain']) {
        const el = screen.getByTestId(`sidebar-pinned-${id}`);
        expect(el.getAttribute('data-ctx-server')).toBe('srv-2');
        expect(el.getAttribute('data-ctx-sessions-loading')).toBe('true');
        expect(el.getAttribute('data-ctx-active-session')).toBe('');
        expect(el.getAttribute('data-ctx-sessions-count')).toBe('0');
      }

      // Release srv-2 REST: follow-current pins bind to srv-2 sessions; server-bound srv-1 pins stay hidden
      await act(async () => {
        releaseSrv2();
        await Promise.resolve();
      });
      await expectActive('deck_gamma_brain');

      for (const id of ['filebrowser:deck_alpha_brain', 'repopage:deck_alpha_brain', 'cronmanager:deck_alpha_brain']) {
        const el = screen.getByTestId(`sidebar-pinned-${id}`);
        expect(el.getAttribute('data-ctx-server')).toBe('srv-2');
        expect(el.getAttribute('data-ctx-sessions-loading')).toBe('false');
        expect(el.getAttribute('data-ctx-active-session')).toBe('deck_gamma_brain');
        expect(el.getAttribute('data-ctx-active-project-dir')).toBe('/work/deck_gamma_brain');
      }

      // Unpinning repopage on srv-2 opens srv-2's RepoPage (/work/deck_gamma_brain), never srv-1's /work/deck_alpha_brain
      fireEvent.click(screen.getByTestId('pinned-unpin-repopage:deck_alpha_brain'));
      await waitFor(() => expect(screen.queryByTestId('sidebar-pinned-repopage:deck_alpha_brain')).toBeNull());
      const reopenedRepo = await screen.findByTestId('mock-repo-page');
      expect(reopenedRepo.getAttribute('data-project-dir')).toBe('/work/deck_gamma_brain');
      expect(reopenedRepo.getAttribute('data-session-id')).toBe('deck_gamma_brain');

      // Switch back to srv-1 -> srv-1 server-bound pins reappear intact, and reopened srv-2 RepoPage resets
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await expectActive('deck_alpha_brain');
      expect(screen.queryByTestId('mock-repo-page')).toBeNull();
      expect(screen.getByTestId('sidebar-pinned-subsession:deck_sub_alpha_1')).toBeTruthy();
      expect(screen.getByTestId('sidebar-pinned-local-web-preview:srv-1:8787:/docs?q=1#intro')).toBeTruthy();
      expect(screen.getByTestId('sidebar-pinned-shared-context-management:srv-1')).toBeTruthy();
    }, 30_000);

    it('closes server-scoped overlays and dialogs cleanly when switching servers in-app', async () => {
      seedLogin('srv-1');
      installApi();
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_alpha_brain');

      // Open server-scoped overlays/dialogs on srv-1
      fireEvent.click(screen.getByText('subbar-repo'));
      expect(await screen.findByTestId('floating-panel-repo')).toBeTruthy();
      fireEvent.click(screen.getByText('subbar-cron'));
      expect(await screen.findByTestId('floating-panel-cron')).toBeTruthy();
      fireEvent.click(screen.getByText('sharedContext.management.title'));
      expect(await screen.findByTestId('floating-panel-shared-context-management')).toBeTruthy();
      fireEvent.click(screen.getByText('tabs-new-session'));
      expect(await screen.findByText('new-session-dialog')).toBeTruthy();
      fireEvent.click(screen.getByText('subbar-new'));
      expect(await screen.findByText('start-sub-session-dialog')).toBeTruthy();
      fireEvent.click(within(screen.getByTestId('session-pane-deck_alpha_brain')).getByText('pane-preview-loopback'));
      expect(await screen.findByTestId('local-web-preview')).toBeTruthy();

      // Switch to srv-2 -> all srv-1 overlays/dialogs reset cleanly
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await expectActive('deck_gamma_brain');

      expect(screen.queryByTestId('floating-panel-repo')).toBeNull();
      expect(screen.queryByTestId('floating-panel-cron')).toBeNull();
      expect(screen.queryByTestId('floating-panel-shared-context-management')).toBeNull();
      expect(screen.queryByText('new-session-dialog')).toBeNull();
      expect(screen.queryByText('start-sub-session-dialog')).toBeNull();
      // Active cross-server Local Web Preview stays open across chat server switches;
      // it is only reset on account change / logout.
      expect(screen.getByTestId('local-web-preview')).toBeTruthy();
    }, 30_000);

    it('never opens stale srv-1 overlays when unpinning follow-current panels during loading or on a non-empty target server without project_dir', async () => {
      seedLogin('srv-1');
      let releaseSrv2!: () => void;
      const srv2Gate = new Promise<void>((resolve) => { releaseSrv2 = resolve; });
      installApi({
        sessions: async (serverId) => {
          if (serverId === 'srv-2') {
            await srv2Gate;
            return {
              sessions: [{
                name: 'deck_gamma_brain',
                project_name: 'Gamma',
                role: 'brain',
                agent_type: 'codex-sdk',
                agent_version: '5.0',
                state: 'running',
              }],
            };
          }
          return { sessions: listFor(serverId) };
        },
      });
      const { App } = await importApp();
      render(<App />);

      await expectActive('deck_alpha_brain');
      await waitFor(() => {
        expect(screen.getByTestId('sidebar-pinned-filebrowser:deck_alpha_brain')).toBeTruthy();
        expect(screen.getByTestId('sidebar-pinned-cronmanager:deck_alpha_brain')).toBeTruthy();
      });

      fireEvent.click(screen.getByText('subbar-repo'));
      const repoWin = await screen.findByTestId('floating-panel-repo');
      fireEvent.click(within(repoWin).getByText('floating-pin'));
      await waitFor(() => expect(screen.getByTestId('sidebar-pinned-repopage:deck_alpha_brain')).toBeTruthy());

      // Switch to srv-2 and unpin filebrowser + cronmanager while srv-2 is still loading
      fireEvent.click(screen.getByText('server-select-srv-2'));
      await waitFor(() => {
        expect(screen.getByTestId('sidebar-pinned-repopage:deck_alpha_brain').getAttribute('data-ctx-sessions-loading')).toBe('true');
      });

      fireEvent.click(screen.getByTestId('pinned-unpin-filebrowser:deck_alpha_brain'));
      fireEvent.click(screen.getByTestId('pinned-unpin-cronmanager:deck_alpha_brain'));
      expect(screen.queryByTestId('floating-panel-filebrowser')).toBeNull();
      expect(screen.queryByTestId('floating-panel-cron')).toBeNull();

      // Finish loading srv-2 with a non-empty session lacking project_dir -> unpinned windows stay closed and repopage unpin must not fall back to srv-1 /work/deck_alpha_brain
      await act(async () => {
        releaseSrv2();
        await Promise.resolve();
      });
      await expectActive('deck_gamma_brain');
      expect(screen.queryByTestId('floating-panel-filebrowser')).toBeNull();
      expect(screen.queryByTestId('floating-panel-cron')).toBeNull();

      fireEvent.click(screen.getByTestId('pinned-unpin-repopage:deck_alpha_brain'));
      await waitFor(() => expect(screen.queryByTestId('sidebar-pinned-repopage:deck_alpha_brain')).toBeNull());
      expect(screen.queryByTestId('mock-repo-page')).toBeNull();
    }, 30_000);

    it('cross-server deck:navigate lands on the exact target main tab without page reload even when destination server remembers another tab', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-2'), 'deck_gamma_brain');

      let resolveSrv2!: (value: { sessions: ReturnType<typeof listFor> }) => void;
      const srv2Promise = new Promise<{ sessions: ReturnType<typeof listFor> }>((resolve) => {
        resolveSrv2 = resolve;
      });
      installApi({
        sessions: (serverId) => (serverId === 'srv-2' ? srv2Promise : undefined),
      });

      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');

      // Tap push notification targeting srv-2 / deck_gamma_ops (not srv-2's remembered deck_gamma_brain).
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_gamma_ops' },
        }));
      });

      await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));
      expect(localStorage.getItem('rcc_push_target')).toBeNull();

      // Even if a WS session_list arrives first and REST resolves after, pendingNav must hold deck_gamma_ops.
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      const srv2Ws = wsInstances[wsInstances.length - 1]!;
      await act(async () => {
        srv2Ws.emit(wsSessionList('srv-2'));
      });
      await expectActive('deck_gamma_ops');

      await act(async () => {
        resolveSrv2({ sessions: listFor('srv-2') });
        await Promise.resolve();
      });
      await expectActive('deck_gamma_ops');
    }, 30_000);

    it('cross-server deck:navigate targeting a sub-session activates parent main tab and opens the sub-session window once loaded', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-2'), 'deck_gamma_brain');

      let resolveSrv2!: (value: { sessions: ReturnType<typeof listFor> }) => void;
      const srv2Promise = new Promise<{ sessions: ReturnType<typeof listFor> }>((resolve) => {
        resolveSrv2 = resolve;
      });
      installApi({
        sessions: (serverId) => (serverId === 'srv-2' ? srv2Promise : undefined),
      });

      const srv2Sub = {
        id: 'sub-gamma-1',
        sessionName: 'deck_sub_gamma_1',
        parentSession: 'deck_gamma_ops',
        label: 'Gamma Helper',
        description: 'Helper',
        cwd: '/work/gamma',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-2',
      };

      const { App } = await importApp();
      const view = render(<App />);
      await expectActive('deck_alpha_brain');

      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_sub_gamma_1' },
        }));
      });

      // Destination main sessions load before sub-sessions finish hydrating.
      await act(async () => {
        resolveSrv2({ sessions: listFor('srv-2') });
        await Promise.resolve();
      });
      // Remembered tab deck_gamma_brain must NOT steal focus before sub-sessions arrive.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(activePaneName()).not.toBe('deck_gamma_brain');

      // Sub-sessions arrive asynchronously on srv-2.
      useSubSessionsState.subSessions = [srv2Sub];
      useSubSessionsState.visibleSubSessions = [srv2Sub];
      useSubSessionsState.loadedServerId = 'srv-2';
      view.rerender(<App />);

      await expectActive('deck_gamma_ops');
      expect(await screen.findByTestId('sub-session-window-sub-gamma-1')).toBeTruthy();
    }, 30_000);

    it('same-server deck:navigate dismisses Task Mode and Dashboard and activates the target tab', async () => {
      seedLogin('srv-1');
      installApi();

      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');

      // 1) Task Mode open -> notification brings deck_alpha_review to foreground
      fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-1', session: 'deck_alpha_review' },
        }));
      });

      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
      await expectActive('deck_alpha_review');

      // 2) Dashboard open -> notification switches back to srv-1 / deck_alpha_notes
      fireEvent.click(screen.getByText('server-home'));
      expect(await screen.findByText('dashboard-page')).toBeTruthy();

      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-1', session: 'deck_alpha_notes' },
        }));
      });

      await waitFor(() => expect(screen.queryByText('dashboard-page')).toBeNull());
      await expectActive('deck_alpha_notes');
    }, 30_000);

    it('deck:navigate with taskContext attaches task quote card in target session composer, and leaves ordinary navigation without taskContext unquoted', async () => {
      seedLogin('srv-1');
      installApi();

      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');

      // 1) deck:navigate without taskContext: ordinary navigation, no task quote attached
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-1', session: 'deck_alpha_review' },
        }));
      });
      await expectActive('deck_alpha_review');
      const reviewPane = screen.getByTestId('session-pane-deck_alpha_review');
      expect(JSON.parse(reviewPane.getAttribute('data-task-quotes') || '[]')).toEqual([]);

      // 2) deck:navigate with taskContext: attaches task quote in composer
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: {
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            taskContext: {
              taskId: 'tsk_retry',
              title: 'Fix login retry',
              status: 'rework',
            },
          },
        }));
      });
      await expectActive('deck_alpha_brain');
      const brainPane = screen.getByTestId('session-pane-deck_alpha_brain');
      await waitFor(() => {
        const quotes = JSON.parse(brainPane.getAttribute('data-task-quotes') || '[]');
        expect(quotes.length).toBe(1);
        expect(quotes[0]).toContain('Fix login retry');
      });

      // 3) deck:navigate to same session with a new taskContext updates task quote with new title
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: {
            serverId: 'srv-1',
            session: 'deck_alpha_brain',
            taskContext: {
              taskId: 'tsk_audit_fix',
              title: 'Fix audit convergence',
              status: 'working',
            },
          },
        }));
      });
      await waitFor(() => {
        const quotes = JSON.parse(brainPane.getAttribute('data-task-quotes') || '[]');
        expect(quotes.length).toBe(2);
        expect(quotes[1]).toContain('Fix audit convergence');
      });
    }, 30_000);

    it('cross-server jump with taskContext preserves pendingCollapseOverlay and taskQuote across delayed destination sessions hydration', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-2'), 'deck_gamma_brain');

      let resolveSrv2!: (value: { sessions: ReturnType<typeof listFor> }) => void;
      const srv2Promise = new Promise<{ sessions: ReturnType<typeof listFor> }>((resolve) => {
        resolveSrv2 = resolve;
      });
      installApi({
        sessions: (serverId) => (serverId === 'srv-2' ? srv2Promise : undefined),
      });

      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_brain');

      // Dispatch deck:navigate with taskContext targeting srv-2 before srv-2 sessions are hydrated
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: {
            serverId: 'srv-2',
            session: 'deck_gamma_ops',
            taskContext: {
              taskId: 'tsk_delayed_cross',
              title: 'Fix cross-server collapse',
              status: 'working',
            },
          },
        }));
      });

      // Switches server to srv-2
      await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));

      // Hydrate destination server sessions
      await act(async () => {
        resolveSrv2({ sessions: listFor('srv-2') });
        await Promise.resolve();
      });

      // Target tab is active
      await expectActive('deck_gamma_ops');
      const opsPane = screen.getByTestId('session-pane-deck_gamma_ops');

      // taskQuote is delivered to composer
      await waitFor(() => {
        const quotes = JSON.parse(opsPane.getAttribute('data-task-quotes') || '[]');
        expect(quotes.length).toBe(1);
        expect(quotes[0]).toContain('Fix cross-server collapse');
      });

      // pendingCollapseOverlay is passed down to destination SessionPane
      expect(opsPane.getAttribute('data-pending-collapse')).toBe('true');
    }, 30_000);

    it('Task Mode cross-server jump lands on the exact target tab instead of the server remembered tab', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-2'), 'deck_gamma_brain');

      let resolveSrv2!: (value: { sessions: ReturnType<typeof listFor> }) => void;
      const srv2Promise = new Promise<{ sessions: ReturnType<typeof listFor> }>((resolve) => {
        resolveSrv2 = resolve;
      });

      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return {
            ...serverList(),
            servers: SERVERS.map((id) => ({
              id, name: `Server ${id}`, status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now(), daemonVersion: '2026.5.11',
            })),
          };
        }
        if (path === '/api/server/srv-1/sessions') return { sessions: listFor('srv-1') };
        if (path === '/api/server/srv-2/sessions') return srv2Promise;
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        if (path.startsWith('/api/global-tasks/ws-ticket')) throw new Error('offline');
        if (path.startsWith('/api/global-tasks')) {
          return {
            tasks: [{
              serverId: 'srv-2',
              serverName: 'Server srv-2',
              serverOnline: true,
              projectName: 'gamma',
              brainSession: 'deck_gamma_ops',
              brainLabel: 'Gamma Ops',
              taskId: 'tsk_jump_1',
              title: 'Jump to Gamma Ops',
              status: 'working',
              flags: [],
              round: 1,
              checklist: { total: 1, implemented: 0, audited: 0 },
              createdAt: 1000,
              updatedAt: 2000,
              isTerminal: false,
              needsAttention: false,
            }],
            brains: [],
            servers: [
              { id: 'srv-1', name: 'Server srv-1', online: true },
              { id: 'srv-2', name: 'Server srv-2', online: true },
            ],
            ts: 2000,
          };
        }
        return {};
      });

      const { App } = await importApp();
      const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
      render(<App />);
      await expectActive('deck_alpha_brain');

      fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

      await act(async () => {
        await globalTaskModeStore.fetchSnapshotHttp();
      });

      const card = await screen.findByTestId('task-mode-card-tsk_jump_1');
      fireEvent.click(card);
      const jumpBtn = await screen.findByTestId('task-mode-jump-tsk_jump_1');
      fireEvent.click(jumpBtn);

      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
      await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));

      await act(async () => {
        resolveSrv2({ sessions: listFor('srv-2') });
        await Promise.resolve();
      });
      await expectActive('deck_gamma_ops');
    }, 30_000);

    it('falls back cleanly when notification targets a deleted session and lets latest rapid notification win', async () => {
      seedLogin('srv-1');
      localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_alpha_review');
      localStorage.setItem(serverSessionStorageKey('srv-2'), 'deck_gamma_brain');

      let resolveSrv2!: (value: { sessions: ReturnType<typeof listFor> }) => void;
      const srv2Promise = new Promise<{ sessions: ReturnType<typeof listFor> }>((resolve) => {
        resolveSrv2 = resolve;
      });
      installApi({
        sessions: (serverId) => (serverId === 'srv-2' ? srv2Promise : undefined),
      });

      const { App } = await importApp();
      render(<App />);
      await expectActive('deck_alpha_review');

      // 1) Deleted session on srv-2 -> clears pendingNav and falls back cleanly to srv-2's remembered tab.
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_gamma_deleted' },
        }));
      });
      await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));
      await act(async () => {
        resolveSrv2({ sessions: listFor('srv-2') });
        await Promise.resolve();
      });
      await expectActive('deck_gamma_brain');

      // 1b) Same-server deleted main session on REST-loaded catalog must NOT activate or remember the missing session.
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_gamma_deleted_same_server' },
        }));
      });
      await act(async () => {
        await Promise.resolve();
      });
      await expectActive('deck_gamma_brain');
      expect(localStorage.getItem('rcc_session')).not.toBe('deck_gamma_deleted_same_server');
      expect(localStorage.getItem(serverSessionStorageKey('srv-2'))).toBe('deck_gamma_brain');

      // 2) Rapid back-to-back notifications -> latest wins.
      let resolveSrv2Second!: (value: { sessions: ReturnType<typeof listFor> }) => void;
      const srv2SecondPromise = new Promise<{ sessions: ReturnType<typeof listFor> }>((resolve) => {
        resolveSrv2Second = resolve;
      });
      let srv2Fetches = 0;
      installApi({
        sessions: (serverId) => {
          if (serverId !== 'srv-2') return undefined;
          srv2Fetches += 1;
          return srv2SecondPromise;
        },
      });
      // Switch back to srv-1 first so we can race srv-2 then srv-1.
      fireEvent.click(screen.getByText('server-select-srv-1'));
      await expectActive('deck_alpha_review');

      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_gamma_brain' },
        }));
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_gamma_ops' },
        }));
      });
      await waitFor(() => expect(srv2Fetches).toBeGreaterThanOrEqual(1));
      await act(async () => {
        resolveSrv2Second({ sessions: listFor('srv-2') });
        await Promise.resolve();
      });
      await expectActive('deck_gamma_ops');
    }, 30_000);
  });


});
