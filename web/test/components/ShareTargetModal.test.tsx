/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import { h } from 'preact';
import { useState, useEffect } from 'preact/hooks';
import type { SessionInfo } from '../../src/types.js';
import type { SharedPayload, ShareReceiverPluginContract } from '../../src/services/share-receiver.js';
import { createStagedSharedFile, parseSharedPayload } from '../../src/services/share-receiver.js';
import { FILE_TRANSFER_LIMITS } from '@shared/transport/file-transfer.js';

const {
  uploadFileWithDirectFallbackMock,
  apiFetchMock,
  fetchMeMock,
  discoverSharedEntriesMock,
  openSharedEntryMock,
  shareReceiverProbe,
  composerHydrationGate,
  wsSendSessionCommandMock,
  wsSendMock,
  apiBaseUrlState,
} = vi.hoisted(() => ({
  uploadFileWithDirectFallbackMock: vi.fn(),
  apiFetchMock: vi.fn(),
  fetchMeMock: vi.fn(),
  discoverSharedEntriesMock: vi.fn(async () => [] as Array<Record<string, unknown>>),
  openSharedEntryMock: vi.fn(),
  shareReceiverProbe: {
    listener: null as ((payload: SharedPayload) => void) | null,
  },
  composerHydrationGate: {
    ready: true,
    listeners: new Set<() => void>(),
  },
  wsSendSessionCommandMock: vi.fn(),
  wsSendMock: vi.fn(),
  apiBaseUrlState: {
    current: 'http://localhost',
  },
}));

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: vi.fn() },
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'shareTarget.files_summary') return `Shared files (${opts?.count ?? 0})`;
      if (key === 'shareTarget.error.file_too_large') return `Exceeds ${opts?.max ?? 50} MB`;
      if (key === 'shareTarget.error.read_failed') return 'Read failed';
      return key;
    },
  }),
}));

vi.mock('../../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/direct-file-transfer.js')>();
  return {
    ...actual,
    prewarmDirectFileLease: vi.fn(() => undefined),
    uploadFileWithDirectFallback: (...args: unknown[]) => uploadFileWithDirectFallbackMock(...args),
  };
});

vi.mock('../../src/services/share-receiver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/share-receiver.js')>();
  return {
    ...actual,
    subscribeShareReceiver: (handler: (payload: SharedPayload) => void) => {
      shareReceiverProbe.listener = handler;
      return () => {
        if (shareReceiverProbe.listener === handler) {
          shareReceiverProbe.listener = null;
        }
      };
    },
  };
});

vi.mock('../../src/api.js', () => {
  class ApiError extends Error {
    status: number;
    body: unknown;
    constructor(status: number, body?: unknown) {
      super(`api ${status}`);
      this.status = status;
      this.body = body;
    }
  }
  class SharedOpenTimeoutError extends Error {}
  return {
    ApiError,
    SharedOpenTimeoutError,
    DEFAULT_SHARED_ENTRY_OPEN_TIMEOUT_MS: 15_000,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    clearApiKey: vi.fn(),
    configure: vi.fn((baseUrl?: string) => {
      apiBaseUrlState.current = (baseUrl ?? 'http://localhost').replace(/\/$/, '');
    }),
    configureExpectedUserId: vi.fn(),
    configureApiKey: vi.fn(),
    discoverSharedEntries: (...args: unknown[]) => discoverSharedEntriesMock(...args),
    fetchMe: (...args: unknown[]) => fetchMeMock(...args),
    getApiKey: vi.fn(() => 'api-key-1'),
    getApiBaseUrl: vi.fn(() => apiBaseUrlState.current),
    listManagedSharesForServer: vi.fn(async () => []),
    updateMyServerPrivateDevicePolicy: vi.fn(async () => ({ ok: true, blockPrivateDevices: false })),
    clearCompanionAccountState: vi.fn(),
    fetchCompanionTokens: vi.fn(async () => ({ tokens: [] })),
    setCompanionControlledNodeOwners: vi.fn(),
    setCompanionServerOwners: vi.fn(),
    setSelectedServerAccountScope: vi.fn(),
    getSelectedServerAccountScope: vi.fn(() => null),
    getServerAccountUserId: vi.fn(() => null),
    getControlledNodeAccountUserId: vi.fn(() => null),
    getCloudDocAccountUserId: vi.fn(() => null),
    hasMultiAccountRoutingContext: vi.fn(() => false),
    resolveExplicitTargetAccountScope: vi.fn((explicitAccountUserId?: string | null, extraMultiAccountActive?: boolean) => (
      explicitAccountUserId !== undefined
        ? { accountUserId: explicitAccountUserId }
        : (extraMultiAccountActive ? { accountUserId: null } : undefined)
    )),
    mergeCompanionCloudDocOwners: vi.fn(),
    syncWebCookieUserMarker: vi.fn(),
    listP2pRuns: vi.fn(async () => []),
    normalizeLocalWebPreviewPath: (p: string) => (p.startsWith('/') ? p : `/${p}`),
    openSharedEntry: (...args: unknown[]) => openSharedEntryMock(...args),
    onAuthExpired: vi.fn(),
    refreshSessionIfStale: vi.fn(),
    startProactiveRefresh: vi.fn(),
    stopProactiveRefresh: vi.fn(),
  };
});

vi.mock('../../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: vi.fn(async () => undefined),
  getServerUrl: vi.fn(async () => null),
  isNative: vi.fn(() => false),
}));

vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: vi.fn(async () => undefined), setBackgroundColor: vi.fn(async () => undefined) },
  Style: { Dark: 'DARK' },
}));

vi.mock('@capacitor/splash-screen', () => ({
  SplashScreen: { hide: vi.fn(async () => undefined) },
}));

vi.mock('../../src/biometric-auth.js', () => ({
  clearAuthKey: vi.fn(async () => undefined),
  clearAuthKeyId: vi.fn(async () => undefined),
  getAuthKey: vi.fn(async () => null),
  getAuthKeyId: vi.fn(async () => null),
  initializeServerScopedAuth: vi.fn(async () => undefined),
}));

