/**
 * @vitest-environment jsdom
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useContext } from 'preact/hooks';
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_DELIVERY,
  ASK_ANSWER_IN_PROGRESS_FIELD,
  ASK_ANSWER_RESOLVED_MSG,
  ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
  ASK_ANSWER_RESOLVED_SYNC_MSG,
} from '@shared/ask-answer.js';
import type { GlobalTaskBrainSummary } from '../../shared/global-task-mode.js';
import {
  AskQuestionDismissContext,
  buildAskQuestionDismissScope,
  getPendingQuestionClosureDisposition,
  getPendingQuestionEventHashKey,
  getPendingQuestionIdentityKey,
  getPendingQuestionKey,
  hashAskQuestionEventIdSync,
  isPendingQuestionInSet,
  loadPersistedAskDismissals,
} from '../src/ask-question-dismiss.js';
import { AskAnswerTracker } from '../src/ask-answer-tracker.js';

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
  clearDeliveredAskNotificationsSpy,
  nativeState,
  prefsStore,
  wsInstances,
  globalTaskSubscribers,
  globalTaskAskResolvedListeners,
  globalTaskStateRef,
  updateLiveActivitySpy,
  dismissResolvedAskSpy,
  closeDesktopAskNotificationSpy,
  dismissCtxRef,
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
  clearDeliveredAskNotificationsSpy: vi.fn(async () => 0),
  nativeState: {
    isNative: false,
    platform: 'web' as 'web' | 'ios' | 'android',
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
    requestSessionList: ReturnType<typeof vi.fn>;
    requestAskResolvedSnapshot: ReturnType<typeof vi.fn>;
    setPendingAskAnswerEventId: ReturnType<typeof vi.fn>;
    askAnswer: ReturnType<typeof vi.fn>;
    sendAskCancel: ReturnType<typeof vi.fn>;
    getExplicitAccountUserId: () => string | null | undefined;
    onMessage: ReturnType<typeof vi.fn>;
    emitMessage: (msg: Record<string, unknown>) => void;
  }>,
  globalTaskSubscribers: new Set<(state: unknown) => void>(),
  globalTaskAskResolvedListeners: new Set<(frame: Record<string, unknown>) => void>(),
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
  dismissResolvedAskSpy: vi.fn(async () => undefined),
  closeDesktopAskNotificationSpy: vi.fn(() => 0),
  dismissCtxRef: {
    current: null as {
      serverId?: string;
      closedQuestions: ReadonlyMap<string, string> | undefined;
      submittedAnswers?: ReadonlyMap<string, string>;
      authoritativeQuestions?: ReadonlySet<string>;
      resolvedRecords?: ReadonlyMap<string, unknown>;
      dismiss?: (sessionName: string, toolUseId: string, eventId: string) => void;
      dismissInline?: (sessionName: string, toolUseId: string, eventId: string) => void;
      resolveForServer?: (serverId: string | undefined, accountUserId?: string | null) => {
        serverId: string;
        closedQuestions: ReadonlyMap<string, string> | undefined;
        submittedAnswers?: ReadonlyMap<string, string>;
        authoritativeQuestions?: ReadonlySet<string>;
        dismiss: (sessionName: string, toolUseId: string, eventId: string) => void;
        dismissInline?: (sessionName: string, toolUseId: string, eventId: string) => void;
      } | null;
      reconcile?: (sessionName: string, snapshot: unknown) => void;
    } | null,
  },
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
  const actual = await import('../src/api/multi-account.js') as typeof import('../src/api/multi-account.js');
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
        dismissResolvedAsk: dismissResolvedAskSpy,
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
  clearDeliveredAskQuestionNotifications: (...args: unknown[]) => clearDeliveredAskNotificationsSpy(...(args as [])),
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
      subscribeNotifications: vi.fn(() => () => undefined),
      subscribeAskAnswerResolved: vi.fn((fn: (frame: Record<string, unknown>) => void) => {
        globalTaskAskResolvedListeners.add(fn);
        return () => { globalTaskAskResolvedListeners.delete(fn); };
      }),
    },
  };
});

vi.mock('../src/desktop-notifications.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/desktop-notifications.js')>();
  return {
    ...actual,
    closeDesktopAskNotification: (...args: unknown[]) => closeDesktopAskNotificationSpy(...args),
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
    requestAskResolvedSnapshot = vi.fn();
    setPendingAskAnswerEventId = vi.fn();
    setClaudeWeeklyQuotaOptIn = vi.fn();
    setAgyBankedResetsOptIn = vi.fn();
    getDaemonCapabilitySnapshot = vi.fn(() => ({ capabilities: [] }));
    onDaemonCapabilitySnapshot = vi.fn(() => () => {});
    isDaemonCapabilityStale = vi.fn(() => false);
    p2pListDiscussions = vi.fn();
    p2pStatus = vi.fn();
    discussionList = vi.fn();
    discussionStop = vi.fn();
    askAnswer = vi.fn(() => ({ ok: true, commandId: 'cmd-local-1' }));
    sendAskCancel = vi.fn(() => true);
    sendSessionMessage = vi.fn();
    repoDetect = vi.fn();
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
vi.mock('../src/components/ServerIconBar.js', () => ({ ServerIconBar: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div>{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => null }));
vi.mock('../src/components/SessionTabs.js', () => ({ SessionTabs: () => null }));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: (props: { onReconcilePendingQuestions?: (sessionName: string, snapshot: unknown) => void }) => {
    const ctx = useContext(AskQuestionDismissContext);
    dismissCtxRef.current = ctx
      ? {
          serverId: ctx.serverId,
          closedQuestions: ctx.closedQuestions,
          submittedAnswers: ctx.submittedAnswers,
          authoritativeQuestions: ctx.authoritativeQuestions,
          resolvedRecords: ctx.resolvedRecords,
          dismiss: ctx.dismiss,
          dismissInline: ctx.dismissInline,
          resolveForServer: ctx.resolveForServer,
          reconcile: props.onReconcilePendingQuestions,
        }
      : null;
    return <div data-testid="session-pane" />;
  },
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
vi.mock('../src/components/AskQuestionDialog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/AskQuestionDialog.js')>();
  return {
    ...actual,
    AskQuestionDialog: ({ pendingItems }: {
      pendingItems?: Array<{
        pending: { sessionName: string; toolUseId: string; eventId?: string };
        onSubmit: (a: string) => void;
        onDismiss?: () => void;
        onExpire?: () => void;
      }>;
    }) => (
      <div data-testid="ask-dialog-host">
        {(pendingItems ?? []).map(({ pending: p, onSubmit, onDismiss, onExpire }) => (
          <div
            key={`${p.sessionName}:${p.toolUseId}:${p.eventId ?? ''}`}
            data-testid={`ask-card-${p.toolUseId || p.eventId}`}
          >
            <button
              type="button"
              data-testid={`answer-btn-${p.toolUseId || p.eventId}`}
              onClick={() => onSubmit('Pick A')}
            >
              Answer
            </button>
            <button
              type="button"
              data-testid={`dismiss-btn-${p.toolUseId || p.eventId}`}
              onClick={() => onDismiss?.()}
            >
              Dismiss
            </button>
            <button
              type="button"
              data-testid={`expire-btn-${p.toolUseId || p.eventId}`}
              onClick={() => onExpire?.()}
            >
              Expire
            </button>
          </div>
        ))}
      </div>
    ),
  };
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

import { App } from '../src/app.js';

describe('AskQuestion cross-device sync (App, timeline helpers, WsClient)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    prefsStore.clear();
    wsInstances.length = 0;
    clearDeliveredAskNotificationsSpy.mockClear();
    dismissCtxRef.current = null;
    globalTaskSubscribers.clear();
    globalTaskStateRef.current = {
      connected: true,
      connecting: false,
      loading: false,
      error: null,
      snapshotSeq: 1,
      tasks: [],
      brains: [],
      servers: [{ id: 'srv-a', name: 'Alpha Box', online: true }],
      stats: null,
      mutedServerIds: [],
      mutedProjectKeys: [],
      pinnedBrains: [],
      recentBrains: [],
      latestBrainTexts: {},
      lastSyncedAt: Date.now(),
    };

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
        return { servers: [{ id: 'srv-a', name: 'Alpha Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 }] };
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
            {
              name: 'deck_b_brain',
              project_name: 'Beta Brain',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              state: 'running',
              project_dir: '/work/beta',
            },
          ],
        };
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

  it('closes pending dialog, records answered + answer text, and clears notifications on ASK_ANSWER_RESOLVED_MSG, snapshot, accepted command.ack, and non-standard native tool.result', async () => {
    render(<App />);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const wsA = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;

    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_a_brain',
            project: 'Alpha',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
          },
          {
            name: 'deck_b_brain',
            project: 'Beta',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
          },
        ],
      });
    });

    // 1. Cross-device ASK_ANSWER_RESOLVED_MSG (queued/REST answered on another endpoint)
    // Emit questions for background session deck_b_brain (while viewing deck_a_brain) so dialog deck mounts too.
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-q1',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_q1',
            questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-toolu_q1')).toBeTruthy());

    act(() => {
      wsA.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_b_brain',
        toolUseId: 'toolu_q1',
        eventId: 'evt-q1',
        answer: 'Yes',
        disposition: 'answered',
        resolvedAt: Date.now(),
      });
    });

    await waitFor(() => expect(screen.queryByTestId('ask-card-toolu_q1')).toBeNull());
    const q1Key = getPendingQuestionKey('deck_b_brain', 'toolu_q1', 'evt-q1');
    expect(dismissCtxRef.current?.closedQuestions?.get(q1Key)).toBe('answered');
    expect(dismissCtxRef.current?.submittedAnswers?.get(q1Key)).toBe('Yes');
    expect(clearDeliveredAskNotificationsSpy).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-a',
      session: 'deck_b_brain',
      toolUseId: 'toolu_q1',
    }));

    // 2. Snapshot received on reconnect/foreground closes empty-toolUseId card keyed by eventId
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-empty-tool-2',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: '',
            questions: [{ question: 'Empty tool ID?', options: [{ label: 'Proceed' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-evt-empty-tool-2')).toBeTruthy());

    act(() => {
      wsA.emitMessage({
        type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
        serverId: 'srv-a',
        items: [
          {
            sessionName: 'deck_b_brain',
            eventId: 'evt-empty-tool-2',
            answer: 'Proceed',
            disposition: 'answered',
            resolvedAt: Date.now(),
          },
        ],
      });
    });
    await waitFor(() => expect(screen.queryByTestId('ask-card-evt-empty-tool-2')).toBeNull());
    const q2Key = getPendingQuestionKey('deck_b_brain', '', 'evt-empty-tool-2');
    expect(dismissCtxRef.current?.closedQuestions?.get(q2Key)).toBe('answered');
    expect(dismissCtxRef.current?.submittedAnswers?.get(q2Key)).toBe('Proceed');

    // 3. Non-standard native tool.result closes card, whereas surfaced MCP stays open
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-nat-3',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_nat_3',
            nonBlocking: true,
            questions: [{ question: 'Native?', options: [{ label: 'OK' }] }],
          },
        },
      });
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-mcp-4',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_mcp_4',
            nonBlocking: true,
            mcpAskUser: true,
            questions: [{ question: 'MCP surfaced?', options: [{ label: 'OK' }] }],
          },
        },
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('ask-card-toolu_nat_3')).toBeTruthy();
      expect(screen.getByTestId('ask-card-toolu_mcp_4')).toBeTruthy();
    });

    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'tool.result',
          eventId: 'res-nat-3',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: { toolCallId: 'toolu_nat_3', completed: true },
        },
      });
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'tool.result',
          eventId: 'res-mcp-4',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: { toolCallId: 'toolu_mcp_4', output: JSON.stringify({ status: 'ok', surfaced: true }) },
        },
      });
    });

    await waitFor(() => expect(screen.queryByTestId('ask-card-toolu_nat_3')).toBeNull());
    expect(screen.getByTestId('ask-card-toolu_mcp_4')).toBeTruthy();

    // 4. Local submission + command.ack error still rolls back cleanly; accepted command.ack with askToolUseId clears card
    act(() => {
      fireEvent.click(screen.getByTestId('answer-btn-toolu_mcp_4'));
    });
    const mcpKey = getPendingQuestionKey('deck_b_brain', 'toolu_mcp_4', 'evt-mcp-4');
    expect(wsA.setPendingAskAnswerEventId).toHaveBeenCalledWith('evt-mcp-4');
    expect(wsA.askAnswer).toHaveBeenCalledWith('deck_b_brain', 'Pick A', { toolUseId: 'toolu_mcp_4' });
    expect(dismissCtxRef.current?.closedQuestions?.get(mcpKey)).toBe('answered');

    act(() => {
      wsA.emitMessage({
        type: 'command.ack',
        commandId: 'cmd-local-1',
        session: 'deck_b_brain',
        status: 'error',
        error: 'delivery_failed',
      });
    });
    await waitFor(() => expect(dismissCtxRef.current?.closedQuestions?.get(mcpKey)).toBeUndefined());

    // Simulate another device's accepted queued ack arriving for a card without user.message
    act(() => {
      wsA.emitMessage({
        type: 'command.ack',
        commandId: 'cmd-remote-9',
        session: 'deck_b_brain',
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.QUEUED,
        askToolUseId: 'toolu_mcp_4',
        askQuestionEventId: 'evt-mcp-4',
      });
    });
    await waitFor(() => expect(dismissCtxRef.current?.closedQuestions?.get(mcpKey)).toBe('answered'));

    // 5. Foreground visibilitychange requests both session list and resolved snapshot
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(wsA.requestAskResolvedSnapshot).toHaveBeenCalled());
  });

  it('prevents late local failure from revoking remote confirmation, refuses legacy empty-ID ack wipe, and ignores summary tool.result / blank user.message', async () => {
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
    const wsA = wsInstances[wsInstances.length - 1]!;

    act(() => {
      wsA.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha', role: 'brain', state: 'running', agentType: 'codex-sdk' },
          { name: 'deck_b_brain', project: 'Beta', role: 'brain', state: 'running', agentType: 'codex-sdk' },
        ],
      });
    });

    // 1. User A optimistically answers Q-race, Device B confirms 'Opt B' via ASK_ANSWER_RESOLVED_MSG,
    //    then User A's stale command fails (or times out) -> MUST keep 'answered' + 'Opt B'!
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-race-1',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_race_1',
            questions: [{ question: 'Race?', options: [{ label: 'Pick A' }, { label: 'Opt B' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-toolu_race_1')).toBeTruthy());

    act(() => {
      fireEvent.click(screen.getByTestId('answer-btn-toolu_race_1'));
    });
    const raceKey = getPendingQuestionKey('deck_b_brain', 'toolu_race_1', 'evt-race-1');
    expect(dismissCtxRef.current?.submittedAnswers?.get(raceKey)).toBe('Pick A');

    act(() => {
      wsA.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_b_brain',
        toolUseId: 'toolu_race_1',
        eventId: 'evt-race-1',
        answer: 'Opt B',
        disposition: 'answered',
        resolvedAt: Date.now(),
      });
    });
    await waitFor(() => expect(dismissCtxRef.current?.submittedAnswers?.get(raceKey)).toBe('Opt B'));

    // Stale command failure arrives AFTER remote confirmation -> must NOT clear submittedAnswers or closedQuestions!
    act(() => {
      wsA.emitMessage({
        type: 'command.ack',
        commandId: 'cmd-local-1',
        session: 'deck_b_brain',
        status: 'error',
        error: 'delivery_unconfirmed',
      });
    });
    expect(dismissCtxRef.current?.closedQuestions?.get(raceKey)).toBe('answered');
    expect(dismissCtxRef.current?.submittedAnswers?.get(raceKey)).toBe('Opt B');

    // 2. Empty-toolUseId legacy snapshot without IDs must NEVER close open or future empty-toolUseId questions;
    //    summary tool.result & blank user.message also must NOT close pending cards; eventId notification cleanup runs.
    act(() => {
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-empty-survive',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: '',
            questions: [{ question: 'Survive legacy?', options: [{ label: 'Yes' }] }],
          },
        },
      });
      wsA.emitMessage({
        type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
        serverId: 'srv-a',
        items: [{ sessionName: 'deck_b_brain', disposition: 'answered', resolvedAt: Date.now() }],
      });
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'tool.result',
          eventId: 'tr-sum-ignore',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          summary: true,
          payload: { toolCallId: '', status: 'tool.result', preview: { output: 'truncated' } },
        },
      });
      wsA.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'user.message',
          eventId: 'u-blank-ignore',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: { text: '   ', askQuestionEventId: 'evt-empty-survive' },
        },
      });
    });
    expect(screen.getByTestId('ask-card-evt-empty-survive')).toBeTruthy();

    clearDeliveredAskNotificationsSpy.mockClear();
    act(() => {
      wsA.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_b_brain',
        eventId: 'evt-empty-survive',
        answer: 'Yes',
        disposition: 'answered',
        resolvedAt: Date.now(),
      });
    });
    await waitFor(() => expect(screen.queryByTestId('ask-card-evt-empty-survive')).toBeNull());
    expect(clearDeliveredAskNotificationsSpy).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-a',
      session: 'deck_b_brain',
      eventId: 'evt-empty-survive',
    }));
  });

  it('rolls back B optimistic state on askAnswerInProgress (A contention -> A fails leaves B retryable; A wins syncs Opt A) and sends askQuestionEventId on event-only fallback resend', async () => {
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
    const wsB = wsInstances[wsInstances.length - 1]!;

    act(() => {
      wsB.emitMessage({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'Alpha', role: 'brain', state: 'running', agentType: 'codex-sdk' },
          { name: 'deck_b_brain', project: 'Beta', role: 'brain', state: 'running', agentType: 'codex-sdk' },
        ],
      });
    });

    // 1. Contention case: A holds in-flight claim -> B clicks -> receives ALREADY_ANSWERED + askAnswerInProgress: true -> B MUST roll back optimistic state!
    wsB.askAnswer.mockReturnValueOnce({ ok: true, commandId: 'cmd-b-contend-1' });
    act(() => {
      wsB.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-contend-1',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: '',
            nonBlocking: true,
            questions: [{ question: 'Contend?', options: [{ label: 'Opt A' }, { label: 'Opt B' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-evt-contend-1')).toBeTruthy());

    act(() => {
      fireEvent.click(screen.getByTestId('answer-btn-evt-contend-1'));
    });
    const contendKey = getPendingQuestionKey('deck_b_brain', '', 'evt-contend-1');
    expect(dismissCtxRef.current?.closedQuestions?.get(contendKey)).toBe('answered');

    wsB.requestAskResolvedSnapshot.mockClear();
    act(() => {
      wsB.emitMessage({
        type: 'command.ack',
        commandId: 'cmd-b-contend-1',
        session: 'deck_b_brain',
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
        [ASK_ANSWER_IN_PROGRESS_FIELD]: true,
      });
    });
    // Rolled back immediately on B (no permanent stale answered), AskAnswerFailedDialog offers Send as message, and snapshot was requested
    await waitFor(() => expect(dismissCtxRef.current?.closedQuestions?.get(contendKey)).toBeUndefined());
    expect(dismissCtxRef.current?.submittedAnswers?.get(contendKey)).toBeUndefined();
    expect(wsB.requestAskResolvedSnapshot).toHaveBeenCalled();
    expect(screen.getByTestId('ask-answer-failed')).toBeTruthy();

    // 2. Event-only "Send as message" on failure (e.g. A also failed): disconnected stays open; connected forwards { askQuestionEventId } and keeps sibling intact!
    act(() => {
      wsB.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-contend-sibling',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: '',
            nonBlocking: true,
            questions: [{ question: 'Sibling stays open?', options: [{ label: 'Stay' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-evt-contend-sibling')).toBeTruthy());

    wsB.sendSessionMessage.mockReturnValueOnce(false);
    act(() => {
      fireEvent.click(screen.getByText('askQuestion.answerFailed.sendAsMessage'));
    });
    expect(wsB.sendSessionMessage).toHaveBeenCalledWith('deck_b_brain', 'Pick A', { askQuestionEventId: 'evt-contend-1' });
    expect(screen.getByTestId('ask-answer-failed')).toBeTruthy();
    expect(dismissCtxRef.current?.closedQuestions?.get(contendKey)).toBeUndefined();

    wsB.sendSessionMessage.mockReturnValueOnce(true);
    act(() => {
      fireEvent.click(screen.getByText('askQuestion.answerFailed.sendAsMessage'));
    });
    await waitFor(() => expect(screen.queryByTestId('ask-answer-failed')).toBeNull());
    expect(dismissCtxRef.current?.closedQuestions?.get(contendKey)).toBe('answered');
    expect(dismissCtxRef.current?.submittedAnswers?.get(contendKey)).toBe('Pick A');
    expect(screen.getByTestId('ask-card-evt-contend-sibling')).toBeTruthy();

    // 3. When A wins after B contended -> ASK_ANSWER_RESOLVED_MSG auto-closes B's in_progress dialog and writes A's answer 'Opt A'
    wsB.askAnswer.mockReturnValueOnce({ ok: true, commandId: 'cmd-b-contend-2' });
    act(() => {
      wsB.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-contend-win',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_win_2',
            nonBlocking: true,
            questions: [{ question: 'A wins?', options: [{ label: 'Opt A' }, { label: 'Opt B' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-toolu_win_2')).toBeTruthy());
    act(() => {
      fireEvent.click(screen.getByTestId('answer-btn-toolu_win_2'));
      wsB.emitMessage({
        type: 'command.ack',
        commandId: 'cmd-b-contend-2',
        session: 'deck_b_brain',
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
        [ASK_ANSWER_IN_PROGRESS_FIELD]: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-answer-failed')).toBeTruthy());

    act(() => {
      wsB.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_b_brain',
        toolUseId: 'toolu_win_2',
        eventId: 'evt-contend-win',
        answer: 'Opt A',
        disposition: 'answered',
        resolvedAt: Date.now(),
      });
    });
    const winKey = getPendingQuestionKey('deck_b_brain', 'toolu_win_2', 'evt-contend-win');
    await waitFor(() => {
      expect(screen.queryByTestId('ask-answer-failed')).toBeNull();
      expect(dismissCtxRef.current?.closedQuestions?.get(winKey)).toBe('answered');
      expect(dismissCtxRef.current?.submittedAnswers?.get(winKey)).toBe('Opt A');
    });
  });
  it('App sends sendAskCancel on both AskQuestionDialog Close and inline cancel (never on onExpire), and closes inline cards on remote dismissed', async () => {
    render(<App />);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-a')).toBe(true), { timeout: 5000 });
    const ws = wsInstances.filter((w) => w.serverId === 'srv-a').at(-1)!;

    act(() => {
      ws.emitMessage({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_a_brain',
            project: 'Alpha',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
          },
          {
            name: 'deck_b_brain',
            project: 'Beta',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
          },
        ],
      });
      ws.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-dlg-1',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'tu-dlg-1',
            questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByTestId('dismiss-btn-tu-dlg-1')).toBeTruthy());

    // 1. Clicking floating AskQuestionDialog Close sends ask.cancel and closes inline card ('inline_dismissed').
    fireEvent.click(screen.getByTestId('dismiss-btn-tu-dlg-1'));
    expect(ws.sendAskCancel).toHaveBeenCalledTimes(1);
    expect(ws.sendAskCancel).toHaveBeenLastCalledWith('deck_b_brain', {
      toolUseId: 'tu-dlg-1',
      eventId: 'evt-dlg-1',
    });
    expect(dismissCtxRef.current?.closedQuestions?.get(getPendingQuestionKey('deck_b_brain', 'tu-dlg-1', 'evt-dlg-1'))).toBe('inline_dismissed');

    // 2. Countdown auto-expiry (onExpire) hides popup locally ('dismissed') and NEVER sends ask.cancel.
    act(() => {
      ws.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-exp-1',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'tu-exp-1',
            questions: [{ question: 'Expires?', options: [{ label: 'B' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('expire-btn-tu-exp-1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('expire-btn-tu-exp-1'));
    expect(ws.sendAskCancel).toHaveBeenCalledTimes(1);
    expect(dismissCtxRef.current?.closedQuestions?.get(getPendingQuestionKey('deck_b_brain', 'tu-exp-1', 'evt-exp-1'))).toBe('dismissed');

    // 3. Explicit inline cancel (dismissInline) calls sendAskCancel with exact identity and marks 'inline_dismissed'.
    expect(typeof dismissCtxRef.current?.dismissInline).toBe('function');
    act(() => {
      dismissCtxRef.current!.dismissInline!('deck_main_brain', 'tu-inl-1', 'evt-inl-1');
    });
    expect(ws.sendAskCancel).toHaveBeenCalledTimes(2);
    expect(ws.sendAskCancel).toHaveBeenLastCalledWith('deck_main_brain', {
      toolUseId: 'tu-inl-1',
      eventId: 'evt-inl-1',
    });
    expect(dismissCtxRef.current?.closedQuestions?.get(getPendingQuestionKey('deck_main_brain', 'tu-inl-1', 'evt-inl-1'))).toBe('inline_dismissed');

    // 4. Remote ASK_ANSWER_RESOLVED_MSG with disposition='dismissed' closes BOTH dialog and inline card ('inline_dismissed').
    act(() => {
      ws.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt-rem-1',
          sessionId: 'deck_b_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'tu-rem-1',
            questions: [{ question: 'Remote cancel?', options: [{ label: 'C' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-tu-rem-1')).toBeTruthy());
    act(() => {
      ws.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_b_brain',
        toolUseId: 'tu-rem-1',
        eventId: 'evt-rem-1',
        disposition: 'dismissed',
        resolvedAt: Date.now(),
      });
    });
    await waitFor(() => expect(screen.queryByTestId('ask-card-tu-rem-1')).toBeNull());
    expect(dismissCtxRef.current?.closedQuestions?.get(getPendingQuestionKey('deck_b_brain', 'tu-rem-1', 'evt-rem-1'))).toBe('inline_dismissed');
  });

  it('preserves full answers when cross-pod PG NOTIFY omits answer in both arrival orders', async () => {
    nativeState.isNative = false;
    nativeState.platform = 'web';
    globalTaskAskResolvedListeners.clear();

    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));
    const activeWs = wsInstances[wsInstances.length - 1]!;
    const fullAnswer = '答'.repeat(4000); // > 12KB UTF-8, exceeds PG NOTIFY budget

    // Order 1: Same-server full answer arrives first, then cross-pod omitted-answer PG frame arrives.
    const cardKey1 = getPendingQuestionKey('deck_a_brain', 'toolu_order_1', 'evt_order_1');
    act(() => {
      activeWs.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_a_brain',
        toolUseId: 'toolu_order_1',
        eventId: 'evt_order_1',
        answer: fullAnswer,
        disposition: 'answered',
        resolvedAt: 1001,
      });
    });
    await waitFor(() => expect(dismissCtxRef.current?.submittedAnswers?.get(cardKey1)).toBe(fullAnswer));

    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_a_brain',
          toolUseId: 'toolu_order_1',
          eventId: 'evt_order_1',
          disposition: 'answered',
          resolvedAt: 1002,
        });
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(dismissCtxRef.current?.submittedAnswers?.get(cardKey1)).toBe(fullAnswer);
    expect(dismissCtxRef.current?.closedQuestions?.get(cardKey1)).toBe('answered');

    // Order 2: Cross-pod omitted-answer PG frame arrives first, then same-server full answer arrives.
    const cardKey2 = getPendingQuestionKey('deck_a_brain', 'toolu_order_2', 'evt_order_2');
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_a_brain',
          toolUseId: 'toolu_order_2',
          eventId: 'evt_order_2',
          disposition: 'answered',
          resolvedAt: 2001,
        });
      }
    });
    await waitFor(() => expect(dismissCtxRef.current?.closedQuestions?.get(cardKey2)).toBe('answered'));

    act(() => {
      activeWs.emitMessage({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_a_brain',
        toolUseId: 'toolu_order_2',
        eventId: 'evt_order_2',
        answer: fullAnswer,
        disposition: 'answered',
        resolvedAt: 2002,
      });
    });
    await waitFor(() => expect(dismissCtxRef.current?.submittedAnswers?.get(cardKey2)).toBe(fullAnswer));
  });

  it('persists primary-account cross-server ask.answer.resolved under the primary account scope while viewing a companion account server', async () => {
    nativeState.isNative = false;
    nativeState.platform = 'web';
    globalTaskAskResolvedListeners.clear();
    history.replaceState(null, '', '/#/srv-shared-id');
    localStorage.setItem('rcc_server', 'srv-shared-id');

    fetchAuthAccountsMock.mockResolvedValue({
      accounts: [
        { userId: 'user-a', username: 'alice', displayName: 'Alice' },
        { userId: 'user-b', username: 'bob', displayName: 'Bob' },
      ],
      companionAccounts: [
        { userId: 'user-b', username: 'bob', displayName: 'Bob' },
      ],
      maxAccounts: 5,
    });

    apiFetchMock.mockImplementation(async (path: string, opts?: { accountUserId?: string }) => {
      if (path === '/api/auth/user/me') {
        return { id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === '/api/server' && opts?.accountUserId === 'user-b') {
        return { servers: [{ id: 'srv-shared-id', name: 'Bob Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 }] };
      }
      if (path === '/api/server') {
        return { servers: [{ id: 'srv-a', name: 'Alice Box', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 }] };
      }
      if (path === '/api/server/srv-shared-id/sessions') {
        return {
          sessions: [{
            name: 'deck_comp_brain',
            project_name: 'Companion Brain',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'running',
            project_dir: '/work/bob',
          }],
        };
      }
      return {};
    });

    render(<App />);
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-shared-id' && w.accountUserId === 'user-b')).toBe(true);
    });
    await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));

    const companionWs = wsInstances.find((w) => w.serverId === 'srv-shared-id' && w.accountUserId === 'user-b')!;
    const cardKey = getPendingQuestionKey('deck_comp_brain', 'toolu_same_id', 'evt_same_id');
    act(() => {
      companionWs.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt_same_id',
          sessionId: 'deck_comp_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_same_id',
            questions: [{ question: 'Companion question?', options: [{ label: 'Yes' }] }],
          },
        },
      });
    });

    // Primary account A receives ask.answer.resolved for srv-shared-id while user is viewing companion account B.
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-shared-id',
          sessionName: 'deck_comp_brain',
          toolUseId: 'toolu_same_id',
          eventId: 'evt_same_id',
          answer: 'Alice answered',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
      }
    });

    const scopeA = buildAskQuestionDismissScope('user-a', 'srv-shared-id');
    const scopeB = buildAskQuestionDismissScope('user-b', 'srv-shared-id');
    const identityKey = getPendingQuestionIdentityKey('deck_comp_brain', 'toolu_same_id', 'evt_same_id');
    await waitFor(() => {
      expect(loadPersistedAskDismissals(scopeA).get(identityKey)).toBe('answered');
    });
    expect(loadPersistedAskDismissals(scopeA).has(cardKey)).toBe(false);
    expect(loadPersistedAskDismissals(scopeB).has(identityKey)).toBe(false);
    expect(loadPersistedAskDismissals(scopeB).has(cardKey)).toBe(false);
    expect(dismissCtxRef.current?.closedQuestions?.has(cardKey)).not.toBe(true);
    expect(dismissCtxRef.current?.submittedAnswers?.has(cardKey)).not.toBe(true);
  });

  it('dismisses native banner, persists eventHash closure across history replay, and leaves sibling 5KB questions answerable', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    clearDeliveredAskNotificationsSpy.mockClear();
    dismissResolvedAskSpy.mockClear();
    closeDesktopAskNotificationSpy.mockClear();
    globalTaskAskResolvedListeners.clear();
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          updateLiveActivity: updateLiveActivitySpy,
          dismissResolvedAsk: dismissResolvedAskSpy,
        },
      },
    };
    try {
      const answered5kEventId = '超'.repeat(1700); // 5100 UTF-8 bytes
      const sibling5kEventId = '留'.repeat(1700); // 5100 UTF-8 bytes (different digest)
      const expectedHash = `qevt_${createHash('sha256').update(answered5kEventId, 'utf8').digest('hex').slice(0, 32)}`;
      // Verify shared pure-TS SHA-256 matches node:crypto across CJK, emoji, and ASCII lengths.
      expect(hashAskQuestionEventIdSync(answered5kEventId)).toBe(expectedHash);
      expect(hashAskQuestionEventIdSync('🚀'.repeat(200))).toBe(
        `qevt_${createHash('sha256').update('🚀'.repeat(200), 'utf8').digest('hex').slice(0, 32)}`,
      );
      expect(hashAskQuestionEventIdSync('abc')).toBe(
        `qevt_${createHash('sha256').update('abc', 'utf8').digest('hex').slice(0, 32)}`,
      );

      render(<App />);
      await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
      await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));

      const activeWs = wsInstances[wsInstances.length - 1]!;
      // Open both the target 5KB question and a sibling 5KB question on background session deck_b_brain
      // as non-blocking prompts so both cards render simultaneously in the dialog deck.
      act(() => {
        activeWs.emitMessage({
          type: 'timeline.event',
          event: {
            type: 'ask.question',
            eventId: answered5kEventId,
            sessionId: 'deck_b_brain',
            ts: Date.now(),
            payload: { nonBlocking: true, questions: [{ question: 'Answered 5KB?', options: [{ label: 'Yes' }] }] },
          },
        });
        activeWs.emitMessage({
          type: 'timeline.event',
          event: {
            type: 'ask.question',
            eventId: sibling5kEventId,
            sessionId: 'deck_b_brain',
            ts: Date.now() + 1,
            payload: { nonBlocking: true, questions: [{ question: 'Sibling 5KB?', options: [{ label: 'No' }] }] },
          },
        });
      });
      await waitFor(() => {
        expect(screen.queryByTestId(`ask-card-${answered5kEventId}`)).not.toBeNull();
        expect(screen.queryByTestId(`ask-card-${sibling5kEventId}`)).not.toBeNull();
      });

      // Hash-only cross-pod ask.answer.resolved arrives (no toolUseId, no inline eventId).
      act(() => {
        for (const listener of [...globalTaskAskResolvedListeners]) {
          listener({
            type: ASK_ANSWER_RESOLVED_MSG,
            serverId: 'srv-a',
            sessionName: 'deck_b_brain',
            questionEventIdHash: expectedHash,
            disposition: 'answered',
            resolvedAt: 77777,
          });
        }
      });

      await waitFor(() => {
        expect(clearDeliveredAskNotificationsSpy).toHaveBeenCalledWith({
          serverId: 'srv-a',
          session: 'deck_b_brain',
          questionEventIdHash: expectedHash,
        });
      });
      expect(closeDesktopAskNotificationSpy).toHaveBeenCalledWith({
        serverId: 'srv-a',
        session: 'deck_b_brain',
        questionEventIdHash: expectedHash,
      });
      expect(dismissResolvedAskSpy).toHaveBeenCalledWith({
        serverId: 'srv-a',
        sessionName: 'deck_b_brain',
        questionEventIdHash: expectedHash,
        resolvedAt: 77777,
      });

      // Persisted under `eventHash:<digest>` (never `no-id`) in account+server scope.
      const scopeA = buildAskQuestionDismissScope('user-a', 'srv-a');
      const persisted = loadPersistedAskDismissals(scopeA);
      expect(persisted.get(getPendingQuestionEventHashKey('deck_b_brain', expectedHash))).toBe('answered');
      expect(persisted.has(getPendingQuestionKey('deck_b_brain', '', undefined))).toBe(false);

      // Replaying target 5KB question from history stays closed; sibling 5KB question stays answerable.
      expect(getPendingQuestionClosureDisposition(dismissCtxRef.current?.closedQuestions, 'deck_b_brain', '', answered5kEventId)).toBe('answered');
      expect(getPendingQuestionClosureDisposition(dismissCtxRef.current?.closedQuestions, 'deck_b_brain', '', sibling5kEventId)).toBeUndefined();
      // Authoritative state is also recorded via eventHash:<digest> so late local failures cannot roll it back.
      expect(isPendingQuestionInSet(dismissCtxRef.current?.authoritativeQuestions, 'deck_b_brain', '', answered5kEventId)).toBe(true);
      expect(isPendingQuestionInSet(dismissCtxRef.current?.authoritativeQuestions, 'deck_b_brain', '', sibling5kEventId)).toBe(false);
      // Sibling question card remains visible/open in UI; answered card is gone.
      await waitFor(() => expect(screen.queryByTestId(`ask-card-${answered5kEventId}`)).toBeNull());
      expect(screen.queryByTestId(`ask-card-${sibling5kEventId}`)).not.toBeNull();

      // Actually trigger history rebuild for deck_b_brain containing BOTH oversized eventId-only questions:
      // answered5kEventId MUST NOT be re-added, while sibling5kEventId remains open and answerable.
      act(() => {
        dismissCtxRef.current?.reconcile?.('deck_b_brain', {
          trailing: null,
          asyncQuestions: [
            {
              toolUseId: '',
              eventId: answered5kEventId,
              nonBlocking: true,
              questions: [{ question: 'Answered 5KB?', options: [{ label: 'Yes' }] }],
            },
            {
              toolUseId: '',
              eventId: sibling5kEventId,
              nonBlocking: true,
              questions: [{ question: 'Sibling 5KB?', options: [{ label: 'No' }] }],
            },
          ],
          seenIdentities: new Set<string>([`event:${answered5kEventId}`, `event:${sibling5kEventId}`]),
        });
      });
      await waitFor(() => expect(screen.queryByTestId(`ask-card-${sibling5kEventId}`)).not.toBeNull());
      expect(screen.queryByTestId(`ask-card-${answered5kEventId}`)).toBeNull();

      // Hash-only resolution cancels pending local ACK timeout for the matching 5KB question
      // while leaving a sibling 5KB question's pending ACK tracked.
      const tracker = new AskAnswerTracker(60_000, () => {});
      try {
        tracker.track({
          commandId: 'cmd-5k-answered',
          serverId: 'srv-a',
          sessionName: 'deck_b_brain',
          toolUseId: '',
          eventId: answered5kEventId,
          answer: 'Yes',
        });
        tracker.track({
          commandId: 'cmd-5k-sibling',
          serverId: 'srv-a',
          sessionName: 'deck_b_brain',
          toolUseId: '',
          eventId: sibling5kEventId,
          answer: 'No',
        });
        expect(tracker.cancelMatchingQuestion({
          serverId: 'srv-a',
          sessionName: 'deck_b_brain',
          questionEventIdHash: expectedHash,
        })).toBe(1);
        expect(tracker.cancelMatchingQuestion({
          serverId: 'srv-a',
          sessionName: 'deck_b_brain',
          questionEventIdHash: hashAskQuestionEventIdSync(sibling5kEventId),
        })).toBe(1);
      } finally {
        tracker.dispose();
      }
    } finally {
      (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
    }
  });
});

describe('AskQuestion cross-server & secondary-pane sync', () => {
  it('handles cross-server ask.answer.resolved from globalTaskModeStore without clearing the active server same-session question', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    clearDeliveredAskNotificationsSpy.mockClear();
    dismissResolvedAskSpy.mockClear();
    closeDesktopAskNotificationSpy.mockClear();
    globalTaskAskResolvedListeners.clear();
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          updateLiveActivity: updateLiveActivitySpy,
          dismissResolvedAsk: dismissResolvedAskSpy,
        },
      },
    };
    try {

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));

    // Active server srv-1 has an open ask.question on deck_main_brain with toolUseId toolu_shared.
    const activeWs = wsInstances[wsInstances.length - 1]!;
    const activeServerId = activeWs.serverId || 'srv-1';
    act(() => {
      activeWs.emitMessage({
        type: 'timeline.event',
        event: {
          type: 'ask.question',
          eventId: 'evt_srv1_q',
          sessionId: 'deck_main_brain',
          ts: Date.now(),
          payload: {
            toolUseId: 'toolu_shared',
            questions: [{ question: 'Srv1 question?', options: [{ label: 'Yes' }] }],
          },
        },
      });
    });

    // Cross-server ask.answer.resolved arrives for srv-other with the SAME sessionName & toolUseId.
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-other',
          sessionName: 'deck_main_brain',
          toolUseId: 'toolu_shared',
          eventId: 'evt_other_q',
          answer: 'Approved on Mac',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
      }
    });

    await waitFor(() => {
      expect(clearDeliveredAskNotificationsSpy).toHaveBeenCalledWith({
        serverId: 'srv-other',
        session: 'deck_main_brain',
        toolUseId: 'toolu_shared',
        eventId: 'evt_other_q',
      });
    });
    expect(dismissResolvedAskSpy).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-other',
      sessionName: 'deck_main_brain',
      toolUseId: 'toolu_shared',
      eventId: 'evt_other_q',
    }));
    expect(closeDesktopAskNotificationSpy).toHaveBeenCalledWith({
      serverId: 'srv-other',
      session: 'deck_main_brain',
      toolUseId: 'toolu_shared',
      eventId: 'evt_other_q',
    });

    // Active server's card (same sessionName & toolUseId) MUST NOT be dismissed.
    const activeCardKey = getPendingQuestionKey('deck_main_brain', 'toolu_shared', 'evt_srv1_q');
    expect(dismissCtxRef.current?.closedQuestions?.has(activeCardKey)).not.toBe(true);
    expect(clearDeliveredAskNotificationsSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ serverId: activeServerId }),
    );
    } finally {
      (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
    }
  });

  it('refreshes secondary server resolveForServer cache immediately without switching servers, persists hash-only answer text, and isolates different accounts on the same serverId', async () => {
    globalTaskAskResolvedListeners.clear();
    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));
    await waitFor(() => expect(dismissCtxRef.current?.resolveForServer).toBeTypeOf('function'));

    // Prime secondary server srv-b cache while empty (user stays on srv-a).
    const initialCtx = dismissCtxRef.current!;
    expect(initialCtx.serverId).toBe('srv-a');
    const initialB = initialCtx.resolveForServer!('srv-b', 'user-a');
    const keyB = getPendingQuestionKey('deck_b_brain', 'tu-b-live', 'evt-b-live');
    expect(initialB?.closedQuestions?.has(keyB)).toBe(false);
    expect(initialB?.submittedAnswers?.get(keyB)).toBeUndefined();

    // Secondary server srv-b receives a live resolution AND a hash-only resolution carrying answer text.
    const hugeEventId = `evt_${'h'.repeat(600)}`;
    const hash = hashAskQuestionEventIdSync(hugeEventId);
    const hashKey = getPendingQuestionEventHashKey('deck_b_brain', hash);
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-b',
          sessionName: 'deck_b_brain',
          toolUseId: 'tu-b-live',
          eventId: 'evt-b-live',
          answer: 'Deploy Blue',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-b',
          sessionName: 'deck_b_brain',
          questionEventIdHash: hash,
          answer: 'Oversized Choice',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
      }
    });

    // Without switching away from srv-a, srv-b's resolved context MUST invalidate and show both answers.
    await waitFor(() => {
      const updatedB = dismissCtxRef.current?.resolveForServer?.('srv-b', 'user-a');
      expect(updatedB?.closedQuestions?.get(keyB)).toBe('answered');
      expect(updatedB?.submittedAnswers?.get(keyB)).toBe('Deploy Blue');
      expect(updatedB?.closedQuestions?.get(hashKey)).toBe('answered');
      expect(updatedB?.submittedAnswers?.get(hashKey)).toBe('Oversized Choice');
      expect(updatedB?.authoritativeQuestions?.has(hashKey)).toBe(true);
    });
    expect(dismissCtxRef.current?.serverId).toBe('srv-a');

    // Same serverId (srv-b) under a DIFFERENT accountUserId MUST remain isolated.
    const otherAccountB = dismissCtxRef.current?.resolveForServer?.('srv-b', 'user-other');
    expect(otherAccountB?.closedQuestions?.has(keyB)).toBe(false);
    expect(otherAccountB?.submittedAnswers?.get(keyB)).toBeUndefined();
    expect(otherAccountB?.submittedAnswers?.get(hashKey)).toBeUndefined();
  });

  it('persists only canonical event-aware keys for primary and secondary dual-ID settlements so reloading never closes same-toolUseId siblings, handles hash-only & tool+hash dual-ID cards, and rolls back rejected submissions completely', async () => {
    globalTaskAskResolvedListeners.clear();
    const { ASK_QUESTION_DISMISS_STORAGE_KEY, buildResolvedRecordsFromPersistedClosures, loadPersistedAskDismissals, buildAskQuestionDismissScope, getPendingQuestionIdentityKey } = await import('../src/ask-question-dismiss.js');
    localStorage.removeItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));
    await waitFor(() => expect(dismissCtxRef.current?.resolveForServer).toBeTypeOf('function'));

    // Primary server settles (tu-dup, evt-1) AND secondary server settles (tu-sec-dup, evt-s1).
    const hugeDualEventId = `evt_${'d'.repeat(600)}`;
    const hugeDualHash = hashAskQuestionEventIdSync(hugeDualEventId);
    const hugeToolOnlyEventId = `evt_${'o'.repeat(600)}`;
    const hugeToolOnlyHash = hashAskQuestionEventIdSync(hugeToolOnlyEventId);
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_main_brain',
          toolUseId: 'tu-dup',
          eventId: 'evt-1',
          answer: 'One',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-b',
          sessionName: 'deck_b_brain',
          toolUseId: 'tu-sec-dup',
          eventId: 'evt-s1',
          answer: 'SecOne',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
        // tool+hash dual-ID resolution (oversized eventId omitted on wire)
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_main_brain',
          toolUseId: 'tu-dual-hash',
          questionEventIdHash: hugeDualHash,
          answer: 'DualHashAns',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
        // hash-only resolution matching a dual-ID oversized card
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_main_brain',
          questionEventIdHash: hugeToolOnlyHash,
          answer: 'HashOnlyAns',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
      }
    });

    const scopeA = buildAskQuestionDismissScope('user-a', 'srv-a')!;
    const scopeB = buildAskQuestionDismissScope('user-a', 'srv-b')!;
    await waitFor(() => {
      const reloadedA = buildResolvedRecordsFromPersistedClosures(loadPersistedAskDismissals(scopeA));
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_main_brain', 'tu-dup', 'evt-1', reloadedA)).toBe('answered');
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_main_brain', 'tu-dup', 'evt-2', reloadedA)).toBeUndefined();
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_main_brain', 'tu-dual-hash', hugeDualEventId, reloadedA)).toBe('answered');
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_main_brain', 'tu-dual-hash', `evt_${'z'.repeat(600)}`, reloadedA)).toBeUndefined();
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_main_brain', 'tu-any-dual', hugeToolOnlyEventId, reloadedA)).toBe('answered');

      const reloadedB = buildResolvedRecordsFromPersistedClosures(loadPersistedAskDismissals(scopeB));
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-sec-dup', 'evt-s1', reloadedB)).toBe('answered');
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-sec-dup', 'evt-s2', reloadedB)).toBeUndefined();
    });

    // Verify localStorage has ZERO bare legacy `tool:` entries for dual-ID questions.
    const rawPersisted = localStorage.getItem(ASK_QUESTION_DISMISS_STORAGE_KEY) ?? '';
    expect(rawPersisted).not.toContain('deck_main_brain\\u0000tool:tu-dup');
    expect(rawPersisted).not.toContain('deck_b_brain\\u0000tool:tu-sec-dup');
    expect(rawPersisted).not.toContain('deck_main_brain\\u0000tool:tu-dual-hash');

    // Dialog hash-only dismissal: open oversized dual-ID card on non-active session deck_b_brain, resolve via hash-only notice -> card closes.
    const ws = wsInstances[wsInstances.length - 1]!;
    const hugeDialogId = `evt_${'m'.repeat(600)}`;
    const hugeDialogHash = hashAskQuestionEventIdSync(hugeDialogId);
    act(() => {
      ws.emitMessage({
        type: 'timeline.event',
        event: {
          eventId: hugeDialogId,
          sessionId: 'deck_b_brain',
          type: 'ask.question',
          ts: Date.now(),
          payload: {
            toolUseId: 'tu-huge-dialog',
            questions: [{ question: 'Huge dialog question?', options: [{ label: 'Approve' }, { label: 'Deny' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-tu-huge-dialog')).toBeTruthy());
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_b_brain',
          questionEventIdHash: hugeDialogHash,
          disposition: 'dismissed',
          resolvedAt: Date.now(),
        });
      }
    });
    await waitFor(() => expect(screen.queryByTestId('ask-card-tu-huge-dialog')).toBeNull());

    // Optimistic dialog answer carrying BOTH toolUseId and eventId -> rejected ack rolls back ALL keys (including localStorage)
    // without touching the authoritative sibling (tu-rb, evt-rb-auth).
    act(() => {
      for (const listener of [...globalTaskAskResolvedListeners]) {
        listener({
          type: ASK_ANSWER_RESOLVED_MSG,
          serverId: 'srv-a',
          sessionName: 'deck_b_brain',
          toolUseId: 'tu-rb',
          eventId: 'evt-rb-auth',
          answer: 'KeepAuth',
          disposition: 'answered',
          resolvedAt: Date.now(),
        });
      }
      ws.emitMessage({
        type: 'timeline.event',
        event: {
          eventId: 'evt-rb-fail',
          sessionId: 'deck_b_brain',
          type: 'ask.question',
          ts: Date.now(),
          payload: {
            toolUseId: 'tu-rb',
            questions: [{ question: 'Rollback sibling?', options: [{ label: 'TryFail' }, { label: 'Other' }] }],
          },
        },
      });
    });
    await waitFor(() => expect(screen.getByTestId('ask-card-tu-rb')).toBeTruthy());
    ws.setPendingAskAnswerEventId.mockClear();
    ws.askAnswer.mockClear();
    ws.askAnswer.mockReturnValueOnce({ ok: true, commandId: 'cmd-rb-1' });
    act(() => {
      fireEvent.click(screen.getByTestId('answer-btn-tu-rb'));
    });

    expect(ws.setPendingAskAnswerEventId).toHaveBeenCalledWith('evt-rb-fail');
    expect(ws.askAnswer).toHaveBeenCalledWith('deck_b_brain', 'Pick A', { toolUseId: 'tu-rb' });

    // Confirm optimistic closure wrote canonical pair key (and NOT bare tool:tu-rb).
    const failIdKey = getPendingQuestionIdentityKey('deck_b_brain', 'tu-rb', 'evt-rb-fail');
    const authIdKey = getPendingQuestionIdentityKey('deck_b_brain', 'tu-rb', 'evt-rb-auth');
    await waitFor(() => {
      const persisted = loadPersistedAskDismissals(scopeA);
      expect([persisted.get(failIdKey), persisted.get(authIdKey), persisted.has('deck_b_brain\0tool:tu-rb')]).toEqual(['answered', 'answered', false]);
    });
    // Reject ack arrives -> rollback removes evt-rb-fail from memory + localStorage, keeping evt-rb-auth answered!
    act(() => { ws.emitMessage({ type: 'command.ack', commandId: 'cmd-rb-1', session: 'deck_b_brain', status: 'error', error: 'ask_answer_question_mismatch' }); });
    await waitFor(() => {
      const reloadedAfterRollback = buildResolvedRecordsFromPersistedClosures(loadPersistedAskDismissals(scopeA));
      expect([getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-rb', 'evt-rb-fail', reloadedAfterRollback), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-rb', 'evt-rb-auth', reloadedAfterRollback), dismissCtxRef.current?.resolvedRecords?.has(failIdKey), dismissCtxRef.current?.resolvedRecords?.has(authIdKey)]).toEqual([undefined, 'answered', false, true]);
    });
  });
  it('R4: keeps live tool.result & history answeredIdentities canonical, matches immediate local cancel for pipe/201B, and forwards both IDs on send-as-message', async () => {
    const { ASK_QUESTION_DISMISS_STORAGE_KEY, buildResolvedRecordsFromPersistedClosures, buildAskQuestionDismissScope, getPendingQuestionIdentityKey, loadPersistedAskDismissals, persistAskQuestionDismissal } = await import('../src/ask-question-dismiss.js');
    cleanup(); wsInstances.length = 0; globalTaskAskResolvedListeners.clear(); dismissCtxRef.current = null;
    localStorage.removeItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    await waitFor(() => expect(dismissCtxRef.current?.resolveForServer).toBeTypeOf('function'));
    await waitFor(() => expect(globalTaskAskResolvedListeners.size).toBeGreaterThan(0));
    const ws = wsInstances[wsInstances.length - 1]!;
    const scopeA = buildAskQuestionDismissScope('user-a', 'srv-a')!;
    const scopeB = buildAskQuestionDismissScope('user-a', 'srv-b')!;
    // 1. Live tool.result on (tu-live-tr, evt-live-1) persists canonical pair only (no bare tool: key).
    act(() => {
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'evt-live-1', sessionId: 'deck_b_brain', type: 'ask.question', ts: Date.now(), payload: { toolUseId: 'tu-live-tr', nonBlocking: true, questions: [{ question: 'Live TR?', options: [{ label: 'Yes' }] }] } } });
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'tr-live-1', sessionId: 'deck_b_brain', type: 'tool.result', ts: Date.now() + 1, payload: { toolCallId: 'tu-live-tr', output: 'User has answered your questions: "Live TR?"="Yes"' } } });
    });
    await waitFor(() => { const p = loadPersistedAskDismissals(scopeA); expect([p.get(getPendingQuestionIdentityKey('deck_b_brain', 'tu-live-tr', 'evt-live-1')), p.has('deck_b_brain\0tool:tu-live-tr')]).toEqual(['answered', false]); });
    // 2. reconcilePendingQuestionsFromHistory persists answeredIdentities only, leaving sibling evt-h2 pending after reload.
    act(() => { dismissCtxRef.current?.reconcile?.('deck_b_brain', { trailing: null, asyncQuestions: [], seenIdentities: new Set(), answeredToolIds: new Set(['tu-hist-r4']), answeredIdentities: [{ toolUseId: 'tu-hist-r4', eventId: 'evt-h1' }], completedToolIds: new Set(), latestHumanTerminalTs: null, latestAssistantTerminalTs: null }); });
    await waitFor(() => { const p = loadPersistedAskDismissals(scopeA); expect([p.get(getPendingQuestionIdentityKey('deck_b_brain', 'tu-hist-r4', 'evt-h1')), p.has('deck_b_brain\0tool:tu-hist-r4'), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-hist-r4', 'evt-h2', buildResolvedRecordsFromPersistedClosures(p))]).toEqual(['answered', false, undefined]); });
    // 3. Immediate local cancel (before reload) for pipe & 201B on primary and secondary servers.
    const long201 = 'e'.repeat(201);
    act(() => { dismissCtxRef.current?.dismissInline?.('deck_b_brain', 'tu-pipe-r4', 'q|1'); dismissCtxRef.current?.resolveForServer?.('srv-b', 'user-a')?.dismissInline?.('deck_b_brain', 'tu-201-r4', long201); });
    await waitFor(() => { const sec = dismissCtxRef.current?.resolveForServer?.('srv-b', 'user-a'); expect([getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-pipe-r4', 'q|1', dismissCtxRef.current?.resolvedRecords as never), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-pipe-r4', 'q|2', dismissCtxRef.current?.resolvedRecords as never), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-201-r4', long201, sec?.resolvedRecords as never), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-201-r4', 'f'.repeat(201), loadPersistedAskDismissals(scopeB) as never)]).toEqual(['inline_dismissed', undefined, 'inline_dismissed', undefined]); });
    // 4. AskAnswerFailedDialog send-as-message forwards BOTH askToolUseId and askQuestionEventId.
    ws.sendSessionMessage.mockClear(); ws.askAnswer.mockReturnValueOnce({ ok: true, commandId: 'cmd-sam-1' });
    act(() => { ws.emitMessage({ type: 'timeline.event', event: { eventId: 'evt-sam-1', sessionId: 'deck_b_brain', type: 'ask.question', ts: Date.now(), payload: { toolUseId: 'tu-sam-1', questions: [{ question: 'SAM?', options: [{ label: 'Go' }] }] } } }); });
    await waitFor(() => expect(screen.getByTestId('ask-card-tu-sam-1')).toBeTruthy());
    act(() => { fireEvent.click(screen.getByTestId('answer-btn-tu-sam-1')); });
    act(() => { ws.emitMessage({ type: 'command.ack', commandId: 'cmd-sam-1', session: 'deck_b_brain', status: 'error', error: 'ask_answer_delivery_failed' }); });
    await waitFor(() => expect(screen.getByText('askQuestion.answerFailed.sendAsMessage')).toBeTruthy());
    act(() => { fireEvent.click(screen.getByText('askQuestion.answerFailed.sendAsMessage')); });
    expect(ws.sendSessionMessage).toHaveBeenCalledWith('deck_b_brain', 'Pick A', { askToolUseId: 'tu-sam-1', askQuestionEventId: 'evt-sam-1' });
    // 5. R5+R6+R7: Live echoes, unmatched secondary/snapshot/ack, history reconcile & later-dismissed controls never pollute sibling q2.
    const { collectHistoryAskQuestionSnapshot } = await import('../src/find-pending-question.js');
    persistAskQuestionDismissal(scopeB, 'deck_b_brain\0t-r6-dirty', 'answered');
    persistAskQuestionDismissal(scopeB, 'deck_b_brain\0tool:t-r6-dirty', 'answered');
    const r6Ts = 5_000; const r7T = 20_000;
    const emitSec = (frame: Record<string, unknown>) => { for (const fn of [...globalTaskAskResolvedListeners]) fn({ type: ASK_ANSWER_RESOLVED_MSG, serverId: 'srv-b', sessionName: 'deck_b_brain', resolvedAt: r6Ts, ...frame }); };
    act(() => {
      const now = Date.now();
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'evt-r5-a1', sessionId: 'deck_b_brain', type: 'ask.question', ts: now, payload: { toolUseId: 'tu-r5-a', nonBlocking: true, questions: [{ question: 'R5A?', options: [{ label: 'Yes' }] }] } } }); ws.emitMessage({ type: ASK_ANSWER_RESOLVED_MSG, sessionName: 'deck_b_brain', toolUseId: 'tu-r5-a', eventId: 'evt-r5-a1', answer: 'Yes', disposition: 'answered', resolvedAt: now }); ws.emitMessage({ type: 'timeline.event', event: { eventId: 'u-r5-a', sessionId: 'deck_b_brain', type: 'user.message', ts: now + 1, payload: { text: 'Yes', askToolUseId: 'tu-r5-a' } } });
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'evt-r5-b1', sessionId: 'deck_b_brain', type: 'ask.question', ts: now, payload: { toolUseId: 'tu-r5-b', nonBlocking: true, questions: [{ question: 'R5B?', options: [{ label: 'No' }] }] } } }); ws.emitMessage({ type: 'timeline.event', event: { eventId: 'u-r5-b', sessionId: 'deck_b_brain', type: 'user.message', ts: now + 1, payload: { text: 'No', askToolUseId: 'tu-r5-b' } } }); ws.emitMessage({ type: ASK_ANSWER_RESOLVED_MSG, sessionName: 'deck_b_brain', toolUseId: 'tu-r5-b', eventId: 'evt-r5-b1', answer: 'No', disposition: 'answered', resolvedAt: now }); ws.emitMessage({ type: 'timeline.event', event: { eventId: 'u-r5-solo', sessionId: 'deck_b_brain', type: 'user.message', ts: now, payload: { text: 'Solo', askToolUseId: 'tu-r5-solo' } } });
      emitSec({ toolUseId: 't-audit', answer: 'Yes', disposition: 'answered' });
      emitSec({ toolUseId: 't-audit', eventId: 'q1', answer: 'Yes', disposition: 'answered' });
      emitSec({ toolUseId: 't-r6-dirty', eventId: 'q1', answer: 'Clean', disposition: 'answered' });
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG, serverId: 'srv-a', items: [{ sessionName: 'deck_b_brain', toolUseId: 't-r6-snap', answer: 'SnapAns', disposition: 'answered', resolvedAt: r6Ts }] });
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG, serverId: 'srv-a', items: [{ sessionName: 'deck_b_brain', toolUseId: 't-r6-snap', eventId: 'q1', disposition: 'answered', resolvedAt: r6Ts }] });
      ws.emitMessage({ type: 'command.ack', commandId: 'cmd-r6-ack', session: 'deck_b_brain', status: 'accepted', askToolUseId: 't-r6-ack' });
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_MSG, sessionName: 'deck_b_brain', toolUseId: 't-r6-ack', eventId: 'q1', answer: 'AckYes', disposition: 'answered', resolvedAt: r6Ts });
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_MSG, sessionName: 'deck_b_brain', toolUseId: 't-r6-stage', answer: 'Staged', disposition: 'answered', resolvedAt: 2_000 });
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'q1', sessionId: 'deck_b_brain', type: 'ask.question', ts: 1_500, payload: { toolUseId: 't-r6-stage', nonBlocking: true, questions: [{ question: 'StagedQ1?', options: [{ label: 'Staged' }] }] } } });
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'q2', sessionId: 'deck_b_brain', type: 'ask.question', ts: 2_500, payload: { toolUseId: 't-r6-stage', nonBlocking: true, questions: [{ question: 'LaterQ2?', options: [{ label: 'No' }] }] } } });
      // R7 counterexample: staged tool-only (Yes, T-2000) -> history reconcile q1 (T-3000) -> live q2 (T-1000) + q2 dismissed (T).
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG, serverId: 'srv-a', items: [{ sessionName: 'deck_b_brain', toolUseId: 't-r7-hist', answer: 'Yes', disposition: 'answered', resolvedAt: r7T - 2_000 }] });
      dismissCtxRef.current?.reconcile?.('deck_b_brain', collectHistoryAskQuestionSnapshot([{ eventId: 'q1', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 3_000, payload: { toolUseId: 't-r7-hist', nonBlocking: true, questions: [{ question: 'HistQ1?', options: [{ label: 'Yes' }] }] } } as never]));
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'q2', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 1_000, payload: { toolUseId: 't-r7-hist', nonBlocking: true, questions: [{ question: 'HistQ2?', options: [{ label: 'No' }] }] } } });
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_MSG, sessionName: 'deck_b_brain', toolUseId: 't-r7-hist', eventId: 'q2', disposition: 'dismissed', resolvedAt: r7T });
      // R7 control: NO q1 history -> staged tool-only (Yes, T-2000) -> live q2 (T-1000) + q2 dismissed (T) must NOT inherit Yes.
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG, serverId: 'srv-a', items: [{ sessionName: 'deck_b_brain', toolUseId: 't-r7-ctrl', answer: 'Yes', disposition: 'answered', resolvedAt: r7T - 2_000 }] });
      ws.emitMessage({ type: 'timeline.event', event: { eventId: 'q2', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 1_000, payload: { toolUseId: 't-r7-ctrl', nonBlocking: true, questions: [{ question: 'CtrlQ2?', options: [{ label: 'No' }] }] } } });
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_MSG, sessionName: 'deck_b_brain', toolUseId: 't-r7-ctrl', eventId: 'q2', disposition: 'dismissed', resolvedAt: r7T });
      // R8 batch reconcile: (a) unique preceding q1 (T-3000) + later q2 (T-1000) closes only q1 & keeps q2 answerable; (b) two preceding q1 (T-3000) + q2 (T-2500) guesses neither.
      ws.emitMessage({ type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG, serverId: 'srv-a', items: [{ sessionName: 'deck_b_brain', toolUseId: 't-r8-uniq', answer: 'Yes', disposition: 'answered', resolvedAt: r7T - 2_000 }, { sessionName: 'deck_b_brain', toolUseId: 't-r8-amb', answer: 'Yes', disposition: 'answered', resolvedAt: r7T - 2_000 }] });
      dismissCtxRef.current?.reconcile?.('deck_b_brain', collectHistoryAskQuestionSnapshot([{ eventId: 'q1', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 3_000, payload: { toolUseId: 't-r8-uniq', nonBlocking: true, questions: [{ question: 'U1?', options: [{ label: 'Yes' }] }] } }, { eventId: 'q2', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 1_000, payload: { toolUseId: 't-r8-uniq', nonBlocking: true, questions: [{ question: 'U2?', options: [{ label: 'No' }] }] } }, { eventId: 'q1', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 3_000, payload: { toolUseId: 't-r8-amb', nonBlocking: true, questions: [{ question: 'A1?', options: [{ label: 'Yes' }] }] } }, { eventId: 'q2', sessionId: 'deck_b_brain', type: 'ask.question', ts: r7T - 2_500, payload: { toolUseId: 't-r8-amb', nonBlocking: true, questions: [{ question: 'A2?', options: [{ label: 'No' }] }] } }] as never));
    });
    await waitFor(() => {
      const pA = loadPersistedAskDismissals(scopeA); const rA = buildResolvedRecordsFromPersistedClosures(pA);
      const pB = loadPersistedAskDismissals(scopeB); const rB = buildResolvedRecordsFromPersistedClosures(pB);
      const liveA = dismissCtxRef.current?.resolvedRecords; const secB = dismissCtxRef.current?.resolveForServer?.('srv-b', 'user-a');
      expect([screen.queryByTestId('ask-card-t-r7-hist'), Boolean(screen.queryByTestId('ask-card-t-r8-uniq')), Boolean(screen.queryByTestId('answer-btn-t-r8-uniq'))]).toEqual([null, true, true]);
      for (const id of ['tu-r5-a', 'tu-r5-b', 'tu-r5-solo', 't-r6-snap', 't-r6-ack', 't-r6-stage', 't-r7-hist', 't-r7-ctrl', 't-r8-uniq', 't-r8-amb']) expect([pA.has(`deck_b_brain\0${id}`), pA.has(`deck_b_brain\0tool:${id}`)]).toEqual([false, false]);
      for (const id of ['t-audit', 't-r6-dirty']) expect([pB.has(`deck_b_brain\0${id}`), pB.has(`deck_b_brain\0tool:${id}`), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', id, 'q1', rB), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', id, 'q2', rB), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', id, 'q2', secB?.resolvedRecords as never)]).toEqual([false, false, 'answered', undefined, undefined]);
      for (const id of ['t-r6-snap', 't-r6-ack', 't-r6-stage', 't-r8-uniq']) expect([getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', id, 'q1', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', id, 'q2', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', id, 'q2', liveA as never)]).toEqual(['answered', undefined, undefined]);
      expect([getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r8-amb', 'q1', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r8-amb', 'q2', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r8-amb', 'q1', liveA as never), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r8-amb', 'q2', liveA as never), liveA?.get(getPendingQuestionIdentityKey('deck_b_brain', 't-r8-uniq', 'q1'))?.answer]).toEqual([undefined, undefined, undefined, undefined, 'Yes']);
      expect([getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r7-hist', 'q1', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r7-hist', 'q2', rA), liveA?.get(getPendingQuestionIdentityKey('deck_b_brain', 't-r7-hist', 'q1'))?.answer, liveA?.get(getPendingQuestionIdentityKey('deck_b_brain', 't-r7-hist', 'q2'))?.answer, getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 't-r7-ctrl', 'q2', rA), liveA?.get(getPendingQuestionIdentityKey('deck_b_brain', 't-r7-ctrl', 'q2'))?.answer]).toEqual(['answered', 'inline_dismissed', 'Yes', undefined, 'inline_dismissed', undefined]);
      expect([dismissCtxRef.current?.submittedAnswers?.get(getPendingQuestionIdentityKey('deck_b_brain', 't-r6-snap', 'q1')), dismissCtxRef.current?.submittedAnswers?.get(getPendingQuestionKey('deck_b_brain', 't-r6-snap', 'q1'))]).toEqual(['SnapAns', 'SnapAns']);
      expect([getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-r5-a', 'evt-r5-a2', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-r5-b', 'evt-r5-b2', rA), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-r5-a', 'evt-r5-a2', liveA as never), getPendingQuestionClosureDisposition(undefined, 'deck_b_brain', 'tu-r5-b', 'evt-r5-b2', liveA as never)]).toEqual([undefined, undefined, undefined, undefined]);
    });
  });
});
