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
      if (prefsBehavior.hangGet || prefsBehavior.hangGetPredicate?.(key)) {
        return await new Promise<{ value: string | null }>(() => {});
      }
      return { value: prefsStore.get(key) ?? null };
    }),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      if (prefsBehavior.hangSet) {
        return await new Promise<void>(() => {});
      }
      prefsStore.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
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
    prefsStore.clear();
    bgPushStartMock.mockImplementation(async () => ({ started: true }));
    bgPushStopMock.mockImplementation(async () => undefined);
    bgPushStatusMock.mockImplementation(async () => ({ running: false }));
    updaterMocks.notifyAppReady.mockImplementation(async () => undefined);
    updaterMocks.current.mockImplementation(async () => ({ bundle: { id: 'builtin', version: '' } }));
    updaterMocks.getNextBundle.mockImplementation(async () => null);
    updaterMocks.getFailedUpdate.mockImplementation(async () => null);
    updaterMocks.setMultiDelay.mockImplementation(async () => undefined);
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

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    document.getElementById('splash')?.remove();
    vi.unstubAllGlobals();
  });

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
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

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
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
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
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(100);
    });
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
    for (let i = 1; i <= 4; i += 1) {
      await registry.recordRegisteredPushTarget({
        token: `alice-slow-tok-${i}`,
        platform: 'ios',
        serverUrl: 'https://native.example',
        userId: 'user-alice',
        apiKey: 'alice-key',
        generation: 1,
        confirmed: true,
      });
    }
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
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(100);
    });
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
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();

    // Now Alice's delayed stale cleanup finishes -> Bob's active credentials and storage MUST survive intact
    await act(async () => {
      resolveLateUnreg?.();
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-bob');
    expect(await bio.getAuthKey('https://native.example')).toBe('bob-fresh-key');
    expect(localStorage.getItem('deck_server_url')).toBe('https://native.example');
    expect(localStorage.getItem('rcc_auth')).toContain('user-bob');
  }, 15_000);

  it('[P0 #7] runs notifyAppReady within bounded OTA budget even when getFailedUpdate & Preferences hang, without poisoning owners, and recovers on appStateChange', async () => {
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

    updaterMocks.current.mockImplementation(async () => ({
      bundle: { id: 'ota-live-2', version: '202604010002' },
    }));
    updaterMocks.getFailedUpdate.mockImplementation(() => new Promise(() => {}));
    prefsBehavior.hangGetPredicate = (key: string) => key.startsWith('ota_');

    const { initUpdateManager } = await import('../src/update-manager.js');
    let settled = false;
    const initP = initUpdateManager().then(() => { settled = true; });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_000);
    });
    await initP;
    expect(settled).toBe(true);
    expect(updaterMocks.notifyAppReady).toHaveBeenCalledTimes(1);
    expect(updaterMocks.reset).not.toHaveBeenCalled();
    expect(updaterMocks.delete).not.toHaveBeenCalled();

    // Release IPC hangs and emit foreground appStateChange -> degraded startup allows clean re-reconciliation
    prefsBehavior.hangGetPredicate = null;
    updaterMocks.getFailedUpdate.mockImplementation(async () => null);
    await act(async () => {
      await appListeners['appStateChange']?.({ isActive: true });
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(updaterMocks.getFailedUpdate.mock.calls.length).toBeGreaterThanOrEqual(2);
  }, 15_000);
});
