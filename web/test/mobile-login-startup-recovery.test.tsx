/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const {
  nativeState,
  prefsStore,
  prefsBehavior,
  pushListeners,
  bgPushListeners,
  bgPushStartMock,
  bgPushStopMock,
  bgPushStatusMock,
  pushRegisterMock,
  pushListenerRemoveMock,
  appListeners,
  updaterMocks,
  wsInstances,
  fetchMock,
  reloadMock,
  fetchCalls,
} = vi.hoisted(() => ({
  nativeState: {
    isNative: false,
    platform: 'web' as 'web' | 'ios' | 'android',
    speechAvailable: false,
  },
  prefsStore: new Map<string, string>(),
  prefsBehavior: {
    hangGet: false,
    hangSet: false,
    hangRemove: false,
    hangGetPredicate: null as ((key: string) => boolean) | null,
    getImpl: null as ((key: string) => Promise<string | null>) | null,
    setImpl: null as ((key: string, value: string) => Promise<void>) | null,
    removeImpl: null as ((key: string) => Promise<void>) | null,
  },
  pushListeners: {} as Record<string, (payload: unknown) => unknown>,
  bgPushListeners: {} as Record<string, (payload: unknown) => unknown>,
  bgPushStartMock: vi.fn(async () => ({ started: true })),
  bgPushStopMock: vi.fn(async () => undefined),
  bgPushStatusMock: vi.fn(async () => ({ running: false })),
  pushRegisterMock: vi.fn(async () => undefined),
  pushListenerRemoveMock: vi.fn(async () => undefined),
  appListeners: {} as Record<string, (payload: unknown) => unknown>,
  updaterMocks: {
    notifyAppReady: vi.fn(async () => undefined),
    current: vi.fn(async () => ({ bundle: { id: 'builtin', version: '' } })),
    getNextBundle: vi.fn(async () => null),
    getFailedUpdate: vi.fn(async () => null),
    setMultiDelay: vi.fn(async () => undefined),
    cancelDelay: vi.fn(async () => undefined),
    next: vi.fn(async () => undefined),
    set: vi.fn(async () => undefined),
    reset: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  },
  wsInstances: [] as Array<{
    serverId: string | undefined;
    accountUserId: string | null | undefined;
    disconnected: boolean;
    connected: boolean;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    emitMessage: (msg: Record<string, unknown>) => void;
    messageHandlers: Array<(msg: Record<string, unknown>) => void>;
  }>,
  fetchMock: vi.fn(),
  reloadMock: vi.fn(),
  fetchCalls: [] as Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
    credentials?: RequestCredentials;
    signal?: AbortSignal;
  }>,
}));

const stableT = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT, i18n: { language: 'zh-CN', changeLanguage: vi.fn() } }),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeState.isNative,
    getPlatform: () => nativeState.platform,
    isPluginAvailable: (name: string) => name === 'BackgroundPush' || (nativeState.speechAvailable && name === 'SpeechRecognition'),
  },
  registerPlugin: vi.fn(() => ({
    start: bgPushStartMock,
    stop: bgPushStopMock,
    getStatus: bgPushStatusMock,
    requestNotificationPermission: vi.fn(async () => ({ granted: true })),
    consumePendingNotification: vi.fn(async () => null),
    addListener: vi.fn((eventName: string, handler: (payload: unknown) => unknown) => {
      bgPushListeners[eventName] = handler;
      return Promise.resolve({ remove: vi.fn(async () => { delete bgPushListeners[eventName]; }) });
    }),
  })),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => {
      if (prefsBehavior.getImpl) {
        return { value: await prefsBehavior.getImpl(key) };
      }
      if (prefsBehavior.hangGet || prefsBehavior.hangGetPredicate?.(key)) {
        return await new Promise<{ value: string | null }>(() => {});
      }
      return { value: prefsStore.get(key) ?? null };
    }),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      if (prefsBehavior.setImpl) {
        return await prefsBehavior.setImpl(key, value);
      }
      if (prefsBehavior.hangSet) {
        return await new Promise<void>(() => {});
      }
      prefsStore.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      if (prefsBehavior.removeImpl) {
        return await prefsBehavior.removeImpl(key);
      }
      if (prefsBehavior.hangRemove) {
        return await new Promise<void>(() => {});
      }
      prefsStore.delete(key);
    }),
  },
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      return Promise.resolve({
        remove: vi.fn(async () => {
          delete pushListeners[eventName];
          await pushListenerRemoveMock();
        }),
      });
    }),
    checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
    register: () => pushRegisterMock(),
    requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
  },
}));

vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: vi.fn(async () => undefined), setBackgroundColor: vi.fn(async () => undefined) },
  Style: { Dark: 'DARK' },
}));
vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn(async () => undefined) } }));
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn((eventName: string, handler: (payload: unknown) => unknown) => {
      appListeners[eventName] = handler;
      return Promise.resolve({ remove: vi.fn(async () => { delete appListeners[eventName]; }) });
    }),
    getLaunchUrl: vi.fn(async () => null),
  },
}));
vi.mock('@capacitor/browser', () => ({
  Browser: {
    open: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  },
}));
vi.mock('@capacitor-community/keep-awake', () => ({
  KeepAwake: {
    keepAwake: vi.fn(async () => undefined),
    allowSleep: vi.fn(async () => undefined),
    isSupported: vi.fn(async () => ({ isSupported: false })),
    isKeptAwake: vi.fn(async () => ({ isKeptAwake: false })),
  },
}));
vi.mock('@capgo/capacitor-speech-recognition', () => ({
  SpeechRecognition: {
    available: vi.fn(async () => ({ available: false })),
    checkPermissions: vi.fn(async () => ({ speechRecognition: 'denied' })),
    requestPermissions: vi.fn(async () => ({ speechRecognition: 'denied' })),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
    removeAllListeners: vi.fn(async () => undefined),
  },
}));
vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: {
    notifyAppReady: (...args: unknown[]) => updaterMocks.notifyAppReady(...args),
    current: (...args: unknown[]) => updaterMocks.current(...args),
    getNextBundle: (...args: unknown[]) => updaterMocks.getNextBundle(...args),
    getFailedUpdate: (...args: unknown[]) => updaterMocks.getFailedUpdate(...args),
    setMultiDelay: (...args: unknown[]) => updaterMocks.setMultiDelay(...args),
    cancelDelay: (...args: unknown[]) => updaterMocks.cancelDelay(...args),
    next: (...args: unknown[]) => updaterMocks.next(...args),
    set: (...args: unknown[]) => updaterMocks.set(...args),
    reset: (...args: unknown[]) => updaterMocks.reset(...args),
    delete: (...args: unknown[]) => updaterMocks.delete(...args),
  },
}));

vi.mock('../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    serverId: string | undefined;
    accountUserId: string | null | undefined;
    disconnected = false;
    connected = true;
    connectionAttemptInFlight = false;
    messageHandlers: Array<(msg: Record<string, unknown>) => void> = [];
    sessionHandlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
    connect = vi.fn(() => { this.disconnected = false; this.connected = true; });
    disconnect = vi.fn(() => { this.disconnected = true; this.connected = false; });
    notifyForegrounded = vi.fn();
    notifyBackgrounded = vi.fn();
    resumeConnection = vi.fn();
    closeMachineTerminal = vi.fn(() => true);
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
    getExplicitAccountUserId = () => this.accountUserId;
    onMessage = vi.fn((fn: (msg: Record<string, unknown>) => void) => {
      this.messageHandlers.push(fn);
      return () => {
        const idx = this.messageHandlers.indexOf(fn);
        if (idx >= 0) this.messageHandlers.splice(idx, 1);
      };
    });
    onSessionMessage = vi.fn(() => () => {});
    onLatency = vi.fn(() => () => {});
    onPongLiveness = vi.fn(() => () => {});
    requestSessionList = vi.fn();
    getDaemonCapabilitySnapshot = vi.fn(() => null);
    onDaemonCapabilitySnapshot = vi.fn(() => () => {});
    p2pListDiscussions = vi.fn();
    p2pStatus = vi.fn();
    discussionList = vi.fn();
    subscribeTerminal = vi.fn();
    unsubscribeTerminal = vi.fn();
    sendResize = vi.fn();
    send = vi.fn();
    emitMessage = (msg: Record<string, unknown>) => {
      for (const fn of [...this.messageHandlers]) fn(msg);
    };
    constructor(_baseUrl?: string, serverId?: string, options?: { accountUserId?: string | null }) {
      this.serverId = serverId;
      this.accountUserId = options?.accountUserId;
      wsInstances.push(this);
    }
  },
}));

vi.mock('../src/hooks/useProviderStatus.js', () => ({
  useProviderStatus: () => ({ statuses: {}, refresh: vi.fn() }),
}));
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
  };
});
vi.mock('../src/watch-bridge.js', () => ({
  onWatchCommand: vi.fn(async () => vi.fn()),
  resolveWatchApiKey: vi.fn(async () => null),
  syncSnapshotToWatch: vi.fn(async () => undefined),
}));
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

vi.mock('../src/pages/DashboardPage.js', () => ({
  DashboardPage: ({ servers }: { servers?: Array<{ id: string }> }) => (
    <div data-testid="dashboard-page" data-server-count={String(servers?.length ?? 0)} />
  ),
}));
vi.mock('../src/components/ErrorBoundary.js', () => ({ ErrorBoundary: ({ children }: any) => children }));
vi.mock('../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../src/components/ServerIconBar.js', () => ({ ServerIconBar: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div data-testid="sidebar">{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => <div data-testid="session-tree" /> }));
vi.mock('../src/components/SessionTabs.js', () => ({ SessionTabs: () => <div data-testid="session-tabs" /> }));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ session }: any) => <div data-testid={`session-pane-${session.name}`} />,
}));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: () => <div data-testid="subsession-bar" />,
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
vi.mock('../src/components/DownloadTransferCenter.js', () => ({ DownloadTransferCenter: () => null }));
vi.mock('../src/components/CloudDocsPanel.js', () => ({ CloudDocsPanel: () => null }));
vi.mock('../src/components/pinnedPanelTypes.js', () => ({
  LOCAL_WEB_PREVIEW_PANEL_TYPE: 'local-web-preview',
  SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE: 'shared-context-diagnostics',
  SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE: 'shared-context-management',
}));

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushDynamicImportsUntil(predicate: () => boolean, maxRounds = 6): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(100);
    });
    if (predicate()) return;
  }
}

