/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const {
  nativeState,
  prefsStore,
  prefsSetHook,
  pushListeners,
  bgPushListeners,
  bgPushStartMock,
  bgPushStopMock,
  pushRegisterMock,
  pushListenerRemoveMock,
  wsInstances,
  fetchMock,
  reloadMock,
  fetchCalls,
} = vi.hoisted(() => ({
  nativeState: {
    isNative: false,
    platform: 'web' as 'web' | 'ios' | 'android',
    serverUrl: null as string | null,
  },
  prefsStore: new Map<string, string>(),
  prefsSetHook: {
    fn: null as null | ((key: string, value: string) => Promise<void> | void),
  },
  pushListeners: {} as Record<string, (payload: unknown) => unknown>,
  bgPushListeners: {} as Record<string, (payload: unknown) => unknown>,
  bgPushStartMock: vi.fn(async () => undefined),
  bgPushStopMock: vi.fn(async () => undefined),
  pushRegisterMock: vi.fn(async () => undefined),
  pushListenerRemoveMock: vi.fn(async () => undefined),
  wsInstances: [] as Array<{
    disconnected: boolean;
    connected: boolean;
    connectionAttemptInFlight: boolean;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    onMessage: ReturnType<typeof vi.fn>;
    emitMessage: (msg: Record<string, unknown>) => void;
    messageHandlers: Array<(msg: Record<string, unknown>) => void>;
  }>,
  fetchMock: vi.fn(),
  reloadMock: vi.fn(),
  fetchCalls: [] as Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | null;
  }>,
}));

const stableT = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeState.isNative,
    getPlatform: () => nativeState.platform,
  },
  registerPlugin: vi.fn(() => ({
    start: bgPushStartMock,
    stop: bgPushStopMock,
    getStatus: vi.fn(async () => ({ running: false })),
    addListener: vi.fn((eventName: string, handler: (payload: unknown) => unknown) => {
      bgPushListeners[eventName] = handler;
      return Promise.resolve({ remove: vi.fn(async () => { delete bgPushListeners[eventName]; }) });
    }),
  })),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: prefsStore.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      if (prefsSetHook.fn) await prefsSetHook.fn(key, value);
      prefsStore.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => { prefsStore.delete(key); }),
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
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
    getState: vi.fn(async () => ({ isActive: true })),
  },
}));
vi.mock('@capacitor-community/keep-awake', () => ({
  KeepAwake: {
    keepAwake: vi.fn(async () => undefined),
    allowSleep: vi.fn(async () => undefined),
    isSupported: vi.fn(async () => ({ isSupported: false })),
  },
}));
vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: {
    current: vi.fn(async () => ({ bundle: { id: 'builtin', version: '' } })),
    notifyAppReady: vi.fn(async () => undefined),
    getBuiltinVersion: vi.fn(async () => ({ version: '0.0.0' })),
    list: vi.fn(async () => ({ bundles: [] })),
    reset: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: vi.fn(async () => { nativeState.serverUrl = null; }),
  getServerUrl: vi.fn(async () => nativeState.serverUrl),
  isNative: vi.fn(() => nativeState.isNative),
  setServerUrl: vi.fn(async (url: string) => { nativeState.serverUrl = url; }),
}));

