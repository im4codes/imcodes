/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const {
  apiFetchMock,
  listSubSessionsMock,
  createSubSessionMock,
  wsInstances,
} = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  listSubSessionsMock: vi.fn(),
  createSubSessionMock: vi.fn(),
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
    emit(message: any): void;
  }>,
}));

const stableT = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    listSubSessions: (...args: unknown[]) => listSubSessionsMock(...args),
    createSubSession: (...args: unknown[]) => createSubSessionMock(...args),
    patchSubSession: async () => undefined,
    getUserPref: async () => null,
    saveUserPref: async () => undefined,
    discoverSharedEntries: async () => [],
    fetchMe: async () => ({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true }),
    listManagedSharesForServer: async () => [],
    listP2pRuns: async () => [],
    getApiKey: () => 'api-key-1',
    onAuthExpired: () => {},
    refreshSessionIfStale: () => {},
    startProactiveRefresh: () => {},
    stopProactiveRefresh: () => {},
  };
});

vi.mock('../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: async () => undefined,
  getServerUrl: async () => null,
  isNative: () => false,
}));

vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: async () => undefined, setBackgroundColor: async () => undefined },
  Style: { Dark: 'DARK' },
}));
vi.mock('@capacitor/splash-screen', () => ({
  SplashScreen: { hide: async () => undefined },
}));
vi.mock('../src/biometric-auth.js', () => ({
  clearAuthKey: async () => undefined,
  clearAuthKeyId: async () => undefined,
  getAuthKey: async () => null,
  getAuthKeyId: async () => null,
  initializeServerScopedAuth: async () => undefined,
}));
vi.mock('../src/push-notifications.js', () => ({
  initPushNotifications: async () => undefined,
  resetPushBadge: async () => undefined,
  clearDeliveredAskQuestionNotifications: async () => 0,
  stopAndroidBackgroundPushOnLogout: async () => undefined,
  clearNativePushReplyAuth: async () => undefined,
  getLocalPushNotificationPreferences: () => ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop'],
  getCurrentPushNotificationEditGeneration: () => 0,
  getLocalPushEnabledServers: () => null,
  fetchPushNotificationSettings: async () => null,
  subscribePushNotificationPreferences: () => () => {},
  subscribePushEnabledServers: () => () => {},
  syncPushNotificationPreferences: async () => true,
  commitPushEnabledServers: async () => true,
  hasUnsyncedPushNotificationEdits: () => false,
  hasUnsyncedPushEnabledServerEdits: () => false,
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
    sendTimelineHistoryRequest = vi.fn(() => 'req-hist-1');
    listModels = vi.fn();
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
    constructor() {
      wsInstances.push(this);
    }
    onMessage(handler: (message: any) => void): () => void {
      this.messageHandlers.push(handler);
      return () => {
        this.messageHandlers = this.messageHandlers.filter((h) => h !== handler);
      };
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
    onLatency(handler: ((ms: number) => void) | null): void {
      this.latencyHandler = handler;
    }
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
    getRemoteSessions: async () => [],
    refreshSessions: async () => undefined,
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
  subscribeSharedChangesMeta: () => () => {},
  clearSharedChangesCache: vi.fn(),
}));
vi.mock('../src/watch-bridge.js', () => ({ onWatchCommand: async () => () => {} }));
vi.mock('../src/watch-projection.js', () => ({
  watchProjectionStore: {
    addSubSession: vi.fn(),
    beginServerSwitch: vi.fn(),
    getSnapshot: () => ({ sessions: [] }),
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
vi.mock('../src/components/ServerIconBar.js', () => ({ ServerIconBar: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div data-testid="sidebar">{children}</div>,
  loadSidebarCollapsed: () => false,
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => null }));
vi.mock('../src/components/SessionTabs.js', () => ({ SessionTabs: () => null }));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ session }: any) => <div data-testid={`session-pane-${session.name}`} />,
}));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: ({ subSessions, onOpen }: any) => (
    <div data-testid="subsession-bar">
      {subSessions?.map((sub: any) => (
        <button key={sub.id} data-testid={`subbar-item-${sub.id}`} onClick={() => onOpen?.(sub.id)}>
          {sub.id}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/TerminalView.js', () => ({ TerminalView: () => null }));
vi.mock('../src/components/ChatView.js', () => ({ ChatView: () => null }));
vi.mock('../src/components/FileBrowser.js', () => ({ FileBrowser: () => null }));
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

async function getLatestWs() {
  await waitFor(() => expect(wsInstances.some((i) => i.messageHandlers.length > 0)).toBe(true));
  return wsInstances.findLast((i) => i.messageHandlers.length > 0)!;
}

describe('App incognito sub-session model sync UI', () => {
  beforeEach(() => {
    vi.resetModules();
    history.replaceState(null, '', '/#/srv-1');
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    wsInstances.length = 0;

    listSubSessionsMock.mockResolvedValue([]);
    createSubSessionMock.mockResolvedValue({ id: 'incByokSub', sessionName: 'deck_sub_incByokSub', subSession: {} });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [{
            name: 'deck_alpha_brain',
            project_name: 'Alpha',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alpha',
            runtime_type: 'transport',
          }],
        };
      }
      return {};
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('updates both UsageFooter and SessionControls model pill for an incognito BYOK sub-session on model switch in either event order', async () => {
    const { __resetTimelineCacheForTests } = await import('../src/hooks/useTimeline.js');
    __resetTimelineCacheForTests();
    const { App } = await import('../src/app.js');
    render(<App />);

    const ws1 = await getLatestWs();
    ws1.connected = true;
    ws1.emit({ type: 'session.event', event: 'connected' });
    ws1.emit({
      type: 'session_list',
      sessions: [{ name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' }],
    });
    await screen.findByTestId('session-pane-deck_alpha_brain');

    ws1.emit({
      type: 'subsession.created',
      id: 'incByokSub',
      sessionName: 'deck_sub_incByokSub',
      sessionInstanceId: 'inst-byok-1',
      runtimeEpoch: 1,
      sessionType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      ccPresetId: 'byok-preset-1',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      requestedModel: 'gpt-6.2-sol',
      activeModel: 'gpt-6.2-sol',
      modelDisplay: 'gpt-6.2-sol',
      label: 'BYOK Incog',
      parentSession: 'deck_alpha_brain',
      state: 'idle',
      incognito: true,
    });

    const subBtn = await screen.findByTestId('subbar-item-incByokSub');
    fireEvent.click(subBtn);

    const modelTrigger = await screen.findByTestId('session-model-trigger');
    expect(modelTrigger.textContent ?? '').toContain('6.2-sol');

    ws1.emit({
      type: 'timeline.event',
      event: {
        eventId: 'inc-byok-usage-1',
        sessionId: 'deck_sub_incByokSub',
        epoch: 1,
        seq: 1,
        ts: Date.now(),
        type: 'usage.update',
        source: 'daemon',
        confidence: 'high',
        payload: { inputTokens: 1200, cacheTokens: 200, contextWindow: 258_000, model: 'gpt-6.2-sol', incognito: true },
      },
    });

    await waitFor(() => {
      const footerModel = document.querySelector('.session-usage-model');
      expect(footerModel?.textContent ?? '').toContain('6.2-sol');
    });

    // Ordering race: ONLY usage.update arrives FIRST (before subsession.created updates activeModel).
    // BOTH SessionControls pill and UsageFooter must immediately display the new model.
    ws1.emit({
      type: 'timeline.event',
      event: {
        eventId: 'inc-byok-usage-2',
        sessionId: 'deck_sub_incByokSub',
        sessionInstanceId: 'inst-byok-1',
        runtimeEpoch: 1,
        epoch: 1,
        seq: 2,
        ts: Date.now() + 10,
        type: 'usage.update',
        source: 'daemon',
        confidence: 'high',
        payload: { contextWindow: 258_000, model: 'gpt-6.2-astra', incognito: true },
      },
    });

    await waitFor(() => {
      const trigger = screen.getByTestId('session-model-trigger');
      const footerModel = document.querySelector('.session-usage-model');
      expect(trigger.textContent ?? '').toContain('6.2-astra');
      expect(trigger.getAttribute('title') ?? '').toBe('Model: gpt-6.2-astra');
      expect(footerModel?.textContent ?? '').toContain('6.2-astra');
      expect(footerModel?.getAttribute('title') ?? '').toBe('gpt-6.2-astra');
    });

    // Second frame arrives: subsession.created catches up with gpt-6.2-astra cleanly.
    ws1.emit({
      type: 'subsession.created',
      id: 'incByokSub',
      sessionName: 'deck_sub_incByokSub',
      sessionInstanceId: 'inst-byok-1',
      runtimeEpoch: 1,
      sessionType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      ccPresetId: 'byok-preset-1',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      requestedModel: 'gpt-6.2-astra',
      activeModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
      label: 'BYOK Incog',
      parentSession: 'deck_alpha_brain',
      state: 'idle',
      incognito: true,
    });

    await waitFor(() => {
      const trigger = screen.getByTestId('session-model-trigger');
      const footerModel = document.querySelector('.session-usage-model');
      expect(trigger.textContent ?? '').toContain('6.2-astra');
      expect(trigger.getAttribute('title') ?? '').toBe('Model: gpt-6.2-astra');
      expect(footerModel?.textContent ?? '').toContain('6.2-astra');
      expect(footerModel?.getAttribute('title') ?? '').toBe('gpt-6.2-astra');
    });

    // Replaced instance + late stale-instance frame guard:
    // Replace the session with inst-byok-2 (gpt-6.2-astra), then deliver a late
    // usage.update carrying inst-byok-1 (gpt-6.2-sol). Both controls MUST stay on gpt-6.2-astra.
    ws1.emit({
      type: 'subsession.created',
      id: 'incByokSub',
      sessionName: 'deck_sub_incByokSub',
      sessionInstanceId: 'inst-byok-2',
      runtimeEpoch: 2,
      sessionType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      ccPresetId: 'byok-preset-1',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      requestedModel: 'gpt-6.2-astra',
      activeModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
      label: 'BYOK Incog',
      parentSession: 'deck_alpha_brain',
      state: 'idle',
      incognito: true,
    });
    ws1.emit({
      type: 'timeline.event',
      event: {
        eventId: 'inc-byok-stale-inst-1',
        sessionId: 'deck_sub_incByokSub',
        sessionInstanceId: 'inst-byok-1',
        runtimeEpoch: 1,
        epoch: 1,
        seq: 3,
        ts: Date.now() + 15,
        type: 'usage.update',
        source: 'daemon',
        confidence: 'high',
        payload: { contextWindow: 258_000, model: 'gpt-6.2-sol', incognito: true },
      },
    });
    ws1.emit({
      type: 'timeline.event',
      event: {
        eventId: 'inc-byok-stale-inst-1-tokens',
        sessionId: 'deck_sub_incByokSub',
        sessionInstanceId: 'inst-byok-1',
        runtimeEpoch: 1,
        epoch: 1,
        seq: 4,
        ts: Date.now() + 16,
        type: 'usage.update',
        source: 'daemon',
        confidence: 'high',
        payload: { inputTokens: 800, cacheTokens: 100, contextWindow: 258_000, model: 'gpt-6.2-sol', incognito: true },
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByTestId('session-model-trigger').textContent ?? '').toContain('6.2-astra');
    expect(screen.getByTestId('session-model-trigger').getAttribute('title') ?? '').toBe('Model: gpt-6.2-astra');
    expect(document.querySelector('.session-usage-model')?.textContent ?? '').toContain('6.2-astra');
    expect(document.querySelector('.session-usage-model')?.getAttribute('title') ?? '').toBe('gpt-6.2-astra');

    // Reverse order switch back on the active instance (inst-byok-2):
    // ONLY subsession.created arrives first (before usage.update).
    // Both controls must immediately update to gpt-6.2-sol without sticking on the prior usage.update.
    ws1.emit({
      type: 'subsession.created',
      id: 'incByokSub',
      sessionName: 'deck_sub_incByokSub',
      sessionInstanceId: 'inst-byok-2',
      runtimeEpoch: 2,
      sessionType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      ccPresetId: 'byok-preset-1',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      requestedModel: 'gpt-6.2-sol',
      activeModel: 'gpt-6.2-sol',
      modelDisplay: 'gpt-6.2-sol',
      label: 'BYOK Incog',
      parentSession: 'deck_alpha_brain',
      state: 'idle',
      incognito: true,
    });

    await waitFor(() => {
      const trigger = screen.getByTestId('session-model-trigger');
      const footerModel = document.querySelector('.session-usage-model');
      expect(trigger.textContent ?? '').toContain('6.2-sol');
      expect(trigger.getAttribute('title') ?? '').toBe('Model: gpt-6.2-sol');
      expect(footerModel?.textContent ?? '').toContain('6.2-sol');
    });

    ws1.emit({
      type: 'timeline.event',
      event: {
        eventId: 'inc-byok-usage-3',
        sessionId: 'deck_sub_incByokSub',
        sessionInstanceId: 'inst-byok-2',
        runtimeEpoch: 2,
        epoch: 2,
        seq: 1,
        ts: Date.now() + 20,
        type: 'usage.update',
        source: 'daemon',
        confidence: 'high',
        payload: { contextWindow: 258_000, model: 'gpt-6.2-sol', incognito: true },
      },
    });

    await waitFor(() => {
      const trigger = screen.getByTestId('session-model-trigger');
      const footerModel = document.querySelector('.session-usage-model');
      expect(trigger.textContent ?? '').toContain('6.2-sol');
      expect(trigger.getAttribute('title') ?? '').toBe('Model: gpt-6.2-sol');
      expect(footerModel?.textContent ?? '').toContain('6.2-sol');
      expect(footerModel?.getAttribute('title') ?? '').toBe('gpt-6.2-sol');
    });
  }, 20_000);
});