function headersToRecord(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => { out[k.toLowerCase()] = v; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k.toLowerCase()] = v;
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

const mockCapacitorIsNative = () => nativeState.isNative;
const frozenCapacitorMock = Object.freeze({
  isNativePlatform: mockCapacitorIsNative,
  getPlatform: () => nativeState.platform,
  isPluginAvailable: (name: string) => name === 'BackgroundPush' || (nativeState.speechAvailable && name === 'SpeechRecognition'),
});

describe('Mobile click-1 login & launch/resume hang regressions', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    nativeState.isNative = false;
    nativeState.platform = 'web';
    nativeState.speechAvailable = false;
    delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    prefsBehavior.hangGet = false;
    prefsBehavior.hangSet = false;
    prefsBehavior.hangRemove = false;
    prefsBehavior.hangGetPredicate = null;
    prefsBehavior.getImpl = null;
    prefsBehavior.setImpl = null;
    prefsBehavior.removeImpl = null;
    prefsStore.clear();
    bgPushStartMock.mockImplementation(async () => ({ started: true }));
    bgPushStopMock.mockImplementation(async () => undefined);
    bgPushStatusMock.mockImplementation(async () => ({ running: false }));
    updaterMocks.notifyAppReady.mockImplementation(async () => undefined);
    updaterMocks.current.mockImplementation(async () => ({ bundle: { id: 'builtin', version: '' } }));
    updaterMocks.getNextBundle.mockImplementation(async () => null);
    updaterMocks.getFailedUpdate.mockImplementation(async () => null);
    updaterMocks.setMultiDelay.mockImplementation(async () => undefined);
    updaterMocks.cancelDelay.mockImplementation(async () => undefined);
    updaterMocks.next.mockImplementation(async () => undefined);
    updaterMocks.set.mockImplementation(async () => undefined);
    updaterMocks.reset.mockImplementation(async () => undefined);
    updaterMocks.delete.mockImplementation(async () => undefined);
    for (const k of Object.keys(pushListeners)) delete pushListeners[k];
    for (const k of Object.keys(bgPushListeners)) delete bgPushListeners[k];
    for (const k of Object.keys(appListeners)) delete appListeners[k];
    wsInstances.length = 0;
    fetchCalls.length = 0;
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState(null, '', '#');
    document.getElementById('splash')?.remove();

    const existingCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    const isAlreadyFrozenMock = typeof existingCapacitor === 'object'
      && existingCapacitor !== null
      && Object.isFrozen(existingCapacitor)
      && typeof (existingCapacitor as { isNativePlatform?: unknown }).isNativePlatform === 'function'
      && (existingCapacitor as { isNativePlatform: () => boolean }).isNativePlatform === mockCapacitorIsNative;
    if (!isAlreadyFrozenMock) {
      Object.defineProperty(globalThis, 'Capacitor', {
        configurable: false,
        get: () => frozenCapacitorMock,
      });
    }

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('http://localhost/'),
    });
    Object.defineProperty(window.location, 'reload', {
      configurable: true,
      value: reloadMock,
    });

    fetchMock.mockImplementation(async () => makeJsonResponse({}));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = headersToRecord(init?.headers);
      fetchCalls.push({
        url,
        method,
        headers,
        body: init?.body ?? null,
        credentials: init?.credentials,
        signal: init?.signal ?? undefined,
      });
      return fetchMock(url, { method, headers, body: init?.body, raw: init });
    }));
  });

  afterEach(async () => {
    cleanup();
    try {
      const { resetHistoryPushRetryTimersForTests } = await import('../src/push-account-switch.js');
      resetHistoryPushRetryTimersForTests();
    } catch { /* ignore if mocked narrowly */ }
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    document.getElementById('splash')?.remove();
    vi.unstubAllGlobals();
  });

  it.each(['present', 'missing'] as const)('releases the startup barrier after the 4500ms recovery probe with a %s key', async (keyState) => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const serverUrl = 'https://native.example';
    await import('../src/native.js').then((native) => native.setServerUrl(serverUrl));
    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({ serverUrl, userId: 'recovery-user', apiKey: 'recovery-key', keyId: 'recovery-key-id' });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'recovery-user', baseUrl: serverUrl }));
    let releaseProbe!: () => void;
    const probe = vi.spyOn(bio, 'initializeServerScopedAuth').mockImplementation(() => new Promise<void>((resolve) => { releaseProbe = resolve; }));
    const readKey = vi.spyOn(bio, 'getAuthKey');
    if (keyState === 'missing') readKey.mockResolvedValue(null);
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, serverUrl).pathname;
      if (path === '/api/server') return makeJsonResponse({ servers: [] });
      if (path === '/api/auth/user/me') return makeJsonResponse({ id: 'recovery-user', username: 'recovery' });
      return makeJsonResponse({ value: null, servers: {}, machines: [] });
    });
    const barrier = await import('../src/native-startup-requests.js');
    vi.useFakeTimers();
    const { App } = await import('../src/app.js');
    const view = render(<App />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(4499); });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(readKey).not.toHaveBeenCalled();
      expect(barrier.getNativeStartupRequests()).not.toBeNull();
      expect(fetchCalls.filter((call) => new URL(call.url).pathname === '/api/server')).toHaveLength(0);

      await act(async () => { await vi.advanceTimersByTimeAsync(251); });
      await flushDynamicImportsUntil(
        () => screen.queryByTestId('dashboard-page') !== null || screen.queryByRole('button', { name: 'login.password_signin' }) !== null,
      );
      expect(readKey).toHaveBeenCalled();
      expect(barrier.getNativeStartupRequests()).toBeNull();
      const inventoryRequests = fetchCalls.filter((call) => new URL(call.url).pathname === '/api/server');
      if (keyState === 'present') {
        expect(inventoryRequests.length).toBeGreaterThan(0);
        expect(inventoryRequests.every((call) => call.headers.authorization === 'Bearer recovery-key')).toBe(true);
        expect(screen.getByTestId('dashboard-page')).toBeTruthy();
      } else {
        expect(inventoryRequests).toHaveLength(0);
        expect(localStorage.getItem('rcc_auth')).toBeNull();
        expect(screen.getByRole('button', { name: 'login.password_signin' })).toBeTruthy();
      }
    } finally {
      view.unmount();
      releaseProbe();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      probe.mockRestore();
      readKey.mockRestore();
    }
  }, 15000);

  it.each(['missing-slot', 'background-expiry'] as const)('native password login handles %s without a silent wedge', async (scenario) => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    const bio = await import('../src/biometric-auth-v3.js');
    const push = await import('../src/push-notifications.js');
    const initPush = vi.spyOn(push, 'initPushNotifications');
    let view: ReturnType<typeof render> | undefined;
    const promotion = scenario === 'missing-slot' ? vi.spyOn(bio, 'switchActiveAccount').mockResolvedValue(null) : null;
    let releaseLogin!: () => void;
    const pendingLogin = new Promise<void>((resolve) => { releaseLogin = resolve; });
    let loginStarted = false;
    let backgroundExpiry = false;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/auth/password/login') {
        loginStarted = true;
        await pendingLogin;
        return makeJsonResponse({ ok: true, userId: 'user-new', apiKey: 'key-new', keyId: 'kid-new' });
      }
      if (path === '/api/test-expiry') return makeJsonResponse({ error: 'unauthorized' }, 401);
      if (path === '/api/auth/refresh') return makeJsonResponse({ error: 'unauthorized' }, 401);
      if (path === '/api/auth/user/me') return backgroundExpiry
        ? makeJsonResponse({ error: 'unauthorized' }, 401)
        : makeJsonResponse({ id: 'user-new' });
      if (path === '/api/server') return makeJsonResponse({ servers: [] });
      return makeJsonResponse({ ok: true, value: null });
    });
    try {
      const { App } = await import('../src/app.js');
      view = render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
      fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
      fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'SecretPass1!' } });
      fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
      await waitFor(() => expect(loginStarted).toBe(true));
      if (scenario === 'background-expiry') {
        backgroundExpiry = true;
        const { apiFetch } = await import('../src/api.js');
        await act(async () => { await apiFetch('/api/test-expiry').catch(() => {}); });
        backgroundExpiry = false;
      }
      await act(async () => releaseLogin());
      if (scenario === 'missing-slot') {
        await screen.findByText('login.network_error');
        expect(screen.getByRole('button', { name: 'login.signin' }).hasAttribute('disabled')).toBe(false);
        expect(localStorage.getItem('rcc_auth')).toBeNull();
        expect(promotion).toHaveBeenCalledTimes(1);
      } else {
        await waitFor(() => expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}').userId).toBe('user-new'));
      }
    } finally {
      releaseLogin();
      view?.unmount();
      // Unmount cancels not-yet-admitted App effects. Drain any push startup
      // that already began, then retire its generation before resetModules.
      await Promise.allSettled(initPush.mock.results.map((result) => result.type === 'return' ? result.value : undefined));
      await push.stopAndroidBackgroundPushOnLogout();
      initPush.mockRestore();
      promotion?.mockRestore();
    }
  }, 15_000);

  it('succeeds on 1st native login click despite stale no-credential / revoked push & Live Activity targets and transient /me reset (plus autofill DOM fallback)', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));

    const registry = await import('../src/push-token-registry.js');
    registry.resetPushTokenRegistryForTests();
    // Simulate historical persisted targets left over from an earlier account/logout (no apiKey in durable JSON).
    await registry.recordRegisteredPushTarget({
      token: 'stale-apns-tok-old-user',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'old-user-without-creds',
      generation: 1,
      confirmed: true,
    });
    await registry.recordRegisteredLiveActivityTarget({
      token: 'a'.repeat(64),
      tokenKind: 'update',
      bundleId: 'com.im.codes',
      serverUrl: 'https://native.example',
      userId: null, // orphaned __active__ bucket with no credentials
      generation: 1,
      confirmed: true,
    });
    registry.resetPushTokenRegistryForTests(); // drop in-memory keys so only Preferences (apiKey-less) records remain

    let meAttempts = 0;
    fetchMock.mockImplementation(async (url: string, req: { method: string; headers: Record<string, string> }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/auth/password/login') {
        return makeJsonResponse({
          ok: true,
          userId: 'user-new',
          apiKey: 'key-user-new',
          keyId: 'kid-new',
        });
      }
      if (path === '/api/auth/user/me') {
        meAttempts += 1;
        if (meAttempts === 1) {
          throw new TypeError('Load failed');
        }
        return makeJsonResponse({
          id: 'user-new',
          username: 'newbie',
          display_name: 'Newbie',
          is_admin: false,
          has_password: true,
        });
      }
      if (path === '/api/server') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'Main Srv', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/watch/sessions') {
        return makeJsonResponse({
          sessions: [{ serverId: 'srv-1', sessionName: 'deck_proj_brain', previewUpdatedAt: Date.now(), isSubSession: false }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_proj_brain',
            project_name: 'Proj',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/proj',
            runtime_type: 'transport',
          }],
        });
      }
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    const pwModeBtn = await screen.findByRole('button', { name: 'login.password_signin' });
    fireEvent.click(pwModeBtn);

    const userInput = await screen.findByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const passInput = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    // Simulate silent OS autofill setting DOM `.value` without firing Preact `onInput`
    userInput.value = 'newbie';
    passInput.value = 'SuperSecret123!';

    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(
      () => expect(screen.getByTestId('session-pane-deck_proj_brain')).toBeTruthy(),
      { timeout: 5_000 },
    );
    expect(screen.queryByText('login.login_failed')).toBeNull();
    expect(screen.queryByText('account.switch_error_generic')).toBeNull();
    expect(meAttempts).toBeGreaterThanOrEqual(2);
    // Unrecoverable historical zombies were pruned cleanly instead of haunting subsequent account switches
    expect(await registry.getRegisteredPushTargets('https://native.example')).toEqual([]);
    expect(await registry.getRegisteredPushTargets('https://native.example', 'old-user-without-creds')).toEqual([]);
    expect(await registry.getRegisteredLiveActivityTargets('https://native.example')).toEqual([]);
  }, 15_000);

  it('never leaks stale _apiKey or _expectedUserId onto pre-auth anonymous endpoints and spares FormData uploads / streaming downloads from short API timeouts', async () => {
    vi.useFakeTimers();
    const api = await import('../src/api.js');
    api.configure('https://native.example');
    api.configureApiKey('stale-previous-api-key');
    api.configureExpectedUserId('stale-user-id');

    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/password/login') {
        return makeJsonResponse({ ok: true, userId: 'u-1', apiKey: 'fresh-key', keyId: 'kid-1' });
      }
      if (path === '/api/server') {
        // Hung TCP socket
        return await new Promise<Response>(() => {});
      }
      if (path.includes('/download')) {
        return await new Promise<Response>((resolve) => {
          setTimeout(() => resolve(makeJsonResponse({ downloaded: true })), 26_000);
        });
      }
      if (path.includes('/r2-relay')) {
        return await new Promise<Response>((resolve) => {
          setTimeout(() => resolve(makeJsonResponse({ uploaded: true })), 26_000);
        });
      }
      if (path.includes('/upload')) {
        // Slow long-running transfer that resolves after 26s (exceeds DEFAULT_API_REQUEST_TIMEOUT_MS=25s)
        return await new Promise<Response>((resolve) => {
          setTimeout(() => resolve(makeJsonResponse({ ok: true })), 26_000);
        });
      }
      return makeJsonResponse({});
    });

    await api.passwordLogin('alice', 'SecretPass1!', true);
    const pwCall = fetchCalls.find((c) => c.url.includes('/api/auth/password/login'))!;
    expect(pwCall.headers['authorization']).toBeUndefined();
    expect(pwCall.headers['x-expected-user-id']).toBeUndefined();
    expect(pwCall.credentials).toBe('include');

    // Non-transfer JSON request times out cleanly with ApiError(0, 'request_timeout')
    let serverErr: unknown = null;
    const serverReq = api.apiFetch('/api/server', { timeoutMs: 3_000 }).catch((err) => { serverErr = err; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await serverReq;
    expect(serverErr).toBeInstanceOf(api.ApiError);
    expect((serverErr as InstanceType<typeof api.ApiError>).status).toBe(0);

    // 1-arg GET /api/server also applies the built-in 8s server discovery timeout without changing call signatures
    let defaultServerErr: unknown = null;
    const defaultServerReq = api.apiFetch('/api/server').catch((err) => { defaultServerErr = err; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_100);
    });
    await defaultServerReq;
    expect(defaultServerErr).toBeInstanceOf(api.ApiError);
    expect((defaultServerErr as InstanceType<typeof api.ApiError>).status).toBe(0);

    // Long FormData upload is NEVER aborted by default JSON API timeout (25s)
    const formData = new FormData();
    formData.append('file', new Blob(['hello']), 'hello.txt');
    const uploadPromise = api.apiFetch('/api/server/srv-1/upload', { method: 'POST', body: formData });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(26_500);
    });
    expect(await uploadPromise).toEqual({ ok: true });

    // Streaming / download & R2 relay endpoints also run past 25s without short API timeout abort
    const downloadPromise = api.apiFetch<{ downloaded: boolean }>('/api/server/srv-1/uploads/att-1/download');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(26_500);
    });
    expect(await downloadPromise).toEqual({ downloaded: true });

    const r2Promise = api.apiFetch<{ uploaded: boolean }>('/api/server/srv-1/r2-relay/part-1', {
      method: 'PUT',
      body: new Blob(['chunk']),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(26_500);
    });
    expect(await r2Promise).toEqual({ uploaded: true });
  });

  it('escapes loading gate when autoEnteringRecent effect re-runs/cancels and bounds hung /api/watch/sessions requests', async () => {
    vi.useFakeTimers();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));

    fetchMock.mockImplementation(async (url: string, req: { raw?: RequestInit }) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'Slow Watch Srv', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/watch/sessions') {
        // Hung /api/watch/sessions socket unless signal aborts
        return await new Promise<Response>((_resolve, reject) => {
          req.raw?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_fallback_brain',
            project_name: 'Fallback',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/fb',
            runtime_type: 'transport',
          }],
        });
      }
      return makeJsonResponse({});
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    // Trigger foreground resume re-run while /api/watch/sessions is in flight & before settling
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(3_600);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(screen.queryByText('common.loading')).toBeNull();
    expect(screen.getByTestId('session-pane-deck_fallback_brain')).toBeTruthy();
  }, 15_000);

  it('releases #splash / nativeReady and authCredentialCleanupPending even when Preferences or background push stop hangs', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    // Populate localStorage server mirror before simulating completely hung @capacitor/preferences IPC
    localStorage.setItem('deck_server_url', 'https://native.example');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'https://native.example' }));
    prefsBehavior.hangGet = true;
    bgPushStopMock.mockImplementation(() => new Promise<void>(() => {}));

    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    let meExpired = false;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/user/me') {
        if (meExpired) return makeJsonResponse({ error: 'unauthorized' }, 401);
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') {
        // Empty server list so Dashboard renders once nativeReady + splashDone clear
        return makeJsonResponse({ servers: [] });
      }
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    // Hung Preferences IPC must NOT trap #splash permanently — hard failsafe + 2.5s Preferences fallback releases within 5s + splash exit
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_600);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.getElementById('splash')).toBeNull();
    // Cached UI stays usable while credentials are unavailable; inventory must not issue anonymous requests.
    expect(document.querySelector('.layout')).toBeTruthy();
    expect(fetchCalls.some((call) => new URL(call.url).pathname === '/api/server')).toBe(false);

    // Now simulate 401 on foreground visibility resume while bgPushStop hangs -> cleanup gate failsafe must still release to LoginPage
    meExpired = true;
    prefsBehavior.hangGet = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    expect(screen.getByRole('button', { name: 'login.password_signin' })).toBeTruthy();
  }, 15_000);

  it('keeps strict push teardown blocking when isAddAccountSwitch fails with HTTP 500 and preserves server error details', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    const bio = await import('../src/biometric-auth-v3.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-old',
      apiKey: 'old-api-key',
      keyId: 'kid-old',
      username: 'olduser',
      displayName: 'Old User',
    });

    const registry = await import('../src/push-token-registry.js');
    registry.resetPushTokenRegistryForTests();
    await registry.recordRegisteredPushTarget({
      token: 'active-old-user-push-tok',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-old',
      generation: 1,
      confirmed: true,
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-old', baseUrl: 'https://native.example' }));

    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-old', username: 'olduser', display_name: 'Old User', is_admin: false, has_password: true });
      }
      if (path === '/api/push/unregister') {
        return makeJsonResponse({ error: 'teardown_db_unavailable' }, 500);
      }
      if (path === '/api/server') {
        return makeJsonResponse({ servers: [] });
      }
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/auth/password/login') {
        return makeJsonResponse({ ok: true, userId: 'user-new', apiKey: 'key-user-new', keyId: 'kid-new' });
      }
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    const triggers = await screen.findAllByTestId('account-switcher-trigger', {}, { timeout: 5_000 });
    fireEvent.click(triggers[0]!);
    const addBtns = await screen.findAllByTestId('add-account-btn');
    fireEvent.click(addBtns[0]!);

    const pwModeBtn = await screen.findByRole('button', { name: 'login.password_signin' });
    fireEvent.click(pwModeBtn);
    const userInput = await screen.findByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const passInput = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    fireEvent.input(userInput, { target: { value: 'newuser' } });
    fireEvent.input(passInput, { target: { value: 'SuperSecret123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    // Account switch remains strictly blocked on old user's HTTP 500 push teardown failure
    expect(await screen.findByText('login.network_error', {}, { timeout: 5_000 })).toBeTruthy();
    // Old user's session stays intact under the add-account modal overlay without flipping active identity to user-new
    expect(await screen.findByTestId('dashboard-page')).toBeTruthy();
    expect(localStorage.getItem('rcc_auth')).toContain('user-old');
  }, 15_000);

  it('[P0 #1] allows ordinary click-1 login via retryable history push/LA cleanup, falls back to same-owner Bearer after unregisterToken 401, and never clears newer token owners', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    const registry = await import('../src/push-token-registry.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();

    await registry.recordRegisteredPushTarget({
      token: 'shared-device-token',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-hist',
      apiKey: 'hist-owner-key',
      unregisterToken: 'expired-unreg-tok',
      generation: 1,
      confirmed: true,
    });
    await registry.recordRegisteredLiveActivityTarget({
      token: 'hist-la-tok',
      tokenKind: 'apns',
      serverUrl: 'https://native.example',
      userId: 'user-hist',
      apiKey: 'hist-owner-key',
      generation: 1,
      confirmed: true,
    });

    let failTransient = true;
    const unregHeaders: Array<Record<string, string>> = [];
    const unregBodies: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (url: string, req: { method: string; headers: Record<string, string>; body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/push/unregister' || path === '/api/push/live-activity/unregister') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : {};
        unregHeaders.push(req.headers);
        unregBodies.push(body);
        if (failTransient) {
          return makeJsonResponse({ error: 'transient_db_down' }, 500);
        }
        // Historical unregisterToken returns 401 -> must fall back to same-owner Bearer token instead of dropping on 401
        if (path === '/api/push/unregister' && body.unregisterToken) {
          return makeJsonResponse({ error: 'expired_unregister_token' }, 401);
        }
        if (req.headers['authorization'] === 'Bearer hist-owner-key') {
          return makeJsonResponse({ ok: true });
        }
        return makeJsonResponse({ error: 'unauthorized' }, 401);
      }
      return makeJsonResponse({ ok: true });
    });

    // Ordinary first-login cleanup marks failed historical push/LA targets as retryable history instead of blocking
    const switchRes = await pushSwitch.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      historyCleanupMode: 'best_effort',
      serverUrl: 'https://native.example',
    });
    expect(switchRes).toEqual({ ok: true });

    const pendingPushAfterSwitch = await registry.getRegisteredPushTargets('https://native.example', 'user-hist');
    const pendingLaAfterSwitch = await registry.getRegisteredLiveActivityTargets('https://native.example', 'user-hist');
    expect(pendingPushAfterSwitch.find((t) => t.token === 'shared-device-token')?.cleanupKind).toBe('history');
    expect(pendingLaAfterSwitch.find((t) => t.token === 'hist-la-tok')?.cleanupKind).toBe('history');

    // New user registers on the exact same physical push token while historical retry is still pending
    await registry.recordRegisteredPushTarget({
      token: 'shared-device-token',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-new',
      apiKey: 'new-user-key',
      generation: 5,
      confirmed: true,
    });

    failTransient = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });

    // Expired unregisterToken hit 401, fell back to Bearer hist-owner-key, and cleaned user-hist without touching user-new
    expect(unregBodies.some((b) => b.unregisterToken === 'expired-unreg-tok')).toBe(true);
    expect(unregHeaders.some((h) => h['authorization'] === 'Bearer hist-owner-key')).toBe(true);
    const remainingNewTargets = await registry.getRegisteredPushTargets('https://native.example', 'user-new');
    expect(remainingNewTargets).toHaveLength(1);
    expect(remainingNewTargets[0]?.token).toBe('shared-device-token');
    expect(remainingNewTargets[0]?.pushUnregistered).not.toBe(true);
    const remainingOldLa = await registry.getRegisteredLiveActivityTargets('https://native.example', 'user-hist');
    expect(remainingOldLa).toHaveLength(0);
    pushSwitch.resetHistoryPushRetryTimersForTests();
  }, 15_000);

  it('[P0 #2] exercises real non-FCM Android BackgroundPush.stop(), prevents queue wedge on hung stop(), ignores late stop completion, and bounds strict switch with 504', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'android';
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = false;

    const push = await import('../src/push-notifications.js');
    push.resetAndroidBackgroundPushStateForTesting();
    bgPushStatusMock.mockImplementation(async () => ({
      supported: true,
      running: true,
      notificationsGranted: true,
      notificationPermission: 'granted',
      batteryOptimizationExempt: true,
    }));

    let resolveHungStop: (() => void) | null = null;
    bgPushStopMock.mockImplementation(() => new Promise<void>((resolve) => {
      resolveHungStop = resolve;
    }));

    // 1. Ordinary logout: BackgroundPush.stop() IS invoked, hangs forever, but logout queue unwinds cleanly in ~2.5s
    let logoutSettled = false;
    const logoutPromise = push.stopAndroidBackgroundPushOnLogout().then(() => { logoutSettled = true; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    await logoutPromise;
    expect(logoutSettled).toBe(true);
    expect(bgPushStopMock).toHaveBeenCalledTimes(1);

    // 2. Subsequent Android login must NOT remain wedged in androidBgLifecycleQueue
    bgPushStopMock.mockImplementation(async () => undefined);
    await act(async () => {
      await push.initPushNotifications('new-android-key', 'https://native.example', 'user-new');
    });
    expect(bgPushStartMock).toHaveBeenCalledWith({
      serverUrl: 'https://native.example',
      apiKey: 'new-android-key',
    });

    // 3. Late resolution of the earlier hung stop() callback cannot clobber the newer active generation
    const genBeforeLateResolve = push.getNativePushGeneration();
    await act(async () => {
      resolveHungStop?.();
      await Promise.resolve();
    });
    expect(push.getNativePushGeneration()).toBe(genBeforeLateResolve);

    // 4. Add-account strict switch with hung BackgroundPush.stop() must abort with 504 push_cleanup_timeout instead of hanging
    bgPushStopMock.mockImplementation(() => new Promise<void>(() => {}));
    const strictPromise = push.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      fromUserId: 'user-new',
      serverUrl: 'https://native.example',
    });
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(2_600);
    });
    expect(await strictPromise).toEqual({
      ok: false,
      status: 504,
      error: 'push_cleanup_timeout',
    });
  }, 15_000);

  it('[P0 #3] enforces unified header+body deadline across res.json/res.text, cancels hung streams, escapes hung-body App loading, and spares FormData & caller signal', async () => {
    vi.useFakeTimers();
    const api = await import('../src/api.js');
    api.configure('https://native.example');

    const jsonBodyCancel = vi.fn(async () => undefined);
    const errTextCancel = vi.fn(async () => undefined);
    fetchMock.mockImplementation(async (url: string, req: { raw?: RequestInit }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/server') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: { cancel: jsonBodyCancel },
          json: () => new Promise(() => {}),
          text: () => new Promise(() => {}),
        } as unknown as Response;
      }
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/broken-error') {
        return {
          ok: false,
          status: 502,
          headers: new Headers({ 'Content-Type': 'text/plain' }),
          body: { cancel: errTextCancel },
          json: () => new Promise(() => {}),
          text: () => new Promise(() => {}),
        } as unknown as Response;
      }
      if (path === '/api/caller-cancel') {
        return await new Promise<Response>((_resolve, reject) => {
          req.raw?.signal?.addEventListener('abort', () => reject(req.raw?.signal?.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (path === '/api/server/srv-1/upload') {
        return await new Promise<Response>((resolve) => {
          setTimeout(() => resolve(makeJsonResponse({ uploaded: true })), 26_000);
        });
      }
      return makeJsonResponse({});
    });

    // Headers returned 200 immediately, but res.json() never resolves -> rejects at deadline and cancels stream
    let serverErr: unknown = null;
    const serverP = api.apiFetch('/api/server', { timeoutMs: 2_000 }).catch((e) => { serverErr = e; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await serverP;
    expect(serverErr).toBeInstanceOf(api.ApiError);
    expect((serverErr as InstanceType<typeof api.ApiError>).status).toBe(0);
    expect((serverErr as InstanceType<typeof api.ApiError>).body).toBe('request_timeout');
    expect(jsonBodyCancel).toHaveBeenCalledTimes(1);

    // Non-ok response whose res.text() hangs also fails with bounded request_timeout and cancels body
    let errTextRes: unknown = null;
    const errP = api.apiFetch('/api/broken-error', { timeoutMs: 2_000 }).catch((e) => { errTextRes = e; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await errP;
    expect(errTextRes).toBeInstanceOf(api.ApiError);
    expect((errTextRes as InstanceType<typeof api.ApiError>).body).toBe('request_timeout');
    expect(errTextCancel).toHaveBeenCalledTimes(1);

    // Caller AbortSignal remains authoritative
    const ac = new AbortController();
    const cancelP = api.apiFetch('/api/caller-cancel', { signal: ac.signal });
    ac.abort(new DOMException('CallerCancelled', 'AbortError'));
    await expect(cancelP).rejects.toMatchObject({ name: 'AbortError' });

    // FormData upload remains exempt past 25s
    const fd = new FormData();
    fd.append('file', new Blob(['data']), 'a.bin');
    const fdP = api.apiFetch('/api/server/srv-1/upload', { method: 'POST', body: fd });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(26_500);
    });
    expect(await fdP).toEqual({ uploaded: true });

    // App startup in web mode with 200-but-hung-body /api/server releases loading screen and retries cleanly when foregrounded
    vi.resetModules();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));
    let recoverServers = false;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') {
        if (!recoverServers) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: { cancel: jsonBodyCancel },
            json: () => new Promise(() => {}),
            text: () => new Promise(() => {}),
          } as unknown as Response;
        }
        return makeJsonResponse({ servers: [{ id: 'srv-ok', name: 'Recovered', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      }
      return makeJsonResponse({});
    });
    const { App } = await import('../src/app.js');
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page').getAttribute('data-server-count')).toBe('0');
    expect(document.querySelector('main .spinner')).toBeNull();

    recoverServers = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.getByText('Recovered')).toBeTruthy();
  }, 15_000);

  it('[P0 #4] reads live DOM values when autofill mutates or clears non-empty LoginPage inputs without events (click & Enter)', async () => {
    const loginBodies: Array<{ username?: string; password?: string }> = [];
    fetchMock.mockImplementation(async (url: string, req: { body?: unknown }) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/auth/password/login') {
        loginBodies.push(JSON.parse(String(req.body ?? '{}')) as { username?: string; password?: string });
        return makeJsonResponse({ ok: true, userId: 'u-bob', key: 'bob-key', keyId: 'kid-bob' });
      }
      return makeJsonResponse({});
    });

    const { LoginPage } = await import('../src/pages/LoginPage.js');
    const onNativeLogin = vi.fn();
    render(
      <LoginPage
        onSuccess={vi.fn()}
        isNative
        nativeServerUrl="https://native.example"
        onNativeLogin={onNativeLogin}
      />,
    );

    const pwBtn = await screen.findByRole('button', { name: 'login.password_signin' });
    fireEvent.click(pwBtn);
    const userInput = await screen.findByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const passInput = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;

    // Seed non-empty Preact state first, then silently overwrite DOM properties WITHOUT input/change events
    fireEvent.input(userInput, { target: { value: 'old-alice' } });
    fireEvent.input(passInput, { target: { value: 'OldPass123!' } });
    userInput.value = 'new-bob';
    passInput.value = 'NewPass456!';
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => expect(loginBodies).toHaveLength(1));
    expect(loginBodies[0]).toEqual({ username: 'new-bob', password: 'NewPass456!' });

    // Now silently clear DOM password to empty string without events and submit -> must fail validation & NOT submit stale password
    passInput.value = '';
    const form = userInput.closest('form')!;
    fireEvent.submit(form);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loginBodies).toHaveLength(1);
    expect(passInput.value).toBe('');

    // Submitting via Enter / form after filling again posts exact live DOM values
    passInput.value = 'ThirdPass789!';
    fireEvent.submit(form);
    await waitFor(() => expect(loginBodies).toHaveLength(2));
    expect(loginBodies[1]).toEqual({ username: 'new-bob', password: 'ThirdPass789!' });
  }, 15_000);

  it('[P0 #5] preserves Preferences availability vs null across v3 multi-account, tombstone set/remove fallbacks, and legacy v2 migration', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    // 5a: writeStoredValue / removeStoredValue timeout over stale native value never resurrects stale value
    const storage = await import('../src/biometric-auth-storage.js');
    prefsStore.set('custom_pref_key', 'old-key');
    prefsBehavior.hangSet = true;
    const writeP = storage.writeStoredValue('custom_pref_key', 'new-key');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    await writeP;
    prefsBehavior.hangSet = false;
    // Simulate fresh cold JS heap reading storage where native prefsStore still holds 'old-key'
    vi.resetModules();
    const freshStorageAfterWrite = await import('../src/biometric-auth-storage.js');
    expect(await freshStorageAfterWrite.readStoredValueWithStatus('custom_pref_key')).toEqual({ status: 'ok', value: 'new-key' });

    prefsStore.set('custom_remove_key', 'stale-removed-key');
    prefsBehavior.hangRemove = true;
    const remP = freshStorageAfterWrite.removeStoredValue('custom_remove_key');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    await remP;
    prefsBehavior.hangRemove = false;
    vi.resetModules();
    const freshStorageAfterRemove = await import('../src/biometric-auth-storage.js');
    expect(await freshStorageAfterRemove.readStoredValueWithStatus('custom_remove_key')).toEqual({ status: 'ok', value: null });

    // 5b: v3 multi-account never destroys Bob/Alice when Preferences.get times out
    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-a',
      username: 'alice',
      displayName: 'Alice',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-bob',
      apiKey: 'bob-key',
      keyId: 'kid-b',
      username: 'bob',
      displayName: 'Bob',
    });
    // Drop localStorage mirrors + reset heap so read goes solely to hung Preferences
    localStorage.clear();
    vi.resetModules();
    prefsBehavior.hangGet = true;
    const freshBioHung = await import('../src/biometric-auth.js');
    let switchErr: unknown = null;
    const swP = freshBioHung.switchActiveAccount('https://native.example', 'user-alice').catch((e) => { switchErr = e; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    await swP;
    expect(switchErr).toBeInstanceOf(Error);
    expect((switchErr as Error).message).toBe('account_storage_unavailable');

    prefsBehavior.hangGet = false;
    const restoredAccounts = await freshBioHung.listSavedAccounts('https://native.example');
    expect(restoredAccounts.map((a) => a.userId).sort()).toEqual(['user-alice', 'user-bob']);

    // 5c: initializeServerScopedAuth aborts cleanly when migration Preferences read is unavailable without wiping AUTH_KEY
    prefsStore.set(freshStorageAfterRemove.AUTH_KEY, 'legacy-secret');
    prefsStore.set(freshStorageAfterRemove.AUTH_KEY_ID, 'legacy-kid');
    prefsBehavior.hangGet = true;
    const migP = freshBioHung.initializeServerScopedAuth('https://native.example');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_200);
    });
    await migP;
    prefsBehavior.hangGet = false;
    expect(prefsStore.get(freshStorageAfterRemove.AUTH_KEY)).toBe('legacy-secret');
    expect(prefsStore.get(freshStorageAfterRemove.AUTH_KEY_ID)).toBe('legacy-kid');
    expect(prefsStore.has('deck_auth_scope_migration_complete_v1')).toBe(false);
  }, 15_000);

  it('[P0 #6] prevents delayed cleanup finishing after AUTH_CREDENTIAL_CLEANUP_FAILSAFE_MS from wiping a newly signed-in user', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });
    const registry = await import('../src/push-token-registry.js');
    registry.resetPushTokenRegistryForTests();
    await registry.recordRegisteredPushTarget({
      token: 'alice-slow-tok-1',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      generation: 1,
      confirmed: true,
    });
    await registry.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'alice-slow-tok-4',
      platform: 'ios',
      apiKey: 'alice-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    localStorage.setItem('deck_server_url', 'https://native.example');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-alice', baseUrl: 'https://native.example' }));

    let resolveLateUnreg: (() => void) | null = null;
    let currentIdentity: 'alice' | 'bob' = 'alice';
    let meExpired = false;
    let afterFailsafe = false;
    fetchMock.mockImplementation(async (url: string, req: { body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/user/me') {
        if (meExpired) return makeJsonResponse({ error: 'unauthorized' }, 401);
        return currentIdentity === 'bob'
          ? makeJsonResponse({ id: 'user-bob', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true })
          : makeJsonResponse({ id: 'user-alice', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/push/unregister') {
        if (afterFailsafe) return makeJsonResponse({ ok: true });
        const parsed = typeof req.body === 'string' ? JSON.parse(req.body) as { token?: string } : {};
        if (parsed.token === 'alice-slow-tok-4') {
          return await new Promise<Response>((resolve) => {
            resolveLateUnreg = () => resolve(makeJsonResponse({ ok: true }));
          });
        }
        // Stall first 3 tokens briefly (>3s each -> total > 8s failsafe)
        return await new Promise<Response>(() => {});
      }
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/auth/password/login') {
        currentIdentity = 'bob';
        meExpired = false;
        return makeJsonResponse({ ok: true, userId: 'user-bob', apiKey: 'bob-fresh-key', keyId: 'kid-bob' });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [] });
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_600);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Trigger Log Out cleanup whose slow push unregisters exceed AUTH_CREDENTIAL_CLEANUP_FAILSAFE_MS (8_000ms)
    fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_100);
    });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    expect(screen.getByRole('button', { name: 'login.password_signin' })).toBeTruthy();
    expect(resolveLateUnreg).toBeTypeOf('function');
    afterFailsafe = true;

    // User logs in as Bob while Alice's delayed Log Out cleanup is genuinely still stalled in flight
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const userInput = screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const passInput = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    fireEvent.input(userInput, { target: { value: 'bob' } });
    fireEvent.input(passInput, { target: { value: 'BobPass123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Now Alice's delayed stale cleanup finishes -> Alice MUST be removed while Bob's active credentials and cold restart MUST survive intact
    await act(async () => {
      resolveLateUnreg?.();
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect(await bio.getAuthKey('https://native.example')).toBe('bob-fresh-key');
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
    expect(localStorage.getItem('deck_server_url')).toBe('https://native.example');
    expect(localStorage.getItem('rcc_auth')).toContain('user-bob');

    // Simulated cold restart boots cleanly into Bob without Alice resurfacing
    cleanup();
    vi.resetModules();
    const { App: ColdRestartApp } = await import('../src/app.js');
    render(<ColdRestartApp />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_600);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
    expect(screen.getAllByText('BO').length).toBeGreaterThan(0);
    const restartedBio = await import('../src/biometric-auth.js');
    expect(await restartedBio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect((await restartedBio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
  }, 20_000);

  it('[P0 #7] runs notifyAppReady within bounded OTA budget when getFailedUpdate & real deck_ota_bundle_meta / deck_ota_rejected_version hang without poisoning queued updates, and recovers on appStateChange', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.speechAvailable = true;
    localStorage.setItem('deck_server_url', 'https://native.example');
    const futureBuiltAt = new Date(Date.now() + 60_000).toISOString();
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/app-build.json') {
        return makeJsonResponse({ builtAt: futureBuiltAt, edition: 'public' });
      }
      return makeJsonResponse({});
    });

    // Queue a valid pending OTA nextBundle while Preferences hangs specifically on real deck_ota_bundle_meta: & deck_ota_rejected_version: keys
    let metaHangHits = 0;
    let rejectedHangHits = 0;
    updaterMocks.current.mockImplementation(async () => ({
      bundle: { id: 'ota-live-2', version: '202604010002' },
    }));
    updaterMocks.getNextBundle.mockImplementation(async () => ({
      id: 'ota-next-3',
      version: '202604010003',
    }));
    prefsStore.set('deck_ota_bundle_meta:ota-live-2', JSON.stringify({
      origin: 'https://native.example',
      edition: 'public',
      versionSource: 'ci',
      version: 202604010002,
      buildTime: futureBuiltAt,
    }));
    prefsStore.set('deck_ota_next_owner_v1', JSON.stringify({
      origin: 'https://native.example',
      edition: 'public',
      versionSource: 'ci',
      version: 202604010003,
      bundleId: 'ota-next-3',
    }));

    // 7a: Hung getFailedUpdate + hung real deck_ota_bundle_meta:ota-next-3 key
    updaterMocks.getFailedUpdate.mockImplementation(() => new Promise(() => {}));
    prefsBehavior.hangGetPredicate = (key: string) => {
      if (key === 'deck_ota_bundle_meta:ota-next-3') {
        metaHangHits += 1;
        return true;
      }
      return false;
    };

    const { initUpdateManager } = await import('../src/update-manager.js');
    let settled = false;
    const initP = initUpdateManager().then(() => { settled = true; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_000);
    });
    await initP;
    expect(settled).toBe(true);
    expect(metaHangHits).toBeGreaterThan(0);
    expect(updaterMocks.notifyAppReady).toHaveBeenCalledTimes(1);
    expect(updaterMocks.reset).not.toHaveBeenCalled();
    expect(updaterMocks.delete).not.toHaveBeenCalled();
    expect(updaterMocks.setMultiDelay).toHaveBeenCalled();
    expect(prefsStore.has('deck_ota_rejected_version:https://native.example:public:ci')).toBe(false);

    // 7b: Release meta hang, now inject hang specifically on real deck_ota_rejected_version: key and resume
    prefsStore.set('deck_ota_bundle_meta:ota-next-3', JSON.stringify({
      origin: 'https://native.example',
      edition: 'public',
      versionSource: 'ci',
      version: 202604010003,
      buildTime: new Date(Date.now() + 120_000).toISOString(),
    }));
    updaterMocks.getFailedUpdate.mockImplementation(async () => null);
    prefsBehavior.hangGetPredicate = (key: string) => {
      if (key.startsWith('deck_ota_rejected_version:')) {
        rejectedHangHits += 1;
        return true;
      }
      return false;
    };

    await act(async () => {
      await appListeners['appStateChange']?.({ isActive: true });
      await vi.advanceTimersByTimeAsync(7_000);
    });
    expect(rejectedHangHits).toBeGreaterThan(0);
    expect(updaterMocks.delete).not.toHaveBeenCalled();

    // Release rejectedVersion hang -> foreground appStateChange recovery reaches full promotion/check without stuck state
    prefsBehavior.hangGetPredicate = null;
    await act(async () => {
      await appListeners['appStateChange']?.({ isActive: true });
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(updaterMocks.getFailedUpdate.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(updaterMocks.set).toHaveBeenCalledWith({ id: 'ota-next-3' });
  }, 15_000);

  it('[Round 3 P0-1] isolates same-account same-token re-registration & interleaved Push/LA retries without deleting remote or local state', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    const bio = await import('../src/biometric-auth.js');
    const registry = await import('../src/push-token-registry.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    const push = await import('../src/push-notifications.js');
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-same',
      apiKey: 'same-user-key',
      keyId: 'kid-same',
      username: 'sameuser',
      displayName: 'Same User',
    });

    const remotePushRegistered = new Set<string>(['same-user-push-tok']);
    const remoteLaRegistered = new Set<string>(['same-user-la-tok']);
    let deletePushCallsAfterRelogin = 0;
    let deleteLaCallsAfterRelogin = 0;
    let failInitial = true;
    let reloggedIn = false;

    fetchMock.mockImplementation(async (url: string, req: { body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      const body = typeof req.body === 'string' ? JSON.parse(req.body) as { token?: string } : {};
      if (path === '/api/push/unregister') {
        if (reloggedIn) deletePushCallsAfterRelogin += 1;
        if (failInitial) return makeJsonResponse({ error: 'temporary_500' }, 500);
        if (body.token) remotePushRegistered.delete(body.token);
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/push/live-activity/unregister') {
        if (reloggedIn) deleteLaCallsAfterRelogin += 1;
        if (failInitial) return makeJsonResponse({ error: 'temporary_500' }, 500);
        if (body.token) remoteLaRegistered.delete(body.token);
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/push/register') {
        if (body.token) remotePushRegistered.add(body.token);
        return makeJsonResponse({ ok: true, unregisterToken: 'fresh-unreg-tok' });
      }
      if (path === '/api/push/live-activity/register') {
        if (body.token) remoteLaRegistered.add(body.token);
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });

    await registry.recordRegisteredPushTarget({
      token: 'same-user-push-tok',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-same',
      apiKey: 'same-user-key',
      unregisterToken: 'hist-unreg-tok',
      generation: 1,
      confirmed: true,
    });
    await registry.recordRegisteredLiveActivityTarget({
      token: 'same-user-la-tok',
      tokenKind: 'update',
      serverUrl: 'https://native.example',
      userId: 'user-same',
      apiKey: 'same-user-key',
      generation: 1,
      confirmed: true,
    });

    // Ordinary login fails 500 on historical gen1 cleanup -> queued as retryable 'history' with background timer
    expect(await pushSwitch.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      historyCleanupMode: 'best_effort',
      serverUrl: 'https://native.example',
    })).toEqual({ ok: true });

    // Same user logs right back in and re-registers SAME tokens at gen5
    reloggedIn = true;
    failInitial = false;
    await registry.recordRegisteredPushTarget({
      token: 'same-user-push-tok',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-same',
      apiKey: 'same-user-key',
      unregisterToken: 'hist-unreg-tok',
      generation: 5,
      confirmed: true,
    });
    remotePushRegistered.add('same-user-push-tok');

    await registry.recordRegisteredLiveActivityTarget({
      token: 'same-user-la-tok',
      tokenKind: 'update',
      serverUrl: 'https://native.example',
      userId: 'user-same',
      apiKey: 'same-user-key',
      generation: 5,
      confirmed: true,
    });
    remoteLaRegistered.add('same-user-la-tok');

    // Same-process retry timer fires after gen5 re-registration -> ZERO DELETE
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(deletePushCallsAfterRelogin).toBe(0);
    expect(deleteLaCallsAfterRelogin).toBe(0);

    // Even if a stale history pending item survived in storage across cold restart before gen5 superseded it,
    // draining history retries skips superseded gen1 entries cleanly without touching gen5 remote or local targets.
    await registry.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl: 'https://native.example',
      userId: 'user-same',
      token: 'same-user-push-tok',
      platform: 'ios',
      unregisterToken: 'hist-unreg-tok',
      apiKey: 'same-user-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    const snapshotPrefs = new Map(prefsStore);
    vi.resetModules();
    snapshotPrefs.forEach((v, k) => prefsStore.set(k, v));
    const restartedPushSwitch = await import('../src/push-account-switch.js');
    const restartedRegistry = await import('../src/push-token-registry.js');

    await restartedPushSwitch.drainPendingHistoryTargetsForTests('https://native.example');

    // Old history entries were superseded by gen5 — ZERO remote DELETE sent and both local & remote gen5 remain active
    expect(deletePushCallsAfterRelogin).toBe(0);
    expect(deleteLaCallsAfterRelogin).toBe(0);
    expect(remotePushRegistered.has('same-user-push-tok')).toBe(true);
    expect(remoteLaRegistered.has('same-user-la-tok')).toBe(true);
    const localPush = await restartedRegistry.getRegisteredPushTargets('https://native.example', 'user-same');
    expect(localPush.find((t) => t.token === 'same-user-push-tok')?.generation).toBe(5);
    const localLa = await restartedRegistry.getRegisteredLiveActivityTargets('https://native.example', 'user-same');
    expect(localLa.find((t) => t.token === 'same-user-la-tok')?.generation).toBe(5);

    // Interleaved coordinator test: slow history DELETE holds lock while newer POST /register waits behind lock -> final remote state is registered!
    let resolveDelayedDelete!: () => void;
    const callOrder: string[] = [];
    const interleaveRemote = new Set<string>(['interleaved-tok']);
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/push/unregister') {
        callOrder.push('delete-start');
        await new Promise<void>((resolve) => { resolveDelayedDelete = resolve; });
        interleaveRemote.delete('interleaved-tok');
        callOrder.push('delete-end');
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/push/register') {
        callOrder.push('register-start');
        interleaveRemote.add('interleaved-tok');
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });
    const lockTask = restartedRegistry.runWithPushTargetLock('https://native.example', 'interleaved-tok', async () => {
      await fetch('https://native.example/api/push/unregister', { method: 'DELETE' });
    });
    await Promise.resolve();
    await Promise.resolve();
    await vi.waitFor(() => {
      expect(typeof resolveDelayedDelete).toBe('function');
    });
    const regTask = restartedRegistry.runWithPushTargetLock('https://native.example', 'interleaved-tok', async () => {
      await fetch('https://native.example/api/push/register', { method: 'POST' });
    });
    resolveDelayedDelete?.();
    await Promise.all([lockTask, regTask]);
    expect(callOrder).toEqual(['delete-start', 'delete-end', 'register-start']);
    expect(interleaveRemote.has('interleaved-tok')).toBe(true);
    pushSwitch.resetHistoryPushRetryTimersForTests();
    void push;
  }, 15_000);

  it('[Round 3 P0-2] preserves account index, saved credentials, and push targets when index, key, or push bucket reads transiently time out', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const bio = await import('../src/biometric-auth.js');
    const registry = await import('../src/push-token-registry.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();

    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-secret',
      keyId: 'kid-a',
      username: 'alice',
      displayName: 'Alice',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-bob',
      apiKey: 'bob-secret',
      keyId: 'kid-b',
      username: 'bob',
      displayName: 'Bob',
    });
    await registry.recordRegisteredPushTarget({
      token: 'alice-push-tok',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    });

    // Cold cache: clear localStorage & reload modules so Preferences is sole source
    localStorage.clear();
    vi.resetModules();
    const freshBio = await import('../src/biometric-auth.js');
    const freshRegistry = await import('../src/push-token-registry.js');
    const freshSwitch = await import('../src/push-account-switch.js');

    // Case 1: Only index key times out -> removeSavedAccount & clearAllSavedAccounts reject and preserve Bob
    prefsBehavior.hangGetPredicate = (key) => key.startsWith('deck_accounts_v3:');
    let remErr: unknown = null;
    const remP = freshBio.removeSavedAccount('https://native.example', 'user-alice').catch((e) => { remErr = e; });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await remP;
    expect((remErr as Error)?.message).toBe('account_storage_unavailable');

    let clearAllErr: unknown = null;
    const clrP = freshBio.clearAllSavedAccounts('https://native.example').catch((e) => { clearAllErr = e; });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await clrP;
    expect((clearAllErr as Error)?.message).toBe('account_storage_unavailable');

    prefsBehavior.hangGetPredicate = null;
    expect((await freshBio.listSavedAccounts('https://native.example')).map((a) => a.userId).sort()).toEqual(['user-alice', 'user-bob']);

    // Case 2: Cold restart where only Alice's key slot times out -> getSavedAccountCredentialsStatus returns 'unavailable' and ordinary push cleanup records durable history retry without deleting target
    localStorage.clear();
    vi.resetModules();
    const coldBioCase2 = await import('../src/biometric-auth.js');
    const coldRegistryCase2 = await import('../src/push-token-registry.js');
    const coldSwitchCase2 = await import('../src/push-account-switch.js');
    prefsBehavior.hangGetPredicate = (key) => key.includes('user-alice') && key.startsWith('deck_auth_key_v3:');
    let credRes: unknown = null;
    const credP = coldBioCase2.getSavedAccountCredentialsStatus('https://native.example', 'user-alice').then((r) => { credRes = r; });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await credP;
    expect(credRes).toEqual({ status: 'unavailable' });

    const swP = coldSwitchCase2.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      historyCleanupMode: 'best_effort',
      serverUrl: 'https://native.example',
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    expect(await swP).toEqual({ ok: true });
    // Target was NOT deleted when key was unavailable, and once key storage recovers retry drains it cleanly!
    prefsBehavior.hangGetPredicate = null;
    const preserved = await coldRegistryCase2.getRegisteredPushTargets('https://native.example', 'user-alice');
    expect(preserved.some((t) => t.token === 'alice-push-tok' && t.cleanupKind === 'history')).toBe(true);
    await coldSwitchCase2.drainPendingHistoryTargetsForTests('https://native.example');
    coldSwitchCase2.resetHistoryPushRetryTimersForTests();
    expect(await coldRegistryCase2.getRegisteredPushTargets('https://native.example', 'user-alice')).toEqual([]);

    // Case 3: Push bucket read times out during strict confirmed switch -> returns diagnosable 503 account_storage_unavailable
    freshRegistry.resetPushTokenRegistryForTests();
    vi.resetModules();
    const strictSwitchMod = await import('../src/push-account-switch.js');
    prefsBehavior.hangGetPredicate = (key) => key.startsWith('deck_push_users_v1:') || key.startsWith('deck_push_target_v1:');
    const strictP = strictSwitchMod.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      serverUrl: 'https://native.example',
      fromUserId: 'user-alice',
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_200); });
    expect(await strictP).toEqual({
      ok: false,
      status: 503,
      error: 'account_storage_unavailable',
    });
    strictSwitchMod.resetHistoryPushRetryTimersForTests();
  }, 15_000);

  it('[Round 3 P0-3] reconciles delayed native set->remove and remove->set completions so late callbacks never resurrect or erase newer slot state', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const storage = await import('../src/biometric-auth-storage.js');

    // Part A: set('A') executes & settles late AFTER remove() completed -> must reconcile back to removed in native and cold reads
    let resolveDelayedSetA!: () => void;
    prefsBehavior.setImpl = async (key, value) => {
      if (key === 'late_slot_a' && value === 'A') {
        await new Promise<void>((resolve) => {
          resolveDelayedSetA = () => {
            prefsStore.set(key, value);
            resolve();
          };
        });
        return;
      }
      prefsStore.set(key, value);
    };
    const writeAP = storage.writeStoredValue('late_slot_a', 'A');
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await writeAP;
    await storage.removeStoredValue('late_slot_a');
    expect(await storage.readStoredValueWithStatus('late_slot_a')).toEqual({ status: 'ok', value: null });

    // Stale Preferences.set('A') writes 'A' natively and resolves -> reconcileLatestToNative immediately deletes 'A'
    resolveDelayedSetA?.();
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(prefsStore.has('late_slot_a')).toBe(false);
    vi.resetModules();
    const coldAfterA = await import('../src/biometric-auth-storage.js');
    expect(await coldAfterA.readStoredValueWithStatus('late_slot_a')).toEqual({ status: 'ok', value: null });

    // Part B: remove() executes & settles late AFTER write('B') completed -> must reconcile back to 'B' in native and cold reads
    prefsStore.set('late_slot_b', 'OLD');
    let resolveDelayedRemoveB!: () => void;
    prefsBehavior.setImpl = null;
    prefsBehavior.removeImpl = async (key) => {
      if (key === 'late_slot_b') {
        await new Promise<void>((resolve) => {
          resolveDelayedRemoveB = () => {
            prefsStore.delete(key);
            resolve();
          };
        });
        return;
      }
      prefsStore.delete(key);
    };
    const remBP = coldAfterA.removeStoredValue('late_slot_b');
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await remBP;
    await coldAfterA.writeStoredValue('late_slot_b', 'B');

    resolveDelayedRemoveB?.();
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(prefsStore.get('late_slot_b')).toBe('B');
    vi.resetModules();
    const coldAfterB = await import('../src/biometric-auth-storage.js');
    expect(await coldAfterB.readStoredValueWithStatus('late_slot_b')).toEqual({ status: 'ok', value: 'B' });
  }, 15_000);

  it('[Round 3 P0-4] removes all snapshotted departing accounts when slow Sign Out All finishes after new Bob login (and cold restart keeps only Bob)', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-charlie',
      apiKey: 'charlie-key',
      keyId: 'kid-charlie',
      username: 'charlie',
      displayName: 'Charlie',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });
    const registry = await import('../src/push-token-registry.js');
    registry.resetPushTokenRegistryForTests();
    await registry.recordRegisteredPushTarget({
      token: 'signall-slow-1',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      generation: 1,
      confirmed: true,
    });
    await registry.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'signall-slow-4',
      platform: 'ios',
      apiKey: 'alice-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    localStorage.setItem('deck_server_url', 'https://native.example');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-alice', baseUrl: 'https://native.example' }));

    let resolveLateSignAll!: () => void;
    let currentIdentity: 'alice' | 'bob' = 'alice';
    let afterFailsafe = false;
    fetchMock.mockImplementation(async (url: string, req: { body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/user/me') {
        return currentIdentity === 'bob'
          ? makeJsonResponse({ id: 'user-bob', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true })
          : makeJsonResponse({ id: 'user-alice', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/push/unregister') {
        if (afterFailsafe) return makeJsonResponse({ ok: true });
        const parsed = typeof req.body === 'string' ? JSON.parse(req.body) as { token?: string } : {};
        if (parsed.token === 'signall-slow-4') {
          return await new Promise<Response>((resolve) => {
            resolveLateSignAll = () => resolve(makeJsonResponse({ ok: true }));
          });
        }
        return await new Promise<Response>(() => {});
      }
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/auth/password/login') {
        currentIdentity = 'bob';
        return makeJsonResponse({ ok: true, userId: 'user-bob', apiKey: 'bob-fresh-key', keyId: 'kid-bob' });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [] });
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_600); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_200); });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Open AccountSwitcher -> click Sign Out All, exceeding 8s failsafe
    const triggers = screen.getAllByTestId('account-switcher-trigger');
    fireEvent.click(triggers[0]!);
    const signOutAllBtn = screen.getByTestId('sign-out-all-btn');
    fireEvent.click(signOutAllBtn);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_100); });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    afterFailsafe = true;

    // Log in as Bob before Sign Out All finishes
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'BobPass123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Now stale Sign Out All finishes -> BOTH Alice & Charlie must be removed, while Bob survives cleanly!
    await act(async () => {
      resolveLateSignAll?.();
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect(await bio.getAuthKey('https://native.example')).toBe('bob-fresh-key');
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);

    // Cold restart keeps ONLY Bob (Alice & Charlie both stayed deleted)
    cleanup();
    vi.resetModules();
    const { App: ColdSignAllApp } = await import('../src/app.js');
    render(<ColdSignAllApp />);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_600); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_200); });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
    const coldSignAllBio = await import('../src/biometric-auth.js');
    expect(await coldSignAllBio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect((await coldSignAllBio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
  }, 20_000);

  it('[Round 4 P0-1] bounds hung registerDeviceToken header and JSON body reads, releases target lock, and keeps ordinary login non-blocking while bounding strict switch with 504', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const bio = await import('../src/biometric-auth.js');
    const registry = await import('../src/push-token-registry.js');
    const pushMod = await import('../src/push-notifications.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    pushMod.resetAndroidBackgroundPushStateForTesting();
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();
    pushMod.setLiveActivitySyncTimeoutMsForTesting(120);

    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      username: 'alice',
      displayName: 'Alice',
    });
    // Pre-existing retryable history item on the exact same token must NOT be cleared on timed-out register
    await registry.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 0,
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'shared-tok-r4',
      platform: 'ios',
      apiKey: null,
      pushUnregistered: false,
      keyRevoked: true,
    });

    let registerMode: 'hang_header' | 'hang_body' | 'ok' = 'hang_header';
    let abortSignals = 0;
    let bodyCanceled = false;
    fetchMock.mockImplementation(async (url: string, req: { raw?: RequestInit }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/push/register') {
        req.raw?.signal?.addEventListener('abort', () => { abortSignals += 1; });
        if (registerMode === 'hang_header') {
          return await new Promise<Response>(() => {});
        }
        if (registerMode === 'hang_body') {
          return {
            ok: true,
            status: 200,
            body: { cancel: vi.fn(async () => { bodyCanceled = true; }) },
            clone() { return this; },
            json: () => new Promise(() => {}),
          } as unknown as Response;
        }
        return makeJsonResponse({ unregisterToken: 'fresh-unreg-r4' });
      }
      if (path === '/api/push/unregister') {
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });

    await pushMod.initPushNotifications('alice-key', 'https://native.example');
    // Part A: Header hang aborts within ~120ms, releases runWithPushTargetLock, keeps target tracked and keeps prior history intact
    void pushListeners.registration?.({ value: 'shared-tok-r4' });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(abortSignals).toBe(1);
    const afterHeaderTimeout = await registry.getRegisteredPushTargets('https://native.example', 'user-alice');
    expect(afterHeaderTimeout.some((t) => t.token === 'shared-tok-r4' && t.cleanupKind === 'history')).toBe(true);

    // Part B: JSON body hang on HTTP 200 cancels body stream, releases target lock within ~120ms, and does not falsely clear history
    registerMode = 'hang_body';
    void pushListeners.registration?.({ value: 'shared-tok-r4' });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(bodyCanceled).toBe(true);
    const afterBodyTimeout = await registry.getRegisteredPushTargets('https://native.example', 'user-alice');
    expect(afterBodyTimeout.some((t) => t.token === 'shared-tok-r4' && t.cleanupKind === 'history')).toBe(true);

    // Part C: While a prior registration is STILL holding target lock, ordinary best_effort switch does NOT hang; strict switch bounds with 504
    registerMode = 'hang_header';
    void pushListeners.registration?.({ value: 'locked-tok-r4' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const bestEffortP = pushSwitch.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      historyCleanupMode: 'best_effort',
      serverUrl: 'https://native.example',
      toUserId: 'user-bob',
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(110); });
    expect(await bestEffortP).toEqual({ ok: true });

    // Re-lock and verify strict confirmed switch bounds with 504 push_cleanup_timeout instead of hanging
    registerMode = 'hang_header';
    pushMod.setLiveActivitySyncTimeoutMsForTesting(12_000);
    await pushMod.initPushNotifications('alice-key', 'https://native.example');
    void pushListeners.registration?.({ value: 'strict-locked-tok' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const strictP = pushSwitch.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      historyCleanupMode: 'confirmed',
      serverUrl: 'https://native.example',
      fromUserId: 'user-alice',
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_200); });
    expect(await strictP).toEqual({
      ok: false,
      status: 504,
      error: 'push_cleanup_timeout',
    });

    // Part D: Next clean 200 OK succeeds cleanly once lock releases
    pushMod.setLiveActivitySyncTimeoutMsForTesting(120);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_100); });
    registerMode = 'ok';
    await pushMod.initPushNotifications('alice-key', 'https://native.example');
    const okRegP = pushListeners.registration?.({ value: 'shared-tok-r4' });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    await okRegP;
    const afterOk = await registry.getRegisteredPushTargets('https://native.example', 'user-alice');
    expect(afterOk.some((t) => t.token === 'shared-tok-r4' && t.confirmed === true && t.unregisterToken === 'fresh-unreg-r4' && t.cleanupKind !== 'history')).toBe(true);
    pushMod.setLiveActivitySyncTimeoutMsForTesting(5_000);
    pushSwitch.resetHistoryPushRetryTimersForTests();
  }, 15_000);

  it('[Round 4 P0-2] persists secretless PendingHistoryBucketRescan when buckets/users/keys are unavailable and gates history supersede strictly on server confirmation', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const bio = await import('../src/biometric-auth.js');
    const registry = await import('../src/push-token-registry.js');
    const pushMod = await import('../src/push-notifications.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    pushMod.resetAndroidBackgroundPushStateForTesting();
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();

    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-secret-r4',
      username: 'alice',
      displayName: 'Alice',
    });
    // Seed cold-start Alice Push target (NO unregisterToken) + Live Activity target
    await registry.recordRegisteredPushTarget({
      token: 'alice-rescan-push',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    });
    await registry.recordRegisteredLiveActivityTarget({
      token: 'alice-rescan-la',
      tokenKind: 'update',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    });

    // Clear in-memory caches (cold restart) while preserving Preferences
    localStorage.clear();
    vi.resetModules();
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const coldRegistry = await import('../src/push-token-registry.js');
    const coldSwitch = await import('../src/push-account-switch.js');

    const unregCalls: Array<{ path: string; token?: string; auth?: string }> = [];
    fetchMock.mockImplementation(async (url: string, req: { headers: Record<string, string>; body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/push/unregister' || path === '/api/push/live-activity/unregister') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) as { token?: string } : {};
        unregCalls.push({ path, token: body.token, auth: req.headers['authorization'] });
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });

    // Both deck_push_users_v1 and target buckets hang during ordinary login switch -> records secretless PendingHistoryBucketRescan
    prefsBehavior.hangGetPredicate = (key) => key.startsWith('deck_push_users_v1:') || key.startsWith('deck_push_target_v1:');
    const switchP = coldSwitch.preparePushNotificationsForAccountSwitch({
      requireConfirmed: true,
      historyCleanupMode: 'best_effort',
      serverUrl: 'https://native.example',
      toUserId: 'user-bob',
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(await switchP).toEqual({ ok: true });

    const rescanRaw = prefsStore.get('deck_push_history_rescan_v1:https%3A%2F%2Fnative.example') ?? '';
    expect(rescanRaw).toContain('capturedBeforeAt');
    expect(rescanRaw).not.toContain('alice-secret-r4');
    expect(prefsStore.get('deck_push_pending_unregister_v1:https%3A%2F%2Fnative.example') ?? '').not.toContain('alice-secret-r4');

    // Recover storage and trigger scheduled retry -> unregisters Alice Push + LA cleanly!
    prefsBehavior.hangGetPredicate = null;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
    await act(async () => { await coldSwitch.waitForInFlightHistoryPushRetriesForTests(); });
    expect(unregCalls).toEqual(expect.arrayContaining([
      { path: '/api/push/unregister', token: 'alice-rescan-push', auth: 'Bearer alice-secret-r4' },
      { path: '/api/push/live-activity/unregister', token: 'alice-rescan-la', auth: 'Bearer alice-secret-r4' },
    ]));
    expect(await coldRegistry.getPendingPushUnregisters('https://native.example')).toEqual([]);

    // Part B: pre-POST unconfirmed Push AND LA capacity abort MUST NOT clear/supersede pending history entry; only confirmed=true clears history, while logout_revoke remains isolated
    await coldRegistry.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl: 'https://native.example',
      userId: 'user-carol',
      token: 'carol-tok',
      platform: 'ios',
      apiKey: 'carol-key',
      pushUnregistered: false,
      keyRevoked: true,
    });
    await coldRegistry.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: 'https://native.example',
      userId: 'user-dave',
      token: 'carol-tok',
      platform: 'ios',
      apiKey: 'dave-key',
      revokeKeyId: 'kid-dave',
      pushUnregistered: false,
      keyRevoked: false,
    });
    await coldRegistry.recordRegisteredPushTarget({
      token: 'carol-tok',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-carol',
      generation: 5,
      confirmed: false,
    });
    let pendingList = await coldRegistry.getPendingPushUnregisters('https://native.example');
    expect(pendingList.some((p) => p.userId === 'user-carol' && p.cleanupKind === 'history')).toBe(true);
    expect(await coldRegistry.isHistoryTargetSuperseded('push', {
      serverUrl: 'https://native.example',
      userId: 'user-carol',
      token: 'carol-tok',
      registrationGeneration: 1,
      updatedAt: 0,
    })).toBe(false);

    // Explicit confirmed=true supersedes carol history WITHOUT clearing dave logout_revoke!
    await coldRegistry.recordRegisteredPushTarget({
      token: 'carol-tok',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-carol',
      generation: 6,
      confirmed: true,
    });
    pendingList = await coldRegistry.getPendingPushUnregisters('https://native.example');
    expect(pendingList.some((p) => p.userId === 'user-carol' && p.cleanupKind === 'history')).toBe(false);
    expect(pendingList.some((p) => p.userId === 'user-dave' && p.cleanupKind === 'logout_revoke')).toBe(true);

    // LA atCapacity started=false keeps history intact; confirmed=true clears history
    await coldRegistry.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'history',
      registrationGeneration: 1,
      liveActivityTokenKind: 'update',
      serverUrl: 'https://native.example',
      userId: 'user-eve',
      token: 'eve-la-tok',
      platform: 'ios',
      apiKey: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    for (let i = 0; i < 32; i += 1) {
      await coldRegistry.markLiveActivityRegisterAttemptStarted({
        token: 'eve-la-tok',
        tokenKind: 'update',
        serverUrl: 'https://native.example',
        userId: 'user-eve',
        generation: 2,
      }, `op-full-${i}`);
    }
    const overCapacity = await coldRegistry.markLiveActivityRegisterAttemptStarted({
      token: 'eve-la-tok',
      tokenKind: 'update',
      serverUrl: 'https://native.example',
      userId: 'user-eve',
      generation: 3,
      confirmed: true,
    }, 'op-overflow');
    expect(overCapacity.started).toBe(false);
    expect((await coldRegistry.getPendingPushUnregisters('https://native.example')).some((p) => p.userId === 'user-eve' && p.cleanupKind === 'history')).toBe(true);

    await coldRegistry.markLiveActivityRegisterAttemptSettled({
      serverUrl: 'https://native.example',
      userId: 'user-eve',
      token: 'eve-la-tok',
      opId: 'op-full-0',
      confirmed: true,
    });
    expect((await coldRegistry.getPendingPushUnregisters('https://native.example')).some((p) => p.userId === 'user-eve' && p.cleanupKind === 'history')).toBe(false);
    coldSwitch.resetHistoryPushRetryTimersForTests();
  }, 15_000);

  it('[Round 4 P0-3] deletes unavailable-at-snapshot Charlie on recovery while preserving subsequent Bob or same-UID login, and drains no-login index-outage Sign Out All cleanly', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const bio = await import('../src/biometric-auth.js');
    const registry = await import('../src/push-token-registry.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    bio.resetPendingAccountCleanupsForTests();
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();

    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));

    // Part A: Charlie key slot unavailable at Sign Out All snapshot time, Bob logs in after 8s failsafe, storage recovers -> BOTH Alice & Charlie deleted, Bob survives!
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-charlie',
      apiKey: 'charlie-key',
      keyId: 'kid-charlie',
      username: 'charlie',
      displayName: 'Charlie',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });
    await registry.recordRegisteredPushTarget({
      token: 'slow-r4-tok-1',
      platform: 'ios',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      generation: 1,
      confirmed: true,
    });
    await registry.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'slow-r4-tok',
      platform: 'ios',
      apiKey: 'alice-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    localStorage.setItem('deck_server_url', 'https://native.example');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-alice', baseUrl: 'https://native.example' }));

    let resolveSlowUnreg!: () => void;
    let currentMe: 'alice' | 'bob' = 'alice';
    let afterFailsafeR4 = false;
    fetchMock.mockImplementation(async (url: string, req: { body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/user/me') {
        return currentMe === 'bob'
          ? makeJsonResponse({ id: 'user-bob', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true })
          : makeJsonResponse({ id: 'user-alice', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/push/unregister') {
        if (afterFailsafeR4) return makeJsonResponse({ ok: true });
        const parsed = typeof req.body === 'string' ? JSON.parse(req.body) as { token?: string } : {};
        if (parsed.token === 'slow-r4-tok') {
          return await new Promise<Response>((resolve) => {
            resolveSlowUnreg = () => resolve(makeJsonResponse({ ok: true }));
          });
        }
        return await new Promise<Response>(() => {});
      }
      if (path === '/api/auth/password/login') {
        currentMe = 'bob';
        return makeJsonResponse({ ok: true, userId: 'user-bob', apiKey: 'bob-key', keyId: 'kid-bob' });
      }
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/server') return makeJsonResponse({ servers: [] });
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_600); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_200); });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Charlie's slot times out during captureSavedAccountSnapshots at Sign Out All click!
    prefsBehavior.hangGetPredicate = (key) => key.includes('user-charlie') && key.startsWith('deck_auth_key_v3:');
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    fireEvent.click(screen.getByTestId('sign-out-all-btn'));
    await act(async () => { await vi.advanceTimersByTimeAsync(9_100); });
    expect(screen.queryByTestId('auth-credential-cleanup-gate')).toBeNull();
    afterFailsafeR4 = true;

    // Storage recovers and Bob logs in
    prefsBehavior.hangGetPredicate = null;
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'BobPass123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_800); });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    await act(async () => {
      resolveSlowUnreg?.();
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);

    // Part B: Same-UID preservation + no-login index outage cleanup recovery
    await bio.preparePendingAccountCleanup('https://native.example', { mode: 'all' });
    // Simulate same-UID (user-bob) fresh login after Sign Out All started, while stale user-old stays pre-cutoff
    prefsStore.set(
      'deck_auth_key_v3:https%3A%2F%2Fnative.example:user-old',
      'old-secret',
    );
    prefsStore.set(
      'deck_accounts_v3:https%3A%2F%2Fnative.example',
      JSON.stringify([
        { userId: 'user-bob', username: 'bob', displayName: 'Bob', updatedAt: 1000, commitSeq: 1 },
        { userId: 'user-old', username: 'old', displayName: 'Old', updatedAt: 900, commitSeq: 0 },
      ]),
    );
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-bob',
      apiKey: 'bob-relogin-key',
      username: 'bob',
      displayName: 'Bob',
    });
    const pendingRec = prefsStore.get('deck_pending_account_cleanup_v1:https%3A%2F%2Fnative.example') ?? '';
    expect(pendingRec).not.toContain('bob-relogin-key');
    await bio.drainPendingAccountCleanups('https://native.example');
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);

    // Part C: Index outage during PendingAccountCleanup (cold restart with empty session cache) -> stays pending and cleans cleanly when storage recovers!
    await bio.preparePendingAccountCleanup('https://native.example', { mode: 'all' });
    localStorage.clear();
    vi.resetModules();
    const outageBio = await import('../src/biometric-auth.js');
    prefsBehavior.hangGetPredicate = (key) => key.startsWith('deck_accounts_v3:');
    const unavailDrainP = outageBio.drainPendingAccountCleanups('https://native.example');
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    expect(await unavailDrainP).toBe('unavailable');
    prefsBehavior.hangGetPredicate = null;
    await outageBio.initializeServerScopedAuth('https://native.example');
    expect(await outageBio.listSavedAccounts('https://native.example')).toEqual([]);
    expect(await outageBio.getAuthKey('https://native.example')).toBeNull();
  }, 20_000);

  it('[Round 4 P0-4 & P0-5] bounds hanging CapacitorUpdater.set/next/cancelDelay/delete and /app-build.json, and distinguishes unavailable deck_server_url from wrong-origin', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    // Reset module state and test P0-4: hanging CapacitorUpdater.set() enters degraded without poisoning or blocking notifyAppReady/resume
    prefsStore.set('deck_server_url', 'https://ota-r4.example');
    prefsStore.set('deck_ota_bundle_meta:ota-next-r4', JSON.stringify({
      origin: 'https://ota-r4.example',
      edition: 'public',
      versionSource: 'ci',
      version: 42,
      buildTime: '2026-12-01T00:00:00.000Z',
    }));
    let nextBundleId: string | null = 'ota-next-r4';
    updaterMocks.current.mockImplementation(async () => ({ bundle: { id: 'builtin', version: '1' } }));
    updaterMocks.getNextBundle.mockImplementation(async () => (nextBundleId ? { id: nextBundleId } : null));
    updaterMocks.set.mockImplementation(() => new Promise(() => {}));
    updaterMocks.next.mockImplementation(() => new Promise(() => {}));
    updaterMocks.cancelDelay.mockImplementation(() => new Promise(() => {}));
    updaterMocks.delete.mockImplementation(() => new Promise(() => {}));

    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/app-build.json')) {
        return {
          ok: true,
          status: 200,
          body: { cancel: vi.fn(async () => undefined) },
          clone() { return this; },
          json: () => new Promise(() => {}),
        } as unknown as Response;
      }
      return makeJsonResponse({ version: 42, sha256: 'a'.repeat(64), url: '/api/updates/bundle.zip' });
    });

    const ota = await import('../src/update-manager.js');
    const initP = ota.initUpdateManager();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    await initP;

    expect(updaterMocks.notifyAppReady).toHaveBeenCalled();
    expect(updaterMocks.setMultiDelay).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
    expect(updaterMocks.delete).not.toHaveBeenCalled();
    expect(prefsStore.get('deck_ota_rejected_version:public:https://ota-r4.example')).toBeUndefined();

    // Resume after set() recovers -> promotes cleanly without reload poisoning!
    updaterMocks.set.mockImplementation(async () => undefined);
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/app-build.json')) {
        return makeJsonResponse({ buildId: 'builtin', buildTime: '2026-11-01T00:00:00.000Z', edition: 'public' });
      }
      return makeJsonResponse({ version: 42 });
    });
    appListeners.appStateChange?.({ isActive: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(updaterMocks.set).toHaveBeenCalledWith({ id: 'ota-next-r4' });

    // P0-5: hanging deck_server_url read enters degraded WITHOUT canceling/deleting valid next bundle; genuine wrong-origin quarantines cleanly
    vi.resetModules();
    updaterMocks.notifyAppReady.mockClear();
    updaterMocks.next.mockClear();
    updaterMocks.delete.mockClear();
    updaterMocks.set.mockClear();
    nextBundleId = 'ota-next-origin';
    prefsStore.set('deck_server_url', 'https://s1.example');
    prefsStore.set('deck_ota_bundle_meta:ota-next-origin', JSON.stringify({
      origin: 'https://s1.example',
      edition: 'public',
      versionSource: 'ci',
      version: 50,
      buildTime: '2026-12-02T00:00:00.000Z',
    }));
    updaterMocks.set.mockImplementation(async () => undefined);
    updaterMocks.next.mockImplementation(async ({ id }: { id: string }) => {
      nextBundleId = id === 'builtin' ? null : id;
    });
    updaterMocks.cancelDelay.mockImplementation(async () => undefined);
    updaterMocks.delete.mockImplementation(async () => undefined);

    prefsBehavior.hangGetPredicate = (key) => key === 'deck_server_url';
    const ota2 = await import('../src/update-manager.js');
    const degradedOriginP = ota2.initUpdateManager();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    await degradedOriginP;
    expect(updaterMocks.notifyAppReady).toHaveBeenCalled();
    expect(updaterMocks.next).not.toHaveBeenCalled();
    expect(updaterMocks.delete).not.toHaveBeenCalled();

    // Recover deck_server_url to genuine wrong origin -> quarantines cleanly!
    prefsBehavior.hangGetPredicate = null;
    prefsStore.set('deck_server_url', 'https://s2.example');
    appListeners.appStateChange?.({ isActive: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(updaterMocks.next).toHaveBeenCalledWith({ id: 'builtin' });
    expect(updaterMocks.delete).toHaveBeenCalledWith({ id: 'ota-next-origin' });
  }, 15_000);

  it('[Round 5 P0-1] scoped cleanupOpId prevents late SignOutAll or Logout from deleting post-drain Bob after foreground drain consumes the record', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const bio = await import('../src/biometric-auth.js');
    const registry = await import('../src/push-token-registry.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    bio.resetPendingAccountCleanupsForTests();
    registry.resetPushTokenRegistryForTests();
    pushSwitch.resetHistoryPushRetryTimersForTests();
    await import('../src/native.js').then((n) => n.setServerUrl('https://native.example'));

    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-charlie',
      apiKey: 'charlie-key',
      keyId: 'kid-charlie',
      username: 'charlie',
      displayName: 'Charlie',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });
    await registry.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'slow-r5-tok',
      platform: 'ios',
      apiKey: 'alice-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    localStorage.setItem('deck_server_url', 'https://native.example');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-alice', baseUrl: 'https://native.example' }));

    let resolveSlowUnreg!: () => void;
    fetchMock.mockImplementation(async (url: string, req: { body?: unknown }) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-alice', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/push/unregister') {
        const parsed = typeof req.body === 'string' ? JSON.parse(req.body) as { token?: string } : {};
        if (parsed.token === 'slow-r5-tok') {
          return await new Promise<Response>((resolve) => {
            resolveSlowUnreg = () => resolve(makeJsonResponse({ ok: true }));
          });
        }
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/auth/oauth/config') return makeJsonResponse({ github: false, google: false });
      if (path === '/api/auth/email/config') return makeJsonResponse({ enabled: false });
      if (path === '/api/server') return makeJsonResponse({ servers: [] });
      return makeJsonResponse({ ok: true, servers: {}, value: null });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_600); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_200); });
    await flushDynamicImportsUntil(() => screen.queryByTestId('dashboard-page') !== null);
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Part A: Start Sign Out All (creates cleanupOpId, then stalls on slow push unregister)
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    fireEvent.click(screen.getByTestId('sign-out-all-btn'));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(prefsStore.get('deck_pending_account_cleanup_v1:https%3A%2F%2Fnative.example')).toBeTruthy();

    // Foreground drain consumes Alice's pending cleanup BEFORE late SignOutAll finishes!
    await bio.drainPendingAccountCleanups('https://native.example');
    expect(prefsStore.get('deck_pending_account_cleanup_v1:https%3A%2F%2Fnative.example')).toBeUndefined();
    expect(await bio.listSavedAccounts('https://native.example')).toEqual([]);

    // User logs in as Bob (even without bumping App loginCommitGenerationRef!)
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-bob',
      apiKey: 'bob-key',
      keyId: 'kid-bob',
      username: 'bob',
      displayName: 'Bob',
    });

    // Late SignOutAll finally finishes push teardown and enters executePendingAccountCleanup(cleanupOpId):
    // Must recognize its cleanupOpId was already drained and NEVER fabricate a fresh mode='all' record to delete Bob!
    await act(async () => {
      resolveSlowUnreg?.();
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect(await bio.getAuthKey('https://native.example')).toBe('bob-key');

    // Part B: Direct executePendingAccountCleanup(cleanupOpId) counterexample after drain + login
    const prepared = await bio.preparePendingAccountCleanup('https://native.example', { mode: 'all' });
    expect(prepared?.opId).toBeTruthy();
    await bio.drainPendingAccountCleanups('https://native.example');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-charlie',
      apiKey: 'charlie-key',
      keyId: 'kid-charlie',
      username: 'charlie',
      displayName: 'Charlie',
    });
    const staleResult = await bio.executePendingAccountCleanup('https://native.example', {
      cleanupOpId: prepared!.opId,
      mode: 'all',
      clearActiveSession: true,
    });
    expect(staleResult).toEqual({ outcome: 'cleaned', preservedCount: 1 });
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-charlie']);
    expect(await bio.getAuthKey('https://native.example')).toBe('charlie-key');
  }, 20_000);

  it('[Round 5 P0-2] failed/timed-out pre-POST Push and Live Activity re-registrations never advance lastConfirmedGeneration/At or supersede gen1 history retries', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const registry = await import('../src/push-token-registry.js');
    const push = await import('../src/push-notifications.js');
    const coldSwitch = await import('../src/push-account-switch.js');
    const bio = await import('../src/biometric-auth.js');

    // Alice has confirmed gen1 Push & Live Activity registrations
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });
    await registry.recordRegisteredPushTarget({
      token: 'apns-tok-r5',
      platform: 'ios',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    });
    await registry.markLiveActivityRegisterAttemptStarted({
      token: 'la-tok-r5',
      tokenKind: 'update',
      bundleId: 'im.codes',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    }, 'op-la-gen1');
    await registry.markLiveActivityRegisterAttemptSettled({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'la-tok-r5',
      opId: 'op-la-gen1',
      confirmed: true,
    });

    const initialPush = (await registry.getRegisteredPushTargets('https://native.example', 'user-alice'))[0]!;
    const initialLa = (await registry.getRegisteredLiveActivityTargets('https://native.example', 'user-alice'))[0]!;
    expect(initialPush.lastConfirmedGeneration).toBe(1);
    expect(initialLa.lastConfirmedGeneration).toBe(1);
    const capturedBeforeAt = Math.max(initialPush.lastConfirmedAt ?? 0, initialLa.lastConfirmedAt ?? 0) + 1;

    // Queue Alice gen1 history retries for BOTH Push and Live Activity
    await registry.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'apns-tok-r5',
      platform: 'ios',
      apiKey: null,
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    await registry.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'history',
      registrationGeneration: 1,
      liveActivityTokenKind: 'update',
      bundleId: 'im.codes',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'la-tok-r5',
      platform: 'ios',
      apiKey: null,
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });

    // Now Alice re-registers at gen5, but Push POST returns 500 and LA register settles unconfirmed
    let pushPostAttempts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/push/register') {
        pushPostAttempts += 1;
        return new Response(JSON.stringify({ error: 'internal_error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeJsonResponse({ ok: true });
    });

    const initPushP = push.initPushNotifications('alice-key', 'https://native.example', 'user-alice');
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    pushListeners.registration?.({ value: 'apns-tok-r5' });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await initPushP;
    expect(pushPostAttempts).toBe(1);

    await registry.markLiveActivityRegisterAttemptStarted({
      token: 'la-tok-r5',
      tokenKind: 'update',
      bundleId: 'im.codes',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 5,
      confirmed: false,
    }, 'op-la-gen5');
    await registry.markLiveActivityRegisterAttemptSettled({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'la-tok-r5',
      opId: 'op-la-gen5',
      confirmed: false,
    });

    // Both confirmed flags stay true for logout safety, WHILE lastConfirmedGeneration MUST remain 1!
    const pushBucketsOnly = await registry.getRegisteredPushTargetsWithStatus(
      'https://native.example',
      'user-alice',
      { includePending: false },
    );
    const laBucketsOnly = await registry.getRegisteredLiveActivityTargetsWithStatus(
      'https://native.example',
      'user-alice',
      { includePending: false },
    );
    expect(pushBucketsOnly.targets[0]?.confirmed).toBe(true);
    expect(pushBucketsOnly.targets[0]?.lastConfirmedGeneration).toBe(1);
    expect(pushBucketsOnly.targets[0]?.lastConfirmedAt).toBe(initialPush.lastConfirmedAt);
    expect(laBucketsOnly.targets[0]?.confirmed).toBe(true);
    expect(laBucketsOnly.targets[0]?.lastConfirmedGeneration).toBe(1);
    expect(laBucketsOnly.targets[0]?.lastConfirmedAt).toBe(initialLa.lastConfirmedAt);

    // Gen1 history retries MUST NOT be superseded!
    const pendingBefore = await registry.getPendingPushUnregisters('https://native.example');
    expect(pendingBefore.some((p) => p.token === 'apns-tok-r5' && p.cleanupKind === 'history')).toBe(true);
    expect(pendingBefore.some((p) => p.token === 'la-tok-r5' && p.cleanupKind === 'history')).toBe(true);
    expect(await registry.isHistoryTargetSuperseded('push', {
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'apns-tok-r5',
      registrationGeneration: 1,
      updatedAt: capturedBeforeAt,
    })).toBe(false);
    expect(await registry.isHistoryTargetSuperseded('live_activity', {
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'la-tok-r5',
      registrationGeneration: 1,
      updatedAt: capturedBeforeAt,
    })).toBe(false);

    // Reader with pending included STILL yields the history cleanup items rather than suppressing them
    const pushAll = await registry.getRegisteredPushTargets('https://native.example', 'user-alice');
    const laAll = await registry.getRegisteredLiveActivityTargets('https://native.example', 'user-alice');
    expect(pushAll.some((t) => t.token === 'apns-tok-r5' && t.cleanupKind === 'history')).toBe(true);
    expect(laAll.some((t) => t.token === 'la-tok-r5' && t.cleanupKind === 'history')).toBe(true);
    void coldSwitch;
  }, 15_000);

  it('[Round 5 P0-3] resolvePendingHistoryBucketRescans never reads pending targets or overwrites logout_revoke (including revokeKeyId: null) with history', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const registry = await import('../src/push-token-registry.js');
    const coldSwitch = await import('../src/push-account-switch.js');

    // Seed active logout_revoke entries (WITH revokeKeyId: null, e.g. Live Activity & key-null Push logout)
    await registry.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'logout_revoke',
      liveActivityTokenKind: 'update',
      bundleId: 'im.codes',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'la-logout-null-key',
      platform: 'ios',
      apiKey: 'alice-la-secret',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    await registry.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'push-logout-null-key',
      platform: 'ios',
      apiKey: 'alice-push-secret',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });

    // Even direct history writes on the exact same (targetKind, userId, token) MUST NOT clobber logout_revoke!
    await registry.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'history',
      registrationGeneration: 1,
      liveActivityTokenKind: 'update',
      bundleId: 'im.codes',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'la-logout-null-key',
      platform: 'ios',
      apiKey: null,
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });

    // Queue a PendingHistoryBucketRescan (as when storage had previously failed during logout/switch)
    await registry.recordPendingHistoryBucketRescan({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      excludeUserId: 'user-bob',
      capturedBeforeAt: Date.now() + 10_000,
      includePush: true,
      includeLiveActivity: true,
    });

    // Keep unregister failing on initial switch drain so pending records stay inspected without wiping
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    }));

    expect((await registry.getRegisteredLiveActivityTargetsWithStatus('https://native.example', 'user-alice', { includePending: false })).targets).toEqual([]);
    expect((await registry.getRegisteredPushTargetsWithStatus('https://native.example', 'user-alice', { includePending: false })).targets).toEqual([]);

    await act(async () => {
      await coldSwitch.drainPendingHistoryTargetsForTests('https://native.example');
    });

    const pending = await registry.getPendingPushUnregisters('https://native.example');
    const laRevoke = pending.find((p) => p.token === 'la-logout-null-key');
    const pushRevoke = pending.find((p) => p.token === 'push-logout-null-key');
    expect(laRevoke?.cleanupKind).toBe('logout_revoke');
    expect(laRevoke?.apiKey).toBe('alice-la-secret');
    expect(pushRevoke?.cleanupKind).toBe('logout_revoke');
    expect(pushRevoke?.apiKey).toBe('alice-push-secret');
  }, 15_000);

  it('[Round 5 P0-4] bounds hanging next(), cancelDelay(), and delete() on real origin_mismatch quarantines without blocking notifyAppReady', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    // Case A: origin_mismatch where CapacitorUpdater.next({ id: 'builtin' }) hangs indefinitely
    prefsStore.set('deck_server_url', 'https://s2.example');
    prefsStore.set('deck_ota_bundle_meta:ota-next-r5a', JSON.stringify({
      origin: 'https://s1.example',
      edition: 'public',
      versionSource: 'ci',
      version: 60,
      buildTime: '2026-12-03T00:00:00.000Z',
    }));
    updaterMocks.current.mockImplementation(async () => ({ bundle: { id: 'builtin', version: '1' } }));
    updaterMocks.getNextBundle.mockImplementation(async () => ({ id: 'ota-next-r5a' }));
    updaterMocks.next.mockImplementation(() => new Promise(() => {}));
    updaterMocks.cancelDelay.mockImplementation(() => new Promise(() => {}));
    updaterMocks.delete.mockImplementation(() => new Promise(() => {}));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/app-build.json')) {
        return makeJsonResponse({ buildId: 'builtin', buildTime: '2026-11-01T00:00:00.000Z', edition: 'public' });
      }
      return makeJsonResponse({ version: 1 });
    });

    const otaA = await import('../src/update-manager.js');
    const initA = otaA.initUpdateManager();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    await initA;

    expect(updaterMocks.next).toHaveBeenCalledWith({ id: 'builtin' });
    expect(updaterMocks.delete).not.toHaveBeenCalled();
    expect(updaterMocks.setMultiDelay).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
    expect(updaterMocks.notifyAppReady).toHaveBeenCalled();

    // Case B: origin_mismatch where next({ id: 'builtin' }) succeeds, while cancelDelay() AND delete() hang forever
    vi.resetModules();
    updaterMocks.notifyAppReady.mockClear();
    updaterMocks.next.mockClear();
    updaterMocks.cancelDelay.mockClear();
    updaterMocks.delete.mockClear();
    updaterMocks.setMultiDelay.mockClear();
    prefsStore.set('deck_ota_bundle_meta:ota-next-r5b', JSON.stringify({
      origin: 'https://s1.example',
      edition: 'public',
      versionSource: 'ci',
      version: 61,
      buildTime: '2026-12-04T00:00:00.000Z',
    }));
    let nextBundleIdR5b: string | null = 'ota-next-r5b';
    updaterMocks.getNextBundle.mockImplementation(async () => (nextBundleIdR5b ? { id: nextBundleIdR5b } : null));
    updaterMocks.next.mockImplementation(async ({ id }: { id: string }) => {
      nextBundleIdR5b = id === 'builtin' ? null : id;
    });
    updaterMocks.cancelDelay.mockImplementation(() => new Promise(() => {}));
    updaterMocks.delete.mockImplementation(() => new Promise(() => {}));

    const otaB = await import('../src/update-manager.js');
    const initB = otaB.initUpdateManager();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    await initB;

    expect(updaterMocks.next).toHaveBeenCalledWith({ id: 'builtin' });
    expect(updaterMocks.cancelDelay).toHaveBeenCalled();
    expect(updaterMocks.delete).toHaveBeenCalledWith({ id: 'ota-next-r5b' });
    expect(updaterMocks.notifyAppReady).toHaveBeenCalled();
  }, 15_000);

  it('[Round 6 P0-1] reserves cleanup cutoff synchronously before slow 4-slot snapshots (10s) and preserves post-failsafe Bob or same-UID login across execute and cold restart', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const bio = await import('../src/biometric-auth.js');
    bio.resetPendingAccountCleanupsForTests();
    for (const [uid, uname] of [
      ['user-eve', 'eve'],
      ['user-diana', 'diana'],
      ['user-charlie', 'charlie'],
      ['user-alice', 'alice'],
    ] as const) {
      await bio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: uid,
        apiKey: `${uname}-key`,
        keyId: `kid-${uname}`,
        username: uname,
        displayName: uname,
      });
    }

    // Slow first reads of A/C/D/E key slots (10s total gate while Bob commits store + switch at ~8.15s)
    let releaseSlowSnapshotGate!: () => void;
    const slowSnapshotGate = new Promise<void>((resolve) => {
      releaseSlowSnapshotGate = resolve;
    });
    const slowUsers = new Set(['user-alice', 'user-charlie', 'user-diana', 'user-eve']);
    let gated = true;
    prefsBehavior.getImpl = async (key: string) => {
      if (gated && key.startsWith('deck_auth_key_v3:') && [...slowUsers].some((u) => key.includes(u))) {
        await slowSnapshotGate;
      }
      return prefsStore.get(key) ?? null;
    };

    const cleanupStartP = bio.beginPendingAccountCleanupWithSnapshots('https://native.example', {
      mode: 'all',
      explicitUserIds: ['user-alice'],
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    // Bob commits store + switch inside server lock BEFORE slow snapshots finish (8151ms failsafe analogy)
    await bio.runWithServerAuthStorageLock('https://native.example', async () => {
      await bio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: 'user-bob',
        apiKey: 'bob-key',
        keyId: 'kid-bob',
        username: 'bob',
        displayName: 'Bob',
      });
      await bio.switchActiveAccount('https://native.example', 'user-bob');
    });
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');

    // Now slow snapshots finally resolve (with A/C/D/E) AFTER Bob committed!
    gated = false;
    prefsBehavior.getImpl = null;
    releaseSlowSnapshotGate();
    const prepResult = await cleanupStartP;
    expect(prepResult.cleanupOpId).toBeTruthy();

    // Case A: Execute with allowIndexClear: false & clearActiveSession: false -> Bob survives!
    const execRes = await bio.runWithServerAuthStorageLock('https://native.example', async () => (
      bio.executePendingAccountCleanup('https://native.example', {
        cleanupOpId: prepResult.cleanupOpId,
        mode: 'all',
        snapshots: prepResult.snapshots,
        allowIndexClear: false,
        clearActiveSession: false,
      })
    ));
    expect(execRes).toEqual({ outcome: 'cleaned', preservedCount: 1 });
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
    expect(await bio.getAuthKey('https://native.example')).toBe('bob-key');

    // Cold restart check: only Bob remains!
    vi.resetModules();
    const restartedBio = await import('../src/biometric-auth.js');
    await restartedBio.initializeServerScopedAuth('https://native.example');
    expect(await restartedBio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect((await restartedBio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);

    // Case B: Same-UID re-login during slow snapshot hang + cold restart drain
    let releaseSameUidGate!: () => void;
    const sameUidGate = new Promise<void>((resolve) => {
      releaseSameUidGate = resolve;
    });
    let gatedSame = true;
    prefsBehavior.getImpl = async (key: string) => {
      if (gatedSame && key.startsWith('deck_auth_key_v3:') && key.includes('user-bob')) {
        await sameUidGate;
      }
      return prefsStore.get(key) ?? null;
    };
    const sameStartP = restartedBio.beginPendingAccountCleanupWithSnapshots('https://native.example', {
      mode: 'all',
      explicitUserIds: ['user-bob'],
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    await restartedBio.runWithServerAuthStorageLock('https://native.example', async () => {
      await restartedBio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: 'user-bob',
        apiKey: 'bob-fresh-relogin-key',
        keyId: 'kid-bob-2',
        username: 'bob',
        displayName: 'Bob',
      });
    });
    gatedSame = false;
    prefsBehavior.getImpl = null;
    releaseSameUidGate();
    await sameStartP;

    vi.resetModules();
    const coldSameBio = await import('../src/biometric-auth.js');
    expect(await coldSameBio.drainPendingAccountCleanups('https://native.example')).toBe('cleaned');
    expect(await coldSameBio.getAuthKey('https://native.example')).toBe('bob-fresh-relogin-key');
    expect((await coldSameBio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
  }, 15_000);

  it('[Round 6 P0-2] gen5 confirm -> cold restart -> gen1 confirm -> history queue -> unregister 500 still keeps retryable=true and retries in background while later confirm supersedes', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const updateTok = 'e'.repeat(64);
    let registry = await import('../src/push-token-registry.js');
    let coldSwitch = await import('../src/push-account-switch.js');
    const bio = await import('../src/biometric-auth.js');

    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });

    // Boot 1: Confirm BOTH Push and Live Activity at gen5!
    await registry.recordRegisteredPushTarget({
      token: 'apns-restart-tok',
      platform: 'ios',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 5,
      confirmed: true,
    });
    await registry.markLiveActivityRegisterAttemptStarted({
      token: updateTok,
      tokenKind: 'update',
      bundleId: 'im.codes',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 5,
      confirmed: false,
    }, 'op-boot1-gen5');
    await registry.markLiveActivityRegisterAttemptSettled({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: updateTok,
      opId: 'op-boot1-gen5',
      confirmed: true,
    });

    // Cold restart: clear module memory while keeping persisted Preferences!
    vi.resetModules();
    registry = await import('../src/push-token-registry.js');
    coldSwitch = await import('../src/push-account-switch.js');

    // Boot 2: Confirm BOTH at gen1 (nativePushGeneration restarted at 0 -> 1!)
    await registry.recordRegisteredPushTarget({
      token: 'apns-restart-tok',
      platform: 'ios',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    });
    await registry.markLiveActivityRegisterAttemptStarted({
      token: updateTok,
      tokenKind: 'update',
      bundleId: 'im.codes',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: false,
    }, 'op-boot2-gen1');
    await registry.markLiveActivityRegisterAttemptSettled({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: updateTok,
      opId: 'op-boot2-gen1',
      confirmed: true,
    });

    const boot2Push = (await registry.getRegisteredPushTargets('https://native.example', 'user-alice', { includePending: false }))[0]!;
    const boot2La = (await registry.getRegisteredLiveActivityTargets('https://native.example', 'user-alice', { includePending: false }))[0]!;
    expect(boot2Push.lastConfirmedGeneration).toBe(1);
    expect(boot2La.lastConfirmedGeneration).toBe(1);

    // Queue history with current bucket's generation=1
    await registry.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'apns-restart-tok',
      platform: 'ios',
      apiKey: null,
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    await registry.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'history',
      registrationGeneration: 1,
      liveActivityTokenKind: 'update',
      bundleId: 'im.codes',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: updateTok,
      platform: 'ios',
      apiKey: null,
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });

    // Neither should be superseded by stale gen5 from Boot 1!
    const pushPendingItem = (await registry.getRegisteredPushTargets('https://native.example', 'user-alice'))
      .find((t) => t.token === 'apns-restart-tok' && t.cleanupKind === 'history');
    const laPendingItem = (await registry.getRegisteredLiveActivityTargets('https://native.example', 'user-alice'))
      .find((t) => t.token === updateTok && t.cleanupKind === 'history');
    expect(pushPendingItem).toBeTruthy();
    expect(laPendingItem).toBeTruthy();
    expect(await registry.isHistoryTargetSuperseded('push', pushPendingItem!)).toBe(false);
    expect(await registry.isHistoryTargetSuperseded('live_activity', laPendingItem!)).toBe(false);

    // Unregister returns 500 -> stays retryable=true, then succeeds on background retry!
    let unregAttempts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'https://native.example').pathname;
      if (path === '/api/push/unregister' || path === '/api/push/live-activity/unregister') {
        unregAttempts += 1;
        if (unregAttempts <= 2) {
          return new Response(JSON.stringify({ error: 'server_error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });

    const swRes = await coldSwitch.preparePushNotificationsForAccountSwitch({
      serverUrl: 'https://native.example',
      fromUserId: 'user-alice',
      fromApiKey: 'alice-key',
      allowBestEffortHistory: true,
    });
    expect(swRes).toEqual({ ok: true });
    expect(unregAttempts).toBe(2);
    expect(await registry.getPendingPushUnregisters('https://native.example')).toHaveLength(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
    await act(async () => { await coldSwitch.waitForInFlightHistoryPushRetriesForTests(); });
    expect(unregAttempts).toBeGreaterThanOrEqual(4);
    expect(await registry.getPendingPushUnregisters('https://native.example')).toEqual([]);

    // Positive control: a LATER confirmation DOES supersede an older history retry cleanly!
    await registry.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'apns-restart-tok',
      platform: 'ios',
      apiKey: null,
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    const ctrlPending = (await registry.getPendingPushUnregisters('https://native.example'))[0]!;
    await registry.recordRegisteredPushTarget({
      token: 'apns-restart-tok',
      platform: 'ios',
      apiKey: 'alice-key',
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      generation: 1,
      confirmed: true,
    });
    expect(await registry.isHistoryTargetSuperseded('push', {
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      token: 'apns-restart-tok',
      registrationGeneration: 1,
      updatedAt: ctrlPending.updatedAt,
    })).toBe(true);
  }, 15_000);

  it('[Round 6 P0-3] 403 rejection on real registerDeviceToken and registerSingleLiveActivityToken preserves pre-existing confirmed Push/LA buckets and queued history unregister', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const updateTok = 'f'.repeat(64);
    const proExt = await import('../src/pro-extension.js');
    const hasProSpy = vi.spyOn(proExt, 'hasNativeProPlugin').mockReturnValue(true);
    const getLaSpy = vi.spyOn(proExt, 'getNativeProLiveActivityPushTokens').mockResolvedValue({
      updateToken: updateTok,
      bundleId: 'im.codes',
      locale: 'zh-CN',
    });
    const subLaSpy = vi.spyOn(proExt, 'subscribeNativeProLiveActivityToken').mockImplementation(() => () => {});

    try {
      const bio = await import('../src/biometric-auth.js');
      const registry = await import('../src/push-token-registry.js');
      const push = await import('../src/push-notifications.js');
      const coldSwitch = await import('../src/push-account-switch.js');

      await bio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        apiKey: 'alice-key',
        keyId: 'kid-alice',
        username: 'alice',
        displayName: 'Alice',
      });

      // Seed existing confirmed gen1 Push & LA buckets PLUS queued gen1 history unregisters
      await registry.recordRegisteredPushTarget({
        token: 'apns-403-tok',
        platform: 'ios',
        apiKey: 'alice-key',
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        generation: 1,
        confirmed: true,
      });
      await registry.markLiveActivityRegisterAttemptStarted({
        token: updateTok,
        tokenKind: 'update',
        bundleId: 'im.codes',
        apiKey: 'alice-key',
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        generation: 1,
        confirmed: false,
      }, 'op-403-init');
      await registry.markLiveActivityRegisterAttemptSettled({
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        token: updateTok,
        opId: 'op-403-init',
        confirmed: true,
      });
      await registry.recordPendingPushUnregister({
        cleanupKind: 'history',
        registrationGeneration: 1,
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        token: 'apns-403-tok',
        platform: 'ios',
        apiKey: null,
        revokeKeyId: null,
        pushUnregistered: false,
        keyRevoked: true,
      });
      await registry.recordPendingPushUnregister({
        targetKind: 'live_activity',
        cleanupKind: 'history',
        registrationGeneration: 1,
        liveActivityTokenKind: 'update',
        bundleId: 'im.codes',
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        token: updateTok,
        platform: 'ios',
        apiKey: null,
        revokeKeyId: null,
        pushUnregistered: false,
        keyRevoked: true,
      });

      let push403Count = 0;
      let la403Count = 0;
      let pushUnregCalls = 0;
      let laUnregCalls = 0;
      fetchMock.mockImplementation(async (url: string) => {
        const path = new URL(url, 'https://native.example').pathname;
        if (path === '/api/push/register') {
          push403Count += 1;
          return new Response(JSON.stringify({ error: 'forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (path === '/api/push/live-activity/register') {
          la403Count += 1;
          return new Response(JSON.stringify({ error: 'forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (path === '/api/push/unregister') {
          pushUnregCalls += 1;
          return makeJsonResponse({ ok: true });
        }
        if (path === '/api/push/live-activity/unregister') {
          laUnregCalls += 1;
          return makeJsonResponse({ ok: true });
        }
        return makeJsonResponse({ ok: true });
      });

      const initP = push.initPushNotifications('alice-key', 'https://native.example', 'user-alice');
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      pushListeners.registration?.({ value: 'apns-403-tok' });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await initP;
      await registry.waitForInFlightPushRegistrations();

      expect(push403Count).toBe(1);
      expect(la403Count).toBe(1);

      // Both confirmed buckets AND both pending history unregisters MUST still exist!
      const pushBuckets = await registry.getRegisteredPushTargetsWithStatus(
        'https://native.example',
        'user-alice',
        { includePending: false },
      );
      const laBuckets = await registry.getRegisteredLiveActivityTargetsWithStatus(
        'https://native.example',
        'user-alice',
        { includePending: false },
      );
      expect(pushBuckets.targets.some((t) => t.token === 'apns-403-tok' && t.confirmed === true)).toBe(true);
      expect(laBuckets.targets.some((t) => t.token === updateTok && t.confirmed === true)).toBe(true);

      const pendingAfter403 = await registry.getPendingPushUnregisters('https://native.example');
      expect(pendingAfter403).toHaveLength(2);

      // Verify both pending items can still actually unregister cleanly!
      await coldSwitch.drainPendingHistoryTargetsForTests('https://native.example');
      expect(pushUnregCalls).toBe(1);
      expect(laUnregCalls).toBe(1);
      expect(await registry.getPendingPushUnregisters('https://native.example')).toEqual([]);
    } finally {
      hasProSpy.mockRestore();
      getLaSpy.mockRestore();
      subLaSpy.mockRestore();
    }
  }, 15_000);

  it('[Round 7 P0-1] foreground drain during paused deck_auth_commit_seq_v3 read never consumes uninitialized reserve op (single/all), drains ready ops, and preserves slow-snapshot Bob', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    // Seed C and A with non-zero commitSeq on server 1, plus an already-ready cleanup op on server 2
    const seedBio = await import('../src/biometric-auth.js');
    seedBio.resetPendingAccountCleanupsForTests();
    await seedBio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-charlie',
      apiKey: 'charlie-key',
      keyId: 'kid-charlie',
      username: 'charlie',
      displayName: 'Charlie',
    });
    await seedBio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-alice',
      apiKey: 'alice-key',
      keyId: 'kid-alice',
      username: 'alice',
      displayName: 'Alice',
    });
    await seedBio.storeAccountCredentials({
      serverUrl: 'https://ready-other.example',
      userId: 'user-stale',
      apiKey: 'stale-key',
      keyId: 'kid-stale',
      username: 'stale',
      displayName: 'Stale',
    });
    await seedBio.preparePendingAccountCleanup('https://ready-other.example', { mode: 'all' });

    // Simulate cold restart: wipe module state only, keep persisted Preferences.
    vi.resetModules();
    const bio = await import('../src/biometric-auth.js');

    let releaseSeqRead!: () => void;
    const seqGate = new Promise<void>((resolve) => {
      releaseSeqRead = resolve;
    });
    let pauseSeqRead = true;
    let notifySeqReadPaused!: () => void;
    const seqReadPausedP = new Promise<void>((resolve) => {
      notifySeqReadPaused = resolve;
    });
    prefsBehavior.getImpl = async (key: string) => {
      if (pauseSeqRead && key.startsWith('deck_auth_commit_seq_v3:')) {
        notifySeqReadPaused();
        await seqGate;
      }
      return prefsStore.get(key) ?? null;
    };

    // Start beginPendingAccountCleanupWithSnapshots(mode: 'all') and wait until seq read is paused.
    const beginAllP = bio.beginPendingAccountCleanupWithSnapshots('https://native.example', {
      mode: 'all',
      explicitUserIds: ['user-alice'],
    });
    await seqReadPausedP;

    // Foreground visibilitychange triggers drain on both servers while reserve is still uninitialized!
    expect(await bio.drainPendingAccountCleanups('https://native.example')).toBe('cleaned');
    // Already-ready op on the other server MUST still drain cleanly.
    expect(await bio.drainPendingAccountCleanups('https://ready-other.example')).toBe('cleaned');
    expect(await bio.listSavedAccounts('https://ready-other.example')).toEqual([]);

    // Now Bob logs in AFTER begin(all) started (queues on authSeqQueues behind reserve).
    let releaseSnapRead!: () => void;
    const snapGate = new Promise<void>((resolve) => {
      releaseSnapRead = resolve;
    });
    let pauseSnapRead = true;
    const bobLoginP = bio.runWithServerAuthStorageLock('https://native.example', async () => {
      await bio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: 'user-bob',
        apiKey: 'bob-key',
        keyId: 'kid-bob',
        username: 'bob',
        displayName: 'Bob',
      });
      await bio.switchActiveAccount('https://native.example', 'user-bob');
    });

    // Release seq read, pause snapshot read momentarily so Bob runs alongside slow snapshot, then finish.
    pauseSeqRead = false;
    prefsBehavior.getImpl = async (key: string) => {
      if (pauseSnapRead && key.startsWith('deck_auth_key_v3:') && (key.includes('user-alice') || key.includes('user-charlie'))) {
        await snapGate;
      }
      return prefsStore.get(key) ?? null;
    };
    releaseSeqRead();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    await bobLoginP;
    pauseSnapRead = false;
    prefsBehavior.getImpl = null;
    releaseSnapRead();

    const beginAllRes = await beginAllP;
    expect(beginAllRes.cleanupOpId).toBeTruthy();
    const execAllRes = await bio.runWithServerAuthStorageLock('https://native.example', async () => (
      bio.executePendingAccountCleanup('https://native.example', {
        cleanupOpId: beginAllRes.cleanupOpId,
        mode: 'all',
        snapshots: beginAllRes.snapshots,
        allowIndexClear: false,
        clearActiveSession: false,
      })
    ));
    // Old C & A MUST be evicted; Bob MUST survive!
    expect(execAllRes).toEqual({ outcome: 'cleaned', preservedCount: 1 });
    expect((await bio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');

    // Also prove single-logout path under the same paused seq-read + foreground drain interleaving!
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-dan',
      apiKey: 'dan-key',
      keyId: 'kid-dan',
      username: 'dan',
      displayName: 'Dan',
    });
    vi.resetModules();
    const singleBio = await import('../src/biometric-auth.js');
    let releaseSingleSeq!: () => void;
    const singleSeqGate = new Promise<void>((resolve) => {
      releaseSingleSeq = resolve;
    });
    let pauseSingleSeq = true;
    let notifySingleSeqPaused!: () => void;
    const singleSeqPausedP = new Promise<void>((resolve) => {
      notifySingleSeqPaused = resolve;
    });
    prefsBehavior.getImpl = async (key: string) => {
      if (pauseSingleSeq && key.startsWith('deck_auth_commit_seq_v3:')) {
        notifySingleSeqPaused();
        await singleSeqGate;
      }
      return prefsStore.get(key) ?? null;
    };
    const beginSingleP = singleBio.beginPendingAccountCleanupWithSnapshots('https://native.example', {
      mode: 'single',
      targetUserId: 'user-dan',
      explicitUserIds: ['user-dan'],
      filterSnapshots: (s) => s.userId === 'user-dan',
    });
    await singleSeqPausedP;
    expect(await singleBio.drainPendingAccountCleanups('https://native.example')).toBe('cleaned');
    pauseSingleSeq = false;
    prefsBehavior.getImpl = null;
    releaseSingleSeq();
    const singleRes = await beginSingleP;
    const execSingleRes = await singleBio.runWithServerAuthStorageLock('https://native.example', async () => (
      singleBio.executePendingAccountCleanup('https://native.example', {
        cleanupOpId: singleRes.cleanupOpId,
        mode: 'single',
        targetUserId: 'user-dan',
        snapshots: singleRes.snapshots,
        clearActiveSession: true,
      })
    ));
    expect(execSingleRes).toEqual({ outcome: 'cleaned', preservedCount: 0 });
    expect((await singleBio.listSavedAccounts('https://native.example')).map((a) => a.userId)).toEqual(['user-bob']);
    expect(await singleBio.getActiveAccountId('https://native.example')).toBeNull();
  }, 15_000);

  it('[Round 7 P0-2] legacy seq-less confirmed Push/LA buckets (gen5) still retry after restart 403 + unregister 500, and supersede only on later real confirmation (gen1)', async () => {
    vi.useFakeTimers();
    nativeState.isNative = true;
    nativeState.platform = 'ios';

    const updateTok = 'e'.repeat(64);
    const serverUrl = 'https://native.example';
    const userId = 'user-alice';
    const encodedServer = encodeURIComponent(serverUrl);
    const encodedUser = encodeURIComponent(userId);

    // Seed exact pre-upgrade e32bfabf8 format: confirmed=true, generation=5, NO lastConfirmedSeq / lastConfirmedAt!
    prefsStore.set(`deck_push_users_v1:${encodedServer}`, JSON.stringify([userId]));
    prefsStore.set(
      `deck_live_activity_target_v1:${encodedServer}:${encodedUser}`,
      JSON.stringify([{
        token: updateTok,
        tokenKind: 'update',
        bundleId: 'im.codes',
        serverUrl,
        userId,
        generation: 5,
        confirmed: true,
      }]),
    );
    prefsStore.set(
      `deck_push_target_v1:${encodedServer}:${encodedUser}`,
      JSON.stringify({
        token: 'apns-legacy-tok',
        platform: 'ios',
        serverUrl,
        userId,
        generation: 5,
        confirmed: true,
        updatedAt: 1000,
      }),
    );

    const proExt = await import('../src/pro-extension.js');
    const hasProSpy = vi.spyOn(proExt, 'hasNativeProPlugin').mockReturnValue(true);
    const getLaSpy = vi.spyOn(proExt, 'getNativeProLiveActivityPushTokens').mockResolvedValue({
      updateToken: updateTok,
      bundleId: 'im.codes',
      locale: 'zh-CN',
    });
    const subLaSpy = vi.spyOn(proExt, 'subscribeNativeProLiveActivityToken').mockImplementation(() => () => {});

    try {
      const bio = await import('../src/biometric-auth.js');
      const registry = await import('../src/push-token-registry.js');
      const push = await import('../src/push-notifications.js');
      const coldSwitch = await import('../src/push-account-switch.js');

      await bio.storeAccountCredentials({
        serverUrl,
        userId,
        apiKey: 'alice-key',
        keyId: 'kid-alice',
        username: 'alice',
        displayName: 'Alice',
      });

      // After upgrade, cold-start process runs on gen=1 and receives 403 on register (no new confirm).
      let unregAttempt = 0;
      let laUnregOkCount = 0;
      let pushUnregOkCount = 0;
      fetchMock.mockImplementation(async (url: string) => {
        const path = new URL(url, serverUrl).pathname;
        if (path === '/api/push/register' || path === '/api/push/live-activity/register') {
          return new Response(JSON.stringify({ error: 'forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (path === '/api/push/live-activity/unregister') {
          unregAttempt += 1;
          if (unregAttempt === 1) {
            return new Response(JSON.stringify({ error: 'db_error' }), { status: 500 });
          }
          laUnregOkCount += 1;
          return makeJsonResponse({ ok: true });
        }
        if (path === '/api/push/unregister') {
          if (unregAttempt <= 1 && pushUnregOkCount === 0) {
            // Return 500 on first switch teardown too
            return new Response(JSON.stringify({ error: 'db_error' }), { status: 500 });
          }
          pushUnregOkCount += 1;
          return makeJsonResponse({ ok: true });
        }
        return makeJsonResponse({ ok: true });
      });

      const initP = push.initPushNotifications('alice-key', serverUrl, userId);
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      pushListeners.registration?.({ value: 'apns-legacy-tok' });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await initP;
      await registry.waitForInFlightPushRegistrations();

      // Switch/sign-out fails unregister with 500 -> writes history retry items (from gen=1 / migrated baseline seq=0).
      await coldSwitch.preparePushNotificationsForAccountSwitch({
        serverUrl,
        fromUserId: userId,
        fromApiKey: 'alice-key',
        toUserId: 'user-bob',
        requireConfirmed: true,
        historyCleanupMode: 'best_effort',
      });

      // Simulate cold restart after queuing history!
      vi.resetModules();
      const coldRegistry = await import('../src/push-token-registry.js');
      const coldSwitch2 = await import('../src/push-account-switch.js');

      // Pending history MUST remain retryable (NOT suppressed by legacy gen5 > gen1)!
      const laVisible = await coldRegistry.getRegisteredLiveActivityTargetsWithStatus(serverUrl, userId);
      const pushVisible = await coldRegistry.getRegisteredPushTargetsWithStatus(serverUrl, userId);
      expect(laVisible.targets.some((t) => t.token === updateTok && t.cleanupKind === 'history')).toBe(true);
      expect(pushVisible.targets.some((t) => t.token === 'apns-legacy-tok' && t.cleanupKind === 'history')).toBe(true);
      for (const item of await coldRegistry.getPendingPushUnregisters(serverUrl)) {
        expect(await coldRegistry.isHistoryTargetSuperseded(item.targetKind ?? 'push', item)).toBe(false);
      }

      // Now backend recovers -> background drain MUST execute actual DELETE/unregister and clear legacy gen5 buckets!
      await coldSwitch2.drainPendingHistoryTargetsForTests(serverUrl);
      expect(laUnregOkCount).toBe(1);
      expect(pushUnregOkCount).toBe(1);
      expect(await coldRegistry.getPendingPushUnregisters(serverUrl)).toEqual([]);
      expect((await coldRegistry.getRegisteredLiveActivityTargetsWithStatus(serverUrl, userId)).targets).toEqual([]);
      expect((await coldRegistry.getRegisteredPushTargetsWithStatus(serverUrl, userId)).targets).toEqual([]);

      // Contrast: re-seed legacy gen5 confirmed bucket + gen1 history item, then perform a REAL gen1 confirmation -> MUST supersede!
      prefsStore.set(
        `deck_live_activity_target_v1:${encodedServer}:${encodedUser}`,
        JSON.stringify([{
          token: updateTok,
          tokenKind: 'update',
          bundleId: 'im.codes',
          serverUrl,
          userId,
          generation: 5,
          confirmed: true,
        }]),
      );
      vi.resetModules();
      const contrastProExt = await import('../src/pro-extension.js');
      const contrastHasPro = vi.spyOn(contrastProExt, 'hasNativeProPlugin').mockReturnValue(true);
      const contrastGetLa = vi.spyOn(contrastProExt, 'getNativeProLiveActivityPushTokens').mockResolvedValue({
        updateToken: updateTok,
        bundleId: 'im.codes',
        locale: 'zh-CN',
      });
      const contrastSubLa = vi.spyOn(contrastProExt, 'subscribeNativeProLiveActivityToken').mockImplementation(() => () => {});
      try {
        const contrastRegistry = await import('../src/push-token-registry.js');
        const contrastBio = await import('../src/biometric-auth.js');
        const contrastPush = await import('../src/push-notifications.js');
        await contrastBio.storeAccountCredentials({
          serverUrl,
          userId,
          apiKey: 'alice-key-2',
          keyId: 'kid-alice-2',
          username: 'alice',
          displayName: 'Alice',
        });
        await contrastRegistry.recordPendingPushUnregister({
          targetKind: 'live_activity',
          cleanupKind: 'history',
          registrationGeneration: 1,
          registrationConfirmedSeq: 0,
          liveActivityTokenKind: 'update',
          bundleId: 'im.codes',
          serverUrl,
          userId,
          token: updateTok,
          platform: 'ios',
          apiKey: null,
          revokeKeyId: null,
          pushUnregistered: false,
          keyRevoked: true,
        });
        fetchMock.mockImplementation(async (url: string) => {
          const path = new URL(url, serverUrl).pathname;
          if (path === '/api/push/live-activity/register' || path === '/api/push/register') {
            return makeJsonResponse({ ok: true });
          }
          return makeJsonResponse({ ok: true });
        });
        const contrastInitP = contrastPush.initPushNotifications('alice-key-2', serverUrl, userId);
        await act(async () => { await vi.advanceTimersByTimeAsync(20); });
        pushListeners.registration?.({ value: 'apns-legacy-tok' });
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });
        await contrastInitP;
        await contrastRegistry.waitForInFlightPushRegistrations();
        const laAfterConfirm = await contrastRegistry.getRegisteredLiveActivityTargetsWithStatus(serverUrl, userId);
        expect(laAfterConfirm.targets.some((t) => t.token === updateTok && t.cleanupKind === 'history')).toBe(false);
        expect(laAfterConfirm.targets.some((t) => t.token === updateTok && t.confirmed === true && (t.lastConfirmedSeq ?? 0) >= 1)).toBe(true);
        expect(await contrastRegistry.isHistoryTargetSuperseded('live_activity', {
          serverUrl,
          userId,
          token: updateTok,
          registrationGeneration: 1,
          registrationConfirmedSeq: 0,
          updatedAt: Date.now() + 10_000,
        })).toBe(true);
        expect(await contrastRegistry.isHistoryTargetSuperseded('push', {
          serverUrl,
          userId,
          token: 'apns-legacy-tok',
          registrationGeneration: 1,
          registrationConfirmedSeq: 0,
          updatedAt: Date.now() + 10_000,
        })).toBe(true);
      } finally {
        contrastHasPro.mockRestore();
        contrastGetLa.mockRestore();
        contrastSubLa.mockRestore();
      }
    } finally {
      hasProSpy.mockRestore();
      getLaSpy.mockRestore();
      subLaSpy.mockRestore();
    }
  }, 15_000);

  it('deduplicates concurrent Preferences imports under frozen Capacitor without returning unavailable or arming retry timers', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const storage = await import('../src/biometric-auth-storage.js');
    const pushSwitch = await import('../src/push-account-switch.js');
    const serverUrl = 'https://native.example';

    vi.useFakeTimers();
    const [r1, r2, r3, r4] = await Promise.all([
      storage.readStoredValueWithStatus('deck_push_users_v1'),
      storage.readStoredValueWithStatus('deck_active_account_v3:https%3A%2F%2Fnative.example'),
      storage.readStoredValueWithStatus('deck_push_target_v1'),
      storage.readStoredValueWithStatus('deck_push_pending_unregister_v1'),
      pushSwitch.schedulePendingHistoryPushRecoveryIfNeeded(serverUrl),
    ]);
    expect([r1, r2, r3, r4]).toEqual([
      { status: 'ok', value: null },
      { status: 'ok', value: null },
      { status: 'ok', value: null },
      { status: 'ok', value: null },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(fetchCalls.filter((c) => new URL(c.url).pathname === '/api/push/unregister')).toHaveLength(0);
  });

  it('cancels history retry timers across vi.resetModules() and fences nested DELETE retries after reset', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    const serverUrl = 'https://native.example';

    // Part 1: real timer armed before vi.resetModules() is cancelled by fresh module resetHistoryPushRetryTimersForTests()
    const registry1 = await import('../src/push-token-registry.js');
    const pushSwitch1 = await import('../src/push-account-switch.js');
    await registry1.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl,
      userId: 'user-stale',
      token: 'stale-timer-tok',
      platform: 'ios',
      unregisterToken: 'stale-unreg-tok',
      apiKey: 'stale-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    await pushSwitch1.schedulePendingHistoryPushRecoveryIfNeeded(serverUrl);

    const snapshotPrefs = new Map(prefsStore);
    vi.resetModules();
    snapshotPrefs.forEach((v, k) => prefsStore.set(k, v));

    const pushSwitch2 = await import('../src/push-account-switch.js');
    pushSwitch2.resetHistoryPushRetryTimersForTests();

    await new Promise<void>((resolve) => setTimeout(resolve, 1_650));
    expect(fetchCalls.filter((c) => new URL(c.url).pathname === '/api/push/unregister')).toHaveLength(0);

    // Part 2: nested await inside performPushUnregisterWithCredentials (first DELETE returns 401 after reset -> NO Bearer retry!)
    let releaseFirstDelete!: (res: Response) => void;
    let firstDeleteStarted!: () => void;
    const firstDeleteStartedPromise = new Promise<void>((resolve) => { firstDeleteStarted = resolve; });
    const pushDeleteBodies: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: { body?: BodyInit | null }) => {
      const path = new URL(url, serverUrl).pathname;
      if (path === '/api/push/unregister') {
        pushDeleteBodies.push(String(init?.body ?? ''));
        if (pushDeleteBodies.length === 1) {
          firstDeleteStarted();
          return new Promise<Response>((resolve) => { releaseFirstDelete = resolve; });
        }
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });

    const drainPromise = pushSwitch2.drainPendingHistoryTargetsForTests(serverUrl);
    await firstDeleteStartedPromise;
    expect(pushDeleteBodies).toHaveLength(1);
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    releaseFirstDelete(makeJsonResponse({ error: 'unauthorized' }, 401));
    await drainPromise;
    expect(pushDeleteBodies).toHaveLength(1);

    // Part 3: nested await inside performLiveActivityUnregisterWithFence (delayed getRegisteredLiveActivityTargets -> reset -> ZERO LA DELETE!)
    const registry3 = await import('../src/push-token-registry.js');
    await registry3.clearPendingPushUnregister(serverUrl, 'user-stale', 'stale-timer-tok', 'push', {
      cleanupKind: 'history',
    });
    await registry3.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'history',
      registrationGeneration: 1,
      liveActivityTokenKind: 'update',
      serverUrl,
      userId: 'user-stale',
      token: 'stale-la-tok',
      platform: 'ios',
      apiKey: 'stale-la-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    let laDeleteCount = 0;
    let laReadHit!: () => void;
    const laReadHitPromise = new Promise<void>((resolve) => { laReadHit = resolve; });
    let releaseLaRead!: (v: Awaited<ReturnType<typeof registry3.getRegisteredLiveActivityTargets>>) => void;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, serverUrl).pathname;
      if (path === '/api/push/live-activity/unregister') {
        laDeleteCount += 1;
      }
      return makeJsonResponse({ ok: true });
    });
    const laSpy = vi.spyOn(registry3, 'getRegisteredLiveActivityTargets').mockImplementation(async () => {
      laReadHit();
      return new Promise((resolve) => { releaseLaRead = resolve; });
    });
    const laDrainPromise = pushSwitch2.drainPendingHistoryTargetsForTests(serverUrl);
    await laReadHitPromise;
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    releaseLaRead([{
      serverUrl,
      userId: 'user-stale',
      token: 'stale-la-tok',
      tokenKind: 'update',
      apiKey: 'stale-la-key',
      updatedAt: Date.now(),
      generation: 1,
    }]);
    await laDrainPromise;
    laSpy.mockRestore();
    expect(laDeleteCount).toBe(0);

    // Part 4: preparePushNotificationsForAccountSwitch delayed first DELETE -> reset -> release 401 -> ZERO Bearer retry!
    await registry3.clearPendingPushUnregister(serverUrl, 'user-stale', 'stale-la-tok', 'live_activity', {
      cleanupKind: 'history',
    });
    await registry3.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl,
      userId: 'user-stale',
      token: 'stale-prepare-tok',
      platform: 'ios',
      unregisterToken: 'stale-prepare-unreg-tok',
      apiKey: 'stale-prepare-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    let releasePrepareDelete!: (res: Response) => void;
    let prepareDeleteStarted!: () => void;
    const prepareDeleteStartedPromise = new Promise<void>((resolve) => { prepareDeleteStarted = resolve; });
    const preparePushDeleteBodies: string[] = [];
    let prepareKeyRevokeCount = 0;
    fetchMock.mockImplementation(async (url: string, init?: { body?: BodyInit | null }) => {
      const path = new URL(url, serverUrl).pathname;
      if (path === '/api/push/unregister') {
        preparePushDeleteBodies.push(String(init?.body ?? ''));
        if (preparePushDeleteBodies.length === 1) {
          prepareDeleteStarted();
          return new Promise<Response>((resolve) => { releasePrepareDelete = resolve; });
        }
        return makeJsonResponse({ ok: true });
      }
      if (path.startsWith('/api/auth/user/me/keys/')) {
        prepareKeyRevokeCount += 1;
      }
      return makeJsonResponse({ ok: true });
    });
    const preparePushPromise = pushSwitch2.preparePushNotificationsForAccountSwitch({
      serverUrl,
      fromUserId: 'user-stale',
      fromApiKey: 'stale-key',
      historyCleanupMode: 'best_effort',
    });
    await prepareDeleteStartedPromise;
    expect(preparePushDeleteBodies).toHaveLength(1);
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    releasePrepareDelete(makeJsonResponse({ error: 'unauthorized' }, 401));
    const preparePushRes = await preparePushPromise;
    expect(preparePushRes).toEqual({ ok: false, error: 'aborted_generation_change' });
    expect(preparePushDeleteBodies).toHaveLength(1);
    expect(prepareKeyRevokeCount).toBe(0);

    // Part 5: preparePushNotificationsForAccountSwitch waiting on LA read -> reset -> ZERO LA/Push/key DELETE!
    await registry3.recordPendingPushUnregister({
      targetKind: 'live_activity',
      cleanupKind: 'history',
      registrationGeneration: 1,
      liveActivityTokenKind: 'update',
      serverUrl,
      userId: 'user-stale',
      token: 'stale-prepare-la-tok',
      platform: 'ios',
      apiKey: 'stale-prepare-la-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    let prepareLaDeleteCount = 0;
    let preparePushAfterLaCount = 0;
    let prepareLaReadHit!: () => void;
    const prepareLaReadHitPromise = new Promise<void>((resolve) => { prepareLaReadHit = resolve; });
    let releasePrepareLaRead!: (v: string | null) => void;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, serverUrl).pathname;
      if (path === '/api/push/live-activity/unregister') prepareLaDeleteCount += 1;
      if (path === '/api/push/unregister') preparePushAfterLaCount += 1;
      if (path.startsWith('/api/auth/user/me/keys/')) prepareKeyRevokeCount += 1;
      return makeJsonResponse({ ok: true });
    });
    const origGetImpl = prefsBehavior.getImpl;
    prefsBehavior.getImpl = async (key: string) => {
      if (key.startsWith('deck_live_activity_target_v1:')) {
        prepareLaReadHit();
        return new Promise<string | null>((resolve) => { releasePrepareLaRead = resolve; });
      }
      return origGetImpl ? origGetImpl(key) : (prefsStore.get(key) ?? null);
    };
    const prepareLaPromise = pushSwitch2.preparePushNotificationsForAccountSwitch({
      serverUrl,
      fromUserId: 'user-stale',
      fromApiKey: 'stale-key',
      historyCleanupMode: 'best_effort',
    });
    await prepareLaReadHitPromise;
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    releasePrepareLaRead(prefsStore.get(`deck_live_activity_target_v1:${encodeURIComponent(serverUrl)}`) ?? null);
    const prepareLaRes = await prepareLaPromise;
    prefsBehavior.getImpl = origGetImpl;
    expect(prepareLaRes).toEqual({ ok: false, error: 'aborted_generation_change' });
    expect(prepareLaDeleteCount).toBe(0);
    expect(preparePushAfterLaCount).toBe(0);
    expect(prepareKeyRevokeCount).toBe(0);

    // Part 6: preparePushNotificationsForAccountSwitch delayed key revoke DELETE -> reset -> release 401 -> ZERO second Bearer revoke!
    await registry3.clearPendingPushUnregister(serverUrl, 'user-stale', 'stale-prepare-la-tok', 'live_activity', {
      cleanupKind: 'history',
    });
    await registry3.clearPendingPushUnregister(serverUrl, 'user-stale', 'stale-prepare-tok', 'push', {
      cleanupKind: 'history',
    });
    await registry3.recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      registrationGeneration: 1,
      serverUrl,
      userId: 'user-stale',
      token: 'stale-revoke-tok',
      platform: 'ios',
      unregisterToken: null,
      apiKey: 'stale-revoke-key-1',
      revokeKeyId: 'key-stale-1',
      pushUnregistered: true,
      keyRevoked: false,
    });
    let revokeStarted!: () => void;
    const revokeStartedPromise = new Promise<void>((resolve) => { revokeStarted = resolve; });
    let releaseRevoke!: (res: Response) => void;
    const revokeAuthHeaders: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: { headers?: HeadersInit }) => {
      const path = new URL(url, serverUrl).pathname;
      if (path.startsWith('/api/auth/user/me/keys/')) {
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        revokeAuthHeaders.push(auth);
        if (revokeAuthHeaders.length === 1) {
          revokeStarted();
          return new Promise<Response>((resolve) => { releaseRevoke = resolve; });
        }
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ ok: true });
    });
    const prepareRevokePromise = pushSwitch2.preparePushNotificationsForAccountSwitch({
      serverUrl,
      fromUserId: 'user-stale',
      fromApiKey: 'stale-revoke-key-2',
      historyCleanupMode: 'best_effort',
    });
    await revokeStartedPromise;
    expect(revokeAuthHeaders).toHaveLength(1);
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    releaseRevoke(makeJsonResponse({ error: 'unauthorized' }, 401));
    const prepareRevokeRes = await prepareRevokePromise;
    expect(prepareRevokeRes).toEqual({ ok: false, error: 'aborted_generation_change' });
    expect(revokeAuthHeaders).toHaveLength(1);

    // Part 7: late-settling schedulePendingHistoryPushRecoveryIfNeeded after reset arms ZERO retry timers (with positive control)
    await registry3.recordPendingPushUnregister({
      cleanupKind: 'history',
      registrationGeneration: 1,
      serverUrl,
      userId: 'user-stale',
      token: 'stale-recovery-tok',
      platform: 'ios',
      unregisterToken: 'stale-recovery-unreg-tok',
      apiKey: 'stale-recovery-key',
      revokeKeyId: null,
      pushUnregistered: false,
      keyRevoked: true,
    });
    vi.useFakeTimers();
    let releaseRecoveryRead!: (v: string | null) => void;
    let recoveryReadHit!: () => void;
    const recoveryReadHitPromise = new Promise<void>((resolve) => { recoveryReadHit = resolve; });
    prefsBehavior.getImpl = async (key: string) => {
      if (key.startsWith('deck_live_activity_target_v1:')) {
        recoveryReadHit();
        return new Promise<string | null>((resolve) => { releaseRecoveryRead = resolve; });
      }
      return origGetImpl ? origGetImpl(key) : (prefsStore.get(key) ?? null);
    };
    const recPromise = pushSwitch2.schedulePendingHistoryPushRecoveryIfNeeded(serverUrl);
    await recoveryReadHitPromise;
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    releaseRecoveryRead(prefsStore.get(`deck_live_activity_target_v1:${encodeURIComponent(serverUrl)}`) ?? null);
    await recPromise;
    prefsBehavior.getImpl = origGetImpl;
    expect(vi.getTimerCount()).toBe(0);
    // Positive control: on the exact same stored history record without reset, exactly 1 retry timer is armed.
    await pushSwitch2.schedulePendingHistoryPushRecoveryIfNeeded(serverUrl);
    expect(vi.getTimerCount()).toBe(1);
    pushSwitch2.resetHistoryPushRetryTimersForTests();
    expect(vi.getTimerCount()).toBe(0);
  }, 15_000);
});
