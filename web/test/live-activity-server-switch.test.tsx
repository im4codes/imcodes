/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { GlobalTaskBrainSummary } from '../../shared/global-task-mode.js';

const {
  apiFetchMock,
  fetchMeMock,
  fetchAuthAccountsMock,
  fetchCompanionTokensMock,
  listControllableMachinesMock,
  discoverSharedEntriesMock,
  listManagedSharesForServerMock,
  listP2pRunsMock,
  getUserPrefMock,
  saveUserPrefMock,
  fetchTimelineHistoryHttpMock,
  fetchTimelineTextTailHttpMock,
  listSubSessionsMock,
  nativeState,
  prefsStore,
  wsInstances,
  globalTaskSubscribers,
  globalTaskStateRef,
  updateLiveActivitySpy,
} = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  fetchMeMock: vi.fn(),
  fetchAuthAccountsMock: vi.fn(),
  fetchCompanionTokensMock: vi.fn(),
  listControllableMachinesMock: vi.fn(),
  discoverSharedEntriesMock: vi.fn(),
  listManagedSharesForServerMock: vi.fn(),
  listP2pRunsMock: vi.fn(),
  getUserPrefMock: vi.fn(),
  saveUserPrefMock: vi.fn(),
  fetchTimelineHistoryHttpMock: vi.fn(),
  fetchTimelineTextTailHttpMock: vi.fn(),
  listSubSessionsMock: vi.fn(),
  nativeState: {
    isNative: true,
    platform: 'ios' as 'web' | 'ios' | 'android',
    serverUrl: 'https://api.example.com' as string | null,
  },
  prefsStore: new Map<string, string>(),
  wsInstances: [] as Array<{
    serverId: string | undefined;
    accountUserId: string | null | undefined;
    disconnected: boolean;
    connected: boolean;
    connectionAttemptInFlight: boolean;
    messageHandlers: Array<(msg: Record<string, unknown>) => void>;
    latencyHandler: ((ms: number) => void) | null;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    getExplicitAccountUserId: () => string | null | undefined;
    onMessage: ReturnType<typeof vi.fn>;
    emitMessage: (msg: Record<string, unknown>) => void;
  }>,
  globalTaskSubscribers: new Set<(state: unknown) => void>(),
  globalTaskStateRef: {
    current: {
      connected: true,
      connecting: false,
      loading: false,
      error: null as string | null,
      snapshotSeq: 1,
      tasks: [] as unknown[],
      brains: [] as GlobalTaskBrainSummary[],
      servers: [] as Array<{ id: string; name: string; online: boolean }>,
      stats: null as unknown,
      mutedServerIds: [] as string[],
      mutedProjectKeys: [] as string[],
      pinnedBrains: [] as unknown[],
      recentBrains: [] as unknown[],
      latestBrainTexts: {} as Record<string, unknown>,
      lastSyncedAt: Date.now(),
    },
  },
  updateLiveActivitySpy: vi.fn(async () => undefined),
}));

const stableT = vi.hoisted(() => (key: string, opts?: any) => (
  typeof opts === 'object' && opts?.defaultValue ? String(opts.defaultValue) : key
));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: vi.fn() } }),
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
    fetchAuthAccounts: (...args: unknown[]) => fetchAuthAccountsMock(...args),
    fetchCompanionTokens: (...args: unknown[]) => fetchCompanionTokensMock(...args),
    listControllableMachines: (...args: unknown[]) => listControllableMachinesMock(...args),
    fetchMe: (...args: unknown[]) => fetchMeMock(...args),
    listManagedSharesForServer: (...args: unknown[]) => listManagedSharesForServerMock(...args),
    listP2pRuns: (...args: unknown[]) => listP2pRunsMock(...args),
    getApiKey: () => 'api-key-a',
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

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeState.isNative,
    getPlatform: () => nativeState.platform,
    Plugins: {
      ImcodesPro: {
        updateLiveActivity: updateLiveActivitySpy,
      },
    },
  },
  registerPlugin: vi.fn(() => ({
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => ({ running: false })),
    addListener: vi.fn(() => Promise.resolve({ remove: vi.fn(async () => undefined) })),
  })),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: prefsStore.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => { prefsStore.set(key, value); }),
    remove: vi.fn(async ({ key }: { key: string }) => { prefsStore.delete(key); }),
  },
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn(() => Promise.resolve({ remove: vi.fn(async () => undefined) })),
    checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
    register: vi.fn(async () => undefined),
    requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
  },
}));

vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: vi.fn(async () => undefined), setBackgroundColor: vi.fn(async () => undefined) },
  Style: { Dark: 'DARK' },
}));
vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn(async () => undefined) } }));

vi.mock('../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: vi.fn(async () => { nativeState.serverUrl = null; }),
  getServerUrl: vi.fn(async () => nativeState.serverUrl),
  isNative: vi.fn(() => nativeState.isNative),
  isValidServerUrl: vi.fn(() => true),
  setServerUrl: vi.fn(async (url: string) => { nativeState.serverUrl = url; }),
}));

vi.mock('../src/biometric-auth.js', () => ({
  clearAuthKey: vi.fn(async () => undefined),
  clearAuthKeyId: vi.fn(async () => undefined),
  getAuthKey: vi.fn(async () => 'api-key-a'),
  getAuthKeyId: vi.fn(async () => 'kid-a'),
  initializeServerScopedAuth: vi.fn(async () => undefined),
  switchActiveAccount: vi.fn(async () => undefined),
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

vi.mock('../src/global-task-mode-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/global-task-mode-store.js')>();
  return {
    ...actual,
    setGlobalTaskModeAuthScope: vi.fn(),
    globalTaskModeStore: {
      acquire: vi.fn(() => () => undefined),
      getState: vi.fn(() => globalTaskStateRef.current),
      subscribe: vi.fn((fn: (state: unknown) => void) => {
        globalTaskSubscribers.add(fn);
        return () => { globalTaskSubscribers.delete(fn); };
      }),
      subscribeAskAnswerResolved: vi.fn(() => () => undefined),
    },
  };
});

vi.mock('../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    serverId: string | undefined;
    accountUserId: string | null | undefined;
    disconnected = false;
    connected = false;
    connectionAttemptInFlight = false;
    messageHandlers: Array<(msg: Record<string, unknown>) => void> = [];
    sessionHandlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
    latencyHandler: ((ms: number) => void) | null = null;
    connect = vi.fn(() => { this.disconnected = false; this.connected = true; });
    disconnect = vi.fn(() => { this.disconnected = true; this.connected = false; });
    closeMachineTerminal = vi.fn((_terminalId: string, _reason?: string) => this.connected);
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
    getExplicitAccountUserId = () => this.accountUserId;
    onMessage = vi.fn((fn: (msg: Record<string, unknown>) => void) => {
      this.messageHandlers.push(fn);
      return () => {
        const idx = this.messageHandlers.indexOf(fn);
        if (idx >= 0) this.messageHandlers.splice(idx, 1);
      };
    });
    onSessionMessage = vi.fn((sessionName: string, fn: (msg: Record<string, unknown>) => void) => {
      let set = this.sessionHandlers.get(sessionName);
      if (!set) {
        set = new Set();
        this.sessionHandlers.set(sessionName, set);
      }
      set.add(fn);
      return () => {
        const current = this.sessionHandlers.get(sessionName);
        current?.delete(fn);
        if (current && current.size === 0) this.sessionHandlers.delete(sessionName);
      };
    });
    onLatency = vi.fn((fn: ((ms: number) => void) | null) => { this.latencyHandler = fn; });
    onPongLiveness = vi.fn();
    requestSessionList = vi.fn();
    setClaudeWeeklyQuotaOptIn = vi.fn();
    getDaemonCapabilitySnapshot = vi.fn(() => ({ capabilities: [] }));
    onDaemonCapabilitySnapshot = vi.fn(() => () => {});
    isDaemonCapabilityStale = vi.fn(() => false);
    p2pListDiscussions = vi.fn();
    p2pStatus = vi.fn();
    discussionList = vi.fn();
    discussionStop = vi.fn();
    askAnswer = vi.fn();
    sendSessionMessage = vi.fn();
    repoDetect = vi.fn();
    notifyForegrounded = vi.fn();
    resumeConnection = vi.fn();
    reconnectNow = vi.fn();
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
    emitMessage = (msg: Record<string, unknown>) => {
      for (const fn of [...this.messageHandlers]) fn(msg);
      const evt = msg.event as { sessionId?: unknown } | undefined;
      const sessionName = (typeof msg.session === 'string' && msg.session)
        || (typeof msg.sessionName === 'string' && msg.sessionName)
        || (evt && typeof evt.sessionId === 'string' && evt.sessionId)
        || undefined;
      const targeted = sessionName ? this.sessionHandlers.get(sessionName) : undefined;
      const wildcard = this.sessionHandlers.get('*');
      const handlers = sessionName
        ? [...(targeted ?? []), ...(wildcard ?? [])]
        : [...(wildcard ?? [])];
      for (const fn of handlers) fn(msg);
    };
    constructor(_baseUrl?: string, serverId?: string, options?: { accountUserId?: string | null }) {
      this.serverId = serverId;
      this.accountUserId = options?.accountUserId;
      wsInstances.push(this);
    }
  },
}));

