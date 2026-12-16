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
  },
  prefsStore: new Map<string, string>(),
  prefsBehavior: {
    hangGet: false,
  },
  pushListeners: {} as Record<string, (payload: unknown) => unknown>,
  bgPushListeners: {} as Record<string, (payload: unknown) => unknown>,
  bgPushStartMock: vi.fn(async () => undefined),
  bgPushStopMock: vi.fn(async () => undefined),
  pushRegisterMock: vi.fn(async () => undefined),
  pushListenerRemoveMock: vi.fn(async () => undefined),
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
    isPluginAvailable: (name: string) => name === 'BackgroundPush',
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
    get: vi.fn(async ({ key }: { key: string }) => {
      if (prefsBehavior.hangGet) {
        return await new Promise<{ value: string | null }>(() => {});
      }
      return { value: prefsStore.get(key) ?? null };
    }),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => { prefsStore.set(key, value); }),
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
    notifyAppReady: vi.fn(async () => undefined),
    current: vi.fn(async () => ({ bundle: { id: 'builtin', version: '' } })),
    getNextBundle: vi.fn(async () => null),
    setMultiDelay: vi.fn(async () => undefined),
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
  isPluginAvailable: (name: string) => name === 'BackgroundPush',
});

describe('Mobile click-1 login & launch/resume hang regressions', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    nativeState.isNative = false;
    nativeState.platform = 'web';
    prefsBehavior.hangGet = false;
    prefsStore.clear();
    for (const k of Object.keys(pushListeners)) delete pushListeners[k];
    for (const k of Object.keys(bgPushListeners)) delete bgPushListeners[k];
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
});
