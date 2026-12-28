/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  readLastRememberedServerId,
  readServerSession,
  readSharedServerSession,
  writeServerSession,
  writeSharedServerSession,
} from '../src/server-tab-state.js';
import { writeCachedServerSessions } from '../src/session-list-cache.js';
import { buildPaneSessionKey } from '../src/aggregate-ws-pool.js';
import { getCurrentAuthScopeKey } from '../src/stores/auth-scope.js';
import { configureExpectedUserId } from '../src/api.js';

const {
  apiFetchMock,
  fetchMeMock,
  fetchAuthAccountsMock,
  fetchCompanionTokensMock,
  listControllableMachinesMock,
  discoverSharedEntriesMock,
  openSharedEntryMock,
  listManagedSharesForServerMock,
  listP2pRunsMock,
  getUserPrefMock,
  saveUserPrefMock,
  fetchTimelineHistoryHttpMock,
  fetchTimelineTextTailHttpMock,
  listSubSessionsMock,
  wsInstances,
} = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  fetchMeMock: vi.fn(),
  fetchAuthAccountsMock: vi.fn(),
  fetchCompanionTokensMock: vi.fn(),
  listControllableMachinesMock: vi.fn(),
  discoverSharedEntriesMock: vi.fn(),
  openSharedEntryMock: vi.fn(),
  listManagedSharesForServerMock: vi.fn(),
  listP2pRunsMock: vi.fn(),
  getUserPrefMock: vi.fn(),
  saveUserPrefMock: vi.fn(),
  fetchTimelineHistoryHttpMock: vi.fn(),
  fetchTimelineTextTailHttpMock: vi.fn(),
  listSubSessionsMock: vi.fn(),
  wsInstances: [] as Array<{
    connected: boolean;
    messageHandlers: Array<(message: any) => void>;
    latencyHandler: ((ms: number) => void) | null;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    requestSessionList: ReturnType<typeof vi.fn>;
    setClaudeWeeklyQuotaOptIn: ReturnType<typeof vi.fn>;
    subscribeTerminal: ReturnType<typeof vi.fn>;
    unsubscribeTerminal: ReturnType<typeof vi.fn>;
    subscribeTransportSession: ReturnType<typeof vi.fn>;
    unsubscribeTransportSession: ReturnType<typeof vi.fn>;
    sendSessionCommand: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    subSessionStart: ReturnType<typeof vi.fn>;
    subSessionStop: ReturnType<typeof vi.fn>;
    subSessionClose: ReturnType<typeof vi.fn>;
    subSessionRestart: ReturnType<typeof vi.fn>;
    subSessionRebuildAll: ReturnType<typeof vi.fn>;
    p2pListDiscussions: ReturnType<typeof vi.fn>;
    p2pStatus: ReturnType<typeof vi.fn>;
    discussionList: ReturnType<typeof vi.fn>;
    emit(message: any): void;
  }>,
}));

const stableT = vi.hoisted(() => (key: string, opts?: any) => (
  typeof opts === 'object' && opts?.defaultValue ? String(opts.defaultValue) : key
));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    fetchTimelineHistoryHttp: (...args: unknown[]) => fetchTimelineHistoryHttpMock(...args),
    fetchTimelineTextTailHttp: (...args: unknown[]) => fetchTimelineTextTailHttpMock(...args),
    listSubSessions: (...args: unknown[]) => listSubSessionsMock(...args),
    getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
    saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
    discoverSharedEntries: (...args: unknown[]) => discoverSharedEntriesMock(...args),
    openSharedEntry: (...args: unknown[]) => openSharedEntryMock(...args),
    fetchAuthAccounts: (...args: unknown[]) => fetchAuthAccountsMock(...args),
    fetchCompanionTokens: (...args: unknown[]) => fetchCompanionTokensMock(...args),
    listControllableMachines: (...args: unknown[]) => listControllableMachinesMock(...args),
    fetchMe: (...args: unknown[]) => fetchMeMock(...args),
    listManagedSharesForServer: (...args: unknown[]) => listManagedSharesForServerMock(...args),
    listP2pRuns: (...args: unknown[]) => listP2pRunsMock(...args),
    getApiKey: () => 'api-key-1',
    onAuthExpired: vi.fn(),
    refreshSessionIfStale: vi.fn(),
    startProactiveRefresh: vi.fn(),
    stopProactiveRefresh: vi.fn(),
  };
});

vi.mock('../src/api/multi-account.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api/multi-account.js')>('../src/api/multi-account.js');
  return {
    ...actual,
    fetchAuthAccounts: (...args: unknown[]) => fetchAuthAccountsMock(...args),
  };
});