vi.mock('../src/hooks/useProviderStatus.js', () => ({
  useProviderStatus: () => ({
    statuses: {},
    refresh: vi.fn(),
    isProviderConnected: () => true,
    getRemoteSessions: vi.fn(async () => []),
    refreshSessions: vi.fn(async () => undefined),
  }),
}));
vi.mock('../src/hooks/useUnreadCounts.js', () => ({ useUnreadCounts: () => new Map() }));
vi.mock('../src/hooks/useSwipeBack.js', () => ({ useSwipeBack: vi.fn() }));
vi.mock('../src/hooks/usePref.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/usePref.js')>();
  const { useState } = await import('preact/hooks');
  return {
    ...actual,
    usePref: (_key: string, defaultVal: unknown) => useState(defaultVal),
  };
});
vi.mock('../src/git-status-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git-status-store.js')>();
  return {
    ...actual,
    useGitStatus: () => ({}),
    useSharedGitChangesCount: () => 0,
    handleGitStatusMessage: vi.fn(),
    clearGitStatus: vi.fn(),
    requestSharedChanges: vi.fn(),
    requestSharedChangesCount: vi.fn(),
    useSharedGitChanges: () => [],
    subscribeSharedChangesMeta: vi.fn(() => () => {}),
    clearSharedChangesCache: vi.fn(),
  };
});
vi.mock('../src/watch-bridge.js', () => ({
  onWatchCommand: vi.fn(async () => vi.fn()),
  resolveWatchApiKey: vi.fn(async () => 'api-key-a'),
  syncSnapshotToWatch: vi.fn(async () => undefined),
}));
vi.mock('../src/watch-projection.js', () => ({
  watchProjectionStore: {
    addSubSession: vi.fn(),
    beginServerSwitch: vi.fn(),
    getLiveActivityMainSessionHint: vi.fn(() => undefined),
    getSnapshot: vi.fn(() => ({ sessions: [] })),
    handleTimelineEvent: vi.fn(),
    onSessionIdle: vi.fn(),
    pushDurableEvent: vi.fn(),
    removeSubSession: vi.fn(),
    setApiKey: vi.fn(),
    setCurrentServerId: vi.fn(),
    setServers: vi.fn(),
    setSnapshotStatus: vi.fn(),
    subscribeLiveActivityHints: vi.fn(() => () => undefined),
    updateFromSessionListWithSubs: vi.fn(),
    updateSessionState: vi.fn(),
  },
}));