vi.mock('../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    disconnected = false;
    connected = true;
    connectionAttemptInFlight = false;
    messageHandlers: Array<(msg: Record<string, unknown>) => void> = [];
    sessionHandlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
    connect = vi.fn(() => { this.disconnected = false; this.connected = true; });
    disconnect = vi.fn(() => { this.disconnected = true; this.connected = false; });
    closeMachineTerminal = vi.fn((_terminalId: string, _reason?: string) => this.connected);
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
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
    onLatency = vi.fn(() => () => {});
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
    constructor() {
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
vi.mock('../src/components/ServerIconBar.js', () => ({ ServerIconBar: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div data-testid="sidebar">{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => <div data-testid="session-tree" /> }));
vi.mock('../src/components/SessionTabs.js', () => ({
  SessionTabs: ({ sessions, activeSession }: any) => (
    <div data-testid="session-tabs">
      {sessions?.map((s: any) => (
        <span key={s.name} data-testid={`tab-${s.name}`} data-active={String(s.name === activeSession)}>
          {s.name}
        </span>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ isActive, session }: any) => (
    <div data-testid={`session-pane-${session.name}`} data-active={String(Boolean(isActive))} />
  ),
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

// Server-only modules loaded transitively by pushRoutes/authRoutes import `pg` and
// `@simplewebauthn/server` from server/node_modules, which CI `Web Tests (Unit)` does not install.
// Hoist lightweight mocks at top level so they persist across `vi.resetModules()` calls.
vi.mock('../../server/src/ws/account-watch.js', () => ({
  publishAccountRevocationTx: vi.fn(async () => undefined),
  revokeAccountEverywhere: vi.fn(async () => undefined),
}));
vi.mock('../../server/src/services/global-task-hub.js', () => ({
  globalTaskHub: {
    notifyPushCredentialRevoked: vi.fn(async () => undefined),
  },
}));
vi.mock('../../server/src/ws/bridge.js', () => ({
  WsBridge: {
    get: vi.fn(() => ({ kickDaemon: vi.fn() })),
  },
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

describe('Multi-account Round 3 P0 causal counterexamples (#2, #3, #4)', () => {
  beforeEach(() => {
    vi.resetModules();
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    prefsStore.clear();
    prefsSetHook.fn = null;
    wsInstances.length = 0;
    fetchCalls.length = 0;
    fetchMock.mockReset();
    reloadMock.mockReset();
    bgPushStartMock.mockClear();
    bgPushStopMock.mockClear();
    pushRegisterMock.mockClear();
    pushListenerRemoveMock.mockClear();
    for (const k of Object.keys(pushListeners)) delete pushListeners[k];
    for (const k of Object.keys(bgPushListeners)) delete bgPushListeners[k];
    nativeState.isNative = false;
    nativeState.platform = 'web';
    nativeState.serverUrl = null;
    delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    Object.defineProperty(globalThis, 'Capacitor', {
      configurable: true,
      get: () => ({
        isNativePlatform: () => nativeState.isNative,
        getPlatform: () => nativeState.platform,
      }),
      set: () => {
        // Keep test Capacitor shim intact if an unmocked Capacitor web plugin initializes on first import.
      },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = headersToRecord(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : null;
      fetchCalls.push({ url, method, headers, body });
      return fetchMock(url, init, headers, body);
    }));
    vi.spyOn(window, 'history', 'get').mockReturnValue({
      ...window.history,
      replaceState: vi.fn(),
      pushState: vi.fn(),
    } as unknown as History);
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...window.location,
        origin: 'http://localhost',
        href: 'http://localhost/',
        pathname: '/',
        search: '',
        hash: '',
        reload: reloadMock,
      },
    });
  });

  afterEach(() => {
    prefsSetHook.fn = null;
    vi.doUnmock('../src/biometric-auth.js');
    vi.doUnmock('../src/biometric-auth-v3.js');
    delete (globalThis as Record<string, unknown>).Capacitor;
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('P0 #2a: native add with passwordMustChange isolates /me binding and atomic commit ignores paused Preferences write after logout', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://native.example';

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'key-user-a',
      keyId: 'kid-a',
      makeActive: true,
    });

    fetchMock.mockImplementation(async (url: string, _init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/auth/login-methods') return makeJsonResponse({ passkey: false, password: true, github: false, email: false });
      if (path === '/api/auth/password/login') {
        return makeJsonResponse({
          ok: true,
          passwordMustChange: true,
          accessToken: 'tmp-tok-b',
          userId: 'user-b',
          username: 'bob',
        });
      }
      if (path === '/api/auth/password/change') {
        return makeJsonResponse({
          ok: true,
          apiKey: 'key-user-b',
          keyId: 'kid-b',
          userId: 'user-b',
          username: 'bob',
          displayName: 'Bob',
        });
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-b') {
          return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        }
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_alice_brain',
            project_name: 'Alice',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alice',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      if (path === '/api/preferences') return makeJsonResponse({ servers: {} });
      return makeJsonResponse({});
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_alice_brain')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0), { timeout: 5000 });

    // Pause Preferences.set ONLY when vault v3 tries to persist Bob's credentials inside handleCommitNativeLogin.
    let releaseBobPersist!: () => void;
    let bobPersistPaused = false;
    prefsSetHook.fn = async (key, value) => {
      if (key.includes('deck_accounts_v3:') && value.includes('user-b')) {
        bobPersistPaused = true;
        await new Promise<void>((resolve) => { releaseBobPersist = resolve; });
      }
    };

    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getByTestId('add-account-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('add-account-btn'));

    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    fireEvent.click(screen.getByText('login.password_signin'));
    await waitFor(() => expect(screen.getByPlaceholderText('login.username_placeholder')).toBeTruthy());
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'temp-pw' } });
    fireEvent.click(screen.getByText('login.signin'));

    await waitFor(() => expect(screen.getByText('login.must_change_password')).toBeTruthy());
    fireEvent.input(screen.getByPlaceholderText('login.new_password_placeholder'), { target: { value: 'NewSecret#123' } });
    fireEvent.input(screen.getByPlaceholderText('login.confirm_password_placeholder'), { target: { value: 'NewSecret#123' } });
    fireEvent.click(screen.getByText('login.change_password_btn'));

    // Wait for /me check after passwordChange -> must carry Bob's bearer + X-IMCodes-Expected-User-Id: user-b, NEVER user-a!
    const { EXPECTED_USER_ID_HEADER } = await import('../../shared/http-header-names.js');
    await waitFor(() => expect(bobPersistPaused).toBe(true));
    const bobLoginCall = fetchCalls.find((c) => c.url.includes('/api/auth/password/login'));
    const bobChangeCall = fetchCalls.find((c) => c.url.includes('/api/auth/password/change'));
    expect(bobLoginCall!.headers[EXPECTED_USER_ID_HEADER]).toBeUndefined();
    expect(bobChangeCall!.headers[EXPECTED_USER_ID_HEADER]).toBeUndefined();
    const bobMeCall = fetchCalls.find((c) => c.url.includes('/api/auth/user/me') && c.headers['authorization'] === 'Bearer key-user-b');
    expect(bobMeCall).toBeTruthy();
    expect(bobMeCall!.headers[EXPECTED_USER_ID_HEADER]).toBe('user-b');

    // While Preferences.set for Bob is paused, Alice's credentials and UI must remain 100% intact!
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-a');
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-a');
    expect(screen.getAllByText('Alice').length).toBeGreaterThan(0);

    // Cancel add-account overlay & click sign-out-current-btn while Bob's vault commit is mid-await.
    fireEvent.click(screen.getByTestId('add-account-cancel-btn'));
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getByTestId('sign-out-current-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sign-out-current-btn'));
    await waitFor(() => expect(screen.queryByTestId('account-switcher-trigger')).toBeNull());

    // Resume Bob's stalled Preferences write -> stale handleCommitNativeLogin MUST NOT re-authenticate!
    prefsSetHook.fn = null;
    releaseBobPersist();
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.queryByTestId('account-switcher-trigger')).toBeNull();
    // Persisted active slot & legacy v2 mirror must both be cleared (only non-active v3 slot for Bob may remain).
    expect(prefsStore.get('deck_active_account_v3:https%3A%2F%2Fnative.example')).toBeUndefined();
    expect(prefsStore.get('deck_auth_key_v2:https%3A%2F%2Fnative.example')).toBeUndefined();
    expect(await bio.getActiveAccountId('https://native.example')).toBeNull();
    expect(await bio.getAuthKey('https://native.example')).toBeNull();
    const afterLogoutAccounts = await bio.listSavedAccounts('https://native.example');
    expect(afterLogoutAccounts.some((a) => a.userId === 'user-a')).toBe(false);

    // Cold restart after logout must show login picker cleanly (never auto-login as Bob).
    cleanup();
    vi.resetModules();
    fetchCalls.length = 0;
    const { App: AppRestart } = await import('../src/app.js');
    render(<AppRestart />);
    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    expect(screen.queryByTestId('account-switcher-trigger')).toBeNull();
    expect(fetchCalls.some((c) => c.url.includes('/api/auth/user/me') && c.headers['authorization'] === 'Bearer key-user-b')).toBe(false);
  }, 30000);

  it('P0 #2b: paused native switch A -> B cancelled by logout does not log B back in, and null switchActiveAccount aborts cleanly', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://native.example';

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'key-user-a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'key-user-b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    fetchMock.mockImplementation(async (url: string, _init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      if (path === '/api/preferences') return makeJsonResponse({ servers: {} });
      return makeJsonResponse({});
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_a')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));

    let releaseSwitchWrite!: () => void;
    let switchWritePaused = false;
    prefsSetHook.fn = async (key, value) => {
      if (key.includes('deck_active_account_v3:') && value === 'user-b') {
        switchWritePaused = true;
        await new Promise<void>((resolve) => { releaseSwitchWrite = resolve; });
      }
    };

    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);

    await waitFor(() => expect(switchWritePaused).toBe(true));

    // User triggers logout while native switch's vault write is paused.
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('sign-out-current-btn').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('sign-out-current-btn')[0]!);
    await waitFor(() => expect(screen.queryByTestId('account-switcher-trigger')).toBeNull());

    prefsSetHook.fn = null;
    releaseSwitchWrite();
    await new Promise((r) => setTimeout(r, 30));

    // Stale switch completion must NOT restore Bob's authenticated shell OR leave Bob active/v2 in vault.
    expect(screen.queryByTestId('account-switcher-trigger')).toBeNull();
    expect(prefsStore.get('deck_active_account_v3:https%3A%2F%2Fnative.example')).toBeUndefined();
    expect(prefsStore.get('deck_auth_key_v2:https%3A%2F%2Fnative.example')).toBeUndefined();
    expect(await bio.getActiveAccountId('https://native.example')).toBeNull();
    expect(await bio.getAuthKey('https://native.example')).toBeNull();
    const accountsAfterLogout = await bio.listSavedAccounts('https://native.example');
    expect(accountsAfterLogout.map((a) => ({ userId: a.userId, isActive: a.isActive }))).toEqual([
      { userId: 'user-b', isActive: false },
    ]);

    // Real cold restart must stay on LoginPage with Bob selectable (NOT auto-logged in as Bob).
    cleanup();
    vi.resetModules();
    fetchCalls.length = 0;
    const { App: ColdBootApp } = await import('../src/app.js');
    render(<ColdBootApp />);
    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    expect(screen.queryByTestId('account-switcher-trigger')).toBeNull();
    await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());
    expect(fetchCalls.some((c) => c.url.includes('/api/auth/user/me') && c.headers['authorization'] === 'Bearer key-user-b')).toBe(false);

    // Also verify missing/null switchActiveAccount aborts safely without logging in as null/corrupt user:
    cleanup();
    vi.resetModules();
    prefsStore.clear();
    const bio2 = await import('../src/biometric-auth.js');
    await bio2.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'key-user-a',
      keyId: 'kid-a',
      makeActive: true,
    });
    vi.doMock('../src/biometric-auth-v3.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/biometric-auth-v3.js')>();
      return {
        ...actual,
        switchActiveAccount: vi.fn(async () => null),
        listSavedAccounts: vi.fn(async () => [
          { userId: 'user-a', username: 'alice', displayName: 'Alice', role: 'member', addedAt: 1, lastUsedAt: 2 },
          { userId: 'user-b', username: 'bob', displayName: 'Bob', role: 'member', addedAt: 1, lastUsedAt: 1 },
        ]),
      };
    });
    const { App: App2 } = await import('../src/app.js');
    render(<App2 />);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_a')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);
    await new Promise((r) => setTimeout(r, 40));
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(screen.getAllByText('Alice').length).toBeGreaterThan(0);
    expect(await bio2.getActiveAccountId('https://native.example')).toBe('user-a');
    vi.doUnmock('../src/biometric-auth-v3.js');
  }, 30000);

  it('P0 #2c: stale 403 account_disabled, 409 auth_identity_changed, and TTS 401/403 from A never call onAuthExpired after switching to B', async () => {
    const apiMod = await import('../src/api.js');
    const authExpiredSpy = vi.fn();
    apiMod.onAuthExpired(authExpiredSpy);
    apiMod.configureApiKey('key-user-a');
    apiMod.configureExpectedUserId('user-a');

    let resolve403!: (res: Response) => void;
    let resolve409!: (res: Response) => void;
    let resolveTts!: (res: Response) => void;

    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/req-403')) return new Promise<Response>((r) => { resolve403 = r; });
      if (url.includes('/api/req-409')) return new Promise<Response>((r) => { resolve409 = r; });
      if (url.includes('/speech')) return new Promise<Response>((r) => { resolveTts = r; });
      return Promise.resolve(makeJsonResponse({ ok: true }));
    });

    const p403 = apiMod.apiFetch('/api/req-403').catch((err) => err);
    const p409 = apiMod.apiFetch('/api/req-409').catch((err) => err);
    const pTts = apiMod.synthesizeServerTtsSpeech({ text: 'hello' }).catch((err) => err);

    // Switch identity to user-b while A's 3 requests are in flight.
    apiMod.configureApiKey('key-user-b');
    apiMod.configureExpectedUserId('user-b');

    resolve403(makeJsonResponse({ error: 'account_disabled' }, 403));
    resolve409(makeJsonResponse({ error: 'auth_identity_changed' }, 409));
    resolveTts(makeJsonResponse({ error: 'unauthorized' }, 401));

    const [e403, e409, eTts] = await Promise.all([p403, p409, pTts]);
    expect(e403).toMatchObject({ status: 409, body: 'auth_identity_changed' });
    expect(e409).toMatchObject({ status: 409, body: 'auth_identity_changed' });
    expect(eTts).toMatchObject({ status: 409, body: 'auth_identity_changed' });
    expect(authExpiredSpy).not.toHaveBeenCalled();
  });

  it('P0 #3: remembered password from account A never leaks into addAccountMode or multi-account LoginPage and is wiped on reset', async () => {
    localStorage.setItem('rcc_login_remember', '1');
    localStorage.setItem('rcc_login_username', 'alice');
    localStorage.setItem('rcc_login_password', 'alice-super-secret');

    const { LoginPage } = await import('../src/pages/LoginPage.js');
    fetchMock.mockResolvedValue(makeJsonResponse({ passkey: false, password: true, github: false, email: false }));

    // Case 1: addAccountMode opened while B is signed in -> inputs must stay empty and stored secret cleared.
    const onCancelAddAccount = vi.fn();
    render(
      <LoginPage
        onLoginSuccess={vi.fn()}
        addAccountMode
        onCancelAddAccount={onCancelAddAccount}
        savedAccounts={[
          { userId: 'user-a', username: 'alice', displayName: 'Alice', role: 'member', addedAt: 1, lastUsedAt: 1 },
          { userId: 'user-b', username: 'bob', displayName: 'Bob', role: 'member', addedAt: 1, lastUsedAt: 2 },
        ]}
      />,
    );

    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    fireEvent.click(screen.getByText('login.password_signin'));
    const userInput = await waitFor(() => screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement);
    const passInput = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    expect(userInput.value).toBe('');
    expect(passInput.value).toBe('');
    expect(localStorage.getItem('rcc_login_username')).toBeNull();
    expect(localStorage.getItem('rcc_login_password')).toBeNull();

    // Cancel returns cleanly.
    fireEvent.click(screen.getByTestId('add-account-cancel-btn'));
    expect(onCancelAddAccount).toHaveBeenCalledTimes(1);

    // Case 2: logged-out LoginPage with savedAccounts > 0 (quick-switcher visible) must also never prefill remembered password.
    cleanup();
    localStorage.setItem('rcc_login_remember', '1');
    localStorage.setItem('rcc_login_username', 'alice');
    localStorage.setItem('rcc_login_password', 'alice-super-secret');
    render(
      <LoginPage
        onLoginSuccess={vi.fn()}
        onQuickSwitchAccount={vi.fn()}
        savedAccounts={[
          { userId: 'user-a', username: 'alice', displayName: 'Alice', role: 'member', addedAt: 1, lastUsedAt: 1 },
          { userId: 'user-b', username: 'bob', displayName: 'Bob', role: 'member', addedAt: 1, lastUsedAt: 2 },
        ]}
      />,
    );
    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    fireEvent.click(screen.getByText('login.password_signin'));
    const u2 = screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const p2 = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    expect(u2.value).toBe('');
    expect(p2.value).toBe('');
    expect(localStorage.getItem('rcc_login_password')).toBeNull();
  });

  it('P0 #4a: cold WebView restart retains durable push target for A and switch A -> B unregisters it before committing B', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = true;

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'key-user-a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'key-user-b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    // Session 1 registers FCM token for user-a.
    fetchMock.mockImplementation(async () => makeJsonResponse({ ok: true, servers: {} }));
    const push1 = await import('../src/push-notifications.js');
    await push1.initPushNotifications('key-user-a', 'https://native.example');
    await pushListeners.registration?.({ value: 'fcm-cold-restart-alice' });

    // Simulate WebView restart: wipe module state, keep Preferences (prefsStore), do NOT fire a new FCM registration event.
    vi.resetModules();
    fetchCalls.length = 0;
    const callOrder: string[] = [];
    fetchMock.mockImplementation(async (url: string, init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/unregister') {
        callOrder.push(`unregister:${auth}`);
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/auth/user/me') {
        callOrder.push(`me:${auth}`);
        if (auth === 'Bearer key-user-b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    const bioAfterRestart = await import('../src/biometric-auth.js');
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_a')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));

    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);

    await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0));
    const unregCall = fetchCalls.find((c) => c.url.includes('/api/push/unregister'));
    expect(unregCall).toBeTruthy();
    expect(unregCall!.headers['authorization']).toBe('Bearer key-user-a');
    expect(JSON.parse(unregCall!.body ?? '{}')).toEqual({ token: 'fcm-cold-restart-alice' });
    // Validate B -> unregister A -> switch vault to B -> load B's /me:
    const unregIdx = callOrder.indexOf('unregister:Bearer key-user-a');
    expect(unregIdx).toBeGreaterThan(-1);
    expect(unregIdx).toBeLessThan(callOrder.lastIndexOf('me:Bearer key-user-b'));
    expect(await bioAfterRestart.getActiveAccountId('https://native.example')).toBe('user-b');
  }, 15000);

  it('P0 #4b & #4c: switch awaits in-flight POST /push/register, aborts when DELETE /push/unregister returns 500 retaining A, and succeeds on retry', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = true;

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'key-user-a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'key-user-b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    let unregisterShouldFail = true;
    let resolveInFlightRegister!: (res: Response) => void;
    let registerStarted = false;
    const sequence: string[] = [];

    fetchMock.mockImplementation(async (url: string, _init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/register' && auth === 'Bearer key-user-a') {
        registerStarted = true;
        sequence.push('register:start');
        return await new Promise<Response>((resolve) => {
          resolveInFlightRegister = (res) => {
            sequence.push('register:end');
            resolve(res);
          };
        });
      }
      if (path === '/api/push/unregister') {
        sequence.push(unregisterShouldFail ? 'unregister:500' : 'unregister:200');
        return makeJsonResponse(unregisterShouldFail ? { error: 'boom' } : { ok: true }, unregisterShouldFail ? 500 : 200);
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    const registryMod = await import('../src/push-token-registry.js');
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_a')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));

    // Start in-flight POST /api/push/register for user-a and leave it paused.
    const inFlightReg = pushListeners.registration!({ value: 'fcm-inflight-alice' }) as Promise<void>;
    await waitFor(() => expect(registerStarted).toBe(true));

    // Attempt switch A -> B while POST /push/register is still in flight and DELETE /unregister will return 500.
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);

    // Unregister must wait for register:end!
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchCalls.some((c) => c.url.includes('/api/push/unregister'))).toBe(false);

    // Resolve POST /push/register -> DELETE /push/unregister runs and gets 500 -> switch aborts, A kept & target preserved!
    resolveInFlightRegister(makeJsonResponse({ ok: true }));
    await inFlightReg;

    await waitFor(() => expect(sequence).toEqual(['register:start', 'register:end', 'unregister:500']));
    await waitFor(async () => {
      expect(await bio.getActiveAccountId('https://native.example')).toBe('user-a');
      expect(await bio.getAuthKey('https://native.example')).toBe('key-user-a');
    });
    const remainingTargets = await registryMod.getRegisteredPushTargets('https://native.example', 'user-a');
    expect(remainingTargets.map((t) => t.token)).toEqual(['fcm-inflight-alice']);

    // Re-open switcher popover -> error alert is visible, then retry with unregister returning 200 -> succeeds!
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    unregisterShouldFail = false;
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);
    await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0));
    expect(sequence).toEqual(['register:start', 'register:end', 'unregister:500', 'unregister:200']);
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(await registryMod.getRegisteredPushTargets('https://native.example', 'user-a')).toEqual([]);
  }, 15000);

  it('P0 #4d: real pushRoutes DELETE /unregister returns 500 on DB error, preserves confirmed token across 500 re-register, and switches cleanly after DB recovery', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = true;

    const { Hono } = await import('hono');
    const { sha256Hex } = await import('../../server/src/security/crypto.js');
    const pushTokens = new Map<string, { userId: string; token: string; platform: string }>();
    let failDelete = false;
    let failRegister = false;
    const keyHashA = sha256Hex('deck_key_user_a');
    const keyHashB = sha256Hex('deck_key_user_b');

    const mockDb = {
      queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase();
        if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
          if (params[0] === keyHashA) {
            return { id: 'kid-a', user_id: 'user-a', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
          if (params[0] === keyHashB) {
            return { id: 'kid-b', user_id: 'user-b', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
        }
        return null;
      }),
      query: vi.fn(async () => []),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO push_tokens')) {
          if (failRegister) throw new Error('db_insert_failed');
          const [userId, token, platform] = params as [string, string, string];
          pushTokens.set(`${userId}:${token}`, { userId, token, platform });
          return { rowCount: 1 };
        }
        if (sql.includes('DELETE FROM push_tokens')) {
          if (failDelete) throw new Error('db_delete_failed');
          const [userId, token] = params as [string, string];
          const existed = pushTokens.delete(`${userId}:${token}`);
          return { rowCount: existed ? 1 : 0 };
        }
        return { rowCount: 0 };
      }),
    };

    const { pushRoutes } = await import('../../server/src/routes/push.js');
    const serverApp = new Hono();
    serverApp.use('/*', async (c, next) => {
      (c as any).env = { DB: mockDb };
      return next();
    });
    serverApp.route('/api/push', pushRoutes);

    // Real route sanity check: DELETE /api/push/unregister propagates 500 on DB error (never 200).
    pushTokens.set('user-a:tok-real-e2e', { userId: 'user-a', token: 'tok-real-e2e', platform: 'android-fcm' });
    failDelete = true;
    const directFail = await serverApp.request('/api/push/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer deck_key_user_a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok-real-e2e' }),
    });
    expect(directFail.status).toBe(500);
    expect(pushTokens.has('user-a:tok-real-e2e')).toBe(true);
    failDelete = false;

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'deck_key_user_a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'deck_key_user_b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    let return500OnReRegister = false;
    fetchMock.mockImplementation(async (url: string, init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/register') {
        if (return500OnReRegister) {
          return makeJsonResponse({ error: 'temporary_register_500' }, 500);
        }
        return serverApp.request(path, {
          method: init?.method ?? 'POST',
          headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path === '/api/push/unregister') {
        return serverApp.request(path, {
          method: init?.method ?? 'DELETE',
          headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer deck_key_user_b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    const registryMod = await import('../src/push-token-registry.js');
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_a')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));

    // 1. Confirmed registration for Alice -> DB holds tok-real-e2e.
    await pushListeners.registration!({ value: 'tok-real-e2e' });
    expect(pushTokens.has('user-a:tok-real-e2e')).toBe(true);

    // 2. Re-registration receives 500 -> client MUST retain confirmed target!
    return500OnReRegister = true;
    await pushListeners.registration!({ value: 'tok-real-e2e' });
    return500OnReRegister = false;
    const retainedAfter500 = await registryMod.getRegisteredPushTargets('https://native.example', 'user-a');
    expect(retainedAfter500.map((t) => t.token)).toEqual(['tok-real-e2e']);

    // 3. Inject DB error on DELETE /api/push/unregister -> real pushRoutes returns 500 -> switch A->B aborts cleanly keeping Alice & DB row.
    const deleteExecuteCallsBeforeStep3 = mockDb.execute.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('DELETE FROM push_tokens'),
    ).length;
    failDelete = true;
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);
    await waitFor(() => {
      const count = mockDb.execute.mock.calls.filter(
        ([sql]) => typeof sql === 'string' && sql.includes('DELETE FROM push_tokens'),
      ).length;
      expect(count).toBeGreaterThan(deleteExecuteCallsBeforeStep3);
    });
    await waitFor(async () => {
      expect(await bio.getActiveAccountId('https://native.example')).toBe('user-a');
    });
    expect(pushTokens.has('user-a:tok-real-e2e')).toBe(true);
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert').map((el) => el.textContent ?? '');
      expect(alerts.some((text) => !text.includes('android_app_update.'))).toBe(true);
    });

    // 4. DB recovers -> retry switch A->B -> real DELETE returns 200, DB row & local target cleared, Bob commits.
    failDelete = false;
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);
    await waitFor(() => {
      expect(screen.getAllByTestId('account-switcher-trigger')[0]?.textContent ?? '').toContain('Bob');
    });
    expect(pushTokens.has('user-a:tok-real-e2e')).toBe(false);
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(await registryMod.getRegisteredPushTargets('https://native.example', 'user-a')).toEqual([]);
  }, 30000);

  it('P0 #4e: single logout with failed push unregister defers key revocation and blocks cold-restart quick-switch until confirmed', async () => {
    const { Hono } = await import('hono');
    const { sha256Hex } = await import('../../server/src/security/crypto.js');
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';

    const pushTokens = new Map<string, { userId: string; token: string; platform: string }>([
      ['user-a:tok-other-device', { userId: 'user-a', token: 'tok-other-device', platform: 'ios-apns' }],
    ]);
    let failDelete = false;
    const keyHashA = sha256Hex('deck_key_user_a');
    const keyHashB = sha256Hex('deck_key_user_b');
    const revokedKeyCalls: Array<{ path: string; auth: string }> = [];

    const mockDb = {
      queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase();
        if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
          if (params[0] === keyHashA) {
            return { id: 'kid-a', user_id: 'user-a', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
          if (params[0] === keyHashB) {
            return { id: 'kid-b', user_id: 'user-b', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
        }
        return null;
      }),
      query: vi.fn(async () => []),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO push_tokens')) {
          const [userId, token, platform] = params as [string, string, string];
          pushTokens.set(`${userId}:${token}`, { userId, token, platform });
          return { rowCount: 1 };
        }
        if (sql.includes('DELETE FROM push_tokens')) {
          if (failDelete) throw new Error('db_delete_failed');
          const [userId, token] = params as [string, string];
          const existed = pushTokens.delete(`${userId}:${token}`);
          return { rowCount: existed ? 1 : 0 };
        }
        return { rowCount: 0 };
      }),
    };

    const { pushRoutes } = await import('../../server/src/routes/push.js');
    const serverApp = new Hono();
    serverApp.use('/*', async (c, next) => {
      (c as any).env = { DB: mockDb };
      return next();
    });
    serverApp.route('/api/push', pushRoutes);

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'deck_key_user_a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'deck_key_user_b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    fetchMock.mockImplementation(async (url: string, init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/register' || path === '/api/push/unregister') {
        return serverApp.request(path, {
          method: init?.method ?? 'POST',
          headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path.startsWith('/api/auth/user/me/keys/') && (init?.method ?? 'GET').toUpperCase() === 'DELETE') {
        revokedKeyCalls.push({ path, auth });
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer deck_key_user_b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
    await pushListeners.registration!({ value: 'tok-device-1' });
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);

    // 1. Single logout hits 500 on DELETE /api/push/unregister -> MUST NOT revoke kid-a, must keep pending unregister
    failDelete = true;
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getByTestId('sign-out-current-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sign-out-current-btn'));
    await waitFor(() => expect(screen.getByTestId('quick-switch-user-b')).toBeTruthy());
    expect(revokedKeyCalls).toEqual([]);
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);

    // 2. Cold restart -> LoginPage shows Bob quick-switch; still fails closed while DB returns 500
    cleanup();
    vi.resetModules();
    const { App: ColdApp } = await import('../src/app.js');
    const coldBio = await import('../src/biometric-auth.js');
    render(<ColdApp />);
    await waitFor(() => expect(screen.getByTestId('quick-switch-user-b')).toBeTruthy());
    fireEvent.click(screen.getByTestId('quick-switch-user-b'));
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(await coldBio.getActiveAccountId('https://native.example')).toBeNull();
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    expect(revokedKeyCalls).toEqual([]);

    // 3. DB recovers -> retry quick-switch Bob -> deletes tok-device-1, revokes kid-a with Alice key, preserves tok-other-device, activates Bob
    failDelete = false;
    fireEvent.click(screen.getByTestId('quick-switch-user-b'));
    await waitFor(() => expect(screen.getAllByTestId('account-switcher-trigger').length).toBeGreaterThan(0), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0), { timeout: 5000 });
    expect(await coldBio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(pushTokens.has('user-a:tok-device-1')).toBe(false);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    expect(revokedKeyCalls).toEqual([{ path: '/api/auth/user/me/keys/kid-a', auth: 'Bearer deck_key_user_a' }]);
  }, 30000);

  it('P0 #4f: sign-out-all with failed push unregister defers key revocation and blocks cold-restart fresh login until confirmed', async () => {
    const { Hono } = await import('hono');
    const { sha256Hex } = await import('../../server/src/security/crypto.js');
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';

    const pushTokens = new Map<string, { userId: string; token: string; platform: string }>([
      ['user-a:tok-other-device', { userId: 'user-a', token: 'tok-other-device', platform: 'ios-apns' }],
    ]);
    let failDelete = false;
    const keyHashA = sha256Hex('deck_key_user_a');
    const keyHashC = sha256Hex('deck_key_user_c');
    const revokedKeyCalls: Array<{ path: string; auth: string }> = [];

    const mockDb = {
      queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase();
        if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
          if (params[0] === keyHashA) {
            return { id: 'kid-a', user_id: 'user-a', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
          if (params[0] === keyHashC) {
            return { id: 'kid-c', user_id: 'user-c', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
        }
        return null;
      }),
      query: vi.fn(async () => []),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO push_tokens')) {
          const [userId, token, platform] = params as [string, string, string];
          pushTokens.set(`${userId}:${token}`, { userId, token, platform });
          return { rowCount: 1 };
        }
        if (sql.includes('DELETE FROM push_tokens')) {
          if (failDelete) throw new Error('db_delete_failed');
          const [userId, token] = params as [string, string];
          const existed = pushTokens.delete(`${userId}:${token}`);
          return { rowCount: existed ? 1 : 0 };
        }
        return { rowCount: 0 };
      }),
    };

    const { pushRoutes } = await import('../../server/src/routes/push.js');
    const serverApp = new Hono();
    serverApp.use('/*', async (c, next) => {
      (c as any).env = { DB: mockDb };
      return next();
    });
    serverApp.route('/api/push', pushRoutes);

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'deck_key_user_a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-c',
      username: 'charlie',
      displayName: 'Charlie',
      apiKey: 'deck_key_user_c',
      keyId: 'kid-c',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    fetchMock.mockImplementation(async (url: string, init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/register' || path === '/api/push/unregister') {
        return serverApp.request(path, {
          method: init?.method ?? 'POST',
          headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path === '/api/auth/password/login') {
        return makeJsonResponse({
          userId: 'user-b',
          username: 'bob',
          displayName: 'Bob',
          apiKey: 'deck_key_user_b',
          keyId: 'kid-b',
          passwordMustChange: false,
        });
      }
      if (path.startsWith('/api/auth/user/me/keys/') && (init?.method ?? 'GET').toUpperCase() === 'DELETE') {
        revokedKeyCalls.push({ path, auth });
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer deck_key_user_b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
    await pushListeners.registration!({ value: 'tok-device-1' });
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);

    // 1. Sign out all hits 500 on DELETE /api/push/unregister -> MUST NOT revoke kid-a, must keep pending unregister
    failDelete = true;
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getByTestId('sign-out-all-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sign-out-all-btn'));
    await waitFor(() => expect(screen.queryByTestId('account-switcher-trigger')).toBeNull());
    // Charlie has no pending push unregister so kid-c may be revoked, but kid-a MUST NOT be revoked while tok-device-1 failed!
    expect(revokedKeyCalls.some((c) => c.path.endsWith('/kid-a'))).toBe(false);
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);

    // 2. Cold restart -> fresh login for Bob via password form blocks while DELETE returns 500
    cleanup();
    vi.resetModules();
    const { App: ColdApp } = await import('../src/app.js');
    const coldBio = await import('../src/biometric-auth.js');
    render(<ColdApp />);
    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    fireEvent.click(screen.getByText('login.password_signin'));
    await waitFor(() => expect(screen.getByPlaceholderText('login.username_placeholder')).toBeTruthy());
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByText('login.signin'));

    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(await coldBio.getActiveAccountId('https://native.example')).toBeNull();
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    expect(revokedKeyCalls.some((c) => c.path.endsWith('/kid-a'))).toBe(false);

    // 3. DB recovers -> retry Bob password login -> cleans Alice's tok-device-1, revokes kid-a, preserves tok-other-device, activates Bob
    failDelete = false;
    fireEvent.click(screen.getByText('login.signin'));
    await waitFor(() => expect(screen.getAllByTestId('account-switcher-trigger').length).toBeGreaterThan(0), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0), { timeout: 5000 });
    expect(await coldBio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(pushTokens.has('user-a:tok-device-1')).toBe(false);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    expect(revokedKeyCalls).toContainEqual({ path: '/api/auth/user/me/keys/kid-a', auth: 'Bearer deck_key_user_a' });
  }, 30000);

  it('P0 #4g: remote key revocation or disabling A between offline logout and cold restart lets healthy B sign in while A push stops and other-device token stays', async () => {
    const { Hono } = await import('hono');
    const { sha256Hex } = await import('../../server/src/security/crypto.js');
    const { pushRoutes } = await import('../../server/src/routes/push.js');
    const { authRoutes } = await import('../../server/src/routes/auth.js');
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';

    const pushTokens = new Map<string, { userId: string; token: string; platform: string }>([
      ['user-a:tok-other-device', { userId: 'user-a', token: 'tok-other-device', platform: 'ios-apns' }],
    ]);
    let failDelete = false;
    const keyHashA = sha256Hex('deck_key_user_a');
    const keyHashB = sha256Hex('deck_key_user_b');
    const apiKeyRows = new Map<string, { id: string; user_id: string; key_hash: string; revoked_at: number | null }>([
      ['kid-a', { id: 'kid-a', user_id: 'user-a', key_hash: keyHashA, revoked_at: null }],
      ['kid-b', { id: 'kid-b', user_id: 'user-b', key_hash: keyHashB, revoked_at: null }],
    ]);
    const userStatus = new Map<string, string>([
      ['user-a', 'active'],
      ['user-b', 'active'],
    ]);

    const mockDb = {
      queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (s.includes('from api_keys') && s.includes('ak.id = $1') && s.includes('ak.key_hash = $2')) {
          const ak = [...apiKeyRows.values()].find((k) => k.id === params[0] && k.key_hash === params[1]);
          if (!ak) return null;
          return { id: ak.id, revoked_at: ak.revoked_at, grace_expires_at: null, user_status: userStatus.get(ak.user_id) ?? 'active' };
        }
        if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
          const ak = [...apiKeyRows.values()].find((k) => k.key_hash === params[0]);
          if (!ak) return null;
          if (s.includes('revoked_at is null') && ak.revoked_at !== null) return null;
          return {
            id: ak.id,
            user_id: ak.user_id,
            revoked_at: ak.revoked_at,
            grace_expires_at: null,
            user_status: userStatus.get(ak.user_id) ?? 'active',
            password_must_change: false,
            sessions_valid_after: 0,
          };
        }
        if (s.includes('select id from api_keys where id = $1 and user_id = $2')) {
          const ak = apiKeyRows.get(String(params[0]));
          return ak && ak.user_id === params[1] ? { id: ak.id } : null;
        }
        return null;
      }),
      query: vi.fn(async () => []),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (s.startsWith('insert into push_tokens')) {
          const [userId, token, platform] = params as [string, string, string];
          pushTokens.set(`${userId}:${token}`, { userId, token, platform });
          return { rowCount: 1 };
        }
        if (s.startsWith('delete from push_tokens')) {
          if (failDelete) throw new Error('offline_or_db_500');
          const [userId, token] = params as [string, string];
          return { rowCount: pushTokens.delete(`${userId}:${token}`) ? 1 : 0 };
        }
        if (s.startsWith('update api_keys set revoked_at = $1')) {
          const ak = apiKeyRows.get(String(params[1]));
          if (ak && ak.user_id === params[2]) ak.revoked_at = Number(params[0]);
          return { rowCount: 1 };
        }
        return { rowCount: 0 };
      }),
    };

    const serverApp = new Hono();
    serverApp.use('/*', async (c, next) => {
      (c as any).env = {
        DB: mockDb,
        JWT_SIGNING_KEY: 'round6-push-unregister-secret-32c',
        SERVER_URL: 'https://native.example',
      };
      return next();
    });
    serverApp.route('/api/push', pushRoutes);
    serverApp.route('/api/auth', authRoutes);

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'deck_key_user_a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'deck_key_user_b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    fetchMock.mockImplementation(async (url: string, init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/register' || path === '/api/push/unregister' || path.startsWith('/api/auth/user/me/keys/')) {
        return serverApp.request(path, {
          method: init?.method ?? 'GET',
          headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer deck_key_user_a') {
          if (apiKeyRows.get('kid-a')?.revoked_at !== null || userStatus.get('user-a') !== 'active') {
            return makeJsonResponse({ error: 'unauthorized' }, 401);
          }
          return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
        }
        if (auth === 'Bearer deck_key_user_b') {
          return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        }
        return makeJsonResponse({ error: 'unauthorized' }, 401);
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
    await pushListeners.registration!({ value: 'tok-device-1' });
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);

    // 1. Offline logout fails on DELETE /api/push/unregister -> pending unregister saved WITH scoped unregisterToken
    failDelete = true;
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getByTestId('sign-out-current-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sign-out-current-btn'));
    await waitFor(() => expect(screen.getByTestId('quick-switch-user-b')).toBeTruthy());
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);

    // 2. Remotely revoke kid-a & disable Alice BEFORE cold restart (Bearer deck_key_user_a is now 401!)
    apiKeyRows.get('kid-a')!.revoked_at = Date.now();
    userStatus.set('user-a', 'disabled');
    expect((await serverApp.request('/api/push/preferences', { headers: { Authorization: 'Bearer deck_key_user_a' } })).status).toBe(401);

    // 3. Cold restart, network recovers -> healthy Bob quick-switches cleanly!
    failDelete = false;
    cleanup();
    vi.resetModules();
    const { App: ColdApp } = await import('../src/app.js');
    const coldBio = await import('../src/biometric-auth.js');
    const coldRegistry = await import('../src/push-token-registry.js');
    render(<ColdApp />);
    await waitFor(() => expect(screen.getByTestId('quick-switch-user-b')).toBeTruthy());
    fireEvent.click(screen.getByTestId('quick-switch-user-b'));

    await waitFor(() => expect(screen.getAllByTestId('account-switcher-trigger').length).toBeGreaterThan(0), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0), { timeout: 5000 });
    expect(await coldBio.getActiveAccountId('https://native.example')).toBe('user-b');
    // Alice's push on this device is deleted on server & pending cleaned; other device stays untouched!
    expect(pushTokens.has('user-a:tok-device-1')).toBe(false);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    expect(await coldRegistry.getPendingPushUnregisters('https://native.example')).toEqual([]);
  }, 30000);

  it('P0 #4h: after push unregister 200, key revoke 500 retains {pushUnregistered:true, keyRevoked:false} and blocks Bob until key revoke returns 200', async () => {
    const { Hono } = await import('hono');
    const { sha256Hex } = await import('../../server/src/security/crypto.js');
    const { pushRoutes } = await import('../../server/src/routes/push.js');
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';

    const pushTokens = new Map<string, { userId: string; token: string; platform: string }>([
      ['user-a:tok-other-device', { userId: 'user-a', token: 'tok-other-device', platform: 'ios-apns' }],
    ]);
    let failDelete = false;
    let failKeyRevoke = false;
    let unregisterCallCount = 0;
    const keyRevokeCalls: Array<{ path: string; status: number }> = [];
    const keyHashA = sha256Hex('deck_key_user_a');
    const keyHashC = sha256Hex('deck_key_user_c');

    const mockDb = {
      queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
        const s = sql.toLowerCase();
        if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
          if (params[0] === keyHashA) {
            return { id: 'kid-a', user_id: 'user-a', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
          if (params[0] === keyHashC) {
            return { id: 'kid-c', user_id: 'user-c', user_status: 'active', password_must_change: false, sessions_valid_after: 0 };
          }
        }
        return null;
      }),
      query: vi.fn(async () => []),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO push_tokens')) {
          const [userId, token, platform] = params as [string, string, string];
          pushTokens.set(`${userId}:${token}`, { userId, token, platform });
          return { rowCount: 1 };
        }
        if (sql.includes('DELETE FROM push_tokens')) {
          if (failDelete) throw new Error('db_delete_failed');
          const [userId, token] = params as [string, string];
          return { rowCount: pushTokens.delete(`${userId}:${token}`) ? 1 : 0 };
        }
        return { rowCount: 0 };
      }),
    };

    const serverApp = new Hono();
    serverApp.use('/*', async (c, next) => {
      (c as any).env = {
        DB: mockDb,
        JWT_SIGNING_KEY: 'round6-push-unregister-secret-32c',
      };
      return next();
    });
    serverApp.route('/api/push', pushRoutes);

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'deck_key_user_a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-c',
      username: 'charlie',
      displayName: 'Charlie',
      apiKey: 'deck_key_user_c',
      keyId: 'kid-c',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    fetchMock.mockImplementation(async (url: string, init, headers) => {
      const path = new URL(url, 'https://native.example').pathname;
      const auth = headers['authorization'] ?? '';
      if (path === '/api/push/unregister') {
        unregisterCallCount += 1;
        return serverApp.request(path, {
          method: init?.method ?? 'DELETE',
          headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path === '/api/push/register') {
        return serverApp.request(path, {
          method: init?.method ?? 'POST',
          headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: init?.body,
        });
      }
      if (path.startsWith('/api/auth/user/me/keys/') && (init?.method ?? 'GET').toUpperCase() === 'DELETE') {
        const status = failKeyRevoke ? 500 : 200;
        keyRevokeCalls.push({ path, status });
        return makeJsonResponse(status === 200 ? { ok: true } : { error: 'key_revoke_500' }, status);
      }
      if (path === '/api/auth/password/login') {
        return makeJsonResponse({
          userId: 'user-b',
          username: 'bob',
          displayName: 'Bob',
          apiKey: 'deck_key_user_b',
          keyId: 'kid-b',
          passwordMustChange: false,
        });
      }
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer deck_key_user_b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_a',
            project_name: 'A',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/a',
            runtime_type: 'transport',
          }],
        });
      }
      if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
      return makeJsonResponse({ servers: {} });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
    await pushListeners.registration!({ value: 'tok-device-1' });
    expect(pushTokens.has('user-a:tok-device-1')).toBe(true);

    // 1. Sign out all fails on DELETE /api/push/unregister (500) -> pending saved
    failDelete = true;
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getByTestId('sign-out-all-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sign-out-all-btn'));
    await waitFor(() => expect(screen.queryByTestId('account-switcher-trigger')).toBeNull());
    await waitFor(() => expect(unregisterCallCount).toBe(1));
    const regBeforeCold = await import('../src/push-token-registry.js');
    await waitFor(async () => expect(await regBeforeCold.getPendingPushUnregisters('https://native.example')).toHaveLength(1));
    expect(keyRevokeCalls).toEqual([]);

    // 2. Cold restart -> Bob login hits unregister 200, THEN DELETE /keys/kid-a returns 500!
    // Must remove tok-device-1, keep tok-other-device, keep pending { pushUnregistered: true, keyRevoked: false }, and BLOCK Bob!
    failDelete = false;
    failKeyRevoke = true;
    cleanup();
    vi.resetModules();
    const { App: ColdApp } = await import('../src/app.js');
    const coldBio = await import('../src/biometric-auth.js');
    const coldRegistry = await import('../src/push-token-registry.js');
    render(<ColdApp />);
    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    fireEvent.click(screen.getByText('login.password_signin'));
    await waitFor(() => expect(screen.getByPlaceholderText('login.username_placeholder')).toBeTruthy());
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByText('login.signin'));

    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(await coldBio.getActiveAccountId('https://native.example')).toBeNull();
    expect(pushTokens.has('user-a:tok-device-1')).toBe(false);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    expect(unregisterCallCount).toBe(2);
    expect(keyRevokeCalls).toEqual([{ path: '/api/auth/user/me/keys/kid-a', status: 500 }]);
    const retainedPending = await coldRegistry.getPendingPushUnregisters('https://native.example');
    expect(retainedPending).toHaveLength(1);
    expect(retainedPending[0]).toMatchObject({
      userId: 'user-a',
      revokeKeyId: 'kid-a',
      pushUnregistered: true,
      keyRevoked: false,
    });

    // 3. Key revocation recovers (200) -> retry Bob login -> skips redundant unregister, revokes kid-a, clears pending, keeps tok-other-device, activates Bob!
    failKeyRevoke = false;
    fireEvent.click(screen.getByText('login.signin'));
    await waitFor(() => expect(screen.getAllByTestId('account-switcher-trigger').length).toBeGreaterThan(0), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0), { timeout: 5000 });
    expect(await coldBio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(unregisterCallCount).toBe(2);
    expect(keyRevokeCalls).toEqual([
      { path: '/api/auth/user/me/keys/kid-a', status: 500 },
      { path: '/api/auth/user/me/keys/kid-a', status: 200 },
    ]);
    expect(await coldRegistry.getPendingPushUnregisters('https://native.example')).toEqual([]);
    expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
  }, 30000);

  it.each(['single_logout', 'sign_out_all'] as const)(
    'P0 #4i (%s): cold-boot logout before push registration retains keyRevoked:false and actually revokes A key before activating B',
    async (logoutMode) => {
      const { Hono } = await import('hono');
      const { sha256Hex } = await import('../../server/src/security/crypto.js');
      const { pushRoutes } = await import('../../server/src/routes/push.js');
      const { authRoutes } = await import('../../server/src/routes/auth.js');
      nativeState.isNative = true;
      nativeState.platform = 'android';
      nativeState.serverUrl = 'https://native.example';

      const pushTokens = new Map<string, { userId: string; token: string; platform: string }>([
        ['user-a:tok-other-device', { userId: 'user-a', token: 'tok-other-device', platform: 'ios-apns' }],
      ]);
      let failDelete = false;
      let failKeyRevoke = false;
      let unregisterCallCount = 0;
      const keyRevokeCalls: Array<{ path: string; status: number }> = [];
      const keyHashA = sha256Hex('deck_key_user_a');
      const keyHashB = sha256Hex('deck_key_user_b');
      const apiKeyRows = new Map<string, { id: string; user_id: string; key_hash: string; revoked_at: number | null }>([
        ['kid-a', { id: 'kid-a', user_id: 'user-a', key_hash: keyHashA, revoked_at: null }],
        ['kid-b', { id: 'kid-b', user_id: 'user-b', key_hash: keyHashB, revoked_at: null }],
      ]);

      const mockDb = {
        queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
          const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
          if (s.includes('from api_keys') && s.includes('ak.id = $1') && s.includes('ak.key_hash = $2')) {
            const ak = [...apiKeyRows.values()].find((k) => k.id === params[0] && k.key_hash === params[1]);
            if (!ak) return null;
            return { id: ak.id, revoked_at: ak.revoked_at, grace_expires_at: null, user_status: 'active' };
          }
          if (s.includes('from api_keys') && s.includes('key_hash = $1')) {
            const ak = [...apiKeyRows.values()].find((k) => k.key_hash === params[0]);
            if (!ak) return null;
            if (s.includes('revoked_at is null') && ak.revoked_at !== null) return null;
            return {
              id: ak.id,
              user_id: ak.user_id,
              revoked_at: ak.revoked_at,
              grace_expires_at: null,
              user_status: 'active',
              password_must_change: false,
              sessions_valid_after: 0,
            };
          }
          if (s.includes('select id from api_keys where id = $1 and user_id = $2')) {
            const ak = apiKeyRows.get(String(params[0]));
            return ak && ak.user_id === params[1] ? { id: ak.id } : null;
          }
          return null;
        }),
        query: vi.fn(async () => []),
        execute: vi.fn(async (sql: string, params: unknown[] = []) => {
          const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
          if (s.startsWith('insert into push_tokens')) {
            const [userId, token, platform] = params as [string, string, string];
            pushTokens.set(`${userId}:${token}`, { userId, token, platform });
            return { rowCount: 1 };
          }
          if (s.startsWith('delete from push_tokens')) {
            if (failDelete) throw new Error('db_delete_failed');
            const [userId, token] = params as [string, string];
            return { rowCount: pushTokens.delete(`${userId}:${token}`) ? 1 : 0 };
          }
          if (s.startsWith('update api_keys set revoked_at = $1')) {
            const ak = apiKeyRows.get(String(params[1]));
            if (ak && ak.user_id === params[2]) ak.revoked_at = Number(params[0]);
            return { rowCount: 1 };
          }
          return { rowCount: 0 };
        }),
      };

      const serverApp = new Hono();
      serverApp.use('/*', async (c, next) => {
        (c as any).env = {
          DB: mockDb,
          JWT_SIGNING_KEY: 'round7-cold-boot-secret-32chars!!',
          SERVER_URL: 'https://native.example',
        };
        return next();
      });
      serverApp.route('/api/push', pushRoutes);
      serverApp.route('/api/auth', authRoutes);

      const bio = await import('../src/biometric-auth.js');
      await bio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: 'user-a',
        username: 'alice',
        displayName: 'Alice',
        apiKey: 'deck_key_user_a',
        keyId: 'kid-a',
        makeActive: true,
      });
      await bio.storeAccountCredentials({
        serverUrl: 'https://native.example',
        userId: 'user-b',
        username: 'bob',
        displayName: 'Bob',
        apiKey: 'deck_key_user_b',
        keyId: 'kid-b',
      });
      await bio.switchActiveAccount('https://native.example', 'user-a');

      fetchMock.mockImplementation(async (url: string, init, headers) => {
        const path = new URL(url, 'https://native.example').pathname;
        const auth = headers['authorization'] ?? '';
        if (path === '/api/push/register') {
          return serverApp.request(path, {
            method: init?.method ?? 'POST',
            headers: { Authorization: auth, 'Content-Type': 'application/json' },
            body: init?.body,
          });
        }
        if (path === '/api/push/unregister') {
          unregisterCallCount += 1;
          return serverApp.request(path, {
            method: init?.method ?? 'DELETE',
            headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json' },
            body: init?.body,
          });
        }
        if (path.startsWith('/api/auth/user/me/keys/') && (init?.method ?? 'GET').toUpperCase() === 'DELETE') {
          if (failKeyRevoke) {
            keyRevokeCalls.push({ path, status: 500 });
            return makeJsonResponse({ error: 'key_revoke_500' }, 500);
          }
          const res = await serverApp.request(path, {
            method: 'DELETE',
            headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json' },
          });
          keyRevokeCalls.push({ path, status: res.status });
          return res;
        }
        if (path === '/api/auth/password/login') {
          return makeJsonResponse({
            userId: 'user-b',
            username: 'bob',
            displayName: 'Bob',
            apiKey: 'deck_key_user_b',
            keyId: 'kid-b',
            passwordMustChange: false,
          });
        }
        if (path === '/api/auth/user/me') {
          if (auth === 'Bearer deck_key_user_b') return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
          return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
        }
        if (path === '/api/server') return makeJsonResponse({ servers: [{ id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }] });
        if (path === '/api/server/srv-1/sessions') {
          return makeJsonResponse({
            sessions: [{
              name: 'deck_a',
              project_name: 'A',
              role: 'brain',
              agent_type: 'claude-code-sdk',
              state: 'idle',
              project_dir: '/work/a',
              runtime_type: 'transport',
            }],
          });
        }
        if (path.includes('/sub-sessions')) return makeJsonResponse({ subSessions: [] });
        return makeJsonResponse({ servers: {} });
      });

      // 1. Initial session: persist Alice's device registration, then cold-restart WITHOUT firing registration again!
      const { App } = await import('../src/app.js');
      render(<App />);
      await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
      await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
      await pushListeners.registration!({ value: 'tok-device-1' });
      expect(pushTokens.has('user-a:tok-device-1')).toBe(true);

      // 2. Cold restart #1 -> Alice is active from vault, memory registry is cleared, and push registration is NOT re-fired!
      cleanup();
      vi.resetModules();
      delete pushListeners.registration;
      const { App: ColdBoot1 } = await import('../src/app.js');
      const coldReg1 = await import('../src/push-token-registry.js');
      render(<ColdBoot1 />);
      await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));

      // Keep kid-a valid on server, fail /unregister 500, and trigger logout from cold-boot bucket state!
      failDelete = true;
      fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
      const logoutBtnTestId = logoutMode === 'single_logout' ? 'sign-out-current-btn' : 'sign-out-all-btn';
      await waitFor(() => expect(screen.getByTestId(logoutBtnTestId)).toBeTruthy());
      fireEvent.click(screen.getByTestId(logoutBtnTestId));
      await waitFor(() => expect(screen.queryByTestId('account-switcher-trigger')).toBeNull());
      await waitFor(() => expect(unregisterCallCount).toBe(1));
      await waitFor(async () => expect(await coldReg1.getPendingPushUnregisters('https://native.example')).toHaveLength(1));

      const pendingAfterLogout = await coldReg1.getPendingPushUnregisters('https://native.example');
      expect(pendingAfterLogout[0]).toMatchObject({
        userId: 'user-a',
        token: 'tok-device-1',
        revokeKeyId: 'kid-a',
        pushUnregistered: false,
        keyRevoked: false,
      });
      expect(apiKeyRows.get('kid-a')?.revoked_at).toBeNull();
      expect(keyRevokeCalls).toEqual([]);

      // 3. Cold restart #2 -> /unregister recovers (200) while first DELETE /keys/kid-a returns 500:
      // must keep Bob unactivated, delete tok-device-1, keep tok-other-device, and retain ONLY { pushUnregistered: true, keyRevoked: false }!
      failDelete = false;
      failKeyRevoke = true;
      cleanup();
      vi.resetModules();
      const { App: ColdBoot2 } = await import('../src/app.js');
      const coldBio2 = await import('../src/biometric-auth.js');
      const coldReg2 = await import('../src/push-token-registry.js');
      render(<ColdBoot2 />);

      if (logoutMode === 'single_logout') {
        await waitFor(() => expect(screen.getByTestId('quick-switch-user-b')).toBeTruthy());
        fireEvent.click(screen.getByTestId('quick-switch-user-b'));
      } else {
        await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
        fireEvent.click(screen.getByText('login.password_signin'));
        await waitFor(() => expect(screen.getByPlaceholderText('login.username_placeholder')).toBeTruthy());
        fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
        fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'secret' } });
        fireEvent.click(screen.getByText('login.signin'));
      }

      await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
      expect(await coldBio2.getActiveAccountId('https://native.example')).toBeNull();
      expect(pushTokens.has('user-a:tok-device-1')).toBe(false);
      expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
      expect(unregisterCallCount).toBe(2);
      expect(keyRevokeCalls).toEqual([{ path: '/api/auth/user/me/keys/kid-a', status: 500 }]);
      expect(apiKeyRows.get('kid-a')?.revoked_at).toBeNull();
      const retainedRevokeOnly = await coldReg2.getPendingPushUnregisters('https://native.example');
      expect(retainedRevokeOnly).toHaveLength(1);
      expect(retainedRevokeOnly[0]).toMatchObject({
        userId: 'user-a',
        token: 'tok-device-1',
        revokeKeyId: 'kid-a',
        pushUnregistered: true,
        keyRevoked: false,
      });

      // 4. Server key revoke recovers (200) -> retry Bob -> skips unregister, actually revokes kid-a, clears pending, keeps other device, activates Bob!
      failKeyRevoke = false;
      if (logoutMode === 'single_logout') {
        fireEvent.click(screen.getByTestId('quick-switch-user-b'));
      } else {
        fireEvent.click(screen.getByText('login.signin'));
      }
      await waitFor(() => expect(screen.getAllByTestId('account-switcher-trigger').length).toBeGreaterThan(0), { timeout: 5000 });
      await waitFor(() => expect(screen.getAllByText('Bob').length).toBeGreaterThan(0), { timeout: 5000 });
      expect(await coldBio2.getActiveAccountId('https://native.example')).toBe('user-b');
      expect(unregisterCallCount).toBe(2);
      expect(keyRevokeCalls).toEqual([
        { path: '/api/auth/user/me/keys/kid-a', status: 500 },
        { path: '/api/auth/user/me/keys/kid-a', status: 200 },
      ]);
      expect(apiKeyRows.get('kid-a')?.revoked_at).not.toBeNull();
      expect(await coldReg2.getPendingPushUnregisters('https://native.example')).toEqual([]);
      expect(pushTokens.has('user-a:tok-other-device')).toBe(true);
    },
    30000,
  );
});