vi.mock('../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: vi.fn(async () => undefined),
  getServerUrl: vi.fn(async () => null),
  isNative: vi.fn(() => false),
}));
vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: vi.fn(async () => undefined), setBackgroundColor: vi.fn(async () => undefined) },
  Style: { Dark: 'DARK' },
}));
vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn(async () => undefined) } }));
vi.mock('../src/biometric-auth.js', () => ({
  clearAuthKey: vi.fn(async () => undefined),
  clearAuthKeyId: vi.fn(async () => undefined),
  getAuthKey: vi.fn(async () => null),
  getAuthKeyId: vi.fn(async () => null),
  initializeServerScopedAuth: vi.fn(async () => undefined),
}));
vi.mock('../src/push-notifications.js', () => ({
  initPushNotifications: vi.fn(async () => undefined),
  resetPushBadge: vi.fn(async () => undefined),
  clearDeliveredAskQuestionNotifications: vi.fn(async () => 0),
  stopAndroidBackgroundPushOnLogout: vi.fn(async () => undefined),
  clearNativePushReplyAuth: vi.fn(async () => undefined),
  getLocalPushNotificationPreferences: vi.fn(() => ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop']),
  getCurrentPushNotificationEditGeneration: vi.fn(() => 0),
  getLocalPushEnabledServers: vi.fn(() => null),
  fetchPushNotificationSettings: vi.fn(async () => null),
  subscribePushNotificationPreferences: vi.fn(() => () => {}),
  subscribePushEnabledServers: vi.fn(() => () => {}),
  syncPushNotificationPreferences: vi.fn(async () => true),
  commitPushEnabledServers: vi.fn(async () => true),
  hasUnsyncedPushNotificationEdits: vi.fn(() => false),
  hasUnsyncedPushEnabledServerEdits: vi.fn(() => false),
}));

vi.mock('../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    connected = false;
    connectionAttemptInFlight = false;
    messageHandlers: Array<(message: any) => void> = [];
    sessionHandlers = new Map<string, Set<(message: any) => void>>();
    latencyHandler: ((ms: number) => void) | null = null;
    connect = vi.fn(() => { this.connected = true; });
    disconnect = vi.fn(() => { this.connected = false; });
    closeMachineTerminal = vi.fn((_terminalId: string, _reason?: string) => this.connected);
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
    requestSessionList = vi.fn();
    setClaudeWeeklyQuotaOptIn = vi.fn();
    subscribeTerminal = vi.fn();
    unsubscribeTerminal = vi.fn();
    subscribeTransportSession = vi.fn();
    unsubscribeTransportSession = vi.fn();
    sendResize = vi.fn();
    sendInput = vi.fn();
    sendSessionCommand = vi.fn();
    send = vi.fn();
    subSessionStart = vi.fn();
    subSessionStop = vi.fn();
    subSessionClose = vi.fn();
    subSessionRestart = vi.fn();
    subSessionRebuildAll = vi.fn();
    sendTimelineHistoryRequest = vi.fn(() => null);
    sendTimelineReplayRequest = vi.fn();
    p2pListDiscussions = vi.fn();
    p2pStatus = vi.fn();
    discussionList = vi.fn();
    discussionStop = vi.fn();
    askAnswer = vi.fn();
    sendSessionMessage = vi.fn();
    repoDetect = vi.fn();
    resumeConnection = vi.fn();
    reconnectNow = vi.fn();
    onDaemonCapabilitySnapshot = vi.fn(() => () => {});
    getDaemonCapabilitySnapshot = vi.fn(() => ({ capabilities: [] }));
    isDaemonCapabilityStale = vi.fn(() => false);
    constructor() { wsInstances.push(this); }
    onMessage(handler: (message: any) => void): () => void {
      this.messageHandlers.push(handler);
      return () => { this.messageHandlers = this.messageHandlers.filter((h) => h !== handler); };
    }
    onSessionMessage(sessionName: string, handler: (message: any) => void): () => void {
      let set = this.sessionHandlers.get(sessionName);
      if (!set) {
        set = new Set();
        this.sessionHandlers.set(sessionName, set);
      }
      set.add(handler);
      return () => {
        const current = this.sessionHandlers.get(sessionName);
        current?.delete(handler);
        if (current && current.size === 0) this.sessionHandlers.delete(sessionName);
      };
    }
    onLatency(handler: ((ms: number) => void) | null): void { this.latencyHandler = handler; }
    onPongLiveness(): void {}
    emit(message: any): void {
      for (const h of [...this.messageHandlers]) h(message);
      const sessionName = message?.session || message?.sessionName || message?.event?.sessionId || undefined;
      const targeted = sessionName ? this.sessionHandlers.get(sessionName) : undefined;
      const wildcard = this.sessionHandlers.get('*');
      const handlers = sessionName
        ? [...(targeted ?? []), ...(wildcard ?? [])]
        : [...(wildcard ?? [])];
      for (const h of handlers) h(message);
    }
  },
}));