vi.mock('../src/components/ErrorBoundary.js', () => ({ ErrorBoundary: ({ children }: any) => children }));
vi.mock('../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../src/components/ServerIconBar.js', () => ({
  ServerIconBar: ({ servers, onSelectServer }: any) => (
    <div data-testid="server-icon-bar">
      {servers?.map((srv: any) => (
        <button
          key={srv.id}
          type="button"
          data-testid={`switch-server-${srv.id}`}
          onClick={() => onSelectServer?.(srv.id, srv.name)}
        >
          {srv.name}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div data-testid="sidebar">{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => <div data-testid="session-tree" /> }));
vi.mock('../src/components/SessionTabs.js', () => ({
  SessionTabs: ({ sessions, onSelect }: any) => (
    <div data-testid="session-tabs">
      {sessions?.map((s: any) => (
        <button key={s.name} type="button" data-testid={`switch-session-${s.name}`} onClick={() => onSelect?.(s.name)}>
          {s.project || s.label || s.name}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/SessionPane.js', () => ({ SessionPane: () => <div data-testid="session-pane" /> }));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: () => null,
}));
vi.mock('../src/components/SubSessionWindow.js', () => ({ SubSessionWindow: () => null }));
vi.mock('../src/components/StartSubSessionDialog.js', () => ({ StartSubSessionDialog: () => null }));
vi.mock('../src/components/NewSessionDialog.js', () => ({ NewSessionDialog: () => null }));
vi.mock('../src/components/ShareSessionDialog.js', () => ({ ShareSessionDialog: () => null }));
vi.mock('../src/components/DesktopWindowMaximizeButton.js', () => ({ DesktopWindowMaximizeButton: () => null }));
vi.mock('../src/components/SessionSettingsDialog.js', () => ({ SessionSettingsDialog: () => null, SupervisionSettingsDialog: () => null }));
vi.mock('../src/components/CloneSessionGroupDialog.js', () => ({ CloneSessionGroupDialog: () => null }));
vi.mock('../src/components/StartDiscussionDialog.js', () => ({ StartDiscussionDialog: () => null }));
vi.mock('../src/components/AskQuestionDialog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/AskQuestionDialog.js')>();
  return { ...actual, AskQuestionDialog: () => null };
});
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

import { resetNativeProLiveActivitySyncForTesting } from '../src/pro-extension.js';
import { App } from '../src/app.js';

describe('App Live Activity server switch regression', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    prefsStore.clear();
    wsInstances.length = 0;
    updateLiveActivitySpy.mockClear();
    resetNativeProLiveActivitySyncForTesting();
    globalTaskSubscribers.clear();
    globalTaskStateRef.current = {
      connected: true,
      connecting: false,
      loading: false,
      error: null,
      snapshotSeq: 1,
      tasks: [],
      brains: [],
      servers: [
        { id: 'srv-a', name: 'Alpha Box', online: true },
        { id: 'srv-b', name: 'Beta Box', online: true },
      ],
      stats: null,
      mutedServerIds: [],
      mutedProjectKeys: [],
      pinnedBrains: [],
      recentBrains: [],
      latestBrainTexts: {},
      lastSyncedAt: Date.now(),
    };

    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://api.example.com';

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          updateLiveActivity: updateLiveActivitySpy,
        },
      },
    });

    history.replaceState(null, '', '/#/srv-a');
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-a',
      baseUrl: 'https://api.example.com',
    }));
    localStorage.setItem('rcc_server', 'srv-a');

    fetchMeMock.mockResolvedValue({
      id: 'user-a',
      username: 'alice',
      display_name: 'Alice',
      is_admin: false,
      has_password: true,
    });
    fetchAuthAccountsMock.mockResolvedValue({ accounts: [], companionAccounts: [], maxAccounts: 5 });
    fetchCompanionTokensMock.mockResolvedValue(undefined);
    listControllableMachinesMock.mockResolvedValue([]);
    discoverSharedEntriesMock.mockResolvedValue([]);
    listManagedSharesForServerMock.mockResolvedValue([]);
    listP2pRunsMock.mockResolvedValue([]);
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
    fetchTimelineHistoryHttpMock.mockResolvedValue(null);
    fetchTimelineTextTailHttpMock.mockResolvedValue(null);
    listSubSessionsMock.mockResolvedValue([]);

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return { id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Alpha Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Beta Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        };
      }
      if (path === '/api/server/srv-a/sessions') {
        return {
          sessions: [
            {
              name: 'deck_a_brain',
              project_name: 'Alpha Brain',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              state: 'running',
              project_dir: '/work/alpha',
            },
          ],
        };
      }
      if (path === '/api/server/srv-b/sessions') {
        return { sessions: [] };
      }
      return {};
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    cleanup();
    vi.unstubAllGlobals();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('skips Live Activity updates while sessionsLoaded is false mid-switch and sets suppressCompletionAlert only when switching away from an active server to idle', async () => {
    render(<App />);

    await waitFor(() => expect(screen.getByTitle('Beta Box')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    updateLiveActivitySpy.mockClear();

    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_a_brain',
            project: 'Alpha Brain',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
            projectDir: '/work/alpha',
          },
        ],
      });
    });

    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      runningCount: 1,
      waitingCount: 0,
    });
    expect('suppressCompletionAlert' in (updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>)).toBe(false);

    // Switch to uncached Server B -> sessionsLoaded resets to false -> NO Live Activity push while hydrating!
    updateLiveActivitySpy.mockClear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const prevWsLenB = wsInstances.length;
    fireEvent.click(screen.getByTitle('Beta Box'));
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(prevWsLenB));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();

    // Hydrate Server B with 0 active sessions -> sessionsLoaded becomes true -> emits suppressCompletionAlert: true
    const wsB = wsInstances.filter((w) => w.serverId === 'srv-b').at(-1);
    expect(wsB).toBeTruthy();
    act(() => {
      wsB!.emitMessage({ type: 'session_list', sessions: [] });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
      suppressCompletionAlert: true,
    });

    // Switch back to Server A (active again), then complete on the SAME server -> MUST NOT set suppressCompletionAlert
    updateLiveActivitySpy.mockClear();
    const prevWsLenA = wsInstances.length;
    fireEvent.click(screen.getByTitle('Alpha Box'));
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(prevWsLenA));
    const wsA2 = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    act(() => {
      wsA2.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_a_brain',
            project: 'Alpha Brain',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
            projectDir: '/work/alpha',
          },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({ runningCount: 1 });

    updateLiveActivitySpy.mockClear();
    act(() => {
      wsA2.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_a_brain',
            project: 'Alpha Brain',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'idle',
            projectDir: '/work/alpha',
          },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    const sameServerPayload = updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(sameServerPayload).toMatchObject({ runningCount: 0, waitingCount: 0 });
    expect('suppressCompletionAlert' in sameServerPayload).toBe(false);
  }, 20_000);

  it('retains Server A running Brain from globalTaskSnapshot.brains when switching to idle Server B and does not suppress later real completion while on B', async () => {
    globalTaskStateRef.current = {
      ...globalTaskStateRef.current,
      brains: [
        {
          serverId: 'srv-a',
          serverName: 'Alpha Box',
          serverOnline: true,
          sessionName: 'deck_alpha_brain',
          projectName: 'Alpha',
          label: 'Alpha Brain',
          state: 'running',
          agentType: 'claude-code-sdk',
        },
      ],
    };
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return { id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Alpha Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Beta Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        };
      }
      if (path === '/api/server/srv-a/sessions') {
        return {
          sessions: [
            {
              name: 'deck_alpha_brain',
              project_name: 'Alpha',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              state: 'running',
              label: 'Alpha Brain',
              project_dir: '/work/alpha',
            },
          ],
        };
      }
      if (path === '/api/server/srv-b/sessions') {
        return { sessions: [] };
      }
      return {};
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTitle('Beta Box')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    updateLiveActivitySpy.mockClear();

    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_alpha_brain',
            project: 'Alpha',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
            label: 'Alpha Brain',
            projectDir: '/work/alpha',
          },
        ],
      });
    });

    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({ runningCount: 1 });

    // Switch to idle Server B -> Alpha Brain remains active in projection so snapshot stays identical (NO drop to 0, NO completion alert)
    updateLiveActivitySpy.mockClear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const prevWsLenB = wsInstances.length;
    fireEvent.click(screen.getByTitle('Beta Box'));
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(prevWsLenB));

    const wsB = wsInstances.filter((w) => w.serverId === 'srv-b').at(-1)!;
    act(() => {
      wsB.emitMessage({ type: 'session_list', sessions: [] });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    const switchPayload = updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(switchPayload).toMatchObject({
      runningCount: 1,
      waitingCount: 0,
      focusedServerId: 'srv-b',
    });
    expect('focusedSessionName' in switchPayload).toBe(false);
    expect('suppressCompletionAlert' in switchPayload).toBe(false);
    updateLiveActivitySpy.mockClear();

    // Counterexample check: immediately after the equivalent A -> B deduplicated switch
    // (with ZERO intermediate bridge pushes), Alpha Brain genuinely goes idle while user
    // remains on Server B -> MUST NOT set suppressCompletionAlert!
    act(() => {
      globalTaskStateRef.current = {
        ...globalTaskStateRef.current,
        snapshotSeq: globalTaskStateRef.current.snapshotSeq + 1,
        brains: [
          {
            serverId: 'srv-a',
            serverName: 'Alpha Box',
            serverOnline: true,
            sessionName: 'deck_alpha_brain',
            projectName: 'Alpha',
            label: 'Alpha Brain',
            state: 'idle',
            agentType: 'claude-code-sdk',
          },
        ],
      };
      for (const fn of [...globalTaskSubscribers]) {
        fn(globalTaskStateRef.current);
      }
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    const realCompletionPayload = updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(realCompletionPayload).toMatchObject({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
    });
    expect('suppressCompletionAlert' in realCompletionPayload).toBe(false);

    // Also verify dual-active cross-server projection when Alpha Brain is running on A and Beta Brain runs on B
    updateLiveActivitySpy.mockClear();
    act(() => {
      globalTaskStateRef.current = {
        ...globalTaskStateRef.current,
        snapshotSeq: globalTaskStateRef.current.snapshotSeq + 1,
        brains: [
          {
            serverId: 'srv-a',
            serverName: 'Alpha Box',
            serverOnline: true,
            sessionName: 'deck_alpha_brain',
            projectName: 'Alpha',
            label: 'Alpha Brain',
            state: 'running',
            agentType: 'claude-code-sdk',
          },
        ],
      };
      for (const fn of [...globalTaskSubscribers]) {
        fn(globalTaskStateRef.current);
      }
      wsB.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_beta_brain',
            project: 'Beta',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'running',
            label: 'Beta Brain',
            projectDir: '/work/beta',
          },
        ],
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });

    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    const payload = updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      runningCount: 2,
      waitingCount: 0,
      activeItems: [
        expect.objectContaining({
          serverId: 'srv-b',
          serverName: 'Beta Box',
          sessionName: 'deck_beta_brain',
          state: 'running',
        }),
        expect.objectContaining({
          serverId: 'srv-a',
          serverName: 'Alpha Box',
          sessionName: 'deck_alpha_brain',
          state: 'running',
        }),
      ],
    });
    expect('suppressCompletionAlert' in payload).toBe(false);
  }, 20_000);

  it('forwards focusedServerId and focusedSessionName on tab switches without triggering suppressCompletionAlert and omits incognito focusedSessionName', async () => {
    localStorage.setItem('rcc_session', 'deck_a_brain');
    render(<App />);

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    updateLiveActivitySpy.mockClear();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_a_brain',
            project: 'Alpha One',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
            projectDir: '/work/alpha1',
          },
          {
            name: 'deck_a_second',
            project: 'Alpha Two',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'idle',
            projectDir: '/work/alpha2',
          },
          {
            name: 'deck_a_incog',
            project: 'Alpha Ghost',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'idle',
            incognito: true,
            projectDir: '/work/ghost',
          },
        ],
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      runningCount: 1,
      waitingCount: 0,
      focusedServerId: 'srv-a',
      focusedSessionName: 'deck_a_brain',
    });
    expect('suppressCompletionAlert' in (updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>)).toBe(false);

    // Switch session tab on same server while runningCount/activeItems remain identical:
    // snapshotKey changes -> pushes updated focusedSessionName without suppressCompletionAlert
    updateLiveActivitySpy.mockClear();
    fireEvent.click(screen.getByTestId('switch-session-deck_a_second'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    const tabSwitchPayload = updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(tabSwitchPayload).toMatchObject({
      runningCount: 1,
      waitingCount: 0,
      focusedServerId: 'srv-a',
      focusedSessionName: 'deck_a_second',
    });
    expect('suppressCompletionAlert' in tabSwitchPayload).toBe(false);

    // Switch to incognito session: keeps focusedServerId, omits focusedSessionName
    updateLiveActivitySpy.mockClear();
    fireEvent.click(screen.getByTestId('switch-session-deck_a_incog'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    const incogPayload = updateLiveActivitySpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(incogPayload).toMatchObject({
      runningCount: 1,
      waitingCount: 0,
      focusedServerId: 'srv-a',
    });
    expect('focusedSessionName' in incogPayload).toBe(false);
    expect('suppressCompletionAlert' in incogPayload).toBe(false);
  }, 20_000);

  it('coalesces non-urgent Live Activity updates >= 1200ms and flushes immediately on visibilitychange hidden, pagehide, and urgent waiting prompts', async () => {
    render(<App />);

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    updateLiveActivitySpy.mockClear();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Two non-urgent updates inside 1200ms stay coalesced and do NOT fire early
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha One', role: 'brain', agentType: 'claude-code-sdk', state: 'running', projectDir: '/work/a1' },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha One', role: 'brain', agentType: 'claude-code-sdk', state: 'running', projectDir: '/work/a1' },
          { name: 'deck_a_second', project: 'Alpha Two', role: 'brain', agentType: 'codex-sdk', state: 'running', projectDir: '/work/a2' },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();

    // Backgrounding via visibilitychange hidden flushes the pending non-urgent snapshot immediately
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
      expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({ runningCount: 2, waitingCount: 0 });
    } finally {
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    }

    // Queue another non-urgent update and verify pagehide flushes immediately without waiting 1500ms
    updateLiveActivitySpy.mockClear();
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha One', role: 'brain', agentType: 'claude-code-sdk', state: 'idle', projectDir: '/work/a1' },
          { name: 'deck_a_second', project: 'Alpha Two', role: 'brain', agentType: 'codex-sdk', state: 'running', projectDir: '/work/a2' },
        ],
      });
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({ runningCount: 1, waitingCount: 0 });

    // Urgent ask.question flushes immediately without waiting 1500ms
    updateLiveActivitySpy.mockClear();
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          id: 'evt-urgent-flush',
          ts: Date.now(),
          sessionId: 'deck_a_second',
          type: 'ask.question',
          payload: { toolUseId: 'toolu_urgent_flush', waitMs: 60_000, questions: [{ question: 'Urgent check?' }] },
        },
      });
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      waitingCount: 1,
      urgentPrompt: 'Urgent check?',
    });
  }, 20_000);

  it('drops pending old-server Live Activity timer and pagehide flush when switching to an unloaded server', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTitle('Beta Box')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    updateLiveActivitySpy.mockClear();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    // First hydrate & flush 1 active running session on Server A so native tracker holds active Server A state.
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha Brain', role: 'brain', agentType: 'claude-code-sdk', state: 'running', projectDir: '/work/alpha' },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({ focusedServerId: 'srv-a', runningCount: 1 });
    updateLiveActivitySpy.mockClear();

    // Queue a non-urgent Server A update (runningCount: 2, 1500ms timer armed).
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha Brain', role: 'brain', agentType: 'claude-code-sdk', state: 'running', projectDir: '/work/alpha' },
          { name: 'deck_a_two', project: 'Alpha Two', role: 'brain', agentType: 'codex-sdk', state: 'running', projectDir: '/work/alpha2' },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();

    // Switch to unloaded Server B -> sessionsLoaded resets to false -> pending Server A timer + pagehide must NOT send!
    const prevWsLenB = wsInstances.length;
    fireEvent.click(screen.getByTitle('Beta Box'));
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(prevWsLenB));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_800);
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();

    // Hydrate Server B with 0 running -> suppresses completion alert using last SENT Server A state cleanly
    const wsB = wsInstances.filter((w) => w.serverId === 'srv-b').at(-1)!;
    act(() => {
      wsB.emitMessage({ type: 'session_list', sessions: [] });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      focusedServerId: 'srv-b',
      runningCount: 0,
      suppressCompletionAlert: true,
    });
  }, 20_000);

  it('coalesces unrelated changes during ongoing waiting, flushes prompt swap at same count and resolution immediately, and pauses repoDetect when hidden', async () => {
    render(<App />);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    await waitFor(() => expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1), { timeout: 5000 });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => {
      wsA.emitMessage({ type: 'session.event', event: 'connected' });
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha Brain', role: 'brain', agentType: 'claude-code-sdk', state: 'running', projectDir: '/work/alpha' },
          { name: 'deck_a_second', project: 'Alpha Second', role: 'brain', agentType: 'codex-sdk', state: 'running', projectDir: '/work/second' },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    // Clear initial repoDetect timer so we can isolate hidden/visible cadence cleanly
    wsA.repoDetect.mockClear();

    // 1. Trigger initial waiting question on background session -> immediate flush
    updateLiveActivitySpy.mockClear();
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          id: 'evt-q1',
          ts: Date.now(),
          sessionId: 'deck_a_second',
          type: 'ask.question',
          payload: { toolUseId: 'toolu_q1', waitMs: 60_000, questions: [{ question: 'First prompt?' }] },
        },
      });
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      waitingCount: 1,
      urgentPrompt: 'First prompt?',
    });

    // 2. While waiting stays unchanged, unrelated runningCount / totalCount change MUST coalesce >= 1200ms!
    updateLiveActivitySpy.mockClear();
    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha Brain', role: 'brain', agentType: 'claude-code-sdk', state: 'running', projectDir: '/work/alpha' },
          { name: 'deck_a_second', project: 'Alpha Second', role: 'brain', agentType: 'codex-sdk', state: 'running', projectDir: '/work/second' },
          { name: 'deck_a_extra', project: 'Alpha Extra', role: 'brain', agentType: 'codex-sdk', state: 'running', projectDir: '/work/extra' },
        ],
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(updateLiveActivitySpy).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      runningCount: 2,
      waitingCount: 1,
      urgentPrompt: 'First prompt?',
    });

    // 3. Same waitingCount (1) but prompt swaps to a new question -> flushes IMMEDIATELY (0ms)!
    updateLiveActivitySpy.mockClear();
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          id: 'evt-q2',
          ts: Date.now() + 10,
          sessionId: 'deck_a_second',
          type: 'ask.question',
          payload: { toolUseId: 'toolu_q2', waitMs: 60_000, questions: [{ question: 'Second prompt?' }] },
        },
      });
    });
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      waitingCount: 1,
      urgentPrompt: 'Second prompt?',
    });

    // 4. Waiting resolves (1 -> 0) when switching to that session -> flushes IMMEDIATELY!
    updateLiveActivitySpy.mockClear();
    fireEvent.click(screen.getByTestId('switch-session-deck_a_second'));
    expect(updateLiveActivitySpy).toHaveBeenCalledTimes(1);
    expect(updateLiveActivitySpy.mock.calls[0]![0]).toMatchObject({
      waitingCount: 0,
    });

    // 5. Hidden pauses 15s repoDetect polling, and returning visible triggers one immediate catch-up without duplicate timers
    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      wsA.repoDetect.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      expect(wsA.repoDetect).not.toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(wsA.repoDetect).toHaveBeenCalledTimes(1);
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    }
  }, 20_000);

  it('skips paused/queued tasks in activeLabel fallback while retaining queued items in activeItems', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return { id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Alpha Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Beta Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        };
      }
      if (path === '/api/server/srv-a/sessions' || path === '/api/server/srv-b/sessions') {
        return { sessions: [] };
      }
      return {};
    });

    globalTaskStateRef.current = {
      ...globalTaskStateRef.current,
      tasks: [
        {
          serverId: 'srv-a',
          serverName: 'Alpha Box',
          serverOnline: true,
          projectName: 'QueuedProj',
          brainSession: 'deck_queued_brain',
          taskId: 'tsk_paused_web',
          title: 'Paused Web Job',
          status: 'paused',
          round: 1,
          liveSummary: 'Waiting on dependency',
          isTerminal: false,
          needsAttention: false,
          startedAt: 1_700_000_000_000,
        },
      ],
      brains: [
        {
          serverId: 'srv-a',
          serverName: 'Alpha Box',
          serverOnline: true,
          sessionName: 'deck_a_brain',
          projectName: 'Alpha',
          label: 'Alpha Brain',
          state: 'idle',
          agentType: 'claude-code-sdk',
        },
      ],
    };

    render(<App />);

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => {
      wsA.emitMessage({ type: 'session_list', sessions: [] });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(updateLiveActivitySpy).toHaveBeenCalled();
    const latestPayload = updateLiveActivitySpy.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(latestPayload).toMatchObject({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [
        expect.objectContaining({
          label: 'Paused Web Job',
          stage: 'queued',
        }),
      ],
    });
    expect(latestPayload.activeLabel).toBeUndefined();
  }, 20_000);
});
