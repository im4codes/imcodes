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
  discoverSharedEntriesMock,
  listManagedSharesForServerMock,
  listP2pRunsMock,
  getUserPrefMock,
  saveUserPrefMock,
  fetchTimelineHistoryHttpMock,
  fetchTimelineTextTailHttpMock,
  listSubSessionsMock,
  wsInstances,
  timelineRenderLog,
} = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  fetchMeMock: vi.fn(),
  discoverSharedEntriesMock: vi.fn(),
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

vi.mock('../src/native.js', () => ({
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
  stopAndroidBackgroundPushOnLogout: vi.fn(async () => undefined),
  clearNativePushReplyAuth: vi.fn(async () => undefined),
  getLocalPushEnabledServers: vi.fn(() => null),
  fetchPushNotificationSettings: vi.fn(async () => null),
  subscribePushEnabledServers: vi.fn(() => () => {}),
  commitPushEnabledServers: vi.fn(async () => true),
  hasUnsyncedPushEnabledServerEdits: vi.fn(() => false),
}));

vi.mock('../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    connected = false;
    connectionAttemptInFlight = false;
    messageHandlers: Array<(message: any) => void> = [];
    latencyHandler: ((ms: number) => void) | null = null;
    connect = vi.fn(() => { this.connected = true; });
    disconnect = vi.fn(() => { this.connected = false; });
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
    onLatency(handler: ((ms: number) => void) | null): void { this.latencyHandler = handler; }
    onPongLiveness(): void {}
    emit(message: any): void {
      for (const h of [...this.messageHandlers]) h(message);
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
vi.mock('../src/components/SessionTabs.js', () => ({ SessionTabs: () => null }));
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
  getCachedTimelineEvents,
  prewarmTimelineCacheFromDb,
  registerIncognitoTimelineSession,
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
    discoverSharedEntriesMock.mockResolvedValue([]);
    listManagedSharesForServerMock.mockResolvedValue([]);
    listP2pRunsMock.mockResolvedValue([]);
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
    fetchTimelineHistoryHttpMock.mockResolvedValue(null);
    fetchTimelineTextTailHttpMock.mockResolvedValue(null);
    listSubSessionsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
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
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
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
});
