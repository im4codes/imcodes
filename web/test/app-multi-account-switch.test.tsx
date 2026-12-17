/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const {
  nativeState,
  prefsStore,
  pushListeners,
  bgPushListeners,
  bgPushStartMock,
  bgPushStopMock,
  pushRegisterMock,
  pushListenerRemoveMock,
  wsInstances,
  fetchMock,
  reloadMock,
  onAuthExpiredSpy,
  fetchCalls,
} = vi.hoisted(() => ({
  nativeState: {
    isNative: false,
    platform: 'web' as 'web' | 'ios' | 'android',
    serverUrl: null as string | null,
  },
  prefsStore: new Map<string, string>(),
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
    connectionAttemptInFlight: boolean;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    getExplicitAccountUserId: () => string | null | undefined;
    onMessage: ReturnType<typeof vi.fn>;
    emitMessage: (msg: Record<string, unknown>) => void;
    messageHandlers: Array<(msg: Record<string, unknown>) => void>;
  }>,
  fetchMock: vi.fn(),
  reloadMock: vi.fn(),
  onAuthExpiredSpy: vi.fn(),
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

vi.mock('../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: vi.fn(async () => { nativeState.serverUrl = null; }),
  getServerUrl: vi.fn(async () => nativeState.serverUrl),
  isNative: vi.fn(() => nativeState.isNative),
  setServerUrl: vi.fn(async (url: string) => { nativeState.serverUrl = url; }),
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
        <span key={s.name} data-testid={`tab-${s.name}`} data-active={String(s.name === activeSession)} data-incognito={String(Boolean(s.incognito))}>
          {s.name}
        </span>
      ))}
    </div>
  ),
}));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ isActive, session }: any) => (
    <div data-testid={`session-pane-${session.name}`} data-active={String(Boolean(isActive))} data-incognito={String(Boolean(session.incognito))} />
  ),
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
vi.mock('../src/components/SubSessionWindow.js', () => ({
  SubSessionWindow: ({ sub, visible }: any) => (
    <div data-testid={`sub-window-${sub.id}`} data-visible={String(Boolean(visible))} data-incognito={String(Boolean(sub.incognito))} />
  ),
}));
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