vi.mock('../src/hooks/useProviderStatus.js', () => ({
  useProviderStatus: () => ({
    isProviderConnected: () => true,
    getRemoteSessions: vi.fn(async () => []),
    refreshSessions: vi.fn(async () => undefined),
  }),
}));
vi.mock('../src/hooks/useUnreadCounts.js', () => ({ useUnreadCounts: () => new Map() }));
vi.mock('../src/hooks/usePref.js', () => ({
  parseString: (v: unknown) => String(v),
  parseBooleanish: (v: unknown) => v === true,
  usePref: () => ({ loaded: true, value: '/bin/bash' }),
}));
vi.mock('../src/git-status-store.js', () => ({
  requestSharedChanges: vi.fn(),
  requestSharedChangesCount: vi.fn(),
  useSharedGitChanges: () => [],
  useSharedGitChangesCount: () => 0,
  subscribeSharedChangesMeta: vi.fn(() => () => {}),
  clearSharedChangesCache: vi.fn(),
}));
vi.mock('../src/watch-bridge.js', () => ({ onWatchCommand: vi.fn(async () => vi.fn()) }));
vi.mock('../src/watch-projection.js', () => ({
  watchProjectionStore: {
    addSubSession: vi.fn(),
    beginServerSwitch: vi.fn(),
    getSnapshot: vi.fn(() => ({ sessions: [] })),
    handleTimelineEvent: vi.fn(),
    onSessionIdle: vi.fn(),
    pushDurableEvent: vi.fn(),
    removeSubSession: vi.fn(),
    setApiKey: vi.fn(),
    setCurrentServerId: vi.fn(),
    setServers: vi.fn(),
    setSnapshotStatus: vi.fn(),
    updateFromSessionListWithSubs: vi.fn(),
    updateSessionState: vi.fn(),
  },
}));
vi.mock('../src/components/ErrorBoundary.js', () => ({ ErrorBoundary: ({ children }: any) => children }));
vi.mock('../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div>{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => null }));
vi.mock('../src/components/SessionTabs.js', () => ({
  SessionTabs: ({ sessions, activeSession, onSelect }: any) => (
    <div data-testid="session-tabs-stub" data-active-tab={activeSession ?? ''}>
      {(sessions ?? []).map((s: any) => (
        <button key={s.name} type="button" data-testid={`tab-pick-${s.name}`} onClick={() => onSelect?.(s.name)}>
          {s.name}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: ({ subSessions, onOpen }: any) => (
    <div data-testid="sub-bar-stub">
      {(subSessions ?? []).map((s: any) => (
        <button key={s.id} type="button" data-testid={`sub-pick-${s.id}`} onClick={() => onOpen?.(s.id)}>
          {s.id}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/SubSessionWindow.js', () => ({
  SubSessionWindow: ({ sub }: any) => <div data-testid={`subwin-${sub.id}`} />,
}));
vi.mock('../src/components/StartSubSessionDialog.js', () => ({ StartSubSessionDialog: () => null }));
vi.mock('../src/components/NewSessionDialog.js', () => ({ NewSessionDialog: () => null }));
vi.mock('../src/components/ShareSessionDialog.js', () => ({ ShareSessionDialog: () => null }));
vi.mock('../src/components/DesktopWindowMaximizeButton.js', () => ({ DesktopWindowMaximizeButton: () => null }));
vi.mock('../src/components/SessionSettingsDialog.js', () => ({ SessionSettingsDialog: () => null, SupervisionSettingsDialog: () => null }));
vi.mock('../src/components/CloneSessionGroupDialog.js', () => ({ CloneSessionGroupDialog: () => null }));
vi.mock('../src/components/StartDiscussionDialog.js', () => ({ StartDiscussionDialog: () => null }));
vi.mock('../src/components/AskQuestionDialog.js', () => ({ AskQuestionDialog: () => null }));
vi.mock('../src/components/ServerContextMenu.js', () => ({ DeleteServerDialog: () => null, ServerContextMenu: () => null }));
vi.mock('../src/components/FloatingPanel.js', () => ({ FloatingPanel: ({ children }: any) => <div>{children}</div> }));
vi.mock('../src/components/SharedContextManagementPanel.js', () => ({ SharedContextManagementPanel: () => null }));
vi.mock('../src/components/ControlledNodesPanel.js', () => ({ ControlledNodesPanel: () => null }));
vi.mock('../src/components/ControlledNodeQuickMenu.js', () => ({ ControlledNodeQuickMenu: () => null }));
vi.mock('../src/components/RemoteDesktopPanel.js', () => ({ RemoteDesktopPanel: () => null }));
vi.mock('../src/components/RemoteDesktopWorkspace.js', () => ({ RemoteDesktopWorkspace: () => null }));
vi.mock('../src/components/RemoteDesktopWall.js', () => ({ REMOTE_DESKTOP_WALL_WINDOW_ID: 'wall', RemoteDesktopWall: () => null }));
vi.mock('../src/components/ContextDiagnosticsPanel.js', () => ({ ContextDiagnosticsPanel: () => null }));
vi.mock('../src/components/NewUserGuide.js', () => ({ NewUserGuide: () => null }));
vi.mock('../src/components/P2pRingProgress.js', () => ({ P2pRingProgress: () => null }));
vi.mock('../src/components/SidebarPinnedPanel.js', () => ({ SidebarPinnedPanel: () => null }));
vi.mock('../src/components/LocalWebPreviewPanel.js', () => ({ LocalWebPreviewPanel: () => null }));
vi.mock('../src/components/file-browser-lazy.js', () => ({ FileBrowser: () => null }));
vi.mock('../src/components/pinnedPanelTypes.js', () => ({
  LOCAL_WEB_PREVIEW_PANEL_TYPE: 'local-web-preview',
  SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE: 'shared-context-diagnostics',
  SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE: 'shared-context-management',
}));

const sessionPaneRenderCounts = vi.hoisted(() => new Map<string, number>());

vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ serverId, session, isActive }: any) => {
    const key = `${serverId}:${session.name}:${Boolean(isActive)}`;
    sessionPaneRenderCounts.set(key, (sessionPaneRenderCounts.get(key) ?? 0) + 1);
    return (
      <div
        data-testid={`pane-${serverId}-${session.name}`}
        data-active={String(Boolean(isActive))}
      />
    );
  },
}));

function restRow(name: string, projectName = name) {
  return {
    name,
    project_name: projectName,
    role: 'brain',
    state: 'idle',
    agent_type: 'codex-sdk',
    runtime_type: 'transport',
  };
}

function wsRow(name: string, opts?: { project?: string; incognito?: boolean }) {
  return {
    name,
    project: opts?.project ?? name,
    role: 'brain',
    state: 'idle',
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    ...(opts?.incognito ? { incognito: true } : {}),
  };
}

async function waitForLatestWs(minCount = 1) {
  await waitFor(() => {
    expect(wsInstances.length).toBeGreaterThanOrEqual(minCount);
    const latest = wsInstances.at(-1);
    expect(latest && latest.messageHandlers.length > 0).toBe(true);
  });
  return wsInstances.at(-1)!;
}

describe('Server switch tab restoration race', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    localStorage.clear();
    sessionStorage.clear();
    configureExpectedUserId(null);
    wsInstances.length = 0;
    sessionPaneRenderCounts.clear();
    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    fetchAuthAccountsMock.mockResolvedValue({ accounts: [], companionAccounts: [], maxAccounts: 5 });
    fetchCompanionTokensMock.mockResolvedValue(undefined);
    listControllableMachinesMock.mockResolvedValue([]);
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockReset();
    listManagedSharesForServerMock.mockResolvedValue([]);
    listP2pRunsMock.mockResolvedValue([]);
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
    fetchTimelineHistoryHttpMock.mockResolvedValue(null);
    fetchTimelineTextTailHttpMock.mockResolvedValue(null);
    listSubSessionsMock.mockResolvedValue([]);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  });

  afterEach(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('upgrades a temporary fallback tab to the remembered tab when REST later delivers the full list after A -> B -> A switch', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');
    writeServerSession('srv-b', 'deck_b_only');

    let returnToSrvACount = 0;
    let resolveDelayedSrvARest!: (val: { sessions: ReturnType<typeof restRow>[] }) => void;

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_target', 'Target')],
          });
        }
        return new Promise((resolve) => { resolveDelayedSrvARest = resolve; });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    // Switch to srv-b and overwrite srv-a cached session list with an incomplete snapshot lacking deck_a_target
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });

    writeCachedServerSessions('srv-a', [
      { name: 'deck_a_fallback', project: 'Fallback', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeServerSession('srv-a', 'deck_a_target');

    // Switch back to srv-a -> initial render falls back to deck_a_fallback
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_fallback')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');

    // Delayed REST delivers complete list containing deck_a_target -> MUST restore deck_a_target
    await act(async () => {
      resolveDelayedSrvARest({
        sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_target', 'Target')],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');
  }, 15_000);

  it('upgrades from incomplete cache AND incomplete REST fallback once authoritative WS session_list delivers remembered tab', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');
    writeServerSession('srv-b', 'deck_b_only');

    let returnToSrvACount = 0;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_target', 'Target')],
          });
        }
        // Simulate partial REST response missing deck_a_target
        return Promise.resolve({ sessions: [restRow('deck_a_fallback', 'Fallback')] });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    await waitForLatestWs(1);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    // Switch to srv-b
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitForLatestWs(2);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });

    // Incomplete cache + partial REST for srv-a
    writeCachedServerSessions('srv-a', [
      { name: 'deck_a_fallback', project: 'Fallback', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeServerSession('srv-a', 'deck_a_target');

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    const wsReturnA = await waitForLatestWs(3);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_fallback')?.getAttribute('data-active')).toBe('true');
    });

    // Authoritative WS session_list delivers full list -> MUST upgrade from fallback to deck_a_target
    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [wsRow('deck_a_fallback', { project: 'Fallback' }), wsRow('deck_a_target', { project: 'Target' })],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');
  }, 15_000);

  it('restores remembered tab when stale cached fallback is removed in authoritative WS session_list', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');
    writeServerSession('srv-b', 'deck_b_only');

    let returnToSrvACount = 0;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_target', 'Target')],
          });
        }
        return Promise.resolve({ sessions: [] });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    await waitForLatestWs(1);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitForLatestWs(2);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });

    // Cached session is a stale deleted session that does not exist on the daemon anymore
    writeCachedServerSessions('srv-a', [
      { name: 'deck_stale_deleted', project: 'Stale', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeServerSession('srv-a', 'deck_a_target');

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    const wsReturnA = await waitForLatestWs(3);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_stale_deleted')?.getAttribute('data-active')).toBe('true');
    });

    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [wsRow('deck_a_fallback', { project: 'Fallback' }), wsRow('deck_a_target', { project: 'Target' })],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('preserves explicit user tab click made before authoritative REST/WS session_list arrives', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');
    writeServerSession('srv-b', 'deck_b_only');

    let returnToSrvACount = 0;
    let resolveDelayedSrvARest!: (val: { sessions: ReturnType<typeof restRow>[] }) => void;

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_manual_click', 'Clicked'), restRow('deck_a_target', 'Target')],
          });
        }
        return new Promise((resolve) => { resolveDelayedSrvARest = resolve; });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    await waitForLatestWs(1);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitForLatestWs(2);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });

    writeCachedServerSessions('srv-a', [
      { name: 'deck_a_fallback', project: 'Fallback', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_a_manual_click', project: 'Clicked', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeServerSession('srv-a', 'deck_a_target');

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    const wsReturnA = await waitForLatestWs(3);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_fallback')?.getAttribute('data-active')).toBe('true');
    });

    // User clicks deck_a_manual_click BEFORE REST or WS arrives
    fireEvent.click(view.getByTestId('tab-pick-deck_a_manual_click'));
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_manual_click')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_manual_click');

    // Late REST + WS arrive with deck_a_target -> user's explicit click MUST remain selected
    await act(async () => {
      resolveDelayedSrvARest({
        sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_manual_click', 'Clicked'), restRow('deck_a_target', 'Target')],
      });
    });
    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_a_fallback', { project: 'Fallback' }),
          wsRow('deck_a_manual_click', { project: 'Clicked' }),
          wsRow('deck_a_target', { project: 'Target' }),
        ],
      });
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(view.queryByTestId('pane-srv-a-deck_a_manual_click')?.getAttribute('data-active')).toBe('true');
    expect(readServerSession('srv-a')).toBe('deck_a_manual_click');
  }, 15_000);

  it('stays safely on fallback without re-triggering selection when remembered tab is genuinely absent from complete WS session_list', async () => {
    history.replaceState(null, '', '/#/srv-a');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_deleted');
    writeCachedServerSessions('srv-a', [
      { name: 'deck_a_fallback', project: 'Fallback', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 }],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_a_fallback', 'Fallback')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    const ws = await waitForLatestWs(1);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_fallback')?.getAttribute('data-active')).toBe('true');
    });

    await act(async () => {
      ws.connected = true;
      ws.emit({ type: 'session_list', sessions: [wsRow('deck_a_fallback', { project: 'Fallback' })] });
      ws.emit({ type: 'session_list', sessions: [wsRow('deck_a_fallback', { project: 'Fallback' })] });
    });

    expect(view.queryByTestId('pane-srv-a-deck_a_fallback')?.getAttribute('data-active')).toBe('true');
    // Fallback never overwrites the remembered tab in storage
    expect(readServerSession('srv-a')).toBe('deck_a_deleted');
  }, 15_000);

  it('restores remembered incognito tab once WS session_list delivers it after switching back', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_normal');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_normal');
    writeServerSession('srv-b', 'deck_b_only');

    let srvARestCount = 0;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        srvARestCount += 1;
        return Promise.resolve({ sessions: [restRow('deck_a_normal', 'Normal')] });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    const ws1 = await waitForLatestWs(1);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_normal')?.getAttribute('data-active')).toBe('true');
    });

    // Receive an incognito session on srv-a and click it
    await act(async () => {
      ws1.connected = true;
      ws1.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_a_normal', { project: 'Normal' }),
          wsRow('deck_a_incog', { project: 'Incog', incognito: true }),
        ],
      });
    });

    const incogTab = await waitFor(() => {
      const btn = view.queryByTestId('tab-pick-deck_a_incog') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(incogTab);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_incog')?.getAttribute('data-active')).toBe('true');
    });

    // Switch to srv-b (remembering deck_a_incog in incognitoActiveSessionByServerRef),
    // then clear cached incognito list before switching back so return initially falls back to deck_a_normal
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitForLatestWs(2);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });

    // Simulate daemon/WS reconnect not having incognito cached in REST (only normal session in REST/cache)
    // Note: if incognitoMainSessionsByServerRef already retains it across switch, switch back still preserves it;
    // either way, once WS session_list arrives with deck_a_incog it remains/restores as active without leaking into hash.
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    const wsReturnA = await waitForLatestWs(3);

    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_a_normal', { project: 'Normal' }),
          wsRow('deck_a_incog', { project: 'Incog', incognito: true }),
        ],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_incog')?.getAttribute('data-active')).toBe('true');
    });
    expect(srvARestCount).toBeGreaterThanOrEqual(2);
    expect(window.location.hash).not.toContain('deck_a_incog');
  }, 15_000);

  it('recovers remembered tab across empty cache, rapid A -> B -> A before B REST settles, partial REST fallback, and full WS session_list', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');

    let returnToSrvACount = 0;
    let resolvePendingB!: (val: { sessions: ReturnType<typeof restRow>[] }) => void;

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [restRow('deck_a_fallback', 'Fallback'), restRow('deck_a_target', 'Target')],
          });
        }
        return Promise.resolve({ sessions: [restRow('deck_a_fallback', 'Fallback')] });
      }
      if (path === '/api/server/srv-b/sessions') {
        return new Promise((resolve) => { resolvePendingB = resolve; });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    await waitForLatestWs(1);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    // Rapid A -> B -> A before Server B REST resolves, with empty cache for srv-a
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitForLatestWs(2);

    localStorage.removeItem('rcc_sessions_cache_srv-a');
    writeServerSession('srv-a', 'deck_a_target');

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    const wsReturnA = await waitForLatestWs(3);

    // Late Server B REST resolves after user returned to A -> must be ignored
    await act(async () => {
      resolvePendingB({ sessions: [restRow('deck_b_only', 'B')] });
    });

    // Partial REST for srv-a lands on fallback deck_a_fallback without poisoning remembered state
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_fallback')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');

    // Authoritative WS session_list delivers deck_a_target -> MUST restore deck_a_target
    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [wsRow('deck_a_fallback', { project: 'Fallback' }), wsRow('deck_a_target', { project: 'Target' })],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');
  }, 15_000);

  it('restores remembered tab over same-project replacement when an unconfirmed cached fallback turns into a hidden worker on WS session_list', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');
    writeServerSession('srv-b', 'deck_b_only');

    let returnToSrvACount = 0;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [restRow('deck_p1_brain', 'ProjOne'), restRow('deck_a_target', 'ProjTarget')],
          });
        }
        return Promise.resolve({ sessions: [] });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    await waitForLatestWs(1);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitForLatestWs(2);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });

    // Cached fallback was navigable as a legacy brain entry, but live daemon now marks it a hidden worker (role: 'w1')
    writeCachedServerSessions('srv-a', [
      { name: 'deck_p1_legacy', project: 'ProjOne', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeServerSession('srv-a', 'deck_a_target');

    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    const wsReturnA = await waitForLatestWs(3);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_p1_legacy')?.getAttribute('data-active')).toBe('true');
    });

    // Authoritative WS session_list marks deck_p1_legacy as hidden worker (`role: 'w1'`) alongside same-project `deck_p1_brain`
    // AND the user's remembered `deck_a_target` in `ProjTarget` -> MUST restore `deck_a_target`, NOT `deck_p1_brain`!
    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [
          { ...wsRow('deck_p1_legacy', { project: 'ProjOne' }), role: 'w1' },
          wsRow('deck_p1_brain', { project: 'ProjOne' }),
          wsRow('deck_a_target', { project: 'ProjTarget' }),
        ],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');
  }, 15_000);

  it('restores remembered tab when a pendingDashboardTabCandidate is rejected by authoritative WS session_list', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_a_target');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_a_target');

    let returnToSrvACount = 0;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        returnToSrvACount += 1;
        if (returnToSrvACount === 1) {
          return Promise.resolve({
            sessions: [
              restRow('deck_a_candidate', 'Candidate'),
              restRow('deck_a_fallback', 'Fallback'),
              restRow('deck_a_target', 'Target'),
            ],
          });
        }
        return Promise.resolve({ sessions: [restRow('deck_a_fallback', 'Fallback')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    const ws1 = await waitForLatestWs(1);

    await act(async () => {
      ws1.connected = true;
      ws1.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_a_candidate', { project: 'Candidate' }),
          wsRow('deck_a_fallback', { project: 'Fallback' }),
          wsRow('deck_a_target', { project: 'Target' }),
        ],
      });
    });

    // Click deck_a_target deliberately so it's remembered
    fireEvent.click(view.getByTestId('tab-pick-deck_a_target'));
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });

    // Return to dashboard, then press Ctrl+1 to return targeting deck_a_candidate (which disappeared on daemon)
    const homeBtn = view.container.querySelector('button[title="common.home"], button[title="Home"]') as HTMLButtonElement;
    expect(homeBtn).not.toBeNull();
    fireEvent.click(homeBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')).toBeNull();
    });

    writeCachedServerSessions('srv-a', [
      { name: 'deck_a_fallback', project: 'Fallback', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeServerSession('srv-a', 'deck_a_target');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true }));
    });
    const wsReturnA = await waitForLatestWs(2);

    // Authoritative WS rejects missing candidate deck_a_candidate -> MUST restore remembered deck_a_target
    await act(async () => {
      wsReturnA.connected = true;
      wsReturnA.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_a_fallback', { project: 'Fallback' }),
          wsRow('deck_a_target', { project: 'Target' }),
        ],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_a_target')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_a_target');
  }, 15_000);

  it('remembers and restores the last deliberately opened tab and open sub-windows on a server-kind shared server across server switches', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_own_1');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');

    const sharedServerEntry = {
      id: 'share-srv-pub',
      grantKind: 'server',
      serverId: 'vm-124-pub',
      serverName: 'vm-124-pub',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server', serverId: 'vm-124-pub' },
      targetLabel: 'vm-124-pub',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'server', effectiveRole: 'participant', shareIds: ['share-srv-pub'] },
      status: 'active',
    };

    discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'vm-124-pub', name: 'vm-124-pub', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'vm-124-pub' },
      coverage: { kind: 'server', effectiveRole: 'participant' },
      sessions: [
        { sessionName: 'deck_shared_1', title: 'SharedOne', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_2', title: 'SharedTwo', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_3', title: 'SharedThree', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
      ],
      subSessions: [
        {
          subSessionId: 'sub_shared_2',
          sessionName: 'deck_sub_sub_shared_2',
          parentSessionName: 'deck_shared_2',
          type: 'codex-sdk',
          state: 'idle',
          label: 'SubTwo',
        },
      ],
    });
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({
          sessions: [restRow('deck_own_1', 'OwnOne'), restRow('deck_own_2', 'OwnTwo')],
        });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    const wsA = await waitForLatestWs(1);
    await act(async () => {
      wsA.connected = true;
      wsA.emit({
        type: 'session_list',
        sessions: [wsRow('deck_own_1', { project: 'OwnOne' }), wsRow('deck_own_2', { project: 'OwnTwo' })],
      });
    });

    // Deliberately pick deck_own_2 on owned srv-a.
    fireEvent.click(view.getByTestId('tab-pick-deck_own_2'));
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_own_2')?.getAttribute('data-active')).toBe('true');
      expect(readServerSession('srv-a')).toBe('deck_own_2');
    });

    // Switch to shared server vm-124-pub.
    const sharedServerBtn = await waitFor(() => {
      const btn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        (b.getAttribute('title') ?? '').includes('vm-124-pub') || (b.textContent ?? '').includes('vm-124-pub'),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(sharedServerBtn);

    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_1')?.getAttribute('data-active')).toBe('true');
    });
    // Initial auto-selection on the shared server does not invent a deliberate choice yet.
    expect(readSharedServerSession('vm-124-pub')).toBeNull();
    expect(readServerSession('srv-a')).toBe('deck_own_2');
    expect(readLastRememberedServerId()).toBe('srv-a');

    // Deliberately pick deck_shared_2 and open its sub-session window sub_shared_2.
    fireEvent.click(view.getByTestId('tab-pick-deck_shared_2'));
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_2')?.getAttribute('data-active')).toBe('true');
      expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_2');
    });
    // Deliberate selection on a shared server MUST NOT pollute owned readLastRememberedServerId().
    expect(readLastRememberedServerId()).toBe('srv-a');
    fireEvent.click(view.getByTestId('sub-pick-sub_shared_2'));
    await waitFor(() => {
      expect(view.queryByTestId('subwin-sub_shared_2')).not.toBeNull();
    });
    expect(readServerSession('vm-124-pub')).toBeNull();

    // Switch back to owned srv-a: preserves both srv-a's deck_own_2 and shared vm-124-pub's tab + sub-window state.
    const ownedServerBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      (b.getAttribute('title') ?? '').includes('Server A') || (b.textContent ?? '').includes('Server A'),
    )!;
    fireEvent.click(ownedServerBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_own_2')?.getAttribute('data-active')).toBe('true');
      expect(view.queryByTestId('subwin-sub_shared_2')).toBeNull();
    });
    expect(readServerSession('srv-a')).toBe('deck_own_2');
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_2');
    const scopedOpenSubsKey = `rcc_open_subs_v2_${encodeURIComponent(getCurrentAuthScopeKey())}_vm-124-pub_deck_shared_2`;
    expect(JSON.parse(localStorage.getItem(scopedOpenSubsKey) ?? '[]')).toEqual(['sub_shared_2']);
    expect(localStorage.getItem('rcc_open_subs_deck_shared_2')).toBeNull();

    // Switch back to shared server vm-124-pub: must restore deck_shared_2 AND subwin-sub_shared_2!
    const sharedServerBtnAgain = Array.from(view.container.querySelectorAll('button')).find((b) =>
      (b.getAttribute('title') ?? '').includes('vm-124-pub') || (b.textContent ?? '').includes('vm-124-pub'),
    )!;
    fireEvent.click(sharedServerBtnAgain);
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_2')?.getAttribute('data-active')).toBe('true');
      expect(view.queryByTestId('subwin-sub_shared_2')).not.toBeNull();
    });
    expect(readServerSession('srv-a')).toBe('deck_own_2');
    expect(readServerSession('vm-124-pub')).toBeNull();
    expect(readLastRememberedServerId()).toBe('srv-a');

    // Return to Dashboard via Home button (`handleBackToDashboard` uses selectedShareTargetNavRef):
    // must keep shared vm-124-pub remembered as deck_shared_2 and NOT pollute owned srv-a / readLastRememberedServerId().
    const homeBtn = view.container.querySelector('button[title="common.home"], button[title="Home"]') as HTMLButtonElement;
    expect(homeBtn).not.toBeNull();
    fireEvent.click(homeBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_2')).toBeNull();
    });
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_2');
    expect(readServerSession('vm-124-pub')).toBeNull();
    expect(readLastRememberedServerId()).toBe('srv-a');
  }, 15_000);

  it('keeps scoped main/subsession shares isolated from full-share and owned memory (including same serverId) and keeps owned auto-entry MRU unpolluted', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_own_1');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_own_a');
    writeServerSession('srv-b', 'deck_own_b');
    writeServerSession('srv-main-share', 'deck_owner_preserved');
    writeSharedServerSession('srv-main-share', 'deck_full_share_preserved');
    writeSharedServerSession('vm-124-pub', 'deck_shared_revoked');

    const mainScopedEntry = {
      id: 'share-main-only',
      grantKind: 'main',
      serverId: 'srv-main-share',
      serverName: 'Scoped Main Host',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'main', serverId: 'srv-main-share', sessionName: 'deck_scoped_main' },
      targetLabel: 'Scoped Main',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'main', effectiveRole: 'participant', shareIds: ['share-main-only'] },
      status: 'active',
    };
    const subScopedEntry = {
      id: 'share-sub-only',
      grantKind: 'subsession',
      serverId: 'srv-sub-share',
      serverName: 'Scoped Sub Host',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'subsession', serverId: 'srv-sub-share', subSessionId: 'sub_scoped_1' },
      targetLabel: 'Scoped Sub',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'subsession', effectiveRole: 'participant', shareIds: ['share-sub-only'] },
      status: 'active',
    };
    const sharedServerEntry = {
      id: 'share-srv-pub',
      grantKind: 'server',
      serverId: 'vm-124-pub',
      serverName: 'vm-124-pub',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server', serverId: 'vm-124-pub' },
      targetLabel: 'vm-124-pub',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'server', effectiveRole: 'participant', shareIds: ['share-srv-pub'] },
      status: 'active',
    };

    discoverSharedEntriesMock.mockResolvedValue([mainScopedEntry, subScopedEntry, sharedServerEntry]);
    openSharedEntryMock.mockImplementation(async (target: any) => {
      if (target?.kind === 'main') {
        return {
          server: { id: 'srv-main-share', name: 'Scoped Main Host', status: 'online', lastHeartbeatAt: Date.now() },
          target,
          coverage: { kind: 'main', effectiveRole: 'participant' },
          sessions: [
            { sessionName: 'deck_scoped_main', title: 'ScopedMain', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
          ],
          subSessions: [],
        };
      }
      if (target?.kind === 'subsession') {
        return {
          server: { id: 'srv-sub-share', name: 'Scoped Sub Host', status: 'online', lastHeartbeatAt: Date.now() },
          target,
          coverage: { kind: 'subsession', effectiveRole: 'participant' },
          sessions: [
            { sessionName: 'deck_parent_container', title: 'Parent', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
          ],
          subSessions: [
            {
              subSessionId: 'sub_scoped_1',
              sessionName: 'deck_sub_sub_scoped_1',
              parentSessionName: 'deck_parent_container',
              type: 'codex-sdk',
              state: 'idle',
              label: 'ScopedSub',
            },
          ],
        };
      }
      return {
        server: { id: 'vm-124-pub', name: 'vm-124-pub', status: 'online', lastHeartbeatAt: Date.now() },
        target: { kind: 'server', serverId: 'vm-124-pub' },
        coverage: { kind: 'server', effectiveRole: 'participant' },
        sessions: [
          { sessionName: 'deck_shared_first', title: 'First', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
          { sessionName: 'deck_shared_other', title: 'Other', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        ],
        subSessions: [],
      };
    });
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) {
        const serverId = new URL(path, 'http://x').searchParams.get('serverId');
        return Promise.resolve({
          sessions: serverId === 'srv-b'
            ? [{ serverId: 'srv-b', sessionName: 'deck_own_b', previewUpdatedAt: Date.now() }]
            : serverId === 'srv-a'
              ? [{ serverId: 'srv-a', sessionName: 'deck_own_a', previewUpdatedAt: Date.now() - 86_400_000 }]
              : [],
        });
      }
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_own_a', 'OwnA')] });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_own_b', 'OwnB')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    const wsA = await waitForLatestWs(1);
    await act(async () => {
      wsA.connected = true;
      wsA.emit({ type: 'session_list', sessions: [wsRow('deck_own_a', { project: 'OwnA' })] });
    });

    // Owned srv-a was remembered BEFORE switching to scoped/shared servers; keep srv-a at head of owned MRU.
    writeServerSession('srv-a', 'deck_own_a');

    // Open main-scoped share -> must never touch full-share OR owned memory for srv-main-share.
    const mainBtn = await waitFor(() => {
      const btn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        (b.getAttribute('title') ?? '').includes('Scoped Main Host') || (b.textContent ?? '').includes('Scoped Main Host'),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(mainBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-main-share-deck_scoped_main')?.getAttribute('data-active')).toBe('true');
    });
    expect(readSharedServerSession('srv-main-share')).toBe('deck_full_share_preserved');
    expect(readServerSession('srv-main-share')).toBe('deck_owner_preserved');

    // Open subsession-scoped share -> must never touch shared or owned memory for srv-sub-share.
    const subBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      (b.getAttribute('title') ?? '').includes('Scoped Sub Host') || (b.textContent ?? '').includes('Scoped Sub Host'),
    )!;
    fireEvent.click(subBtn);
    await waitFor(() => {
      expect(view.queryByTestId('subwin-sub_scoped_1')).not.toBeNull();
    });
    expect(readSharedServerSession('srv-sub-share')).toBeNull();
    expect(readServerSession('srv-sub-share')).toBeNull();

    // Open server-kind shared server whose remembered tab ('deck_shared_revoked') is gone -> falls back to deck_shared_first without clobbering memory.
    const pubBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      (b.getAttribute('title') ?? '').includes('vm-124-pub') || (b.textContent ?? '').includes('vm-124-pub'),
    )!;
    fireEvent.click(pubBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_first')?.getAttribute('data-active')).toBe('true');
    });
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_revoked');

    // Deliberately pick deck_shared_other on vm-124-pub, then verify owned auto-entry (with no rcc_server) still picks srv-a, NOT srv-b or vm-124-pub.
    fireEvent.click(view.getByTestId('tab-pick-deck_shared_other'));
    await waitFor(() => {
      expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_other');
    });
    expect(readLastRememberedServerId()).toBe('srv-a');

    view.unmount();
    cleanup();
    sessionStorage.clear();
    history.replaceState(null, '', '/');
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    const viewAuto = render(<App />);
    await waitFor(() => {
      expect(viewAuto.queryByTestId('pane-srv-a-deck_own_a')?.getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_server')).toBe('srv-a');
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_other');
  }, 15_000);

  it('persists re-clicking an already-active tab over a stale remembered tab on both owned and server-kind shared servers across A -> B -> A', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_hotwave_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    // Stale older remembered tabs differ from the active tab being worked in.
    writeServerSession('srv-a', 'deck_welcome_brain');
    writeServerSession('srv-b', 'deck_b_only');
    writeSharedServerSession('vm-124-pub', 'deck_shared_welcome');

    const sharedServerEntry = {
      id: 'share-srv-pub',
      grantKind: 'server',
      serverId: 'vm-124-pub',
      serverName: 'vm-124-pub',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server', serverId: 'vm-124-pub' },
      targetLabel: 'vm-124-pub',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'server', effectiveRole: 'participant', shareIds: ['share-srv-pub'] },
      status: 'active',
    };

    discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'vm-124-pub', name: 'vm-124-pub', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'vm-124-pub' },
      coverage: { kind: 'server', effectiveRole: 'participant' },
      sessions: [
        { sessionName: 'deck_shared_alpha', title: 'Alpha', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_hotwave', title: 'Hotwave', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_welcome', title: 'Welcome', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
      ],
      subSessions: [],
    });
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({
          sessions: [
            restRow('deck_alpha_brain', 'Alpha'),
            restRow('deck_hotwave_brain', 'Hotwave'),
            restRow('deck_welcome_brain', 'Welcome'),
          ],
        });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);
    const wsA = await waitForLatestWs(1);
    await act(async () => {
      wsA.connected = true;
      wsA.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_alpha_brain', { project: 'Alpha' }),
          wsRow('deck_hotwave_brain', { project: 'Hotwave' }),
          wsRow('deck_welcome_brain', { project: 'Welcome' }),
        ],
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });

    // Re-click already-active owned tab -> must persist over stale deck_welcome_brain
    fireEvent.click(view.getByTestId('tab-pick-deck_hotwave_brain'));
    expect(readServerSession('srv-a')).toBe('deck_hotwave_brain');

    // Switch to srv-b and back to srv-a -> must stay on deck_hotwave_brain
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_hotwave_brain');

    // Switch to shared server vm-124-pub via hash route targeting deck_shared_hotwave while stale memory held deck_shared_welcome
    await act(async () => {
      window.location.hash = '#/vm-124-pub/deck_shared_hotwave?shared=share-srv-pub';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_hotwave')?.getAttribute('data-active')).toBe('true');
    });

    // Re-click already-active shared tab -> must persist deck_shared_hotwave
    fireEvent.click(view.getByTestId('tab-pick-deck_shared_hotwave'));
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_hotwave');

    // Switch to srv-b and back to vm-124-pub -> must restore deck_shared_hotwave (not stale deck_shared_welcome)
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });
    const sharedBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      (b.getAttribute('title') ?? '').includes('vm-124-pub') || (b.textContent ?? '').includes('vm-124-pub'),
    )!;
    fireEvent.click(sharedBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_hotwave')?.getAttribute('data-active')).toBe('true');
    });
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_hotwave');
  }, 15_000);

  it('preserves autoEntry and external-route active tabs across A -> B -> A without a second tab click', async () => {
    history.replaceState(null, '', '/');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    // No rcc_server so autoEntry runs; srv-a has stale rcc_session = deck_welcome_brain while recent activity is on deck_hotwave_brain.
    writeServerSession('srv-a', 'deck_welcome_brain');
    writeServerSession('srv-b', 'deck_b_only');

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) {
        const serverId = new URL(path, 'http://x').searchParams.get('serverId');
        if (serverId === 'srv-a') {
          return Promise.resolve({
            sessions: [
              { serverId: 'srv-a', sessionName: 'deck_welcome_brain', previewUpdatedAt: 100 },
              { serverId: 'srv-a', sessionName: 'deck_hotwave_brain', previewUpdatedAt: 999_999 },
            ],
          });
        }
        return Promise.resolve({ sessions: [] });
      }
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({
          sessions: [
            restRow('deck_alpha_brain', 'Alpha'),
            restRow('deck_hotwave_brain', 'Hotwave'),
            restRow('deck_welcome_brain', 'Welcome'),
          ],
        });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    // autoEntry picks srv-a + deck_hotwave_brain; REST must not revert it to stale deck_welcome_brain.
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });
    const wsA = await waitForLatestWs(1);
    await act(async () => {
      wsA.connected = true;
      wsA.emit({
        type: 'session_list',
        sessions: [
          wsRow('deck_alpha_brain', { project: 'Alpha' }),
          wsRow('deck_hotwave_brain', { project: 'Hotwave' }),
          wsRow('deck_welcome_brain', { project: 'Welcome' }),
        ],
      });
    });

    // Switch A -> B -> A WITHOUT clicking any tab -> must preserve deck_hotwave_brain
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_hotwave_brain');

    // Now test external route (hashchange) selecting deck_alpha_brain while stale memory would differ:
    // switch to srv-b first, then hashchange to #/srv-a/deck_alpha_brain, then switch A -> B -> A without clicking tab.
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });
    await act(async () => {
      window.location.hash = '#/srv-a/deck_alpha_brain';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_alpha_brain')?.getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server A"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_alpha_brain')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('deck_alpha_brain');
  }, 15_000);

  it('honors pinnedTabs + tabOrder for fallback selection across initial hydration, server switch, and shared server open while preserving PR #72 fallback race guard', async () => {
    history.replaceState(null, '', '/#/srv-a');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    // Pinned tab uses legacy bare entry for owner srv-a, and account+server scoped keys for vm-124-pub and srv-b.
    localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify({
      v: [
        'deck_hotwave_brain',
        buildPaneSessionKey('vm-124-pub', 'deck_shared_hotwave', { accountUserId: 'user-1' }),
        buildPaneSessionKey('srv-b', 'deck_b_only', { accountUserId: 'user-1' }),
      ],
      t: 1,
    }));
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify({
      v: [
        'deck_welcome_brain',
        'deck_alpha_brain',
        'deck_hotwave_brain',
        buildPaneSessionKey('vm-124-pub', 'deck_shared_welcome', { accountUserId: 'user-1' }),
        buildPaneSessionKey('vm-124-pub', 'deck_shared_alpha', { accountUserId: 'user-1' }),
        buildPaneSessionKey('vm-124-pub', 'deck_shared_hotwave', { accountUserId: 'user-1' }),
      ],
      t: 1,
    }));
    // Cached sessions on srv-a have raw/alphabetical order BEFORE deck_hotwave_brain, and NO remembered tab.
    writeCachedServerSessions('srv-a', [
      { name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_welcome_brain', project: 'Welcome', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_hotwave_brain', project: 'Hotwave', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);

    const sharedServerEntry = {
      id: 'share-srv-pub',
      grantKind: 'server',
      serverId: 'vm-124-pub',
      serverName: 'vm-124-pub',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server', serverId: 'vm-124-pub' },
      targetLabel: 'vm-124-pub',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'server', effectiveRole: 'participant', shareIds: ['share-srv-pub'] },
      status: 'active',
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'vm-124-pub', name: 'vm-124-pub', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'vm-124-pub' },
      coverage: { kind: 'server', effectiveRole: 'participant' },
      sessions: [
        { sessionName: 'deck_shared_alpha', title: 'Alpha', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_welcome', title: 'Welcome', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_hotwave', title: 'Hotwave', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
      ],
      subSessions: [],
    });

    let srvARestCount = 0;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        srvARestCount += 1;
        if (srvARestCount === 1) {
          return Promise.resolve({
            sessions: [
              restRow('deck_alpha_brain', 'Alpha'),
              restRow('deck_welcome_brain', 'Welcome'),
              restRow('deck_hotwave_brain', 'Hotwave'),
            ],
          });
        }
        // Later switch back to srv-a: incomplete REST lacking remembered target-tab
        return Promise.resolve({
          sessions: [
            restRow('deck_alpha_brain', 'Alpha'),
            restRow('deck_hotwave_brain', 'Hotwave'),
          ],
        });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_b_only', 'B')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    // Initial hydration with no remembered tab picks pinned Tab #1 (deck_hotwave_brain), not alphabetical deck_alpha_brain
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });

    // Open shared server with no remembered shared tab -> picks pinned deck_shared_hotwave, not raw/alphabetical deck_shared_alpha
    const sharedBtn = await waitFor(() => {
      const btn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        (b.getAttribute('title') ?? '').includes('vm-124-pub') || (b.textContent ?? '').includes('vm-124-pub'),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(sharedBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_hotwave')?.getAttribute('data-active')).toBe('true');
    });
    expect(readSharedServerSession('vm-124-pub')).toBeNull();

    // PR #72 guard: set srv-a remembered tab to 'target-tab' (absent from incomplete cache & incomplete REST)
    writeServerSession('srv-a', 'target-tab');
    writeCachedServerSessions('srv-a', [
      { name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_hotwave_brain', project: 'Hotwave', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);

    // Switch to srv-a before WS delivers target-tab -> transient fallback shows pinned deck_hotwave_brain
    const srvABtn = Array.from(view.container.querySelectorAll('button.server-icon-server')).find((b) =>
      b.getAttribute('aria-label') === 'Server A',
    ) as HTMLButtonElement;
    fireEvent.click(srvABtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });
    expect(readSharedServerSession('vm-124-pub')).toBe('deck_shared_hotwave');

    // Switch away to srv-b BEFORE WS session_list settles -> must NOT overwrite remembered 'target-tab'
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_only')?.getAttribute('data-active')).toBe('true');
    });
    expect(readServerSession('srv-a')).toBe('target-tab');
  }, 15_000);

  it('freezes legacy rcc_sync_tab_pinned owner to srv-a and does not leak bare pins to a different server', async () => {
    history.replaceState(null, '', '/#/srv-a');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    // Only bare synced legacy keys exist (no rcc_tab_pinned / rcc_tab_order / rcc_viewModes).
    localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify({
      v: ['deck_hotwave_brain', 'deck_b_hotwave'],
      t: 1,
    }));
    writeCachedServerSessions('srv-a', [
      { name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_hotwave_brain', project: 'Hotwave', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeCachedServerSessions('srv-b', [
      { name: 'deck_b_alpha', project: 'BAlpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_b_hotwave', project: 'BHotwave', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({
          sessions: [restRow('deck_alpha_brain', 'Alpha'), restRow('deck_hotwave_brain', 'Hotwave')],
        });
      }
      if (path === '/api/server/srv-b/sessions') {
        return Promise.resolve({
          sessions: [restRow('deck_b_alpha', 'BAlpha'), restRow('deck_b_hotwave', 'BHotwave')],
        });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    // Owner server srv-a honors bare legacy rcc_sync_tab_pinned entry.
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
    });

    // Different server srv-b must NOT inherit bare 'deck_b_hotwave' pin -> picks alphabetical deck_b_alpha.
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server B"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_b_alpha')?.getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('scopes shared server fallback prefs to entry.accountUserId so primary account A bare pins do not apply to companion account B while B scoped pins do', async () => {
    fetchMeMock.mockResolvedValue({ id: 'user-a', is_admin: true, display_name: 'A', username: 'a', has_password: true });
    history.replaceState(null, '', '/#/srv-a');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    // Freeze legacy bare owner to (srv-a, user-a). Include bare pin/order that would win for account A,
    // plus a scoped pin for companion account user-b on shared server vm-124-pub.
    localStorage.setItem('rcc_legacy_session_pref_owner_v1', JSON.stringify({
      serverId: 'vm-124-pub',
      accountUserId: 'user-a',
    }));
    localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify({
      v: [
        'deck_shared_a_pin',
        buildPaneSessionKey('vm-124-pub', 'deck_shared_b_pin', { accountUserId: 'user-b' }),
      ],
      t: 1,
    }));
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify({
      v: ['deck_shared_a_pin', 'deck_shared_alpha', 'deck_shared_b_pin'],
      t: 1,
    }));
    writeCachedServerSessions('srv-a', [
      { name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);

    const companionSharedEntry = {
      id: 'share-srv-b-acct',
      grantKind: 'server',
      serverId: 'vm-124-pub',
      serverName: 'vm-124-pub',
      serverStatus: 'online',
      lastHeartbeatAt: Date.now(),
      accountUserId: 'user-b',
      target: { kind: 'server', serverId: 'vm-124-pub' },
      targetLabel: 'vm-124-pub',
      role: 'participant',
      effectiveRole: 'participant',
      coverage: { kind: 'server', effectiveRole: 'participant', shareIds: ['share-srv-b-acct'] },
      status: 'active',
    };
    discoverSharedEntriesMock.mockResolvedValue([companionSharedEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'vm-124-pub', name: 'vm-124-pub', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'vm-124-pub' },
      coverage: { kind: 'server', effectiveRole: 'participant' },
      sessions: [
        { sessionName: 'deck_shared_alpha', title: 'Alpha', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_a_pin', title: 'APin', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
        { sessionName: 'deck_shared_b_pin', title: 'BPin', state: 'idle', agentType: 'codex-sdk', supervisionMode: null },
      ],
      subSessions: [],
    });

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-a' });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-a', name: 'Server A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
          ],
        });
      }
      if (path === '/api/server/srv-a/sessions') {
        return Promise.resolve({ sessions: [restRow('deck_alpha_brain', 'Alpha')] });
      }
      return Promise.resolve({});
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    const sharedBtn = await waitFor(() => {
      const btn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        (b.getAttribute('title') ?? '').includes('vm-124-pub') || (b.textContent ?? '').includes('vm-124-pub'),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(sharedBtn);

    // Must ignore user-a's bare 'deck_shared_a_pin' even though legacy owner serverId is vm-124-pub,
    // and must honor user-b's scoped 'deck_shared_b_pin' key.
    await waitFor(() => {
      expect(view.queryByTestId('pane-vm-124-pub-deck_shared_b_pin')?.getAttribute('data-active')).toBe('true');
    });
  }, 15_000);
});
