/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { TimelineEvent, WsClient } from '../src/ws-client.js';
import { TimelineDB } from '../src/timeline-db.js';
import { writeCachedServerSessions } from '../src/session-list-cache.js';
import { writeServerSession } from '../src/server-tab-state.js';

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
  onAuthExpiredHandlers,
  wsInstances,
  timelineRenderLog,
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
  onAuthExpiredHandlers: [] as Array<() => void>,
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
  timelineRenderLog: [] as Array<{
    serverId: string;
    sessionId: string;
    loading: boolean;
    eventIds: string[];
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
    fetchAuthAccounts: (...args: unknown[]) => fetchAuthAccountsMock(...args),
    fetchCompanionTokens: (...args: unknown[]) => fetchCompanionTokensMock(...args),
    listControllableMachines: (...args: unknown[]) => listControllableMachinesMock(...args),
    fetchMe: (...args: unknown[]) => fetchMeMock(...args),
    listManagedSharesForServer: (...args: unknown[]) => listManagedSharesForServerMock(...args),
    listP2pRuns: (...args: unknown[]) => listP2pRunsMock(...args),
    getApiKey: () => 'api-key-1',
    onAuthExpired: (cb: () => void) => {
      onAuthExpiredHandlers.push(cb);
    },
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
  SessionTabs: ({ sessions, onSelect }: any) => (
    <div data-testid="session-tabs-stub">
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

// Drive the REAL `useTimeline` inside SessionPane so App server switching &
// hash routing record every single synchronous and asynchronous timeline state.
vi.mock('../src/components/SessionPane.js', async () => {
  const { useTimeline } = await import('../src/hooks/useTimeline.js');
  return {
    SessionPane: ({ serverId, session, ws, isActive, isVisible }: any) => {
      const { events, loading } = useTimeline(session.name, ws, serverId, {
        isActiveSession: isActive,
        isVisible,
      });
      timelineRenderLog.push({
        serverId,
        sessionId: session.name,
        loading,
        eventIds: events.map((ev) => ev.eventId),
      });
      return (
        <div
          data-testid={`pane-${serverId}-${session.name}`}
          data-active={String(Boolean(isActive))}
          data-loading={String(loading)}
          data-events={events.map((ev) => ev.eventId).join(',')}
        >
          {events.map((ev) => (
            <div key={ev.eventId}>{String((ev.payload as { text?: string })?.text ?? '')}</div>
          ))}
        </div>
      );
    },
  };
});

import {
  __clearPersistedTimelineSnapshotsForTests,
  __getTimelineCacheForTests,
  __resetTimelineCacheForTests,
  __setTimelineCacheForTests,
  forgetIncognitoTimelineSessions,
  getCachedTimelineEvents,
  hasSynchronousTimelineSeed,
  prewarmTimelineCacheFromDb,
  registerIncognitoTimelineSession,
  shouldPrehydrateBeforeServerSwitch,
  useTimeline,
} from '../src/hooks/useTimeline.js';

function makeChatEvent(sessionId: string, eventId: string, seq: number, text: string): TimelineEvent {
  return {
    eventId,
    sessionId,
    ts: 1000 + seq,
    epoch: 1,
    seq,
    source: 'daemon',
    confidence: 'high',
    type: 'assistant.text',
    payload: { text },
  };
}

function makeWsStub(): {
  ws: WsClient;
  emit: (msg: Record<string, unknown>) => void;
} {
  const handlers = new Set<(msg: Record<string, unknown>) => void>();
  const ws = {
    connected: false,
    onMessage: (fn: (msg: Record<string, unknown>) => void) => {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    send: vi.fn(),
    sendTimelineHistoryRequest: vi.fn(() => null),
    sendTimelineReplayRequest: vi.fn(),
  } as unknown as WsClient;
  return {
    ws,
    emit: (msg) => {
      for (const h of [...handlers]) h(msg);
    },
  };
}

describe('Server switch & timeline cache preservation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    localStorage.clear();
    sessionStorage.clear();
    timelineRenderLog.length = 0;
    wsInstances.length = 0;
    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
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
    onAuthExpiredHandlers.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    cleanup();
    // Drain any deferred jsdom location.hash navigation events queued by a test before the next <App /> mounts.
    await new Promise((resolve) => setTimeout(resolve, 0));
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
  });

  it('flushes pending debounced snapshot writes on unmount before the 750ms timer expires', () => {
    vi.useFakeTimers();
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    const { ws, emit } = makeWsStub();
    (ws as { connected: boolean }).connected = true;

    function Probe({ serverId, sessionId }: { serverId: string; sessionId: string }) {
      const { events, loading } = useTimeline(sessionId, ws, serverId, { isActiveSession: true });
      return <div data-testid="probe" data-loading={String(loading)} data-ids={events.map((e) => e.eventId).join(',')} />;
    }

    const view = render(<Probe serverId="srv-a" sessionId="deck_cd_brain" />);
    act(() => {
      emit({
        type: 'timeline.event',
        event: makeChatEvent('deck_cd_brain', 'evt-a1', 1, 'hello from A'),
      });
      vi.advanceTimersByTime(50);
    });

    // Unmount well before 750ms debounce timeout fires.
    view.unmount();

    const readPersistedEvtA1 = () => {
      const checkStorage = (storage: Storage) => {
        for (let i = 0; i < storage.length; i += 1) {
          const k = storage.key(i);
          if (!k) continue;
          const v = storage.getItem(k) ?? '';
          if (v.includes('evt-a1')) return true;
        }
        return false;
      };
      return checkStorage(localStorage) || checkStorage(sessionStorage);
    };
    // Must already be flushed into storage synchronously on unmount — without
    // advancing timers to 750ms and without calling __resetTimelineCacheForTests.
    expect(readPersistedEvtA1()).toBe(true);

    // Simulate reload-like loss of memory cache: only snapshot storage survives.
    __resetTimelineCacheForTests();
    const remount = render(<Probe serverId="srv-a" sessionId="deck_cd_brain" />);
    const el = remount.getByTestId('probe');
    expect(el.getAttribute('data-loading')).toBe('false');
    expect(el.getAttribute('data-ids')).toBe('evt-a1');
  });

  it('prewarms IndexedDB history for non-active servers without touching localStorage snapshots and guards signal-only / memoryOnly / incognito rows', async () => {
    const dbEvents = new Map<string, TimelineEvent[]>([
      ['srv-b:deck_cd_brain', [makeChatEvent('deck_cd_brain', 'evt-b1', 1, 'B msg 1'), makeChatEvent('deck_cd_brain', 'evt-b2', 2, 'B msg 2')]],
      ['srv-signal:deck_cd_brain', [{
        eventId: 'sig-1',
        sessionId: 'deck_cd_brain',
        ts: 2000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'session.state',
        payload: { state: 'idle' },
      }]],
      ['srv-incog:deck_incog_brain', [makeChatEvent('deck_incog_brain', 'evt-incog', 1, 'secret')]],
    ]);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    const memoryOnlySpy = vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    const resetReopenSpy = vi.spyOn(TimelineDB.prototype, 'resetAndReopen').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (sessionKey: string) => dbEvents.get(sessionKey) ?? []);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 2 });

    registerIncognitoTimelineSession('srv-incog', 'deck_incog_brain');

    // Memory-only DB must skip prewarm and never call resetAndReopen.
    memoryOnlySpy.mockReturnValueOnce(true);
    await expect(prewarmTimelineCacheFromDb([{ serverId: 'srv-b', sessionId: 'deck_cd_brain' }])).resolves.toBe(0);
    expect(resetReopenSpy).not.toHaveBeenCalled();

    const warmed = await prewarmTimelineCacheFromDb([
      { serverId: 'srv-b', sessionId: 'deck_cd_brain' },
      { serverId: 'srv-signal', sessionId: 'deck_cd_brain' },
      { serverId: 'srv-incog', sessionId: 'deck_incog_brain' },
    ]);
    expect(warmed).toBe(1);
    expect(__getTimelineCacheForTests('srv-b:deck_cd_brain')?.map((e) => e.eventId)).toEqual(['evt-b1', 'evt-b2']);
    expect(__getTimelineCacheForTests('srv-signal:deck_cd_brain')).toBeUndefined();
    expect(__getTimelineCacheForTests('srv-incog:deck_incog_brain')).toBeUndefined();
    // Background prewarm must not write snapshots back into localStorage/sessionStorage.
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // Subsequent mount renders B's prewarmed history on frame 1 with loading=false.
    const { ws } = makeWsStub();
    function Probe({ serverId }: { serverId: string }) {
      const { events, loading } = useTimeline('deck_cd_brain', ws, serverId, { isActiveSession: true });
      return <div data-testid="probe-b" data-loading={String(loading)} data-ids={events.map((e) => e.eventId).join(',')} />;
    }
    const view = render(<Probe serverId="srv-b" />);
    const el = view.getByTestId('probe-b');
    expect(el.getAttribute('data-loading')).toBe('false');
    expect(el.getAttribute('data-ids')).toBe('evt-b1,evt-b2');
  });

  it('preserves bare->scoped cache transition cleanly while keeping srvA <-> srvB same-session-name isolation without blanking', async () => {
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    const { ws, emit } = makeWsStub();
    (ws as { connected: boolean }).connected = true;

    const renders: Array<{ serverId?: string; loading: boolean; ids: string[] }> = [];
    function Probe({ serverId }: { serverId?: string }) {
      const { events, loading } = useTimeline('deck_cd_brain', ws, serverId, { isActiveSession: true });
      renders.push({ serverId, loading, ids: events.map((e) => e.eventId) });
      return <div data-testid="probe" data-loading={String(loading)} data-ids={events.map((e) => e.eventId).join(',')} />;
    }

    // 1. Bare sessionId receives live event before serverId resolves -> resolving to srv-a preserves it.
    const view = render(<Probe serverId={undefined} />);
    act(() => {
      emit({
        type: 'timeline.event',
        event: makeChatEvent('deck_cd_brain', 'evt-a1', 1, 'A first'),
      });
    });
    await waitFor(() => {
      expect(getCachedTimelineEvents(undefined, 'deck_cd_brain').map((e) => e.eventId)).toEqual(['evt-a1']);
    });
    view.rerender(<Probe serverId="srv-a" />);
    expect(view.getByTestId('probe').getAttribute('data-ids')).toBe('evt-a1');
    expect(view.getByTestId('probe').getAttribute('data-loading')).toBe('false');

    // 2. Seed srv-b cache for the same session name, then switch srv-a -> srv-b -> srv-a.
    // Neither server ever leaks the other's messages or renders an empty intermediate frame.
    const { __setTimelineCacheForTests } = await import('../src/hooks/useTimeline.js');
    __setTimelineCacheForTests('srv-b:deck_cd_brain', [makeChatEvent('deck_cd_brain', 'evt-b1', 1, 'B only')]);
    renders.length = 0;

    view.rerender(<Probe serverId="srv-b" />);
    expect(view.getByTestId('probe').getAttribute('data-ids')).toBe('evt-b1');
    expect(view.getByTestId('probe').getAttribute('data-loading')).toBe('false');
    expect(renders.some((r) => r.serverId === 'srv-b' && r.ids.length === 0)).toBe(false);

    view.rerender(<Probe serverId="srv-a" />);
    expect(view.getByTestId('probe').getAttribute('data-ids')).toBe('evt-a1');
    expect(view.getByTestId('probe').getAttribute('data-loading')).toBe('false');
    expect(renders.some((r) => r.serverId === 'srv-a' && r.ids.length === 0)).toBe(false);

    // 3. Genuine cold-empty server still starts empty without inheriting srv-a/srv-b.
    view.rerender(<Probe serverId="srv-cold" />);
    expect(view.getByTestId('probe').getAttribute('data-ids')).toBe('');
  });

  it('App server icon click & externalRoute hash navigation switch between Server A and Server B with zero blanking frame even when REST is still pending', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_cd_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_cd_brain');
    writeServerSession('srv-b', 'deck_cd_brain');
    writeCachedServerSessions('srv-a', [{ name: 'deck_cd_brain', project: 'Alpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);
    writeCachedServerSessions('srv-b', [{ name: 'deck_cd_brain', project: 'Beta', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);

    const idbByKey = new Map<string, TimelineEvent[]>([
      ['srv-a:deck_cd_brain', [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'Server A history')]],
      ['srv-b:deck_cd_brain', [makeChatEvent('deck_cd_brain', 'b-hist-1', 1, 'Server B history')]],
    ]);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => idbByKey.get(key) ?? []);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

    let resolvePendingServerARest: ((v: any) => void) | null = null;
    let delayServerARest = false;

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Server Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server Beta', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        };
      }
      if (path === '/api/server/srv-a/sessions') {
        if (delayServerARest) {
          return new Promise((resolve) => {
            resolvePendingServerARest = resolve;
          });
        }
        return {
          sessions: [{ name: 'deck_cd_brain', project_name: 'Alpha', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        };
      }
      if (path === '/api/server/srv-b/sessions') {
        return {
          sessions: [{ name: 'deck_cd_brain', project_name: 'Beta', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        };
      }
      return {};
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    // Wait for initial Server A pane & post-boot prewarm of Server B.
    await waitFor(() => {
      const paneA = view.queryByTestId('pane-srv-a-deck_cd_brain');
      expect(paneA?.getAttribute('data-events')).toBe('a-hist-1');
    }, { timeout: 1500 });
    await waitFor(() => {
      expect(__getTimelineCacheForTests('srv-b:deck_cd_brain')?.map((e) => e.eventId)).toEqual(['b-hist-1']);
    }, { timeout: 1500 });

    // Clear render log right before clicking Server Beta in ServerIconBar.
    timelineRenderLog.length = 0;
    const serverBetaBtn = view.container.querySelector('button.server-icon-server[aria-label="Server Beta"]') as HTMLButtonElement;
    expect(serverBetaBtn).not.toBeNull();
    fireEvent.mouseEnter(serverBetaBtn);
    fireEvent.click(serverBetaBtn);

    await waitFor(() => {
      const paneB = view.queryByTestId('pane-srv-b-deck_cd_brain');
      expect(paneB?.getAttribute('data-events')).toBe('b-hist-1');
    }, { timeout: 1500 });
    const serverBRenders = timelineRenderLog.filter((r) => r.serverId === 'srv-b' && r.sessionId === 'deck_cd_brain');
    expect(serverBRenders.length).toBeGreaterThan(0);
    // Must NEVER render an empty/loading frame on Server B when cached/IDB history existed.
    expect(serverBRenders.some((r) => r.eventIds.length === 0 || r.loading)).toBe(false);

    // Now test externalRoute (hashchange back to Server Alpha) while REST is delayed!
    delayServerARest = true;
    timelineRenderLog.length = 0;
    await act(async () => {
      window.location.hash = '#/srv-a/deck_cd_brain';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

    await waitFor(() => {
      const paneA = view.queryByTestId('pane-srv-a-deck_cd_brain');
      expect(paneA?.getAttribute('data-events')).toBe('a-hist-1');
      expect(paneA?.getAttribute('data-loading')).toBe('false');
    }, { timeout: 2000 });
    const serverARenders = timelineRenderLog.filter((r) => r.serverId === 'srv-a' && r.sessionId === 'deck_cd_brain');
    expect(serverARenders.length).toBeGreaterThan(0);
    expect(serverARenders.some((r) => r.eventIds.length === 0 || r.loading)).toBe(false);

    // Resolve delayed REST so cleanup has no dangling handles.
    resolvePendingServerARest?.({
      sessions: [{ name: 'deck_cd_brain', project: 'Alpha', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' }],
    });
  }, 15_000);

  it('does not cross-pollute identically-named scoped servers from un-owned bare IDB rows or orphaned bare RAM/incognito/tombstone caches', async () => {
    const dbEvents = new Map<string, TimelineEvent[]>([
      ['deck_cd_brain', [makeChatEvent('deck_cd_brain', 'orphan-raw-1', 1, 'unowned raw row')]],
    ]);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(
      async (sessionKey: string) => dbEvents.get(sessionKey) ?? [],
    );
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

    // 1. Background prewarm with two empty scoped targets and one orphaned raw IDB key
    // must read ONLY scoped IDB keys and populate neither server.
    const warmed = await prewarmTimelineCacheFromDb([
      { serverId: 'srv-a', sessionId: 'deck_cd_brain' },
      { serverId: 'srv-b', sessionId: 'deck_cd_brain' },
    ]);
    expect(warmed).toBe(0);
    expect(getRecentSpy).not.toHaveBeenCalledWith('deck_cd_brain', expect.anything());
    expect(__getTimelineCacheForTests('srv-a:deck_cd_brain')).toBeUndefined();
    expect(__getTimelineCacheForTests('srv-b:deck_cd_brain')).toBeUndefined();

    // 2. Un-owned bare RAM entry (no active unresolved bare hook) must NOT be stolen by scoped mount.
    __setTimelineCacheForTests('deck_cd_brain', [makeChatEvent('deck_cd_brain', 'orphan-ram-1', 1, 'orphan')]);
    const { ws } = makeWsStub();
    function ScopedProbe({ serverId }: { serverId?: string }) {
      const { events } = useTimeline('deck_cd_brain', ws, serverId, { isActiveSession: true });
      return <div data-testid="scoped-probe" data-ids={events.map((e) => e.eventId).join(',')} />;
    }
    const view = render(<ScopedProbe serverId="srv-b" />);
    expect(view.getByTestId('scoped-probe').getAttribute('data-ids')).toBe('');
    view.unmount();

    // 3. Incognito and closed-tombstone bare keys must never cross into normal server scope.
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    (ws as { connected: boolean }).connected = true;
    const listeners: Array<(msg: any) => void> = [];
    const { ws: incogWs, emit: emitIncog } = makeWsStub();
    void listeners;
    (incogWs as { connected: boolean }).connected = true;
    function BareIncogProbe({ serverId, incognito }: { serverId?: string; incognito?: boolean }) {
      const { events } = useTimeline('deck_cd_brain', incogWs, serverId, { isActiveSession: true, incognito });
      return <div data-testid="incog-probe" data-ids={events.map((e) => e.eventId).join(',')} />;
    }
    const incogView = render(<BareIncogProbe serverId={undefined} incognito />);
    act(() => {
      emitIncog({
        type: 'timeline.event',
        event: {
          ...makeChatEvent('deck_cd_brain', 'incog-secret-1', 1, 'secret'),
          payload: { text: 'secret', incognito: true },
        },
      });
    });
    await waitFor(() => {
      expect(incogView.getByTestId('incog-probe').getAttribute('data-ids')).toBe('incog-secret-1');
    });
    forgetIncognitoTimelineSessions(undefined, 'deck_cd_brain');
    incogView.rerender(<BareIncogProbe serverId="srv-a" incognito={false} />);
    expect(incogView.getByTestId('incog-probe').getAttribute('data-ids')).toBe('');
  });

  it('commits direct click and externalRoute hash switches immediately without waiting on slow destination IDB, hydrates concurrently, and ignores stale switches', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_cd_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    for (const id of ['srv-a', 'srv-b', 'srv-c', 'srv-empty']) {
      writeServerSession(id, 'deck_cd_brain');
      writeCachedServerSessions(id, [{ name: 'deck_cd_brain', project: id, role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);
    }

    let resolveBIdb!: (rows: TimelineEvent[]) => void;
    let resolveCIdb!: (rows: TimelineEvent[]) => void;
    let bPending = new Promise<TimelineEvent[]>((resolve) => { resolveBIdb = resolve; });
    let cPending = new Promise<TimelineEvent[]>((resolve) => { resolveCIdb = resolve; });
    let deferB = true;
    let deferC = true;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
      if (key === 'srv-a:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'Server A history')];
      if (key === 'srv-b:deck_cd_brain') {
        return deferB ? bPending : [makeChatEvent('deck_cd_brain', 'b-hist-1', 1, 'Server B history')];
      }
      if (key === 'srv-c:deck_cd_brain') {
        return deferC ? cPending : [makeChatEvent('deck_cd_brain', 'c-hist-1', 1, 'Server C history')];
      }
      return [];
    });
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Server Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server Beta', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
            { id: 'srv-c', name: 'Server Gamma', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 3 },
            { id: 'srv-empty', name: 'Server Empty', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 4 },
          ],
        };
      }
      const match = path.match(/^\/api\/server\/([^/]+)\/sessions$/);
      if (match) {
        return {
          sessions: [{ name: 'deck_cd_brain', project_name: match[1], role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        };
      }
      return {};
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    // Wait ONLY for Server A to mount — deliberately do NOT await Server B prewarm!
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
    }, { timeout: 2000 });

    // 1. Fast direct click on Server Beta while Server B's IDB read is still pending:
    // UI commits to Server Beta immediately instead of stalling on IDB.
    timelineRenderLog.length = 0;
    const serverBetaBtn = view.container.querySelector('button.server-icon-server[aria-label="Server Beta"]') as HTMLButtonElement;
    fireEvent.click(serverBetaBtn);
    await flushPromises();
    expect(localStorage.getItem('rcc_server')).toBe('srv-b');
    expect(view.queryByTestId('pane-srv-a-deck_cd_brain')).toBeNull();
    expect(view.queryByTestId('pane-srv-b-deck_cd_brain')).not.toBeNull();

    // Resolve delayed IDB read for Server B -> B hydrates concurrently with b-hist-1.
    deferB = false;
    await act(async () => {
      resolveBIdb([makeChatEvent('deck_cd_brain', 'b-hist-1', 1, 'Server B history')]);
    });
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_cd_brain')?.getAttribute('data-events')).toBe('b-hist-1');
    }, { timeout: 2000 });

    // 2. Fast externalRoute hash switch to Server Gamma while C's IDB is delayed:
    timelineRenderLog.length = 0;
    await act(async () => {
      window.location.hash = '#/srv-c/deck_cd_brain';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await flushPromises();
    expect(localStorage.getItem('rcc_server')).toBe('srv-c');
    expect(view.queryByTestId('pane-srv-b-deck_cd_brain')).toBeNull();
    expect(view.queryByTestId('pane-srv-c-deck_cd_brain')).not.toBeNull();

    deferC = false;
    await act(async () => {
      resolveCIdb([makeChatEvent('deck_cd_brain', 'c-hist-1', 1, 'Server C history')]);
    });
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-c-deck_cd_brain')?.getAttribute('data-events')).toBe('c-hist-1');
    }, { timeout: 2000 });

    // 3. Stale switch cancellation: evict B, trigger slow B switch, supersede with A before B resolves.
    __resetTimelineCacheForTests();
    __setTimelineCacheForTests('srv-a:deck_cd_brain', [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'Server A history')]);
    __setTimelineCacheForTests('srv-c:deck_cd_brain', [makeChatEvent('deck_cd_brain', 'c-hist-1', 1, 'Server C history')]);
    deferB = true;
    bPending = new Promise<TimelineEvent[]>((resolve) => { resolveBIdb = resolve; });
    const serverAlphaBtn = view.container.querySelector('button.server-icon-server[aria-label="Server Alpha"]') as HTMLButtonElement;
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server Beta"]') as HTMLButtonElement);
    await flushPromises();
    fireEvent.click(serverAlphaBtn);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
    }, { timeout: 1500 });
    // Now resolve the stale B read — must NOT override Server Alpha!
    deferB = false;
    await act(async () => {
      resolveBIdb([makeChatEvent('deck_cd_brain', 'b-hist-1', 1, 'Server B history')]);
    });
    await flushPromises();
    expect(localStorage.getItem('rcc_server')).toBe('srv-a');
    expect(view.queryByTestId('pane-srv-a-deck_cd_brain')).not.toBeNull();
    expect(view.queryByTestId('pane-srv-b-deck_cd_brain')).toBeNull();

    // 4. Genuine empty destination settles cleanly without permanent wait.
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server Empty"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-empty-deck_cd_brain')).not.toBeNull();
    }, { timeout: 2000 });
  }, 15_000);

  it('prevents an unrelated scoped same-session mount from stealing a live bare hook cache before the bare hook resolves its own serverId', async () => {
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    const { ws, emit } = makeWsStub();
    (ws as { connected: boolean }).connected = true;

    function BareProbe({ serverId }: { serverId?: string }) {
      const { events, loading } = useTimeline('deck_cd_brain', ws, serverId, { isActiveSession: true });
      return <div data-testid="bare-hook" data-loading={String(loading)} data-ids={events.map((e) => e.eventId).join(',')} />;
    }
    function OtherScopedProbe() {
      const { events } = useTimeline('deck_cd_brain', ws, 'srv-b', { isActiveSession: true });
      return <div data-testid="other-scoped" data-ids={events.map((e) => e.eventId).join(',')} />;
    }

    const bareView = render(<BareProbe serverId={undefined} />);
    act(() => {
      emit({
        type: 'timeline.event',
        event: makeChatEvent('deck_cd_brain', 'evt-bare-live-1', 1, 'live bare text'),
      });
    });
    await waitFor(() => {
      expect(getCachedTimelineEvents(undefined, 'deck_cd_brain').map((e) => e.eventId)).toEqual(['evt-bare-live-1']);
    });

    // While the bare hook is still active, an unrelated server B scoped hook mounts first.
    // It MUST NOT steal the active bare RAM cache or snapshot.
    const otherView = render(<OtherScopedProbe />);
    expect(otherView.getByTestId('other-scoped').getAttribute('data-ids')).toBe('');
    expect(__getTimelineCacheForTests('srv-b:deck_cd_brain')).toBeUndefined();

    // Now the original unresolved bare hook resolves to its real server A -> keeps its history!
    bareView.rerender(<BareProbe serverId="srv-a" />);
    expect(bareView.getByTestId('bare-hook').getAttribute('data-ids')).toBe('evt-bare-live-1');
    expect(bareView.getByTestId('bare-hook').getAttribute('data-loading')).toBe('false');
    expect(otherView.getByTestId('other-scoped').getAttribute('data-ids')).toBe('');
  });

  it('switches immediately while slow IDB hydrates in background, ignores signal-only RAM as seed, and hydrates uncached remembered tabs', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_cd_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    for (const id of ['srv-a', 'srv-b']) {
      writeServerSession(id, 'deck_cd_brain');
      writeCachedServerSessions(id, [{ name: 'deck_cd_brain', project: id, role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);
    }
    // srv-uncached has NO cached session list yet, only a remembered session tab.
    writeServerSession('srv-uncached', 'deck_cd_brain');

    // Seed srv-b RAM with signal-only state (session.state) — must NOT satisfy visible seed check!
    __setTimelineCacheForTests('srv-b:deck_cd_brain', [{
      eventId: 'sig-only-b',
      sessionId: 'deck_cd_brain',
      ts: 100,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: { state: 'idle' },
    }]);
    let resolveBIdb!: (rows: TimelineEvent[]) => void;
    let deferB = true;
    const bPending = new Promise<TimelineEvent[]>((resolve) => { resolveBIdb = resolve; });

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
      if (key === 'srv-a:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'A msg')];
      if (key === 'srv-b:deck_cd_brain') {
        return deferB ? bPending : [makeChatEvent('deck_cd_brain', 'b-slow-1', 2, 'B after 1300ms')];
      }
      if (key === 'srv-uncached:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'u-hist-1', 1, 'Uncached msg')];
      return [];
    });
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 2 });

    expect(hasSynchronousTimelineSeed('srv-b', 'deck_cd_brain')).toBe(false);
    expect(shouldPrehydrateBeforeServerSwitch('srv-b', 'deck_cd_brain')).toBe(true);

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Server Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-b', name: 'Server Beta', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
            { id: 'srv-uncached', name: 'Server Uncached', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 3 },
          ],
        };
      }
      const match = path.match(/^\/api\/server\/([^/]+)\/sessions$/);
      if (match) {
        return {
          sessions: [{ name: 'deck_cd_brain', project_name: match[1], role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        };
      }
      return {};
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
    }, { timeout: 2000 });

    // Click Server Beta even though srv-b has signal-only RAM and IDB is still pending:
    // switch commits immediately without stalling on slow IDB.
    timelineRenderLog.length = 0;
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server Beta"]') as HTMLButtonElement);
    await flushPromises();
    expect(localStorage.getItem('rcc_server')).toBe('srv-b');
    expect(view.queryByTestId('pane-srv-a-deck_cd_brain')).toBeNull();
    expect(view.queryByTestId('pane-srv-b-deck_cd_brain')).not.toBeNull();

    // Now IDB resolves -> Server Beta hydrates cleanly with b-slow-1!
    expect(getRecentSpy).toHaveBeenCalledWith('srv-b:deck_cd_brain', expect.anything());
    deferB = false;
    await act(async () => {
      resolveBIdb([makeChatEvent('deck_cd_brain', 'b-slow-1', 2, 'B after 1300ms')]);
    });
    await waitFor(() => {
      expect(__getTimelineCacheForTests('srv-b:deck_cd_brain')?.map((e) => e.eventId)).toContain('b-slow-1');
    }, { timeout: 2000 });
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-b-deck_cd_brain')?.getAttribute('data-events')).toContain('b-slow-1');
    }, { timeout: 2000 });

    // Switch to srv-uncached (no cached session directory yet, only remembered tab):
    // commits immediately and concurrently hydrates IDB + REST directory.
    timelineRenderLog.length = 0;
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server Uncached"]') as HTMLButtonElement);
    expect(localStorage.getItem('rcc_server')).toBe('srv-uncached');
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-uncached-deck_cd_brain')?.getAttribute('data-events')).toBe('u-hist-1');
    }, { timeout: 2000 });
  }, 15_000);

  it('commits companion account server switches after IDB hydration and aborts in-flight async switch when auth expires/mutates', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_cd_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    for (const id of ['srv-a', 'srv-comp', 'srv-late']) {
      writeServerSession(id, 'deck_cd_brain');
      writeCachedServerSessions(id, [{ name: 'deck_cd_brain', project: id, role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);
    }

    fetchAuthAccountsMock.mockResolvedValue({
      accounts: [
        { userId: 'user-1', username: 'ada', displayName: 'Ada', isActive: true },
        { userId: 'user-2', username: 'bob', displayName: 'Bob Ent', isActive: false },
      ],
      companionAccounts: [{ userId: 'user-2', username: 'bob', displayName: 'Bob Ent', source: 'slot', badgeLabel: 'Ent' }],
      maxAccounts: 5,
    });

    let resolveLateIdb!: (rows: TimelineEvent[]) => void;
    const latePending = new Promise<TimelineEvent[]>((resolve) => { resolveLateIdb = resolve; });

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
      if (key === 'srv-a:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'Primary msg')];
      if (key === 'srv-comp:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'comp-hist-1', 1, 'Companion msg')];
      if (key === 'srv-late:deck_cd_brain') return latePending;
      return [];
    });
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

    apiFetchMock.mockImplementation(async (path: string, opts?: any) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        if (opts?.accountUserId === 'user-2') {
          return {
            servers: [{ id: 'srv-comp', name: 'Companion Ent', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 5 }],
          };
        }
        return {
          servers: [
            { id: 'srv-a', name: 'Server Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-late', name: 'Server Late', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        };
      }
      const match = path.match(/^\/api\/server\/([^/]+)\/sessions$/);
      if (match) {
        return {
          sessions: [{ name: 'deck_cd_brain', project_name: match[1], role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        };
      }
      return {};
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
    }, { timeout: 2000 });
    const compBtn = await waitFor(() => {
      const btn = view.container.querySelector('button.server-icon-server[aria-label="Companion Ent"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    }, { timeout: 2000 });

    // 1. Companion server switches immediately and hydrates IDB concurrently!
    timelineRenderLog.length = 0;
    fireEvent.click(compBtn);
    expect(localStorage.getItem('rcc_server')).toBe('srv-comp');
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-comp-deck_cd_brain')?.getAttribute('data-events')).toBe('comp-hist-1');
    }, { timeout: 2000 });

    // 2. Switch to srv-late while IDB is pending, then fire auth expiry -> tears down srv-late cleanly and ignores late IDB!
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Server Late"]') as HTMLButtonElement);
    await flushPromises();
    await act(async () => {
      for (const cb of onAuthExpiredHandlers) cb();
    });
    await act(async () => {
      resolveLateIdb([makeChatEvent('deck_cd_brain', 'late-hist-1', 1, 'Should never commit')]);
    });
    await flushPromises();
    expect(view.queryByTestId('pane-srv-late-deck_cd_brain')).toBeNull();
  }, 15_000);

  it('commits immediately on uncached destination directory without blocking on slow REST (click and externalRoute), prewarms IDB, and hydrates once REST arrives', async () => {
    history.replaceState(null, '', '/#/srv-a/deck_cd_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-a');
    writeServerSession('srv-a', 'deck_cd_brain');
    writeCachedServerSessions('srv-a', [{ name: 'deck_cd_brain', project: 'srv-a', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);

    // Destination servers have remembered tab + IDB history, NO cached session directory!
    writeServerSession('srv-uncached-click', 'deck_cd_brain');
    writeServerSession('srv-uncached-ext', 'deck_cd_brain');

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
      if (key === 'srv-a:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'A msg')];
      if (key === 'srv-uncached-click:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'uc-hist-1', 1, 'Uncached Click msg')];
      if (key === 'srv-uncached-ext:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'ue-hist-1', 1, 'Uncached Ext msg')];
      return [];
    });
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

    let resolveClickRest!: (v: any) => void;
    let resolveExtRest!: (v: any) => void;
    const clickRestPending = new Promise((resolve) => { resolveClickRest = resolve; });
    const extRestPending = new Promise((resolve) => { resolveExtRest = resolve; });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-a', name: 'Server Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-uncached-click', name: 'Uncached Click', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
            { id: 'srv-uncached-ext', name: 'Uncached Ext', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 3 },
          ],
        };
      }
      if (path === '/api/server/srv-a/sessions') {
        return {
          sessions: [{ name: 'deck_cd_brain', project_name: 'Alpha', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        };
      }
      if (path === '/api/server/srv-uncached-click/sessions') return clickRestPending;
      if (path === '/api/server/srv-uncached-ext/sessions') return extRestPending;
      return {};
    });

    const { App } = await import('../src/app.js');
    const view = render(<App />);

    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
    }, { timeout: 2000 });

    // 1. Direct click into uncached directory server while REST is delayed:
    // server switch commits immediately without blocking on REST, while IDB prewarms concurrently.
    timelineRenderLog.length = 0;
    fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="Uncached Click"]') as HTMLButtonElement);
    expect(localStorage.getItem('rcc_server')).toBe('srv-uncached-click');
    expect(view.queryByTestId('pane-srv-a-deck_cd_brain')).toBeNull();
    await waitFor(() => {
      expect(__getTimelineCacheForTests('srv-uncached-click:deck_cd_brain')?.map((e) => e.eventId)).toEqual(['uc-hist-1']);
    }, { timeout: 1000 });

    await act(async () => {
      resolveClickRest({
        sessions: [{ name: 'deck_cd_brain', project_name: 'Uncached Click', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
      });
    });
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-uncached-click-deck_cd_brain')?.getAttribute('data-events')).toBe('uc-hist-1');
    }, { timeout: 2000 });
    const clickRenders = timelineRenderLog.filter((r) => r.serverId === 'srv-uncached-click' && r.sessionId === 'deck_cd_brain');
    expect(clickRenders.some((r) => r.eventIds.length === 0 || r.loading)).toBe(false);

    // 2. externalRoute hash switch into another uncached directory server with delayed REST:
    timelineRenderLog.length = 0;
    await act(async () => {
      window.location.hash = '#/srv-uncached-ext/deck_cd_brain';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(localStorage.getItem('rcc_server')).toBe('srv-uncached-ext');
    expect(view.queryByTestId('pane-srv-uncached-click-deck_cd_brain')).toBeNull();
    await waitFor(() => {
      expect(__getTimelineCacheForTests('srv-uncached-ext:deck_cd_brain')?.map((e) => e.eventId)).toEqual(['ue-hist-1']);
    }, { timeout: 1000 });

    await act(async () => {
      resolveExtRest({
        sessions: [{ name: 'deck_cd_brain', project_name: 'Uncached Ext', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
      });
    });
    await waitFor(() => {
      expect(view.queryByTestId('pane-srv-uncached-ext-deck_cd_brain')?.getAttribute('data-events')).toBe('ue-hist-1');
    }, { timeout: 2000 });
    const extRenders = timelineRenderLog.filter((r) => r.serverId === 'srv-uncached-ext' && r.sessionId === 'deck_cd_brain');
    expect(extRenders.some((r) => r.eventIds.length === 0 || r.loading)).toBe(false);
  }, 15_000);

  it('switches immediately from MobileServerMenu even when /api/server/:id/sessions REST hangs and converges cleanly on rapid A->B->A taps', async () => {
    const originalUA = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      history.replaceState(null, '', '/#/srv-a/deck_cd_brain');
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
      localStorage.setItem('rcc_server', 'srv-a');
      writeServerSession('srv-a', 'deck_cd_brain');
      writeCachedServerSessions('srv-a', [{ name: 'deck_cd_brain', project: 'srv-a', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any]);
      writeServerSession('srv-b', 'deck_b_brain');
      // Deliberately leave srv-b cached session directory empty so switch previously blocked 5s on REST!

      let resolveBRest!: (v: any) => void;
      const bRestPending = new Promise((resolve) => { resolveBRest = resolve; });

      vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
      vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
      vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
        if (key === 'srv-a:deck_cd_brain') return [makeChatEvent('deck_cd_brain', 'a-hist-1', 1, 'Alpha msg')];
        if (key === 'srv-b:deck_b_brain') return [makeChatEvent('deck_b_brain', 'b-hist-1', 1, 'Beta msg')];
        return [];
      });
      vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        if (path === '/api/server') {
          return {
            servers: [
              { id: 'srv-a', name: 'Mobile Alpha', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
              { id: 'srv-b', name: 'Mobile Beta', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
            ],
          };
        }
        if (path === '/api/server/srv-a/sessions') {
          return {
            sessions: [{ name: 'deck_cd_brain', project_name: 'Alpha', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
          };
        }
        if (path === '/api/server/srv-b/sessions') return bRestPending;
        return {};
      });

      const { App } = await import('../src/app.js');
      const view = render(<App />);

      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
      }, { timeout: 2000 });

      // Open MobileServerMenu and tap Mobile Beta while /api/server/srv-b/sessions is still pending
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const menuBeta = await waitFor(() => {
        const el = view.container.querySelector('.mobile-server-menu [data-server-id="srv-b"]') as HTMLButtonElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      fireEvent.click(menuBeta);

      // Menu closes and target server commits synchronously without waiting for hanging REST!
      expect(view.container.querySelector('.mobile-server-menu')).toBeNull();
      expect(localStorage.getItem('rcc_server')).toBe('srv-b');
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')).toBeNull();

      // Rapidly switch back to Mobile Alpha before srv-b REST settles
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const menuAlpha = view.container.querySelector('.mobile-server-menu [data-server-id="srv-a"]') as HTMLButtonElement;
      fireEvent.click(menuAlpha);
      expect(localStorage.getItem('rcc_server')).toBe('srv-a');
      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
      }, { timeout: 2000 });

      // Late srv-b REST response must NOT overwrite srv-a
      await act(async () => {
        resolveBRest({
          sessions: [{ name: 'deck_b_brain', project_name: 'Beta', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' }],
        });
      });
      await flushPromises();
      expect(localStorage.getItem('rcc_server')).toBe('srv-a');
      expect(view.queryByTestId('pane-srv-a-deck_cd_brain')?.getAttribute('data-events')).toBe('a-hist-1');
      expect(view.queryByTestId('pane-srv-b-deck_b_brain')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
    }
  }, 15_000);

  it('reclaims timeline quota and restores user-selected tabs across multi-server switches when Android localStorage is saturated', async () => {
    history.replaceState(null, '', '/#/srv-124/deck_w_brain');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-124');
    // Simulate pre-quota shorter remembered tabs before localStorage became saturated
    writeServerSession('srv-124', 'deck_w_brain');
    writeServerSession('srv-108', 'deck_cc_brain');
    writeCachedServerSessions('srv-124', [
      { name: 'deck_w_brain', project: 'welcome', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_hotwave_brain', project: 'hotwave', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);
    writeCachedServerSessions('srv-108', [
      { name: 'deck_cc_brain', project: 'control-center', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
      { name: 'deck_materials_prod_rules_brain', project: 'materials_prod_rules', role: 'brain', state: 'idle', agentType: 'codex-sdk', runtimeType: 'transport' } as any,
    ]);

    // Saturate localStorage with bloated timeline snapshots from other servers so raw setItem throws QuotaExceededError
    for (let i = 0; i < 6; i += 1) {
      localStorage.setItem(
        `rcc_timeline_snapshot:srv-old-${i}:deck_old_${i}`,
        JSON.stringify([{ ts: 100 + i, text: 'x'.repeat(250) }]),
      );
    }

    const origSetItem = Storage.prototype.setItem;
    const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (this === localStorage) {
        let total = 0;
        let hasAnyOldTimeline = false;
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (!k) continue;
          if (k.startsWith('rcc_timeline_snapshot:srv-old-')) hasAnyOldTimeline = true;
          total += localStorage.getItem(k)?.length ?? 0;
        }
        const prev = localStorage.getItem(key)?.length ?? 0;
        if (hasAnyOldTimeline && total - prev + value.length > total) {
          throw new DOMException('Android WebView localStorage quota exceeded', 'QuotaExceededError');
        }
      }
      return origSetItem.call(this, key, value);
    });

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => [
      makeChatEvent(key.split(':')[1] ?? 'deck', `${key}-ev-1`, 1, `msg-${key}`),
    ]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 1, seq: 1 });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-124', name: 'vm-124-pub', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
            { id: 'srv-108', name: '108管理机', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
          ],
        };
      }
      if (path === '/api/server/srv-124/sessions') {
        return {
          sessions: [
            { name: 'deck_w_brain', project_name: 'welcome', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' },
            { name: 'deck_hotwave_brain', project_name: 'hotwave', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' },
          ],
        };
      }
      if (path === '/api/server/srv-108/sessions') {
        return {
          sessions: [
            { name: 'deck_cc_brain', project_name: 'control-center', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' },
            { name: 'deck_materials_prod_rules_brain', project_name: 'materials_prod_rules', role: 'brain', state: 'idle', agent_type: 'codex-sdk', runtime_type: 'transport' },
          ],
        };
      }
      return {};
    });

    try {
      const { App } = await import('../src/app.js');
      const view = render(<App />);

      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-124-deck_w_brain')).not.toBeNull();
      }, { timeout: 2000 });

      // 1. User selects hotwave on vm-124-pub while localStorage is at quota
      const hotwaveTab = await waitFor(() => {
        const el = view.queryByTestId('tab-pick-deck_hotwave_brain') as HTMLButtonElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      fireEvent.click(hotwaveTab);
      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-124-deck_hotwave_brain')).not.toBeNull();
      });

      // 2. User switches to 108管理机, selects materials_prod_rules
      fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="108管理机"]') as HTMLButtonElement);
      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-108-deck_cc_brain')).not.toBeNull();
      }, { timeout: 2000 });
      const rulesTab = await waitFor(() => {
        const el = view.queryByTestId('tab-pick-deck_materials_prod_rules_brain') as HTMLButtonElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      fireEvent.click(rulesTab);
      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-108-deck_materials_prod_rules_brain')).not.toBeNull();
      });

      // 3. Switch back to vm-124-pub -> must restore hotwave (NOT welcome)!
      fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="vm-124-pub"]') as HTMLButtonElement);
      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-124-deck_hotwave_brain')?.getAttribute('data-active')).toBe('true');
      }, { timeout: 2000 });

      // 4. Switch back to 108管理机 -> must restore materials_prod_rules (NOT control-center)!
      fireEvent.click(view.container.querySelector('button.server-icon-server[aria-label="108管理机"]') as HTMLButtonElement);
      await waitFor(() => {
        expect(view.queryByTestId('pane-srv-108-deck_materials_prod_rules_brain')?.getAttribute('data-active')).toBe('true');
      }, { timeout: 2000 });
    } finally {
      quotaSpy.mockRestore();
    }
  }, 15_000);
});

async function flushPromises(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}