describe('App multi-account switching & isolation (Round 2 causal counterexamples)', () => {
  beforeEach(() => {
    vi.resetModules();
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    prefsStore.clear();
    wsInstances.length = 0;
    fetchCalls.length = 0;
    fetchMock.mockReset();
    reloadMock.mockReset();
    onAuthExpiredSpy.mockReset();
    bgPushStartMock.mockClear();
    bgPushStopMock.mockClear();
    pushRegisterMock.mockClear();
    pushListenerRemoveMock.mockClear();
    for (const key of Object.keys(pushListeners)) delete pushListeners[key];
    for (const key of Object.keys(bgPushListeners)) delete bgPushListeners[key];

    nativeState.isNative = false;
    nativeState.platform = 'web';
    nativeState.serverUrl = null;
    delete (globalThis as Record<string, unknown>).Capacitor;
    delete (globalThis as Record<string, unknown>).__PUSH_FCM__;

    let fakeHref = 'http://localhost/#/srv-1';
    const origReplaceState = history.replaceState.bind(history);
    vi.spyOn(history, 'replaceState').mockImplementation((data, unused, url) => {
      if (url != null) {
        fakeHref = new URL(String(url), 'http://localhost').toString();
      }
      origReplaceState(data, unused, url);
    });
    document.cookie = 'rcc_csrf=csrf-tok-1; path=/';

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: 'http://localhost',
        protocol: 'http:',
        host: 'localhost',
        get href() { return fakeHref; },
        get pathname() { return new URL(fakeHref).pathname; },
        get search() { return new URL(fakeHref).search; },
        get hash() { return new URL(fakeHref).hash; },
        set hash(val: string) {
          const u = new URL(fakeHref);
          u.hash = val;
          fakeHref = u.toString();
        },
        reload: reloadMock,
        assign: vi.fn(),
        replace: vi.fn(),
      },
    });

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = headersToRecord(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : null;
      fetchCalls.push({ url, method, headers, body });
      return fetchMock(url, { method, headers, body, raw: init });
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('web 1-click switch posts { userId } + CSRF, stops refresh, disconnects WS, updates rcc_auth, reloads; 403 disabled target preserves active user-a without global logout', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));

    let switchMode: 'success' | 'disabled' = 'success';
    fetchMock.mockImplementation(async (url: string, req: { method: string }) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/auth/accounts') {
        return makeJsonResponse({
          accounts: [
            { userId: 'user-a', username: 'alice', displayName: 'Alice', enterprise: null, isActive: true },
            { userId: 'user-b', username: 'bob', displayName: 'Bob', enterprise: null, isActive: false },
          ],
        });
      }
      if (path === '/api/auth/switch-account' && req.method === 'POST') {
        if (switchMode === 'disabled') {
          return makeJsonResponse({ error: 'account_disabled' }, 403);
        }
        return makeJsonResponse({ ok: true, user: { id: 'user-b', username: 'bob', displayName: 'Bob' } }, 200);
      }
      if (path === '/api/server') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_alpha_brain',
            project_name: 'Alpha',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alpha',
            runtime_type: 'transport',
          }],
        });
      }
      if (path === '/api/preferences') return makeJsonResponse({ value: null });
      if (path === '/api/shared-context/managed-shares' || path.startsWith('/api/')) {
        return makeJsonResponse({});
      }
      return makeJsonResponse({});
    });

    const { App } = await import('../src/app.js');

    render(<App />);
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));

    // Counterexample 1: 403 account_disabled keeps active user-a untouched and never triggers global logout/onAuthExpired
    switchMode = 'disabled';
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);

    await waitFor(() => {
      const disabledCall = fetchCalls.find((c) => c.url.includes('/api/auth/switch-account'));
      expect(disabledCall).toBeTruthy();
      expect(JSON.parse(disabledCall!.body ?? '{}')).toEqual({ userId: 'user-b' });
      expect(disabledCall!.headers['x-csrf-token']).toBe('csrf-tok-1');
    });
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_auth')!)).toEqual({ userId: 'user-a', baseUrl: 'http://localhost' });
    expect(wsInstances.some((w) => !w.disconnected)).toBe(true);

    // Counterexample 2: successful switch user-a -> user-b disconnects WS, updates rcc_auth -> user-b, and reloads without calling /logout
    fetchCalls.length = 0;
    switchMode = 'success';
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByText('account.switch_error_disabled').length).toBeGreaterThan(0));
    await waitFor(() => {
      const btn = screen.getAllByTestId('switch-account-user-b')[0] as HTMLButtonElement | undefined;
      expect(btn).toBeTruthy();
      expect(btn!.disabled).toBe(false);
    });
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);

    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(fetchCalls.some((c) => c.url.includes('/api/auth/logout'))).toBe(false);
    expect(wsInstances.every((w) => w.disconnected)).toBe(true);
    expect(JSON.parse(localStorage.getItem('rcc_auth')!)).toEqual({ userId: 'user-b', baseUrl: 'http://localhost' });
  }, 30000);

  it('web addAccountMode: Cancel keeps user-a session; completing login clears old rcc_auth & disconnects WS before reload without calling /logout', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));

    fetchMock.mockImplementation(async (url: string, req: { method: string }) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/auth/accounts') {
        return makeJsonResponse({
          accounts: [{ userId: 'user-a', username: 'alice', displayName: 'Alice', enterprise: null, isActive: true }],
        });
      }
      if (path === '/api/auth/config') {
        return makeJsonResponse({ github: false, google: false, passkey: false, emailAuth: false });
      }
      if (path === '/api/auth/password/login' && req.method === 'POST') {
        return makeJsonResponse({ ok: true, userId: 'user-b' });
      }
      if (path === '/api/server') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_alpha_brain',
            project_name: 'Alpha',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alpha',
            runtime_type: 'transport',
          }],
        });
      }
      return makeJsonResponse({});
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getAllByTestId('account-switcher-trigger').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    fireEvent.click(screen.getAllByTestId('add-account-btn')[0]!);

    // Overlay renders LoginPage in addAccountMode with Cancel button
    await waitFor(() => expect(screen.getByText('account.add_account_subtitle')).toBeTruthy());
    fireEvent.click(screen.getByText('common.cancel'));
    await waitFor(() => expect(screen.queryByText('account.add_account_subtitle')).toBeNull());
    expect(reloadMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_auth')!)).toEqual({ userId: 'user-a', baseUrl: 'http://localhost' });

    // Re-open addAccountMode and complete password login as user-b
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    fireEvent.click(screen.getAllByTestId('add-account-btn')[0]!);
    await waitFor(() => expect(screen.getByText('login.password_signin')).toBeTruthy());
    fireEvent.click(screen.getByText('login.password_signin'));

    const userInput = await waitFor(() => screen.getByPlaceholderText('login.username_placeholder'));
    const passInput = screen.getByPlaceholderText('login.password_placeholder');
    fireEvent.input(userInput, { target: { value: 'bob' } });
    fireEvent.input(passInput, { target: { value: 'secret-pass' } });

    const submitBtn = screen.getByText('login.signin');
    // Verify onBeforeWebComplete cleared old rcc_auth right before reload
    let rccAuthAtReload: string | null = 'UNSET';
    reloadMock.mockImplementation(() => {
      rccAuthAtReload = localStorage.getItem('rcc_auth');
    });

    fireEvent.click(submitBtn);

    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(rccAuthAtReload).toBeNull();
    expect(fetchCalls.some((c) => c.url.includes('/api/auth/logout'))).toBe(false);
    expect(wsInstances.every((w) => w.disconnected)).toBe(true);
  }, 15000);

  it('native switch validates target before mutating v3/v2, unregisters old push token with old Bearer key, clears incognito/subwindows, remounts root, and rejects stale /me', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'BackgroundPush',
    };

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      enterprise: null,
      apiKey: 'key-user-a',
      keyId: 'kid-a',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      enterprise: null,
      apiKey: 'key-user-b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    let userBCheckMode: 'disabled' | 'ok' = 'disabled';
    let meCallsForUserA = 0;

    fetchMock.mockImplementation(async (url: string, req: { method: string; headers: Record<string, string> }) => {
      const path = new URL(url, 'http://localhost').pathname;
      const auth = req.headers['authorization'] ?? '';
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-b') {
          if (userBCheckMode === 'disabled') {
            return makeJsonResponse({ error: 'account_disabled' }, 403);
          }
          return makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true });
        }
        meCallsForUserA += 1;
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') {
        if (auth === 'Bearer key-user-a') {
          return makeJsonResponse({
            servers: [{ id: 'srv-1', name: 'Srv One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
          });
        }
        return makeJsonResponse({
          servers: [{ id: 'srv-b', name: 'Srv Bob', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_incog_brain',
            project_name: 'Incog',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/tmp/incog',
            runtime_type: 'transport',
            incognito: true,
          }],
        });
      }
      if (path === '/api/server/srv-1/sub-sessions') {
        return makeJsonResponse({
          subSessions: [{
            id: 'incSub1',
            sessionName: 'deck_sub_incSub1',
            server_id: 'srv-1',
            type: 'claude-code-sdk',
            shell_bin: null,
            cwd: '/tmp/incog',
            label: 'Incog Sub',
            closed_at: null,
            cc_session_id: null,
            gemini_session_id: null,
            parent_session: 'deck_incog_brain',
            incognito: true,
          }],
        });
      }
      if (path === '/api/push/register' && req.method === 'POST') {
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/push/unregister' && req.method === 'DELETE') {
        return makeJsonResponse({ ok: true });
      }
      if (path === '/api/push/preferences' || path === '/api/preferences') {
        return makeJsonResponse({ servers: {}, value: null });
      }
      return makeJsonResponse({});
    });

    const pushMod = await import('../src/push-notifications.js');
    // Trigger push token registration while running as user-a
    const initPromise = pushMod.initPushNotifications('key-user-a', 'https://native.example');
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
    await pushListeners.registration?.({ value: 'fcm-device-tok-1' });
    await initPromise;

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getByTestId('session-pane-deck_incog_brain')).toBeTruthy());
    const ws1 = await waitFor(() => {
      const inst = [...wsInstances].reverse().find((w) => w.messageHandlers.length > 0);
      expect(inst).toBeTruthy();
      return inst!;
    });
    ws1.emitMessage({ type: 'session.event', event: 'connected' });
    ws1.emitMessage({
      type: 'subsession.created',
      id: 'incSub1',
      sessionName: 'deck_sub_incSub1',
      sessionType: 'claude-code-sdk',
      runtimeType: 'transport',
      label: 'Incog Sub',
      parentSession: 'deck_incog_brain',
      state: 'idle',
      incognito: true,
    });
    await waitFor(() => expect(screen.getByTestId('subbar-item-incSub1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('subbar-item-incSub1'));
    await waitFor(() => expect(screen.getByTestId('sub-window-incSub1')).toBeTruthy());

    // Counterexample A (P0 #6): switching to 403 disabled user-b keeps user-a active, keeps v2 key-user-a, and prunes only user-b
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);

    await waitFor(async () => {
      const saved = await bio.listSavedAccounts('https://native.example');
      expect(saved.map((s) => s.userId)).toEqual(['user-a']);
    });
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-a');
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-a');
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();
    expect(meCallsForUserA).toBeGreaterThanOrEqual(1);
    expect(bgPushStopMock).not.toHaveBeenCalled();
  });

  it('native valid switch A -> C unregisters push token with key-user-a, blocks stale Android push action, clears incognito state, remounts root, and rejects stale /me', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'BackgroundPush',
    };

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      enterprise: null,
      apiKey: 'key-user-a',
      keyId: 'kid-a',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-c',
      username: 'carol',
      displayName: 'Carol',
      enterprise: null,
      apiKey: 'key-user-c',
      keyId: 'kid-c',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');

    let delayedMeResolve: ((res: Response) => void) | null = null;
    let meCallsForA = 0;

    fetchMock.mockImplementation(async (url: string, req: { method: string; headers: Record<string, string> }) => {
      const path = new URL(url, 'http://localhost').pathname;
      const auth = req.headers['authorization'] ?? '';
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-c') {
          return makeJsonResponse({ id: 'user-c', username: 'carol', display_name: 'Carol', is_admin: false, has_password: true });
        }
        meCallsForA += 1;
        if (meCallsForA <= 2) {
          return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
        }
        return await new Promise<Response>((resolve) => { delayedMeResolve = resolve; });
      }
      if (path === '/api/server') {
        return makeJsonResponse({
          servers: auth === 'Bearer key-user-a'
            ? [{ id: 'srv-1', name: 'Srv A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }]
            : [{ id: 'srv-c', name: 'Srv C', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_incog_brain',
            project_name: 'Incog',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/tmp/incog',
            runtime_type: 'transport',
            incognito: true,
          }],
        });
      }
      if (path === '/api/server/srv-1/sub-sessions') {
        return makeJsonResponse({
          subSessions: [{
            id: 'incSub1',
            sessionName: 'deck_sub_incSub1',
            server_id: 'srv-1',
            type: 'claude-code-sdk',
            shell_bin: null,
            cwd: '/tmp/incog',
            label: 'Incog Sub',
            closed_at: null,
            cc_session_id: null,
            gemini_session_id: null,
            parent_session: 'deck_incog_brain',
            incognito: true,
          }],
        });
      }
      if (path === '/api/server/srv-c/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_carol_brain',
            project_name: 'Carol',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/carol',
            runtime_type: 'transport',
          }],
        });
      }
      if (path === '/api/push/register' || path === '/api/push/unregister') {
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({ servers: {}, value: null });
    });

    const pushMod = await import('../src/push-notifications.js');
    const pushInit = pushMod.initPushNotifications('key-user-a', 'https://native.example');
    await waitFor(() => expect(pushListeners.registration).toBeTypeOf('function'));
    await pushListeners.registration?.({ value: 'fcm-tok-alice' });
    await pushInit;

    const navSpy = vi.fn();
    window.addEventListener('deck:navigate', navSpy);

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getByTestId('session-pane-deck_incog_brain')).toBeTruthy());
    const ws1 = await waitFor(() => {
      const inst = [...wsInstances].reverse().find((w) => w.messageHandlers.length > 0);
      expect(inst).toBeTruthy();
      return inst!;
    });
    ws1.emitMessage({ type: 'session.event', event: 'connected' });
    ws1.emitMessage({
      type: 'subsession.created',
      id: 'incSub1',
      sessionName: 'deck_sub_incSub1',
      sessionType: 'claude-code-sdk',
      runtimeType: 'transport',
      label: 'Incog Sub',
      parentSession: 'deck_incog_brain',
      state: 'idle',
      incognito: true,
    });
    await waitFor(() => expect(screen.getByTestId('subbar-item-incSub1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('subbar-item-incSub1'));
    await waitFor(() => expect(screen.getByTestId('sub-window-incSub1')).toBeTruthy());

    // Start a delayed /api/auth/user/me under expectedUserId='user-a' before switching
    const apiMod = await import('../src/api.js');
    const delayedMe = apiMod.apiFetch<{ id: string }>('/api/auth/user/me', { expectedUserId: 'user-a', skipAuthExpired: true });

    // Switch user-a -> user-c
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-c').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-c')[0]!);

    // Wait for unregister + APNs/FCM listener teardown + InternalMainApp remount with Carol's session
    await waitFor(() => {
      const unreg = fetchCalls.find((c) => c.url.includes('/api/push/unregister') && c.method === 'DELETE');
      expect(unreg).toBeTruthy();
      expect(unreg!.headers['authorization']).toBe('Bearer key-user-a');
      expect(JSON.parse(unreg!.body ?? '{}')).toEqual({ token: 'fcm-tok-alice' });
    });
    expect(pushListenerRemoveMock).toHaveBeenCalled();

    // Emit stale pushNotificationActionPerformed from old generation (listener cleaned up or generation-gated)
    await pushListeners.pushNotificationActionPerformed?.({ notification: { data: { serverId: 'srv-1', session: 'deck_incog_brain' } } });

    await waitFor(() => expect(screen.getByTestId('session-pane-deck_carol_brain')).toBeTruthy());
    expect(screen.queryByTestId('session-pane-deck_incog_brain')).toBeNull();
    expect(screen.queryByTestId('sub-window-incSub1')).toBeNull();
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-c');
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-c');
    expect(navSpy).not.toHaveBeenCalled();

    // Resolve delayed user-a /me response after active user became user-c: must reject & never overwrite v2 key-user-c!
    delayedMeResolve?.(makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true }));
    const { AUTH_IDENTITY_ERRORS } = await import('../../shared/auth-identity.js');
    await expect(delayedMe).rejects.toMatchObject({ status: 409, body: AUTH_IDENTITY_ERRORS.CHANGED });
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-c');
    await bio.syncSavedAccountProfile('https://native.example', { userId: 'user-a', username: 'alice', displayName: 'Alice' });
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-c');
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-c');

    window.removeEventListener('deck:navigate', navSpy);
  });

  it('api.ts serializes refreshSessionIfStale before switchAuthAccount and propagates BroadcastChannel account-changed', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));

    let resolveRefresh!: (res: Response) => void;
    const order: string[] = [];

    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/refresh') {
        order.push('refresh:start');
        return await new Promise<Response>((resolve) => {
          resolveRefresh = (res) => {
            order.push('refresh:end');
            resolve(res);
          };
        });
      }
      if (path === '/api/auth/switch-account') {
        order.push('switch:start');
        return makeJsonResponse({ ok: true, userId: 'user-b', username: 'bob', displayName: 'Bob' });
      }
      return makeJsonResponse({});
    });

    const apiMod = await import('../src/api.js');
    const multiMod = await import('../src/api/multi-account.js');

    const refreshPromise = apiMod.refreshSession();
    const switchPromise = multiMod.switchAuthAccount('user-b');

    await waitFor(() => expect(order).toEqual(['refresh:start']));
    // /switch-account must NOT start until /refresh finishes!
    expect(fetchCalls.some((c) => c.url.includes('/api/auth/switch-account'))).toBe(false);

    resolveRefresh(makeJsonResponse({ ok: true, expiresAt: Date.now() + 3600_000 }));
    await refreshPromise;
    await switchPromise;

    expect(order).toEqual(['refresh:start', 'refresh:end', 'switch:start']);

    // Verify cross-tab BroadcastChannel 'account-changed' dispatches imcodes:account-changed window event
    const eventSpy = vi.fn();
    window.addEventListener('imcodes:account-changed', eventSpy);
    const peerChannel = new BroadcastChannel('imcodes-auth-refresh');
    peerChannel.postMessage({ type: 'account-changed' });
    await waitFor(() => expect(eventSpy.mock.calls.length).toBeGreaterThanOrEqual(1));
    peerChannel.close();
    window.removeEventListener('imcodes:account-changed', eventSpy);
  });

  it('Android withoutFcm BackgroundPush stops cleanly and ignores stale backgroundPushActionPerformed & state events after account switch (P0 #7)', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'android';
    nativeState.serverUrl = 'https://native.example';
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = false;
    const statusSpy = vi.fn();
    const navSpy = vi.fn();
    window.addEventListener('deck:navigate', navSpy);

    const pluginInstance = {
      start: bgPushStartMock,
      stop: bgPushStopMock,
      getStatus: vi.fn(async () => ({
        supported: true,
        hasFcm: false,
        enabled: true,
        running: false,
        connectionState: 'stopped',
        notificationsGranted: true,
        batteryOptimizationIgnored: true,
      })),
      requestNotificationPermission: vi.fn(async () => ({ supported: true, granted: true })),
      requestIgnoreBatteryOptimizations: vi.fn(async () => ({ supported: true, granted: true })),
      consumePendingNotification: vi.fn(async () => ({ notification: null })),
      addListener: vi.fn(async (eventName: string, handler: (payload: unknown) => unknown) => {
        bgPushListeners[eventName] = handler;
        return { remove: vi.fn(async () => { delete bgPushListeners[eventName]; }) };
      }),
    };

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: { BackgroundPush: pluginInstance },
    };

    fetchMock.mockImplementation(async () => makeJsonResponse({ servers: {} }));

    const pushMod = await import('../src/push-notifications.js');
    const unsubStatus = pushMod.subscribeAndroidBackgroundPushStatus(statusSpy);
    await pushMod.initPushNotifications('key-user-a', 'https://native.example');
    expect(bgPushListeners.backgroundPushActionPerformed).toBeTypeOf('function');
    expect(bgPushListeners.backgroundPushStateChanged).toBeTypeOf('function');

    const { preparePushNotificationsForAccountSwitch } = await import('../src/push-account-switch.js');
    await preparePushNotificationsForAccountSwitch();
    expect(bgPushStopMock).toHaveBeenCalledTimes(1);

    statusSpy.mockClear();
    // Stale native background push callbacks arriving after activeAndroidBgAuth=null must be ignored
    bgPushListeners.backgroundPushActionPerformed?.({ serverId: 'srv-1', session: 'deck_incog_brain' });
    bgPushListeners.backgroundPushStateChanged?.({ supported: true, running: true, connectionState: 'connected' });
    expect(navSpy).not.toHaveBeenCalled();
    expect(statusSpy).not.toHaveBeenCalled();

    unsubStatus();
    window.removeEventListener('deck:navigate', navSpy);
  });

  it('App keeps selected overlapping companion shared scope fail-closed during revocation without reconnecting WS as Primary (Round 3 P0 #A)', async () => {
    nativeState.isNative = false;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));

    let companionPresent = true;
    const primaryLeakUrls: string[] = [];

    fetchMock.mockImplementation(async (url: string, req: { method: string; headers: Record<string, string> }) => {
      const path = new URL(url, 'http://localhost').pathname;
      const auth = req.headers['authorization'] ?? '';
      const expectedUser = req.headers['x-imcodes-expected-user-id'] ?? '';
      if (path === '/api/auth/user/me') {
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/auth/accounts') {
        return makeJsonResponse({
          accounts: companionPresent
            ? [
                { userId: 'user-a', username: 'alice', displayName: 'Alice', isActive: true },
                { userId: 'user-b', username: 'bob', displayName: 'Bob Ent', isActive: false },
              ]
            : [{ userId: 'user-a', username: 'alice', displayName: 'Alice', isActive: true }],
          companionAccounts: companionPresent
            ? [{ userId: 'user-b', username: 'bob', displayName: 'Bob Ent', source: 'slot', badgeLabel: 'Acme' }]
            : [],
          maxAccounts: 5,
        });
      }
      if (path === '/api/auth/logout') {
        companionPresent = false;
        return makeJsonResponse({ ok: true, remainingAccounts: 1 });
      }
      if (path === '/api/auth/companion-tokens') {
        return makeJsonResponse({
          tokens: companionPresent
            ? { 'user-b': { userId: 'user-b', token: 'tok-user-b', expiresAt: Date.now() + 300_000, source: 'plugin' } }
            : {},
        });
      }
      if (path === '/api/server') {
        if (auth === 'Bearer tok-user-b') {
          return makeJsonResponse({ servers: [] });
        }
        return makeJsonResponse({
          servers: [{ id: 'srv-overlap', name: 'Primary Overlap', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/shares') {
        if (auth === 'Bearer tok-user-b') {
          return makeJsonResponse({
            shares: [{
              id: 'sh_ent_overlap',
              serverId: 'srv-overlap',
              serverName: 'Ent Overlap',
              role: 'participant',
              status: 'active',
              target: { kind: 'main', serverId: 'srv-overlap', sessionName: 'deck_ent_brain' },
              targetLabel: 'deck_ent_brain',
            }],
          });
        }
        return makeJsonResponse({ shares: [] });
      }
      if (path === '/api/shares/open') {
        expect(auth).toBe('Bearer tok-user-b');
        expect(expectedUser).toBe('user-b');
        return makeJsonResponse({
          server: { id: 'srv-overlap', name: 'Ent Overlap', status: 'active' },
          target: { kind: 'main', serverId: 'srv-overlap', sessionName: 'deck_ent_brain' },
          coverage: { effectiveRole: 'participant' },
          sessions: [{
            sessionName: 'deck_ent_brain',
            title: 'Ent Brain',
            agentType: 'claude-code-sdk',
            state: 'idle',
          }],
          subSessions: [],
        });
      }
      if (path.startsWith('/api/server/srv-overlap/') && !auth && expectedUser === 'user-a') {
        primaryLeakUrls.push(path);
      }
      return makeJsonResponse({ servers: [], sessions: [], subSessions: [], machines: [] });
    });

    const { App } = await import('../src/app.js');
    const apiMod = await import('../src/api.js');
    render(<App />);

    // Wait for initial Primary auto-entry + companion shared entry badge, then open sh_ent_overlap
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-overlap' && w.accountUserId === null)).toBe(true);
    });
    const badgeEl = await waitFor(() => screen.getByTestId('shared-entry-account-badge-sh_ent_overlap'));
    primaryLeakUrls.length = 0;
    const wsBeforeOpen = wsInstances.length;
    fireEvent.click(badgeEl.closest('button')!);

    await waitFor(() => {
      const openedWs = wsInstances.slice(wsBeforeOpen).find((w) => w.serverId === 'srv-overlap' && w.accountUserId === 'user-b');
      expect(openedWs).toBeTruthy();
    });
    expect(apiMod.getSelectedServerAccountScope()).toMatchObject({
      serverId: 'srv-overlap',
      accountUserId: 'user-b',
    });

    // Revoke companion user-b cleanly via AccountSwitcher sign-out + accounts refresh
    const wsBeforeRevoke = wsInstances.length;
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('sign-out-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('sign-out-account-user-b')[0]!);

    // Companion view must exit cleanly WITHOUT mounting any Primary (accountUserId: null) WsClient or leaking primary HTTP requests for srv-overlap
    await waitFor(() => {
      expect(apiMod.getSelectedServerAccountScope()).toBeNull();
    });
    const postRevokePrimaryWs = wsInstances.slice(wsBeforeRevoke).filter(
      (w) => w.serverId === 'srv-overlap' && w.accountUserId === null,
    );
    expect(postRevokePrimaryWs).toEqual([]);
    expect(primaryLeakUrls).toEqual([]);
  });

  it('cold native boot without cachedAuth clears expired scoped credentials for active native URL without double /me expiry', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://native.example';

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      enterprise: null,
      apiKey: 'key-expired',
      keyId: 'kid-expired',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');
    await bio.storeAccountCredentials({
      serverUrl: 'https://other.example',
      userId: 'user-other',
      username: 'other',
      displayName: 'Other',
      enterprise: null,
      apiKey: 'key-other',
      keyId: 'kid-other',
    });
    await bio.switchActiveAccount('https://other.example', 'user-other');

    // Cold boot: no cached rcc_auth in localStorage
    expect(localStorage.getItem('rcc_auth')).toBeNull();

    let meCallCount = 0;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/user/me') {
        meCallCount += 1;
        return makeJsonResponse({ error: 'unauthorized' }, 401);
      }
      return makeJsonResponse({ servers: [], sessions: [], subSessions: [], machines: [] });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getByText('login.passkey_signin')).toBeTruthy());
    await waitFor(async () => {
      expect(await bio.getAuthKey('https://native.example')).toBeNull();
    });
    expect(await bio.getAuthKeyId('https://native.example')).toBeNull();
    expect(await bio.getActiveAccountId('https://native.example')).toBeNull();
    expect(await bio.getAuthKey('https://other.example')).toBe('key-other');
    expect(localStorage.getItem('rcc_auth')).toBeNull();
    expect(meCallCount).toBe(1);
  });

  it('cached native startup ignores 401 from background /me requests while a same-server account switch is in progress', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://native.example';

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      enterprise: null,
      apiKey: 'key-user-a',
      keyId: 'kid-a',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      enterprise: null,
      apiKey: 'key-user-b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-a',
      baseUrl: 'https://native.example',
    }));

    let resolveStartupMe!: (res: Response) => void;
    let startupSignal: AbortSignal | undefined;
    let resolveUserBSwitchMe!: (res: Response) => void;

    fetchMock.mockImplementation(async (url: string, req: { headers: Record<string, string>; raw?: RequestInit }) => {
      const path = new URL(url, 'http://localhost').pathname;
      const auth = req.headers['authorization'] ?? '';
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-b') {
          return await new Promise<Response>((resolve) => {
            resolveUserBSwitchMe = resolve;
          });
        }
        // verifyStartupMe passes an AbortController signal; profile fetchMe does not
        if (req.raw?.signal) {
          startupSignal = req.raw.signal;
          return await new Promise<Response>((resolve) => {
            resolveStartupMe = resolve;
          });
        }
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') {
        if (auth === 'Bearer key-user-a') {
          return makeJsonResponse({
            servers: [{ id: 'srv-1', name: 'Srv A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
          });
        }
        if (auth === 'Bearer key-user-b') {
          return makeJsonResponse({
            servers: [{ id: 'srv-b', name: 'Srv B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
          });
        }
        return makeJsonResponse({ error: 'unauthorized' }, 401);
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_alice_brain',
            project_name: 'AliceProj',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alice',
            runtime_type: 'transport',
          }],
        });
      }
      if (path === '/api/server/srv-b/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_bob_brain',
            project_name: 'BobProj',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/bob',
            runtime_type: 'transport',
          }],
        });
      }
      return makeJsonResponse({ servers: [], sessions: [], subSessions: [], machines: [] });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    // Cached startup enters main UI immediately while user-a background startup /me is still pending
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_alice_brain')).toBeTruthy());
    await waitFor(() => expect(resolveStartupMe).toBeTypeOf('function'));
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));

    // Begin same-server account switch user-a -> user-b; switch pauses waiting on user-b /me
    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);
    await waitFor(() => expect(resolveUserBSwitchMe).toBeTypeOf('function'));

    // While switch is in flight (before key-user-b commits), reject user-a background startup /me with 401
    expect(startupSignal?.aborted).toBe(false);
    resolveStartupMe(makeJsonResponse({ error: 'session_expired' }, 401));
    await new Promise((r) => setTimeout(r, 20));

    // Stale 401s must NOT fire global auth expiry or cancel the in-progress switch to user-b
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();
    expect(screen.queryByText('login.passkey_signin')).toBeNull();
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-a');

    // Now finish user-b verification and confirm switch succeeds
    resolveUserBSwitchMe(makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true }));
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_bob_brain')).toBeTruthy());
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-b');
    expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toEqual({
      userId: 'user-b',
      baseUrl: 'https://native.example',
    });
  });

  it('cached native startup ignores 409 identity-changed from background /me while a same-server account switch is in progress', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://native.example';

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      enterprise: null,
      apiKey: 'key-user-a',
      keyId: 'kid-a',
    });
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      enterprise: null,
      apiKey: 'key-user-b',
      keyId: 'kid-b',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-a',
      baseUrl: 'https://native.example',
    }));

    let resolveStartupMe!: (res: Response) => void;
    let startupSignal: AbortSignal | undefined;
    let resolveUserBSwitchMe!: (res: Response) => void;

    fetchMock.mockImplementation(async (url: string, req: { headers: Record<string, string>; raw?: RequestInit }) => {
      const path = new URL(url, 'http://localhost').pathname;
      const auth = req.headers['authorization'] ?? '';
      if (path === '/api/auth/user/me') {
        if (auth === 'Bearer key-user-b') {
          return await new Promise<Response>((resolve) => {
            resolveUserBSwitchMe = resolve;
          });
        }
        if (req.raw?.signal) {
          startupSignal = req.raw.signal;
          return await new Promise<Response>((resolve) => {
            resolveStartupMe = resolve;
          });
        }
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/server') {
        if (auth === 'Bearer key-user-a') {
          return makeJsonResponse({
            servers: [{ id: 'srv-1', name: 'Srv A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
          });
        }
        if (auth === 'Bearer key-user-b') {
          return makeJsonResponse({
            servers: [{ id: 'srv-b', name: 'Srv B', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
          });
        }
        return makeJsonResponse({ error: 'unauthorized' }, 401);
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_alice_brain',
            project_name: 'AliceProj',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alice',
            runtime_type: 'transport',
          }],
        });
      }
      if (path === '/api/server/srv-b/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_bob_brain',
            project_name: 'BobProj',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/bob',
            runtime_type: 'transport',
          }],
        });
      }
      return makeJsonResponse({ servers: [], sessions: [], subSessions: [], machines: [] });
    });

    const { AUTH_IDENTITY_ERRORS } = await import('../../shared/auth-identity.js');
    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getByTestId('session-pane-deck_alice_brain')).toBeTruthy());
    await waitFor(() => expect(resolveStartupMe).toBeTypeOf('function'));
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));

    fireEvent.click(screen.getAllByTestId('account-switcher-trigger')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('switch-account-user-b').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId('switch-account-user-b')[0]!);
    await waitFor(() => expect(resolveUserBSwitchMe).toBeTypeOf('function'));

    // Reject stale startup /me with authoritative 409 identity_changed while user-b switch is still in progress
    expect(startupSignal?.aborted).toBe(false);
    resolveStartupMe(makeJsonResponse({ error: AUTH_IDENTITY_ERRORS.CHANGED, code: AUTH_IDENTITY_ERRORS.CHANGED }, 409));
    await new Promise((r) => setTimeout(r, 20));

    expect(onAuthExpiredSpy).not.toHaveBeenCalled();
    expect(screen.queryByText('login.passkey_signin')).toBeNull();
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-a');

    resolveUserBSwitchMe(makeJsonResponse({ id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false, has_password: true }));
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_bob_brain')).toBeTruthy());
    expect(await bio.getActiveAccountId('https://native.example')).toBe('user-b');
    expect(await bio.getAuthKey('https://native.example')).toBe('key-user-b');
  });

  it('cached native startup clears scoped credentials on current-generation 409 identity-changed instead of treating it as offline', async () => {
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = 'https://native.example';

    const bio = await import('../src/biometric-auth.js');
    await bio.storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      enterprise: null,
      apiKey: 'key-user-a',
      keyId: 'kid-a',
    });
    await bio.switchActiveAccount('https://native.example', 'user-a');
    localStorage.setItem('rcc_auth', JSON.stringify({
      userId: 'user-a',
      baseUrl: 'https://native.example',
    }));

    const { AUTH_IDENTITY_ERRORS } = await import('../../shared/auth-identity.js');
    fetchMock.mockImplementation(async (url: string, req: { raw?: RequestInit }) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/user/me') {
        if (req.raw?.signal) {
          return makeJsonResponse({ error: AUTH_IDENTITY_ERRORS.CHANGED, code: AUTH_IDENTITY_ERRORS.CHANGED }, 409);
        }
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      return makeJsonResponse({ servers: [], sessions: [], subSessions: [], machines: [] });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getByText('login.passkey_signin')).toBeTruthy());
    await waitFor(async () => {
      expect(await bio.getAuthKey('https://native.example')).toBeNull();
    });
    expect(await bio.getAuthKeyId('https://native.example')).toBeNull();
    expect(await bio.getActiveAccountId('https://native.example')).toBeNull();
    expect(localStorage.getItem('rcc_auth')).toBeNull();
  });

  it('web profile fetchMe and visibility /me verify preserve login when transient 401 recovers via cookie refresh', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));

    let meCall = 0;
    let refreshCount = 0;
    let visibilityStage = false;
    let visibilityMeCalls = 0;

    fetchMock.mockImplementation(async (url: string, req: { method: string }) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/refresh' && req.method === 'POST') {
        refreshCount += 1;
        return makeJsonResponse({ ok: true }, 200);
      }
      if (path === '/api/auth/user/me') {
        meCall += 1;
        if (visibilityStage) {
          visibilityMeCalls += 1;
          if (visibilityMeCalls === 1) {
            return makeJsonResponse({ error: 'token_expired' }, 401);
          }
          return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
        }
        // Fail the second /me (profile fetchMe) with a recoverable 401 that succeeds after refresh
        if (meCall === 2) {
          return makeJsonResponse({ error: 'token_expired' }, 401);
        }
        return makeJsonResponse({ id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false, has_password: true });
      }
      if (path === '/api/auth/accounts') {
        return makeJsonResponse({
          accounts: [{ userId: 'user-a', username: 'alice', displayName: 'Alice', enterprise: null, isActive: true }],
        });
      }
      if (path === '/api/server') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return makeJsonResponse({
          sessions: [{
            name: 'deck_alpha_brain',
            project_name: 'Alpha',
            role: 'brain',
            agent_type: 'claude-code-sdk',
            state: 'idle',
            project_dir: '/work/alpha',
            runtime_type: 'transport',
          }],
        });
      }
      return makeJsonResponse({});
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Alice').length).toBeGreaterThan(0));
    expect(refreshCount).toBeGreaterThanOrEqual(1);
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();

    // Trigger visibility return: verifyAuthStillValid hits 401 -> refresh -> 200 and keeps session alive
    const refreshesBeforeVisibility = refreshCount;
    visibilityStage = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));

    await waitFor(() => expect(refreshCount).toBeGreaterThan(refreshesBeforeVisibility));
    await waitFor(() => expect(visibilityMeCalls).toBeGreaterThanOrEqual(2));
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toEqual({
      userId: 'user-a',
      baseUrl: 'http://localhost',
    });
  });
});