vi.mock('../../src/push-notifications.js', () => ({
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

vi.mock('../../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    connected = true;
    connectionAttemptInFlight = false;
    private messageHandlers = new Set<(msg: Record<string, unknown>) => void>();
    private sessionHandlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
    private dispatchMock(msg: Record<string, unknown>): void {
      for (const handler of [...this.messageHandlers]) handler(msg);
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
      for (const handler of handlers) handler(msg);
    }
    connect = vi.fn(() => {
      this.connected = true;
      queueMicrotask(() => {
        if (!this.connected) return;
        this.dispatchMock({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
      });
    });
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
    sendSessionCommand = wsSendSessionCommandMock;
    send = wsSendMock;
    p2pListDiscussions = vi.fn();
    p2pStatus = vi.fn();
    discussionList = vi.fn();
    discussionStop = vi.fn();
    askAnswer = vi.fn();
    sendSessionMessage = vi.fn();
    repoDetect = vi.fn();
    resumeConnection = vi.fn();
    reconnectNow = vi.fn();
    getDaemonCapabilitySnapshot = () => null;
    onDaemonCapabilitySnapshot = () => () => {};
    onMessage = (handler: (msg: Record<string, unknown>) => void) => {
      this.messageHandlers.add(handler);
      return () => {
        this.messageHandlers.delete(handler);
      };
    };
    onSessionMessage = (sessionName: string, handler: (msg: Record<string, unknown>) => void) => {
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
    };
    onLatency = () => {};
    onPongLiveness = () => {};
  },
}));

vi.mock('../../src/hooks/useSubSessions.js', () => ({
  useSubSessions: () => ({
    subSessions: [],
    visibleSubSessions: [],
    loadedServerId: 'srv-1',
    create: vi.fn(async () => null),
    close: vi.fn(),
    hydrateShared: vi.fn(),
    restart: vi.fn(),
    rename: vi.fn(),
    updateLocal: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useProviderStatus.js', () => ({
  useProviderStatus: () => ({
    isProviderConnected: () => true,
    getRemoteSessions: vi.fn(async () => []),
    refreshSessions: vi.fn(async () => undefined),
  }),
}));

vi.mock('../../src/hooks/useUnreadCounts.js', () => ({
  useUnreadCounts: () => new Map(),
}));

vi.mock('../../src/hooks/usePref.js', () => ({
  parseString: (value: unknown) => String(value),
  parseBooleanish: (value: unknown) => value === true,
  usePref: () => ({ loaded: true, value: '/bin/bash' }),
}));

const seededSyncedPrefs = new Map<string, unknown>();
const syncedPrefSetters = new Map<string, Set<(value: unknown) => void>>();
vi.mock('../../src/hooks/useSyncedPreference.js', async () => {
  const { useState, useEffect } = await vi.importActual<typeof import('preact/hooks')>('preact/hooks');
  return {
    useSyncedPreference: (key: string, initial: unknown) => {
      const [value, setValue] = useState(
        seededSyncedPrefs.has(key) ? seededSyncedPrefs.get(key) : initial,
      );
      useEffect(() => {
        let listeners = syncedPrefSetters.get(key);
        if (!listeners) {
          listeners = new Set();
          syncedPrefSetters.set(key, listeners);
        }
        listeners.add(setValue);
        return () => {
          listeners?.delete(setValue);
        };
      }, [key]);
      return [value, setValue, true];
    },
  };
});

function updateSeededSyncedPref(key: string, nextValue: unknown): void {
  seededSyncedPrefs.set(key, nextValue);
  for (const setter of syncedPrefSetters.get(key) ?? []) {
    setter(nextValue);
  }
}

vi.mock('../../src/git-status-store.js', () => ({
  requestSharedChanges: vi.fn(),
  requestSharedChangesCount: vi.fn(),
  useSharedGitChanges: () => [],
  useSharedGitChangesCount: () => 0,
  subscribeSharedChangesMeta: vi.fn(() => () => {}),
  clearSharedChangesCache: vi.fn(),
}));

vi.mock('../../src/watch-bridge.js', () => ({
  onWatchCommand: vi.fn(async () => vi.fn()),
}));

vi.mock('../../src/watch-projection.js', () => ({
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

vi.mock('../../src/hooks/useTimeline.js', () => ({
  syncIncognitoTimelineSessions: vi.fn(),
  registerIncognitoTimelineSession: vi.fn(),
  registerNormalTimelineSession: vi.fn(),
  forgetIncognitoTimelineSessions: vi.fn(),
  isIncognitoTimelineSession: vi.fn(() => false),
  ingestTimelineEventForCache: vi.fn(),
  requestActiveTimelineRefresh: vi.fn(),
  dispatchActiveTimelineRefresh: vi.fn(),
  requestActiveTimelineRefreshAfterUserAction: vi.fn(),
  prewarmTimelineCacheFromDb: vi.fn().mockResolvedValue(0),
  flushPendingTimelineSnapshotWrites: vi.fn(),
  hasSynchronousTimelineSeed: vi.fn(() => false),
  shouldPrehydrateBeforeServerSwitch: vi.fn(() => false),
  ensureTimelineSeededBeforeSwitch: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/components/ErrorBoundary.js', () => ({
  ErrorBoundary: ({ children }: { children?: unknown }) => children,
}));

function noopComponent(label: string) {
  return () => label;
}
vi.mock('../../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: noopComponent('language-switcher') }));
vi.mock('../../src/pages/LoginPage.js', () => ({ LoginPage: noopComponent('login-page') }));
vi.mock('../../src/pages/ServerSetupPage.js', () => ({ ServerSetupPage: noopComponent('server-setup-page') }));
vi.mock('../../src/pages/NativeAuthBridge.js', () => ({ NativeAuthBridge: noopComponent('native-auth-bridge') }));
vi.mock('../../src/pages/DashboardPage.js', () => ({ DashboardPage: noopComponent('dashboard-page') }));
vi.mock('../../src/pages/DiscussionsPage.js', () => ({ DiscussionsPage: noopComponent('discussions-page') }));
vi.mock('../../src/pages/RepoPage.js', () => ({ RepoPage: noopComponent('repo-page') }));
vi.mock('../../src/pages/SettingsPage.js', () => ({ SettingsPage: noopComponent('settings-page') }));
vi.mock('../../src/pages/AdminPage.js', () => ({ AdminPage: noopComponent('admin-page') }));
vi.mock('../../src/pages/CronManager.js', () => ({ CronManager: noopComponent('cron-manager') }));
vi.mock('../../src/components/ServerIconBar.js', () => ({ ServerIconBar: noopComponent('server-icon-bar') }));
vi.mock('../../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: { children?: unknown }) => h('div', null, children as any),
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../../src/components/SessionTree.js', () => ({ SessionTree: noopComponent('session-tree') }));
vi.mock('../../src/components/SessionTabs.js', () => ({ SessionTabs: noopComponent('session-tabs') }));
vi.mock('../../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SubSessionBar: noopComponent('sub-session-bar'),
}));
vi.mock('../../src/components/SubSessionWindow.js', () => ({ SubSessionWindow: noopComponent('sub-session-window') }));
vi.mock('../../src/components/ShareSessionDialog.js', () => ({ ShareSessionDialog: noopComponent('share-session-dialog') }));
vi.mock('../../src/components/DesktopWindowMaximizeButton.js', () => ({ DesktopWindowMaximizeButton: noopComponent('maximize-btn') }));
vi.mock('../../src/components/NewSessionDialog.js', () => ({ NewSessionDialog: noopComponent('new-session-dialog') }));
vi.mock('../../src/components/StartSubSessionDialog.js', () => ({ StartSubSessionDialog: noopComponent('start-sub-dialog') }));
vi.mock('../../src/components/SessionSettingsDialog.js', () => ({
  SessionSettingsDialog: noopComponent('session-settings-dialog'),
  SupervisionSettingsDialog: noopComponent('supervision-settings-dialog'),
}));
vi.mock('../../src/components/CloneSessionGroupDialog.js', () => ({ CloneSessionGroupDialog: noopComponent('clone-dialog') }));
vi.mock('../../src/components/StartDiscussionDialog.js', () => ({ StartDiscussionDialog: noopComponent('start-discussion-dialog') }));
vi.mock('../../src/components/AskQuestionDialog.js', () => ({ AskQuestionDialog: noopComponent('ask-question-dialog') }));
vi.mock('../../src/components/ServerContextMenu.js', () => ({
  DeleteServerDialog: noopComponent('delete-server-dialog'),
  ServerContextMenu: noopComponent('server-context-menu'),
}));
vi.mock('../../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ children }: { children?: unknown }) => h('div', null, children as any),
}));
vi.mock('../../src/components/SharedContextManagementPanel.js', () => ({ SharedContextManagementPanel: noopComponent('shared-context') }));
vi.mock('../../src/components/ControlledNodesPanel.js', () => ({ ControlledNodesPanel: noopComponent('controlled-nodes') }));
vi.mock('../../src/components/ControlledNodeQuickMenu.js', () => ({ ControlledNodeQuickMenu: noopComponent('controlled-node-quick') }));
vi.mock('../../src/components/RemoteDesktopPanel.js', () => ({ RemoteDesktopPanel: noopComponent('remote-desktop-panel') }));
vi.mock('../../src/components/RemoteDesktopWorkspace.js', () => ({ RemoteDesktopWorkspace: noopComponent('remote-desktop-workspace') }));
vi.mock('../../src/components/RemoteDesktopWall.js', () => ({
  REMOTE_DESKTOP_WALL_WINDOW_ID: 'remote-desktop-wall',
  RemoteDesktopWall: noopComponent('remote-desktop-wall'),
}));
vi.mock('../../src/components/ContextDiagnosticsPanel.js', () => ({ ContextDiagnosticsPanel: noopComponent('context-diagnostics') }));
vi.mock('../../src/components/NewUserGuide.js', () => ({ NewUserGuide: noopComponent('new-user-guide') }));
vi.mock('../../src/components/P2pRingProgress.js', () => ({ P2pRingProgress: noopComponent('p2p-ring') }));
vi.mock('../../src/components/SidebarPinnedPanel.js', () => ({ SidebarPinnedPanel: noopComponent('sidebar-pinned') }));
vi.mock('../../src/components/LocalWebPreviewPanel.js', () => ({ LocalWebPreviewPanel: noopComponent('local-web-preview') }));
vi.mock('../../src/components/file-browser-lazy.js', () => ({ FileBrowser: noopComponent('file-browser') }));
vi.mock('../../src/components/pinnedPanelTypes.js', () => ({
  LOCAL_WEB_PREVIEW_PANEL_TYPE: 'local-web-preview',
  SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE: 'shared-context-diagnostics',
  SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE: 'shared-context-management',
}));

import { WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID } from '@shared/workspace-aggregate.js';
import { readServerSession, writeServerSession } from '../../src/server-tab-state.js';
import { ShareTargetModal } from '../../src/components/ShareTargetModal.js';
import { SessionControls } from '../../src/components/SessionControls.js';
import type { ResolvedWorkspaceAggregateTab } from '../../src/workspace-aggregate.js';

vi.mock('../../src/components/SessionPane.js', () => ({
  SessionPane: ({
    isActive,
    serverId,
    session,
    ws,
    connected,
    quickData,
    pendingSharedUpload,
    onPendingSharedUploadConsumed,
  }: any) => {
    const [, setTick] = useState(0);
    return (
      <div
        data-testid={`session-pane-${session.name}`}
        data-server-id={serverId ?? ''}
        data-is-active={String(Boolean(isActive))}
        data-pending-upload-id={pendingSharedUpload?.id ?? ''}
        data-pending-upload-files={pendingSharedUpload?.files?.map((f: File) => f.name).join(',') ?? ''}
        data-pending-upload-text={pendingSharedUpload?.text ?? ''}
      >
        <button
          type="button"
          data-testid={`hydrate-${session.name}`}
          onClick={() => {
            composerHydrationGate.ready = true;
            setTick((n) => n + 1);
          }}
        >
          hydrate
        </button>
        {composerHydrationGate.ready && isActive && (
          <SessionControls
            ws={ws}
            connected={connected}
            serverId={serverId}
            activeSession={session}
            quickData={quickData}
            pendingSharedUpload={pendingSharedUpload}
            onPendingSharedUploadConsumed={onPendingSharedUploadConsumed}
          />
        )}
      </div>
    );
  },
}));

import { App } from '../../src/app.js';

const makeSession = (overrides: Partial<SessionInfo> & { name: string }): SessionInfo => ({
  name: overrides.name,
  project: overrides.project ?? overrides.name,
  role: overrides.role ?? 'brain',
  agentType: overrides.agentType ?? 'claude-code-sdk',
  state: overrides.state ?? 'idle',
  label: overrides.label ?? null,
});

describe('ShareTargetModal & shared session attachment upload', () => {
  beforeEach(() => {
    apiBaseUrlState.current = 'http://localhost';
    uploadFileWithDirectFallbackMock.mockReset();
    discoverSharedEntriesMock.mockReset();
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockReset();
    sessionStorage.clear();
    localStorage.clear();
    seededSyncedPrefs.clear();
    syncedPrefSetters.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
  });

  it('defaults to current selectedServerId, lists navigable main sessions with activeSession highlighted first, and supports server switching', () => {
    const file1 = new File(['hello'], 'doc.pdf', { type: 'application/pdf' });
    const file2 = new File(['world!'], 'photo.png', { type: 'image/png' });
    const payload: SharedPayload = {
      id: 'share-modal-1',
      files: [file1, file2],
      text: 'Shared caption text',
    };

    const servers = [
      { id: 'srv-1', name: 'Prod Server' },
      { id: 'srv-2', name: 'Dev Box' },
    ];

    const srv1Sessions: SessionInfo[] = [
      makeSession({ name: 'deck_alpha_brain', project: 'alpha', label: 'Alpha Main' }),
      makeSession({ name: 'deck_beta_brain', project: 'beta', label: 'Beta Main' }),
      makeSession({ name: 'deck_alpha_w1', project: 'alpha', role: 'w1' as SessionInfo['role'] }),
    ];

    const onSelectServer = vi.fn();
    const onSelectSession = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <ShareTargetModal
        payload={payload}
        servers={servers}
        selectedServerId="srv-1"
        sessions={srv1Sessions}
        activeSession="deck_beta_brain"
        onSelectServer={onSelectServer}
        onSelectSession={onSelectSession}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId('share-target-files-section').textContent).toContain('Shared files (2)');
    expect(screen.getByTestId('share-target-file-list').textContent).toContain('doc.pdf');
    expect(screen.getByTestId('share-target-file-list').textContent).toContain('photo.png');
    expect(screen.getByTestId('share-target-text-preview').textContent).toContain('Shared caption text');

    const serverSelect = screen.getByTestId('share-target-server-select') as HTMLSelectElement;
    expect(serverSelect.value).toBe('srv-1');

    // Only navigable brain main sessions are listed, with activeSession placed first
    const sessionList = screen.getByTestId('share-target-session-list');
    const sessionButtons = sessionList.querySelectorAll('button');
    expect(sessionButtons).toHaveLength(2);
    expect(sessionButtons[0]?.getAttribute('data-testid')).toBe('share-target-session-deck_beta_brain');
    expect(sessionButtons[1]?.getAttribute('data-testid')).toBe('share-target-session-deck_alpha_brain');
    expect(screen.getByTestId('share-target-current-badge')).toBeDefined();

    // Switch server to srv-2
    fireEvent.change(serverSelect, { target: { value: 'srv-2' } });
    expect(onSelectServer).toHaveBeenCalledWith('srv-2');

    const srv2Sessions: SessionInfo[] = [
      makeSession({ name: 'deck_gamma_brain', project: 'gamma', label: 'Gamma Main' }),
    ];
    rerender(
      <ShareTargetModal
        payload={payload}
        servers={servers}
        selectedServerId="srv-2"
        sessions={srv2Sessions}
        activeSession={null}
        onSelectServer={onSelectServer}
        onSelectSession={onSelectSession}
        onClose={onClose}
      />,
    );

    const gammaBtn = screen.getByTestId('share-target-session-deck_gamma_brain');
    fireEvent.click(gammaBtn);
    expect(onSelectSession).toHaveBeenCalledWith('srv-2', 'deck_gamma_brain');
  });

  it('displays error banner and disables session selection when share has only an error', () => {
    const payload: SharedPayload = {
      id: 'share-err-1',
      files: [],
      error: 'file_too_large',
    };
    const onSelectSession = vi.fn();

    render(
      <ShareTargetModal
        payload={payload}
        servers={[{ id: 'srv-1', name: 'Prod Server' }]}
        selectedServerId="srv-1"
        sessions={[makeSession({ name: 'deck_alpha_brain', project: 'alpha' })]}
        activeSession="deck_alpha_brain"
        onSelectServer={vi.fn()}
        onSelectSession={onSelectSession}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('share-target-error').textContent).toContain(
      `Exceeds ${Math.round(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE / (1024 * 1024))} MB`,
    );
    const sessionBtn = screen.getByTestId('share-target-session-deck_alpha_brain') as HTMLButtonElement;
    expect(sessionBtn.disabled).toBe(true);
    fireEvent.click(sessionBtn);
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it('uses light-theme CSS variables instead of hardcoded white text or dark borders in ShareTargetModal', () => {
    const file = new File(['hello'], 'light-check.txt', { type: 'text/plain' });
    render(
      <ShareTargetModal
        payload={{ id: 'share-light-1', files: [file], text: 'hi' }}
        servers={[{ id: 'srv-1', name: 'Prod Server' }]}
        selectedServerId="srv-1"
        sessions={[
          makeSession({ name: 'deck_alpha_brain', project: 'alpha' }),
          makeSession({ name: 'deck_beta_brain', project: 'beta' }),
        ]}
        activeSession="deck_alpha_brain"
        onSelectServer={vi.fn()}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const fileItemSpan = screen.getByTestId('share-target-file-item').querySelector('span');
    expect(fileItemSpan?.getAttribute('style')).toContain('var(--light-text');
    expect(screen.getByTestId('share-target-server-select').getAttribute('style')).toContain('var(--light-text');
    expect(screen.getByTestId('share-target-server-select').getAttribute('style')).toContain('var(--light-input-bg');
    expect(screen.getByTestId('share-target-session-deck_alpha_brain').getAttribute('style')).toContain('var(--light-text');
    expect(screen.getByTestId('share-target-session-deck_alpha_brain').getAttribute('style')).toContain('var(--light-bg-active');
    expect(screen.getByTestId('share-target-session-deck_beta_brain').getAttribute('style')).toContain('var(--light-text');
    expect(screen.getByTestId('share-target-session-deck_beta_brain').getAttribute('style')).toContain('var(--light-bg-subtle');
  });

  it('releases staged files on modal dismiss and settled/canceled upload while retaining them across retryable failures', async () => {
    const releaseMock = vi.fn(async () => ({ released: 1 }));
    const plugin: ShareReceiverPluginContract = {
      consumePendingShares: vi.fn(async () => ({ items: [] })),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
      releaseSharedFiles: releaseMock,
      readSharedFileChunk: vi.fn(async () => ({ base64: Buffer.from('ok').toString('base64'), bytesRead: 2, eof: true })),
    };

    const bigSize = FILE_TRANSFER_LIMITS.MAX_FILE_SIZE - 1024;
    const stagedRetryable = createStagedSharedFile({
      fileId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      name: 'retryable-2g.bin',
      mimeType: 'application/octet-stream',
      size: bigSize,
    }, plugin)!;

    // 1. Fail once with retryable upload failure -> staged file MUST NOT be released yet.
    uploadFileWithDirectFallbackMock.mockRejectedValueOnce(new Error('network_timeout'));
    const onConsumed = vi.fn();
    const { rerender } = render(
      <SessionControls
        ws={null}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_alpha_brain', project: 'alpha' })}
        quickData={{
          data: { history: {}, sessionHistory: {}, commands: [], phrases: [] },
          loading: false,
          recordHistory: vi.fn(),
          addCommand: vi.fn(),
          removeCommand: vi.fn(),
          addPhrase: vi.fn(),
          removePhrase: vi.fn(),
          clearHistory: vi.fn(),
          removeHistoryEntry: vi.fn(),
        }}
        pendingSharedUpload={{
          id: 'staged-retry-1',
          serverId: 'srv-1',
          sessionName: 'deck_alpha_brain',
          files: [stagedRetryable],
        }}
        onPendingSharedUploadConsumed={onConsumed}
      />,
    );

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(releaseMock).not.toHaveBeenCalled();

    // 2. Retry succeeds -> staged file MUST be released now.
    uploadFileWithDirectFallbackMock.mockResolvedValueOnce({
      attachment: {
        id: 'att-2g',
        daemonPath: '/tmp/uploads/retryable-2g.bin',
        serverId: 'srv-1',
      },
      mode: 'relay',
    });
    const retryBtn = await screen.findByRole('button', { name: /^upload\.retry:/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await waitFor(() => {
      expect(releaseMock).toHaveBeenCalledWith({
        fileIds: ['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
      });
    });

    // Ensure rerender with no pending upload doesn't error
    rerender(
      <SessionControls
        ws={null}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_alpha_brain', project: 'alpha' })}
        quickData={{
          data: { history: {}, sessionHistory: {}, commands: [], phrases: [] },
          loading: false,
          recordHistory: vi.fn(),
          addCommand: vi.fn(),
          removeCommand: vi.fn(),
          addPhrase: vi.fn(),
          removePhrase: vi.fn(),
          clearHistory: vi.fn(),
          removeHistoryEntry: vi.fn(),
        }}
        pendingSharedUpload={null}
        onPendingSharedUploadConsumed={onConsumed}
      />,
    );
  });

  it('keeps clientUploadId, chunk bytes, cancel, and retry isolated for two same-batch identical-metadata staged files under frozen clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_760_000_000_000);
    const idA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const idB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const bytesA = Buffer.from('CONTENT_FILE_ALPHA_0001');
    const bytesB = Buffer.from('CONTENT_FILE_BRAVO_0002');
    const releaseMock = vi.fn(async () => ({ released: 1 }));
    const plugin: ShareReceiverPluginContract = {
      consumePendingShares: vi.fn(async () => ({ items: [] })),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
      releaseSharedFiles: releaseMock,
      readSharedFileChunk: vi.fn(async ({ fileId, offset, length }) => {
        const src = fileId === idA ? bytesA : bytesB;
        const slice = src.subarray(offset, offset + length);
        return {
          base64: slice.toString('base64'),
          bytesRead: slice.length,
          eof: offset + slice.length >= src.length,
        };
      }),
    };

    try {
      const parsed = parseSharedPayload({
        id: 'batch-collision-test',
        files: [
          { fileId: idA, name: 'same-name.bin', mimeType: 'application/octet-stream', size: bytesA.length },
          { fileId: idB, name: 'same-name.bin', mimeType: 'application/octet-stream', size: bytesB.length },
        ],
      }, { plugin })!;

      expect(parsed.files).toHaveLength(2);
      expect(parsed.files[0]!.lastModified).toBe(parsed.files[1]!.lastModified);

      let rejectB!: (err: unknown) => void;
      const recordedAttempts: Array<{ clientUploadId: string; text: string }> = [];

      uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, clientUploadId, signal }: { file: File; clientUploadId: string; signal?: AbortSignal }) => {
        const text = new TextDecoder().decode(await file.slice(0, file.size).arrayBuffer());
        recordedAttempts.push({ clientUploadId, text });
        if (text === bytesA.toString('utf8')) {
          if (recordedAttempts.filter((a) => a.text === text).length === 1) {
            throw new Error('transient_network_error');
          }
          return {
            attachment: { id: 'att-a', daemonPath: '/tmp/alpha.bin', serverId: 'srv-1' },
            mode: 'relay',
          };
        }
        return await new Promise((_resolve, reject) => {
          rejectB = reject;
          signal?.addEventListener('abort', () => {
            const err = new Error('upload_canceled');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      });

      const onConsumed = vi.fn();
      render(
        <SessionControls
          ws={null}
          connected
          serverId="srv-1"
          activeSession={makeSession({ name: 'deck_alpha_brain', project: 'alpha' })}
          quickData={{
            data: { history: {}, sessionHistory: {}, commands: [], phrases: [] },
            loading: false,
            recordHistory: vi.fn(),
            addCommand: vi.fn(),
            removeCommand: vi.fn(),
            addPhrase: vi.fn(),
            removePhrase: vi.fn(),
            clearHistory: vi.fn(),
            removeHistoryEntry: vi.fn(),
          }}
          pendingSharedUpload={{
            id: 'batch-collision-test',
            serverId: 'srv-1',
            sessionName: 'deck_alpha_brain',
            files: parsed.files,
          }}
          onPendingSharedUploadConsumed={onConsumed}
        />,
      );

      await waitFor(() => {
        expect(recordedAttempts).toHaveLength(2);
      });
      const attemptA = recordedAttempts.find((a) => a.text === bytesA.toString('utf8'))!;
      const attemptB = recordedAttempts.find((a) => a.text === bytesB.toString('utf8'))!;
      expect(attemptA.clientUploadId).toBeTruthy();
      expect(attemptB.clientUploadId).toBeTruthy();
      expect(attemptA.clientUploadId).not.toBe(attemptB.clientUploadId);

      // Cancel active upload B (two-step ConfirmButton) -> releases ONLY idB, never idA (which failed retryably)
      const cancelButtons = await screen.findAllByRole('button', { name: /upload\.cancel_named/i });
      expect(cancelButtons).toHaveLength(1);
      await act(async () => {
        fireEvent.click(cancelButtons[0]!);
      });
      const confirmCancelBtn = await screen.findByRole('button', { name: /upload\.cancel_confirm/i });
      await act(async () => {
        fireEvent.click(confirmCancelBtn);
      });
      await waitFor(() => {
        expect(releaseMock).toHaveBeenCalledWith({ fileIds: [idB] });
      });
      expect(releaseMock).not.toHaveBeenCalledWith({ fileIds: [idA] });

      // Retry upload A -> preserves idA's distinct clientUploadId, reads bytesA cleanly, then releases idA
      const retryBtn = await screen.findByRole('button', { name: /^upload\.retry:/i });
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      await waitFor(() => {
        expect(releaseMock).toHaveBeenCalledWith({ fileIds: [idA] });
      });
      const retryA = recordedAttempts.filter((a) => a.text === bytesA.toString('utf8'))[1]!;
      expect(retryA.clientUploadId).toBe(attemptA.clientUploadId);
      void rejectB;
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows warning banner for partial_files_skipped while still allowing valid files to be shared', () => {
    const validFile = new File(['ok'], 'small.txt', { type: 'text/plain' });
    const payload: SharedPayload = {
      id: 'share-partial-1',
      files: [validFile],
      error: 'partial_files_skipped',
    };
    const onSelectSession = vi.fn();

    render(
      <ShareTargetModal
        payload={payload}
        servers={[{ id: 'srv-1', name: 'Prod Server' }]}
        selectedServerId="srv-1"
        sessions={[makeSession({ name: 'deck_alpha_brain', project: 'alpha' })]}
        activeSession="deck_alpha_brain"
        onSelectServer={vi.fn()}
        onSelectSession={onSelectSession}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('share-target-error').textContent).toContain('shareTarget.error.partial_files_skipped');
    const sessionBtn = screen.getByTestId('share-target-session-deck_alpha_brain') as HTMLButtonElement;
    expect(sessionBtn.disabled).toBe(false);
    fireEvent.click(sessionBtn);
    expect(onSelectSession).toHaveBeenCalledWith('srv-1', 'deck_alpha_brain');
  });

  it('uploads shared files into the target session composer and appends shared text while keeping input editable', async () => {
    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file }: { file: File }) => ({
      attachment: {
        id: `att-${file.name}`,
        daemonPath: `/tmp/uploads/${file.name}`,
        serverId: 'srv-2',
      },
      mode: 'relay',
    }));

    const sharedFile = new File(['shared-content'], 'shared-spec.md', { type: 'text/markdown' });
    const onConsumed = vi.fn();
    const onComposerTextChange = vi.fn();

    const quickDataStub = {
      data: { history: {}, sessionHistory: {}, commands: [], phrases: [] },
      loading: false,
      recordHistory: vi.fn(),
      addCommand: vi.fn(),
      removeCommand: vi.fn(),
      addPhrase: vi.fn(),
      removePhrase: vi.fn(),
      clearHistory: vi.fn(),
      removeHistoryEntry: vi.fn(),
    };

    // Pre-populate existing draft for the target session to verify shared text appends without clobbering
    sessionStorage.setItem('rcc_draft_srv-2:session:deck_gamma_brain', 'Existing draft');

    const { rerender, container } = render(
      <SessionControls
        ws={null}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_alpha_brain', project: 'alpha' })}
        quickData={quickDataStub}
        pendingSharedUpload={{
          id: 'upload-1',
          serverId: 'srv-2',
          sessionName: 'deck_gamma_brain',
          files: [sharedFile],
          text: 'Shared note from external app',
        }}
        onPendingSharedUploadConsumed={onConsumed}
        onComposerTextChange={onComposerTextChange}
      />,
    );

    // Mismatched server/session must NOT consume or upload
    expect(onConsumed).not.toHaveBeenCalled();
    expect(uploadFileWithDirectFallbackMock).not.toHaveBeenCalled();

    // Switch to target server + target main session
    rerender(
      <SessionControls
        ws={null}
        connected
        serverId="srv-2"
        activeSession={makeSession({ name: 'deck_gamma_brain', project: 'gamma' })}
        quickData={quickDataStub}
        pendingSharedUpload={{
          id: 'upload-1',
          serverId: 'srv-2',
          sessionName: 'deck_gamma_brain',
          files: [sharedFile],
          text: 'Shared note from external app',
        }}
        onPendingSharedUploadConsumed={onConsumed}
        onComposerTextChange={onComposerTextChange}
      />,
    );

    await waitFor(() => {
      expect(onConsumed).toHaveBeenCalledWith('upload-1');
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });

    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-2',
      file: sharedFile,
    });

    // Attachment badge (#1 shared-spec.md) is mounted above the composer
    await waitFor(() => {
      expect(container.textContent).toContain('#1');
      expect(container.textContent).toContain('shared-spec.md');
    });

    // Existing draft was preserved and shared text was appended, and user can continue typing
    const inputEl = container.querySelector('[data-onboarding="chat-input"]') as HTMLDivElement;
    expect(inputEl).not.toBeNull();
    expect(inputEl.textContent).toContain('Existing draft');
    expect(inputEl.textContent).toContain('Shared note from external app');
  });

  it('queues multiple cold and warm shares in App without overwriting open modals or unconsumed target handoffs', async () => {
    composerHydrationGate.ready = false;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: {
        id: `att-${serverId}-${file.name}`,
        daemonPath: `/tmp/uploads/${serverId}/${file.name}`,
        serverId,
      },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({
      id: 'user-1',
      is_admin: true,
      display_name: 'Ada',
      username: 'ada',
      has_password: true,
    });

    const now = Date.now();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
            { id: 'srv-2', name: 'Gamma Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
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
              agent_type: 'codex-sdk',
              state: 'idle',
              project_dir: '/work/alpha',
              runtime_type: 'transport',
              label: 'Alpha Brain',
            },
            {
              name: 'deck_beta_brain',
              project_name: 'Beta',
              role: 'brain',
              agent_type: 'codex-sdk',
              state: 'idle',
              project_dir: '/work/beta',
              runtime_type: 'transport',
              label: 'Beta Brain',
            },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            {
              name: 'deck_gamma_brain',
              project_name: 'Gamma',
              role: 'brain',
              agent_type: 'codex-sdk',
              state: 'idle',
              project_dir: '/work/gamma',
              runtime_type: 'transport',
              label: 'Gamma Brain',
            },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    sessionStorage.setItem('rcc_draft_srv-1:session:deck_alpha_brain', 'Existing alpha draft');
    sessionStorage.setItem('rcc_draft_srv-2:session:deck_gamma_brain', 'Existing gamma draft');

    const { container } = render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const firstFile = new File(['one'], 'first.txt', { type: 'text/plain' });
    const secondFile = new File(['two'], 'second.txt', { type: 'text/plain' });
    const thirdFile = new File(['three'], 'third.txt', { type: 'text/plain' });

    // 1. Two cold pending shares arrive in the same turn
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'cold-one', files: [firstFile], text: 'first caption' });
      shareReceiverProbe.listener?.({ id: 'cold-two', files: [secondFile], text: 'second caption' });
    });

    const modalAfterCold = await screen.findByTestId('share-target-modal');
    expect(modalAfterCold.textContent).toContain('first.txt');
    expect(modalAfterCold.textContent).toContain('first caption');
    expect(modalAfterCold.textContent).not.toContain('second.txt');

    // 2. A warm share arrives while the first modal is still open — must append without overwriting cold-one
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'warm-three', files: [thirdFile], text: 'third caption' });
    });
    expect(screen.getByTestId('share-target-modal').textContent).toContain('first.txt');
    expect(screen.getByTestId('share-target-modal').textContent).not.toContain('third.txt');

    // 3. Dismissing cold-one removes ONLY cold-one and advances the modal to cold-two
    await act(async () => {
      fireEvent.click(screen.getByTestId('share-target-cancel'));
    });
    const modalAfterCancel = await screen.findByTestId('share-target-modal');
    expect(modalAfterCancel.textContent).toContain('second.txt');
    expect(modalAfterCancel.textContent).toContain('second caption');
    expect(modalAfterCancel.textContent).not.toContain('first.txt');

    // 4. Confirming cold-two on srv-1 / deck_alpha_brain while composer hydration is gated
    // advances modal to warm-three and queues cold-two for deck_alpha_brain
    await act(async () => {
      fireEvent.click(screen.getByTestId('share-target-session-deck_alpha_brain'));
    });

    const modalForWarmThree = await screen.findByTestId('share-target-modal');
    expect(modalForWarmThree.textContent).toContain('third.txt');
    expect(modalForWarmThree.textContent).toContain('third caption');

    const alphaPaneBeforeHydration = screen.getByTestId('session-pane-deck_alpha_brain');
    expect(alphaPaneBeforeHydration.getAttribute('data-pending-upload-id')).toBe('cold-two');
    expect(alphaPaneBeforeHydration.getAttribute('data-pending-upload-files')).toBe('second.txt');
    expect(alphaPaneBeforeHydration.getAttribute('data-pending-upload-text')).toBe('second caption');

    // 5. Switch server to srv-2 in warm-three's modal and confirm srv-2 / deck_gamma_brain
    // while cold-two is STILL unconsumed (awaiting hydration)
    const serverSelect = screen.getByTestId('share-target-server-select') as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(serverSelect, { target: { value: 'srv-2' } });
    });
    const gammaBtn = await screen.findByTestId('share-target-session-deck_gamma_brain');
    await act(async () => {
      fireEvent.click(gammaBtn);
    });

    // Modal is now closed; App restores srv-1 / deck_alpha_brain so prior unconsumed cold-two is NOT replaced
    expect(screen.queryByTestId('share-target-modal')).toBeNull();
    await waitFor(() => {
      const alphaPane = screen.getByTestId('session-pane-deck_alpha_brain');
      expect(alphaPane.getAttribute('data-pending-upload-id')).toBe('cold-two');
      expect(alphaPane.getAttribute('data-pending-upload-files')).toBe('second.txt');
      expect(alphaPane.getAttribute('data-pending-upload-text')).toBe('second caption');
    });
    expect(uploadFileWithDirectFallbackMock).not.toHaveBeenCalled();

    // 6. Release composer hydration gate: cold-two is handed off first to (srv-1, deck_alpha_brain),
    // then warm-three automatically advances and is handed off once-only to (srv-2, deck_gamma_brain)
    await act(async () => {
      fireEvent.click(screen.getByTestId('hydrate-deck_alpha_brain'));
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(2);
    });

    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-1',
      file: secondFile,
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[1]?.[0]).toMatchObject({
      serverId: 'srv-2',
      file: thirdFile,
    });

    // Existing drafts on both sessions were preserved with shared text appended, and nothing was auto-sent
    expect(sessionStorage.getItem('rcc_draft_srv-1:session:deck_alpha_brain')).toBe('Existing alpha draft\nsecond caption');
    expect(sessionStorage.getItem('rcc_draft_srv-2:session:deck_gamma_brain')).toBe('Existing gamma draft\nthird caption');

    const activeInputEl = container.querySelector('[data-onboarding="chat-input"]') as HTMLDivElement;
    expect(activeInputEl).not.toBeNull();
    expect(activeInputEl.textContent).toContain('Existing gamma draft');
    expect(activeInputEl.textContent).toContain('third caption');

    expect(wsSendSessionCommandMock).not.toHaveBeenCalled();
    expect(
      wsSendMock.mock.calls.some(([msg]) =>
        typeof msg?.type === 'string' && (msg.type.startsWith('session.') || msg.type.startsWith('terminal.')),
      ),
    ).toBe(false);
  });

  it('shows Workspace Aggregate option with owned/shared tabs, active badge first, serverMissing/empty guards, and hides option when empty', () => {
    const file = new File(['abc'], 'notes.md', { type: 'text/markdown' });
    const payload: SharedPayload = { id: 'share-ws-1', files: [file], text: 'ws caption' };

    const makeTab = (overrides: Partial<ResolvedWorkspaceAggregateTab>): ResolvedWorkspaceAggregateTab => ({
      tabId: `${encodeURIComponent(overrides.serverId ?? 'srv-1')}::${encodeURIComponent(overrides.sessionName ?? 'deck_a_brain')}`,
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      serverName: 'Alpha Server',
      serverOnline: true,
      serverMissing: false,
      sessionMissing: false,
      isSharedIn: false,
      displayLabel: 'Alpha Brain',
      project: 'Alpha',
      agentType: 'codex-sdk',
      state: 'idle',
      ...overrides,
    });

    const wsTabs: ResolvedWorkspaceAggregateTab[] = [
      makeTab({ serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', displayLabel: 'Alpha Brain' }),
      makeTab({ serverId: 'srv-shared', sessionName: 'deck_shared_brain', serverName: 'Team Server', displayLabel: 'Shared Brain', isSharedIn: true }),
      makeTab({ serverId: 'srv-gone', sessionName: 'deck_gone_brain', serverName: 'Old Server', displayLabel: 'Gone Brain', serverMissing: true }),
    ];

    const onSelectServer = vi.fn();
    const onSelectWorkspace = vi.fn();
    const onSelectWorkspaceTab = vi.fn();

    // 1. Empty workspaceTabs omits Workspace Aggregate option (backward-compatible)
    const { rerender } = render(
      <ShareTargetModal
        payload={payload}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }]}
        selectedServerId="srv-1"
        sessions={[makeSession({ name: 'deck_alpha_brain', project: 'Alpha' })]}
        activeSession="deck_alpha_brain"
        workspaceTabs={[]}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const selectEmpty = screen.getByTestId('share-target-server-select') as HTMLSelectElement;
    expect(Array.from(selectEmpty.options).some((o) => o.value === WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID)).toBe(false);
    expect(selectEmpty.value).toBe('srv-1');

    // 2. Non-empty workspaceTabs with workspaceSelected=true does NOT auto-call onSelectServer even when selectedServerId is null
    rerender(
      <ShareTargetModal
        payload={payload}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }, { id: 'srv-2', name: 'Beta Server' }]}
        selectedServerId={null}
        sessions={[]}
        activeSession={null}
        workspaceTabs={wsTabs}
        workspaceActive={true}
        workspaceActiveTab={{ serverId: 'srv-shared', sessionName: 'deck_shared_brain' }}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(onSelectServer).not.toHaveBeenCalled();

    const selectWs = screen.getByTestId('share-target-server-select') as HTMLSelectElement;
    expect(selectWs.value).toBe(WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID);

    const list = screen.getByTestId('share-target-session-list');
    const btns = list.querySelectorAll('button');
    expect(btns).toHaveLength(3);
    // Active Workspace tab is placed first with current badge + shared badge + server badge
    expect(btns[0]?.getAttribute('data-testid')).toBe(`share-target-workspace-tab-${wsTabs[1]!.tabId}`);
    expect(btns[0]?.textContent).toContain('Team Server');
    expect(btns[0]?.querySelector('[data-testid="share-target-current-badge"]')).not.toBeNull();
    expect(btns[0]?.querySelector('[data-testid="share-target-workspace-shared-badge"]')).not.toBeNull();
    // serverMissing tab is disabled
    const missingBtn = btns[2] as HTMLButtonElement;
    expect(missingBtn.disabled).toBe(true);
    fireEvent.click(missingBtn);
    expect(onSelectWorkspaceTab).not.toHaveBeenCalled();

    // Selecting active shared-in tab calls onSelectWorkspaceTab
    fireEvent.click(btns[0]!);
    expect(onSelectWorkspaceTab).toHaveBeenCalledWith(wsTabs[1]);

    // Switching from Workspace back to the currently-held selectedServerId ('srv-1') MUST still call onSelectServer('srv-1')
    rerender(
      <ShareTargetModal
        payload={payload}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }]}
        selectedServerId="srv-1"
        sessions={[]}
        activeSession={null}
        workspaceTabs={wsTabs}
        workspaceActive={true}
        workspaceActiveTab={{ serverId: 'srv-shared', sessionName: 'deck_shared_brain' }}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('share-target-server-select'), { target: { value: 'srv-1' } });
    expect(onSelectServer).toHaveBeenCalledWith('srv-1');

    // Empty/error payload disables Workspace tab buttons too
    rerender(
      <ShareTargetModal
        payload={{ id: 'share-ws-err', files: [], error: 'read_failed' }}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }]}
        selectedServerId="srv-1"
        sessions={[]}
        activeSession={null}
        workspaceTabs={wsTabs}
        workspaceActive={true}
        workspaceActiveTab={{ serverId: 'srv-shared', sessionName: 'deck_shared_brain' }}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByTestId(`share-target-workspace-tab-${wsTabs[0]!.tabId}`) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId(`share-target-workspace-tab-${wsTabs[1]!.tabId}`) as HTMLButtonElement).disabled).toBe(true);

    // P0 #3: Error payload WITH caption text or residual files MUST still disable Workspace tab buttons
    onSelectWorkspaceTab.mockClear();
    rerender(
      <ShareTargetModal
        payload={{ id: 'share-ws-err-text', files: [], text: 'caption text', error: 'read_failed' }}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }]}
        selectedServerId="srv-1"
        sessions={[]}
        activeSession={null}
        workspaceTabs={wsTabs}
        workspaceActive={true}
        workspaceActiveTab={{ serverId: 'srv-shared', sessionName: 'deck_shared_brain' }}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const errTextBtn = screen.getByTestId(`share-target-workspace-tab-${wsTabs[0]!.tabId}`) as HTMLButtonElement;
    expect(errTextBtn.disabled).toBe(true);
    fireEvent.click(errTextBtn);
    expect(onSelectWorkspaceTab).not.toHaveBeenCalled();

    rerender(
      <ShareTargetModal
        payload={{ id: 'share-ws-err-file', files: [file], error: 'file_too_large' }}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }]}
        selectedServerId="srv-1"
        sessions={[]}
        activeSession={null}
        workspaceTabs={wsTabs}
        workspaceActive={true}
        workspaceActiveTab={{ serverId: 'srv-shared', sessionName: 'deck_shared_brain' }}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const errFileBtn = screen.getByTestId(`share-target-workspace-tab-${wsTabs[0]!.tabId}`) as HTMLButtonElement;
    expect(errFileBtn.disabled).toBe(true);
    fireEvent.click(errFileBtn);
    expect(onSelectWorkspaceTab).not.toHaveBeenCalled();

    // P0 #2: sessionMissing and workspaceFailedTarget disable Workspace tab buttons and show session_missing subtitle
    const tabsWithMissing = [
      ...wsTabs,
      makeTab({ serverId: 'srv-1', sessionName: 'deck_missing_brain', serverName: 'Alpha Server', displayLabel: 'Missing Brain', sessionMissing: true }),
    ];
    rerender(
      <ShareTargetModal
        payload={payload}
        servers={[{ id: 'srv-1', name: 'Alpha Server' }]}
        selectedServerId="srv-1"
        sessions={[]}
        activeSession={null}
        workspaceTabs={tabsWithMissing}
        workspaceActive={true}
        workspaceActiveTab={{ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }}
        workspaceFailedTarget={{ serverId: 'srv-shared', sessionName: 'deck_shared_brain' }}
        workspaceSelected={true}
        onSelectWorkspace={onSelectWorkspace}
        onSelectWorkspaceTab={onSelectWorkspaceTab}
        onSelectServer={onSelectServer}
        onSelectSession={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const sessionMissingBtn = screen.getByTestId(`share-target-workspace-tab-${tabsWithMissing[3]!.tabId}`) as HTMLButtonElement;
    expect(sessionMissingBtn.disabled).toBe(true);
    expect(sessionMissingBtn.textContent).toContain('workspace.session_missing');
    fireEvent.click(sessionMissingBtn);
    expect(onSelectWorkspaceTab).not.toHaveBeenCalled();

    const failedTargetBtn = screen.getByTestId(`share-target-workspace-tab-${tabsWithMissing[1]!.tabId}`) as HTMLButtonElement;
    expect(failedTargetBtn.disabled).toBe(true);
    expect(failedTargetBtn.textContent).toContain('workspace.session_missing');
    fireEvent.click(failedTargetBtn);
    expect(onSelectWorkspaceTab).not.toHaveBeenCalled();
  });

  it('defaults to Workspace Aggregate in App when active, resets source per payload, preserves aggregate view and single-server memory', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: {
        id: `att-${serverId}-${file.name}`,
        daemonPath: `/tmp/uploads/${serverId}/${file.name}`,
        serverId,
      },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({
      id: 'user-1',
      is_admin: true,
      display_name: 'Ada',
      username: 'ada',
      has_password: true,
    });

    const now = Date.now();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
            { id: 'srv-2', name: 'Gamma Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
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
              agent_type: 'codex-sdk',
              state: 'idle',
              project_dir: '/work/alpha',
              runtime_type: 'transport',
              label: 'Alpha Brain',
            },
            {
              name: 'deck_beta_brain',
              project_name: 'Beta',
              role: 'brain',
              agent_type: 'codex-sdk',
              state: 'idle',
              project_dir: '/work/beta',
              runtime_type: 'transport',
              label: 'Beta Brain',
            },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            {
              name: 'deck_gamma_brain',
              project_name: 'Gamma',
              role: 'brain',
              agent_type: 'codex-sdk',
              state: 'idle',
              project_dir: '/work/gamma',
              runtime_type: 'transport',
              label: 'Gamma Brain',
            },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    window.history.replaceState(null, '', '/');

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    writeServerSession('srv-1', 'deck_beta_brain');
    writeServerSession('srv-2', 'deck_other_brain');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Gamma Server', label: 'Gamma Brain', project: 'Gamma', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const f1 = new File(['p1'], 'ws-one.txt', { type: 'text/plain' });
    const f2 = new File(['p2'], 'ws-two.txt', { type: 'text/plain' });

    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-pay-1', files: [f1], text: 'first ws' });
      shareReceiverProbe.listener?.({ id: 'ws-pay-2', files: [f2], text: 'second ws' });
    });

    // Modal defaults to Workspace Aggregate for payload #1
    const sel1 = (await screen.findByTestId('share-target-server-select')) as HTMLSelectElement;
    expect(Array.from(sel1.options).map((o) => o.value)).toContain(WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID);
    expect(sel1.value).toBe(WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID);

    // Switch payload #1 to single-server mode ('srv-1') then dismiss payload #1
    await act(async () => {
      fireEvent.change(sel1, { target: { value: 'srv-1' } });
    });
    expect((screen.getByTestId('share-target-server-select') as HTMLSelectElement).value).toBe('srv-1');
    await act(async () => {
      fireEvent.click(screen.getByTestId('share-target-cancel'));
    });

    // Payload #2 resets cleanly back to Workspace Aggregate default!
    const sel2 = (await screen.findByTestId('share-target-server-select')) as HTMLSelectElement;
    expect(sel2.value).toBe(WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID);

    // Pick cross-server Workspace Aggregate tab srv-2 / deck_gamma_brain
    const gammaTabId = `${encodeURIComponent('srv-2')}::${encodeURIComponent('deck_gamma_brain')}`;
    const gammaWsBtn = await screen.findByTestId(`share-target-workspace-tab-${gammaTabId}`);
    await act(async () => {
      fireEvent.click(gammaWsBtn);
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-2',
      file: f2,
    });
    // Workspace Aggregate mode stayed active and single-server memories on both servers were NOT overwritten
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
    expect(readServerSession('srv-1')).toBe('deck_beta_brain');
    expect(readServerSession('srv-2')).toBe('deck_other_brain');
  });

  it('exits Workspace Aggregate cleanly when confirming a non-Workspace same-server session, preserves Workspace on browse-cancel, and handles mixed queue', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: {
        id: `att-${serverId}-${file.name}`,
        daemonPath: `/tmp/uploads/${serverId}/${file.name}`,
        serverId,
      },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({
      id: 'user-1',
      is_admin: true,
      display_name: 'Ada',
      username: 'ada',
      has_password: true,
    });

    const now = Date.now();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
            { id: 'srv-2', name: 'Gamma Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
            { name: 'deck_beta_brain', project_name: 'Beta', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/beta', runtime_type: 'transport', label: 'Beta Brain' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            { name: 'deck_gamma_brain', project_name: 'Gamma', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/gamma', runtime_type: 'transport', label: 'Gamma Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    writeServerSession('srv-1', 'deck_alpha_brain');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Gamma Server', label: 'Gamma Brain', project: 'Gamma', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const browseFile = new File(['browse'], 'browse.txt', { type: 'text/plain' });
    const betaFile = new File(['beta'], 'beta.txt', { type: 'text/plain' });

    // 1. Browsing another server (srv-2) and cancelling must NOT exit Workspace Aggregate or bounce mid-modal
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-browse-cancel', files: [browseFile], text: 'cancel me' });
    });
    const browseSel = (await screen.findByTestId('share-target-server-select')) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(browseSel, { target: { value: 'srv-2' } });
    });
    await screen.findByTestId('share-target-session-deck_gamma_brain');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect((screen.getByTestId('share-target-server-select') as HTMLSelectElement).value).toBe('srv-2');
    await act(async () => {
      fireEvent.click(screen.getByTestId('share-target-cancel'));
    });
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
    expect(uploadFileWithDirectFallbackMock).not.toHaveBeenCalled();

    // 2. Confirming non-Workspace same-server session Beta exits Workspace Aggregate cleanly and uploads ONCE with no bounce
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-to-beta', files: [betaFile], text: 'to beta' });
    });
    const selBeta = (await screen.findByTestId('share-target-server-select')) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(selBeta, { target: { value: 'srv-1' } });
    });
    const betaBtn = await screen.findByTestId('share-target-session-deck_beta_brain');
    await act(async () => {
      fireEvent.click(betaBtn);
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-1',
      file: betaFile,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBeNull();
    expect(screen.getByTestId('session-pane-deck_beta_brain')).toBeDefined();
    expect(readServerSession('srv-1')).toBe('deck_beta_brain');
    expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);

    // 3. Mixed queue: single-server payload #1 queued behind gated hydration, then Workspace payload #2 on srv-2/Gamma
    composerHydrationGate.ready = false;
    const mixedOne = new File(['m1'], 'mixed-1.txt', { type: 'text/plain' });
    const mixedTwo = new File(['m2'], 'mixed-2.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'mixed-single', files: [mixedOne], text: 'single first' });
      shareReceiverProbe.listener?.({ id: 'mixed-ws', files: [mixedTwo], text: 'ws second' });
    });
    const mixedBtn1 = await screen.findByTestId('share-target-session-deck_beta_brain');
    await act(async () => {
      fireEvent.click(mixedBtn1);
    });
    const mixedSel2 = (await screen.findByTestId('share-target-server-select')) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(mixedSel2, { target: { value: WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID } });
    });
    const gammaTabId = `${encodeURIComponent('srv-2')}::${encodeURIComponent('deck_gamma_brain')}`;
    const gammaWsBtn = await screen.findByTestId(`share-target-workspace-tab-${gammaTabId}`);
    await act(async () => {
      fireEvent.click(gammaWsBtn);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('hydrate-deck_beta_brain'));
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(3);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[1]?.[0]).toMatchObject({ serverId: 'srv-1', file: mixedOne });
    expect(uploadFileWithDirectFallbackMock.mock.calls[2]?.[0]).toMatchObject({ serverId: 'srv-2', file: mixedTwo });
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
  });

  it('delivers to a real shared-in Workspace Aggregate tab via openSharedEntry without touching single-server memory', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    const now = Date.now();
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
      server: { id: 'srv-shared-x', name: 'Shared Server X', status: 'online', lastHeartbeatAt: now },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-x'],
        primaryShareId: 'share-x',
        authorizedAt: now,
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

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: {
        id: `att-${serverId}-${file.name}`,
        daemonPath: `/tmp/uploads/${serverId}/${file.name}`,
        serverId,
      },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    writeServerSession('srv-1', 'deck_alpha_single');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-shared-x', sessionName: 'deck_x_brain', serverName: 'Shared Server X', label: 'Shared Tab X', project: 'Shared', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(discoverSharedEntriesMock).toHaveBeenCalled();
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const sharedFile = new File(['shared-ws'], 'shared-ws.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-shared-delivery', files: [sharedFile], text: 'hello shared ws' });
    });

    const sharedTabId = `${encodeURIComponent('srv-shared-x')}::${encodeURIComponent('deck_x_brain')}`;
    const sharedBtn = await screen.findByTestId(`share-target-workspace-tab-${sharedTabId}`);
    await act(async () => {
      fireEvent.click(sharedBtn);
    });

    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledWith(
        {
          kind: 'main',
          serverId: 'srv-shared-x',
          sessionName: 'deck_x_brain',
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-shared-x',
      file: sharedFile,
    });
    expect(sessionStorage.getItem('rcc_draft_srv-shared-x:session:deck_x_brain')).toBe('hello shared ws');
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
    expect(readServerSession('srv-1')).toBe('deck_alpha_single');
  });

  it('recovers queued Workspace uploads on async 403 or removed target with staged files intact and lets subsequent valid uploads proceed', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    const now = Date.now();
    const sharedEntry = {
      id: 'share-deny',
      serverId: 'srv-shared-deny',
      serverName: 'Denied Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Denied Tab',
      target: { kind: 'main', serverId: 'srv-shared-deny', sessionName: 'deck_deny_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    const apiMod = await import('../../src/api.js');
    openSharedEntryMock.mockRejectedValue(new (apiMod.ApiError)(403, { error: 'forbidden' }));

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: {
        id: `att-${serverId}-${file.name}`,
        daemonPath: `/tmp/uploads/${serverId}/${file.name}`,
        serverId,
      },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
            { id: 'srv-2', name: 'Gamma Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            { name: 'deck_gamma_brain', project_name: 'Gamma', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/gamma', runtime_type: 'transport', label: 'Gamma Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-shared-deny', sessionName: 'deck_deny_brain', serverName: 'Denied Shared Server', label: 'Denied Tab', project: 'Shared', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Gamma Server', label: 'Gamma Brain', project: 'Gamma', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(discoverSharedEntriesMock).toHaveBeenCalled();
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    // 1. Async 403 recovery: payload #1 targets denied shared tab behind valid payload #2 on Gamma
    const denyFile = new File(['deny-bytes'], 'deny-keep.txt', { type: 'text/plain' });
    const gammaFile = new File(['gamma-bytes'], 'gamma-next.txt', { type: 'text/plain' });
    const releaseMock = vi.fn(async () => ({ released: 1 }));
    const denyPlugin: ShareReceiverPluginContract = {
      consumePendingShares: vi.fn(async () => ({ items: [] })),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
      releaseSharedFiles: releaseMock,
      readSharedFileChunk: vi.fn(async () => ({ base64: Buffer.from('ok').toString('base64'), bytesRead: 2, eof: true })),
    };
    const stagedDeny = createStagedSharedFile({
      fileId: 'cccccccc-1111-4111-8111-111111111111',
      name: 'deny-keep.txt',
      mimeType: 'text/plain',
      size: denyFile.size,
    }, denyPlugin)!;

    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-403-pay', files: [stagedDeny], text: 'keep me' });
      shareReceiverProbe.listener?.({ id: 'ws-gamma-next', files: [gammaFile], text: 'deliver gamma' });
    });

    const denyTabId = `${encodeURIComponent('srv-shared-deny')}::${encodeURIComponent('deck_deny_brain')}`;
    const gammaTabId = `${encodeURIComponent('srv-2')}::${encodeURIComponent('deck_gamma_brain')}`;
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${denyTabId}`));
    });
    // Also confirm payload #2 for valid Gamma while payload #1's 403 is settling (or right after)
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${gammaTabId}`));
    });

    // After 403, payload #1 is ejected and restored to the modal with staged file intact (releaseMock NOT called!)
    const recoveredModal = await screen.findByTestId('share-target-modal');
    expect(recoveredModal.textContent).toContain('deny-keep.txt');
    expect(recoveredModal.textContent).toContain('keep me');
    expect(releaseMock).not.toHaveBeenCalled();
    expect(uploadFileWithDirectFallbackMock).not.toHaveBeenCalled();

    // Denied tab is now disabled in the recovered modal
    expect((screen.getByTestId(`share-target-workspace-tab-${denyTabId}`) as HTMLButtonElement).disabled).toBe(true);

    // Dismissing recovered payload #1 releases its staged file and lets queued valid payload #2 proceed to Gamma
    await act(async () => {
      fireEvent.click(screen.getByTestId('share-target-cancel'));
    });

    await waitFor(() => {
      expect(releaseMock).toHaveBeenCalledWith({ fileIds: ['cccccccc-1111-4111-8111-111111111111'] });
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-2',
      file: gammaFile,
    });
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');

    // 2. Removed target while queued (hydration gated): ejects and restores payload with staged file intact
    composerHydrationGate.ready = false;
    const removedFile = new File(['rm'], 'removed-target.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-removed-queued', files: [removedFile], text: 'target removed' });
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${gammaTabId}`));
    });
    expect(screen.queryByTestId('share-target-modal')).toBeNull();

    // Remove Gamma from workspace_aggregate_v1 while upload is still queued
    await act(async () => {
      updateSeededSyncedPref('workspace_aggregate_v1', {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        ],
      });
    });

    const restoredRemoved = await screen.findByTestId('share-target-modal');
    expect(restoredRemoved.textContent).toContain('removed-target.txt');
    expect(restoredRemoved.textContent).toContain('target removed');
    expect((screen.getByTestId('share-target-server-select') as HTMLSelectElement).value).toBe(WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID);
  });

  it('closes Task Mode when confirming the currently-active Workspace tab and disables online sessionMissing tabs in App', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: { id: `att-${serverId}-${file.name}`, daemonPath: `/tmp/uploads/${serverId}/${file.name}`, serverId },
      mode: 'relay',
    }));

    const now = Date.now();
    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-1', sessionName: 'deck_gone_brain', serverName: 'Alpha Server', label: 'Gone Brain', project: 'Gone', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    // Open Task Mode overlay
    const taskModeBtn = await screen.findByTestId('desktop-task-mode-btn');
    await act(async () => {
      fireEvent.click(taskModeBtn);
    });
    expect(taskModeBtn.getAttribute('aria-pressed')).toBe('true');

    // Receive share: online sessionMissing tab is disabled; confirming active tab closes Task Mode and uploads
    const f = new File(['tm'], 'from-task-mode.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-task-mode', files: [f], text: 'task mode note' });
    });

    const goneTabId = `${encodeURIComponent('srv-1')}::${encodeURIComponent('deck_gone_brain')}`;
    const alphaTabId = `${encodeURIComponent('srv-1')}::${encodeURIComponent('deck_alpha_brain')}`;
    const goneBtn = (await screen.findByTestId(`share-target-workspace-tab-${goneTabId}`)) as HTMLButtonElement;
    expect(goneBtn.disabled).toBe(true);
    expect(goneBtn.textContent).toContain('workspace.session_missing');

    await act(async () => {
      fireEvent.click(screen.getByTestId(`share-target-workspace-tab-${alphaTabId}`));
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({ serverId: 'srv-1', file: f });
    expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
  });

  it('recovers a single share on shared-in 403 after opening once (no retry loop) and preserves staged files', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    const now = Date.now();
    const sharedEntry = {
      id: 'share-single-deny',
      serverId: 'srv-shared-deny',
      serverName: 'Denied Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Denied Tab',
      target: { kind: 'main', serverId: 'srv-shared-deny', sessionName: 'deck_deny_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    const apiMod = await import('../../src/api.js');
    openSharedEntryMock.mockRejectedValue(new (apiMod.ApiError)(403, { error: 'forbidden' }));

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: { id: `att-${serverId}-${file.name}`, daemonPath: `/tmp/uploads/${serverId}/${file.name}`, serverId },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
            { id: 'srv-2', name: 'Gamma Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            { name: 'deck_gamma_brain', project_name: 'Gamma', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/gamma', runtime_type: 'transport', label: 'Gamma Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-shared-deny', sessionName: 'deck_deny_brain', serverName: 'Denied Shared Server', label: 'Denied Tab', project: 'Shared', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Gamma Server', label: 'Gamma Brain', project: 'Gamma', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(discoverSharedEntriesMock).toHaveBeenCalled();
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const releaseMock = vi.fn(async () => ({ released: 1 }));
    const plugin: ShareReceiverPluginContract = {
      consumePendingShares: vi.fn(async () => ({ items: [] })),
      addListener: vi.fn(async () => ({ remove: async () => {} })),
      releaseSharedFiles: releaseMock,
      readSharedFileChunk: vi.fn(async () => ({ base64: Buffer.from('ok').toString('base64'), bytesRead: 2, eof: true })),
    };
    const stagedSingle = createStagedSharedFile({
      fileId: 'dddddddd-1111-4111-8111-111111111111',
      name: 'deny-single.txt',
      mimeType: 'text/plain',
      size: 6,
    }, plugin)!;

    // Only ONE share in flight (no second modal to suppress effect re-entry!)
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-single-403', files: [stagedSingle], text: 'single 403' });
    });

    const denyTabId = `${encodeURIComponent('srv-shared-deny')}::${encodeURIComponent('deck_deny_brain')}`;
    const gammaTabId = `${encodeURIComponent('srv-2')}::${encodeURIComponent('deck_gamma_brain')}`;
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${denyTabId}`));
    });

    const recoveredModal = await screen.findByTestId('share-target-modal');
    expect(recoveredModal.textContent).toContain('deny-single.txt');
    expect(recoveredModal.textContent).toContain('single 403');
    // Settle briefly and verify openSharedEntry was called EXACTLY ONCE (no retry loop!)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).not.toHaveBeenCalled();
    expect(uploadFileWithDirectFallbackMock).not.toHaveBeenCalled();
    expect((screen.getByTestId(`share-target-workspace-tab-${denyTabId}`) as HTMLButtonElement).disabled).toBe(true);

    // Re-pick valid Gamma tab -> uploads cleanly once and releases staged file
    await act(async () => {
      fireEvent.click(screen.getByTestId(`share-target-workspace-tab-${gammaTabId}`));
    });
    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-2',
      file: stagedSingle,
    });
    expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
  });

  it('clears an unrelated failed Workspace view when re-picking the already-active Alpha tab after 403 recovery', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    const now = Date.now();
    const sharedEntry = {
      id: 'share-deny-alpha',
      serverId: 'srv-shared-deny',
      serverName: 'Denied Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Denied Tab',
      target: { kind: 'main', serverId: 'srv-shared-deny', sessionName: 'deck_deny_brain' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);
    const apiMod = await import('../../src/api.js');
    openSharedEntryMock.mockRejectedValue(new (apiMod.ApiError)(403, { error: 'forbidden' }));

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: { id: `att-${serverId}-${file.name}`, daemonPath: `/tmp/uploads/${serverId}/${file.name}`, serverId },
      mode: 'relay',
    }));

    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-shared-deny', sessionName: 'deck_deny_brain', serverName: 'Denied Shared Server', label: 'Denied Tab', project: 'Shared', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(discoverSharedEntriesMock).toHaveBeenCalled();
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const firstFile = new File(['recover-alpha'], 'recover-alpha.txt', { type: 'text/plain' });
    const secondFile = new File(['second-alpha'], 'second-alpha.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-403-alpha', files: [firstFile], text: 'alpha recovered' });
      shareReceiverProbe.listener?.({ id: 'ws-second-alpha', files: [secondFile], text: 'alpha second' });
    });

    const denyTabId = `${encodeURIComponent('srv-shared-deny')}::${encodeURIComponent('deck_deny_brain')}`;
    const alphaTabId = `${encodeURIComponent('srv-1')}::${encodeURIComponent('deck_alpha_brain')}`;

    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${denyTabId}`));
    });
    // Re-pick the already-active Alpha tab while workspaceFailedTarget is STILL Deny (and modal #2 is waiting!)
    await waitFor(() => {
      expect(openSharedEntryMock).toHaveBeenCalledTimes(1);
      expect((screen.getByTestId(`share-target-workspace-tab-${denyTabId}`) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId('share-target-modal').textContent).toContain('recover-alpha.txt');
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId(`share-target-workspace-tab-${alphaTabId}`));
    });
    // Close second share
    await act(async () => {
      fireEvent.click(screen.getByTestId('share-target-cancel'));
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-1',
      file: firstFile,
    });
    expect(sessionStorage.getItem('rcc_draft_srv-1:session:deck_alpha_brain')).toBe('alpha recovered');
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
  });

  it('closes Task Mode when confirming single-server target (immediate and queued replay) so composer mounts and uploads once', async () => {
    composerHydrationGate.ready = true;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: { id: `att-${serverId}-${file.name}`, daemonPath: `/tmp/uploads/${serverId}/${file.name}`, serverId },
      mode: 'relay',
    }));

    const now = Date.now();
    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    // Open Task Mode overlay
    const taskModeBtn = await screen.findByTestId('desktop-task-mode-btn');
    await act(async () => {
      fireEvent.click(taskModeBtn);
    });
    expect(taskModeBtn.getAttribute('aria-pressed')).toBe('true');

    // 1. Immediate single-server confirm from Workspace + Task Mode
    const srvFile1 = new File(['srv-tm-1'], 'srv-tm-1.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'srv-tm-1', files: [srvFile1], text: 'single from tm' });
    });
    const sel = (await screen.findByTestId('share-target-server-select')) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(sel, { target: { value: 'srv-1' } });
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId('share-target-session-deck_alpha_brain'));
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({ serverId: 'srv-1', file: srvFile1 });
    expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBeNull();
    expect(sessionStorage.getItem('rcc_draft_srv-1:session:deck_alpha_brain')).toBe('single from tm');

    // 2. Queued single-server replay while Task Mode is reopened before hydration releases
    composerHydrationGate.ready = false;
    const queuedOne = new File(['q1'], 'q1.txt', { type: 'text/plain' });
    const queuedTwo = new File(['q2'], 'q2.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'q-tm-1', files: [queuedOne], text: 'q1' });
      shareReceiverProbe.listener?.({ id: 'q-tm-2', files: [queuedTwo], text: 'q2' });
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId('share-target-session-deck_alpha_brain'));
    });
    // Open Task Mode while q-tm-2's modal is still open (pauses queue replay until confirmed)
    await act(async () => {
      fireEvent.click(screen.getByTestId('desktop-task-mode-btn'));
    });
    expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      fireEvent.click(await screen.findByTestId('share-target-session-deck_alpha_brain'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('false');
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('hydrate-deck_alpha_brain'));
    });

    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(3);
    });
    expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('false');
    expect(uploadFileWithDirectFallbackMock.mock.calls[1]?.[0]).toMatchObject({ serverId: 'srv-1', file: queuedOne });
    expect(uploadFileWithDirectFallbackMock.mock.calls[2]?.[0]).toMatchObject({ serverId: 'srv-1', file: queuedTwo });
  });

  it('closes Task Mode and delivers queued Workspace shares even after launchKey was set or skipped while hydration was gated', async () => {
    composerHydrationGate.ready = false;
    shareReceiverProbe.listener = null;
    wsSendSessionCommandMock.mockReset();
    wsSendMock.mockReset();

    uploadFileWithDirectFallbackMock.mockImplementation(async ({ file, serverId }: { file: File; serverId: string }) => ({
      attachment: { id: `att-${serverId}-${file.name}`, daemonPath: `/tmp/uploads/${serverId}/${file.name}`, serverId },
      mode: 'relay',
    }));

    const now = Date.now();
    fetchMeMock.mockResolvedValue({ id: 'user-1', is_admin: true, display_name: 'Ada', username: 'ada', has_password: true });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
            { id: 'srv-2', name: 'Gamma Server', status: 'online', lastHeartbeatAt: now, createdAt: now, daemonVersion: '2026.5.11' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'Alpha', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/alpha', runtime_type: 'transport', label: 'Alpha Brain' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            { name: 'deck_gamma_brain', project_name: 'Gamma', role: 'brain', agent_type: 'codex-sdk', state: 'idle', project_dir: '/work/gamma', runtime_type: 'transport', label: 'Gamma Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_workspace_aggregate_active_v1:user-1', '1');
    localStorage.setItem(
      'rcc_workspace_aggregate_target_v1:user-1',
      JSON.stringify({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' }),
    );
    seededSyncedPrefs.set('workspace_aggregate_v1', {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha Brain', project: 'Alpha', agentType: 'codex-sdk', addedAt: now },
        { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Gamma Server', label: 'Gamma Brain', project: 'Gamma', agentType: 'codex-sdk', addedAt: now },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(shareReceiverProbe.listener).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeDefined();
    });

    const alphaTabId = `${encodeURIComponent('srv-1')}::${encodeURIComponent('deck_alpha_brain')}`;
    const gammaTabId = `${encodeURIComponent('srv-2')}::${encodeURIComponent('deck_gamma_brain')}`;

    // 1. Same active Workspace tab (no navigation launched): confirm first -> open Task Mode -> confirm second -> hydrate
    const first = new File(['ws-first'], 'ws-first.txt', { type: 'text/plain' });
    const second = new File(['ws-second'], 'ws-second.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-tm-first', files: [first], text: 'ws first' });
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${alphaTabId}`));
    });
    expect(screen.queryByTestId('share-target-modal')).toBeNull();
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-pending-upload-id')).toBe('ws-tm-first');

    await act(async () => {
      fireEvent.click(screen.getByTestId('desktop-task-mode-btn'));
    });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-tm-second', files: [second], text: 'ws second' });
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${alphaTabId}`));
    });
    expect(screen.queryByTestId('share-target-modal')).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('false');
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('hydrate-deck_alpha_brain'));
    });
    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(2);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[0]?.[0]).toMatchObject({ serverId: 'srv-1', file: first });
    expect(uploadFileWithDirectFallbackMock.mock.calls[1]?.[0]).toMatchObject({ serverId: 'srv-1', file: second });
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');

    // 2. Cross-tab navigation (launchKey IS set): confirm navFirst to Gamma -> arrives gated -> open Task Mode while navSecond modal open -> confirm navSecond -> Task Mode closes and both deliver
    composerHydrationGate.ready = false;
    const navFirst = new File(['nav-1'], 'nav-1.txt', { type: 'text/plain' });
    const navSecond = new File(['nav-2'], 'nav-2.txt', { type: 'text/plain' });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-nav-first', files: [navFirst], text: 'nav first' });
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${gammaTabId}`));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-pending-upload-id')).toBe('ws-nav-first');
    });
    await act(async () => {
      shareReceiverProbe.listener?.({ id: 'ws-nav-second', files: [navSecond], text: 'nav second' });
    });
    await screen.findByTestId('share-target-modal');
    await act(async () => {
      fireEvent.click(screen.getByTestId('desktop-task-mode-btn'));
    });
    expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      fireEvent.click(await screen.findByTestId(`share-target-workspace-tab-${gammaTabId}`));
    });
    await waitFor(() => {
      expect(screen.getByTestId('desktop-task-mode-btn').getAttribute('aria-pressed')).toBe('false');
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('hydrate-deck_gamma_brain'));
    });
    await waitFor(() => {
      expect(uploadFileWithDirectFallbackMock).toHaveBeenCalledTimes(4);
    });
    expect(uploadFileWithDirectFallbackMock.mock.calls[2]?.[0]).toMatchObject({ serverId: 'srv-2', file: navFirst });
    expect(uploadFileWithDirectFallbackMock.mock.calls[3]?.[0]).toMatchObject({ serverId: 'srv-2', file: navSecond });
    expect(localStorage.getItem('rcc_workspace_aggregate_active_v1:user-1')).toBe('1');
  });
});
