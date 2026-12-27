/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { WORKSPACE_AGGREGATE_PREF_KEY } from '@shared/workspace-aggregate.js';

// These native routing fixtures represent a signed-in device with a saved key.
vi.mock('../src/biometric-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/biometric-auth.js')>(),
  getAuthKey: vi.fn(async () => 'native-routing-test-key'),
}));

const {
  nativeState,
  wsInstances,
  fetchMock,
  serverPrefs,
  sharedEntriesState,
  serversState,
  srv1SessionsState,
  srv2SessionsState,
  subSessionsByServerState,
  openedShareTargets,
  sharedOpenOverrides,
  proEventListeners,
  appUrlListeners,
  watchCommandHandlers,
  taskModeHandlers,
  collabJumpHandlers,
  deferredControllers,
} = vi.hoisted(() => ({
  nativeState: {
    isNative: false,
    platform: 'web' as 'web' | 'ios' | 'android',
    serverUrl: null as string | null,
  },
  wsInstances: [] as Array<{
    serverId: string | undefined;
    disconnected: boolean;
    connected: boolean;
    messageHandlers: Array<(msg: Record<string, unknown>) => void>;
    emitMessage: (msg: Record<string, unknown>) => void;
    disconnect: ReturnType<typeof vi.fn>;
  }>,
  fetchMock: vi.fn(),
  serverPrefs: new Map<string, unknown>(),
  sharedEntriesState: [] as Array<Record<string, unknown>>,
  serversState: [] as Array<Record<string, unknown>>,
  srv1SessionsState: [] as Array<Record<string, unknown>>,
  srv2SessionsState: [] as Array<Record<string, unknown>>,
  subSessionsByServerState: new Map<string, Array<Record<string, unknown>>>(),
  openedShareTargets: [] as Array<Record<string, unknown>>,
  sharedOpenOverrides: new Map<string, () => Promise<Response>>(),
  proEventListeners: new Map<string, (raw?: unknown) => void>(),
  appUrlListeners: new Set<(ev: { url: string }) => void>(),
  watchCommandHandlers: new Set<(cmd: { action: string; serverId?: string; sessionName?: string }) => void>(),
  taskModeHandlers: {
    onJumpToSession: null as null | ((serverId: string, sessionName: string, taskContext?: Record<string, unknown>) => void),
  },
  collabJumpHandlers: new Map<string, (target: Record<string, unknown>) => void>(),
  deferredControllers: {
    deferShares: false,
    resolveShares: null as null | ((res: Response) => void),
    deferAggPref: false,
    resolveAggPref: null as null | ((res: Response) => void),
    ownedSharedCalls: [] as string[],
  },
}));

vi.mock('react-i18next', () => {
  const dict: Record<string, string> = {
    'workspace.title': 'Workspace',
    'workspace.add_to': 'Add to Workspace',
    'workspace.remove_from': 'Remove from Workspace',
    'workspace.jump_to_server': 'Go to owning server',
    'workspace.add_sessions': 'Add sessions',
    'workspace.picker_title': 'Add Sessions to Workspace',
    'workspace.picker_search': 'Search servers or sessions...',
    'workspace.picker_empty': 'No matching main sessions',
    'workspace.empty_title': 'Workspace is empty',
    'workspace.empty_desc': 'Pin frequent main sessions across your servers here.',
    'workspace.empty_bar_hint': 'No sessions in Workspace',
    'workspace.done': 'Done',
    'workspace.session_missing': 'Session unavailable',
    'workspace.server_offline': 'Server offline',
    'workspace.server_missing': 'Server missing',
    'common.loading': 'Loading...',
    'common.close': 'Close',
    'sidebar.serverNav': 'Server navigation',
  };
  const t = (key: string, fallback?: unknown) => (key in dict ? dict[key]! : typeof fallback === 'string' ? fallback : key);
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t, i18n: { language: 'en', changeLanguage: vi.fn() } }),
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => nativeState.isNative,
    getPlatform: () => nativeState.platform,
  },
  registerPlugin: vi.fn(() => ({
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => ({ running: false })),
    addListener: vi.fn(async (eventName: string, fn: (raw?: unknown) => void) => {
      proEventListeners.set(eventName, fn);
      return { remove: vi.fn(async () => { proEventListeners.delete(eventName); }) };
    }),
  })),
}));
vi.mock('@capacitor/app', () => ({
  App: {
    getLaunchUrl: vi.fn(async () => null),
    addListener: vi.fn(async (eventName: string, fn: (ev: { url: string }) => void) => {
      if (eventName === 'appUrlOpen') appUrlListeners.add(fn);
      return { remove: vi.fn(async () => { appUrlListeners.delete(fn); }) };
    }),
  },
}));
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async () => ({ value: null })),
    set: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  },
}));
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
    checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
    register: vi.fn(async () => undefined),
    requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
  },
}));
vi.mock('@capacitor/status-bar', () => ({ StatusBar: { setStyle: vi.fn(), setBackgroundColor: vi.fn() }, Style: { Dark: 'DARK' } }));
vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn() } }));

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
    disconnected = false;
    connected = true;
    connectionAttemptInFlight = false;
    messageHandlers: Array<(msg: Record<string, unknown>) => void> = [];
    sessionHandlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
    connect = vi.fn(() => { this.disconnected = false; this.connected = true; });
    disconnect = vi.fn(() => { this.disconnected = true; this.connected = false; });
    resumeConnection = vi.fn();
    reconnectNow = vi.fn();
    closeMachineTerminal = vi.fn(() => true);
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
    getExplicitAccountUserId = () => null;
    onMessage = vi.fn((fn: (msg: Record<string, unknown>) => void) => {
      this.messageHandlers.push(fn);
      return () => {
        const idx = this.messageHandlers.indexOf(fn);
        if (idx >= 0) this.messageHandlers.splice(idx, 1);
      };
    });
    onSessionMessage = vi.fn(() => () => {});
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
    };
    constructor(_baseUrl?: string, serverId?: string) {
      this.serverId = serverId;
      wsInstances.push(this);
    }
  },
}));

vi.mock('../src/hooks/useProviderStatus.js', () => ({ useProviderStatus: () => ({ statuses: {}, refresh: vi.fn() }) }));
vi.mock('../src/hooks/useSwipeBack.js', () => ({ useSwipeBack: vi.fn() }));
vi.mock('../src/hooks/usePref.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/usePref.js')>();
  const { useState } = await import('preact/hooks');
  return { ...actual, usePref: (_key: string, defaultVal: unknown) => useState(defaultVal) };
});
vi.mock('../src/git-status-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git-status-store.js')>();
  return { ...actual, useGitStatus: () => ({}), useSharedGitChangesCount: () => 0, handleGitStatusMessage: vi.fn(), clearGitStatus: vi.fn() };
});
vi.mock('../src/watch-bridge.js', () => ({
  onWatchCommand: vi.fn(async (fn: (cmd: { action: string; serverId?: string; sessionName?: string }) => void) => {
    watchCommandHandlers.add(fn);
    return () => { watchCommandHandlers.delete(fn); };
  }),
  resolveWatchApiKey: vi.fn(async () => null),
  syncSnapshotToWatch: vi.fn(async () => undefined),
}));
vi.mock('../src/watch-projection.js', () => ({
  watchProjectionStore: {
    addSubSession: vi.fn(), beginServerSwitch: vi.fn(), getSnapshot: vi.fn(() => ({ sessions: [] })),
    handleTimelineEvent: vi.fn(), onSessionIdle: vi.fn(), pushDurableEvent: vi.fn(),
    removeSubSession: vi.fn(), setApiKey: vi.fn(), setCurrentServerId: vi.fn(),
    setServers: vi.fn(), setSnapshotStatus: vi.fn(), updateFromSessionListWithSubs: vi.fn(), updateSessionState: vi.fn(),
  },
}));
vi.mock('../src/components/ErrorBoundary.js', () => ({ ErrorBoundary: ({ children }: any) => children }));
vi.mock('../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../src/components/VoiceLanguageSwitcher.js', () => ({ VoiceLanguageSwitcher: () => null }));
vi.mock('../src/components/R2RelayToggle.js', () => ({ R2RelayToggle: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div data-testid="sidebar">{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => null }));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ isActive, session }: any) => (
    <div data-testid={`session-pane-${session.name}`} data-active={String(Boolean(isActive))} />
  ),
}));
vi.mock('../src/components/StableSessionPane.js', () => ({
  StableSessionPane: ({ isActive, session, pendingPrefillText, pendingTaskQuote, onCollabJump }: any) => {
    if (onCollabJump && session?.name) collabJumpHandlers.set(session.name, onCollabJump);
    return (
      <div
        data-testid={`session-pane-${session.name}`}
        data-active={String(Boolean(isActive))}
        data-pending-prefill={pendingPrefillText ?? ''}
        data-task-quote={pendingTaskQuote?.quote ?? ''}
      />
    );
  },
}));
vi.mock('../src/components/StableSubSessionWindow.js', () => ({
  StableSubSessionWindow: ({ sub, visible, pendingPrefillText, pendingTaskQuote, onCollabJump }: any) => {
    if (onCollabJump && sub?.sessionName) collabJumpHandlers.set(sub.sessionName, onCollabJump);
    return (
      <div
        data-testid={`subsession-window-${sub.id}`}
        data-visible={String(Boolean(visible))}
        data-pending-prefill={pendingPrefillText ?? ''}
        data-task-quote={pendingTaskQuote?.quote ?? ''}
      />
    );
  },
}));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: () => null,
}));
vi.mock('../src/pages/DashboardPage.js', () => ({ DashboardPage: () => <div data-testid="dashboard-page" /> }));
vi.mock('../src/components/GlobalTaskModeView.js', () => ({
  GlobalTaskModeView: ({ onJumpToSession }: any) => {
    taskModeHandlers.onJumpToSession = onJumpToSession;
    return <div data-testid="global-task-mode" />;
  },
  GlobalTaskModeEntryButton: ({ className, testId, active, title, ariaLabel, onClick }: any) => (
    <button
      type="button"
      class={className}
      data-testid={testId}
      title={title}
      aria-label={ariaLabel}
      aria-pressed={active}
      onClick={onClick}
    />
  ),
  TaskModeGlyphIcon: () => null,
}));
vi.mock('../src/components/SupervisionTaskConsole.js', () => ({
  SupervisionTaskConsole: () => null,
  SupervisionTaskPairSnapshotBridge: () => null,
  supervisionTaskConsolePreferenceBounds: () => ({}),
}));
vi.mock('xterm', () => ({ Terminal: class { loadAddon = vi.fn(); open = vi.fn(); dispose = vi.fn(); onData = vi.fn(() => ({ dispose: vi.fn() })); onScroll = vi.fn(() => ({ dispose: vi.fn() })); onResize = vi.fn(() => ({ dispose: vi.fn() })); attachCustomKeyEventHandler = vi.fn(); write = vi.fn(); scrollToBottom = vi.fn(); clear = vi.fn(); focus = vi.fn(); refresh = vi.fn(); } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit = vi.fn(); proposeDimensions = vi.fn(() => ({ cols: 80, rows: 24 })); dispose = vi.fn(); } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class { dispose = vi.fn(); } }));
vi.mock('../src/components/DaemonRemoteDesktopControl.js', () => ({
  DaemonRemoteDesktopControl: () => null,
  RemoteDesktopGlyphIcon: () => null,
}));
vi.mock('../src/components/ControlledNodeQuickMenu.js', () => ({ ControlledNodeQuickMenu: () => null }));
vi.mock('../src/components/AccountSwitcher.js', () => ({ AccountSwitcher: () => null }));
vi.mock('../src/components/CloudDocsPanel.js', () => ({ CloudDocsPanel: () => null, CloudDocsGlyphIcon: () => null }));
vi.mock('../src/components/AskQuestionDialog.js', () => ({ AskQuestionDialog: () => null }));
vi.mock('../src/components/ServerLatencyIndicator.js', () => ({ ServerLatencyIndicator: () => null }));
vi.mock('../src/components/ServerSwitchWatermark.js', () => ({ ServerSwitchWatermark: () => null }));

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installNativeIosBridge() {
  nativeState.isNative = true;
  nativeState.platform = 'ios';
  nativeState.serverUrl = window.location.origin;
  (globalThis as Record<string, unknown>).Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'ios',
    Plugins: {
      ImcodesPro: {
        addListener: vi.fn(async (eventName: string, fn: (raw?: unknown) => void) => {
          proEventListeners.set(eventName, fn);
          return { remove: vi.fn(async () => { proEventListeners.delete(eventName); }) };
        }),
      },
    },
  };
}

describe('Workspace Aggregate external routing P0 regressions', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    wsInstances.length = 0;
    serverPrefs.clear();
    sharedEntriesState.length = 0;
    openedShareTargets.length = 0;
    sharedOpenOverrides.clear();
    subSessionsByServerState.clear();
    proEventListeners.clear();
    appUrlListeners.clear();
    watchCommandHandlers.clear();
    taskModeHandlers.onJumpToSession = null;
    collabJumpHandlers.clear();
    nativeState.isNative = false;
    nativeState.platform = 'web';
    nativeState.serverUrl = null;
    deferredControllers.deferShares = false;
    deferredControllers.resolveShares = null;
    deferredControllers.deferAggPref = false;
    deferredControllers.resolveAggPref = null;
    deferredControllers.ownedSharedCalls.length = 0;

    const now = Date.now();
    serversState.length = 0;
    serversState.push(
      { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
      { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now },
    );
    srv1SessionsState.length = 0;
    srv1SessionsState.push(
      { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha' },
    );
    srv2SessionsState.length = 0;
    srv2SessionsState.push(
      { name: 'deck_decoy_brain', project_name: 'decoy', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Decoy' },
      { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', state: 'idle', label: 'Beta' },
    );
    window.history.replaceState(null, '', '/');

    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
        ],
      },
      t: now,
    }));

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/auth/user/me')) {
        return makeJsonResponse({ id: 'user-ws-1', username: 'k1' });
      }
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({ servers: serversState });
      }
      if (url.includes('/api/server/srv-shared/sessions') || url.includes('/api/server/srv-shared/sub-sessions')) {
        deferredControllers.ownedSharedCalls.push(url);
      }
      if (url.endsWith('/api/shares')) {
        if (deferredControllers.deferShares) {
          return await new Promise<Response>((resolve) => {
            deferredControllers.resolveShares = resolve;
          });
        }
        return makeJsonResponse({ entries: sharedEntriesState });
      }
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: Record<string, unknown> } : { target: {} };
        const target = body.target;
        openedShareTargets.push(target);
        const sessionName = typeof target.sessionName === 'string' ? target.sessionName : 'deck_shared_a';
        const overrideKey = target.kind === 'server'
          ? `server:${String(target.serverId ?? 'srv-shared')}`
          : target.kind === 'subsession'
            ? `subsession:${String(target.subSessionId ?? '')}`
            : sessionName;
        const override = sharedOpenOverrides.get(overrideKey) ?? sharedOpenOverrides.get(sessionName);
        if (override) {
          return override();
        }
        const matching = sharedEntriesState.find((entry) => {
          const entryTarget = entry.target as { kind?: string; sessionName?: string } | undefined;
          return entryTarget?.sessionName === sessionName;
        });
        return makeJsonResponse({
          server: {
            id: 'srv-shared',
            name: 'Partner Box',
            status: 'active',
            lastHeartbeatAt: now,
          },
          target: { serverId: 'srv-shared', ...target },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: matching?.id ? [String(matching.id)] : ['entry-a'],
            primaryShareId: matching?.id ? String(matching.id) : 'entry-a',
            authorizedAt: now,
          },
          sessions: [
            {
              sessionName,
              title: typeof matching?.targetLabel === 'string' ? matching.targetLabel : sessionName,
              state: 'idle',
              agentType: 'claude-code',
            },
          ],
          subSessions: [],
        });
      }
      if (url.includes('/api/server/srv-1/sessions')) {
        return makeJsonResponse({ sessions: srv1SessionsState });
      }
      if (url.includes('/api/server/srv-2/sessions')) {
        return makeJsonResponse({ sessions: srv2SessionsState });
      }
      const subMatch = url.match(/\/api\/server\/([^/]+)\/sub-sessions/);
      if (subMatch) {
        return makeJsonResponse({ subSessions: subSessionsByServerState.get(subMatch[1]!) ?? [] });
      }
      if (url.includes('/api/preferences/')) {
        const key = decodeURIComponent(url.split('/api/preferences/')[1]!.split('?')[0]!);
        if (method === 'PUT' && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { value: unknown };
          serverPrefs.set(key, parsed.value);
          return makeJsonResponse({ ok: true });
        }
        if (method === 'GET' && key === WORKSPACE_AGGREGATE_PREF_KEY && deferredControllers.deferAggPref) {
          return await new Promise<Response>((resolve) => {
            deferredControllers.resolveAggPref = resolve;
          });
        }
        return makeJsonResponse({ value: serverPrefs.get(key) ?? null });
      }
      if (url.includes('/api/watch/sessions')) {
        return makeJsonResponse({ sessions: [] });
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-ws-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).Capacitor;
    cleanup();
    vi.unstubAllGlobals();
  });

  it('P0 #1a: proOpenSession & proOpenVoice open unvisited shared server Workspace targets instead of dropping servers absent from serversRef', async () => {
    installNativeIosBridge();
    const now = Date.now();
    sharedEntriesState.push({
      id: 'share-pro-main',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      ownerUserId: 'owner-2',
      ownerUsername: 'alice',
      target: { kind: 'main', sessionName: 'deck_shared_main' },
      targetLabel: 'Shared Main',
      role: 'participant',
      status: 'active',
      createdAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared-main', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(proEventListeners.size).toBeGreaterThan(0);
    });

    // Hot proOpenSession to unvisited srv-shared pinned session -> enters Workspace + opens via /api/shares/open.
    act(() => {
      proEventListeners.get('proOpenSession')?.({ serverId: 'srv-shared', sessionName: 'deck_shared_main' });
    });
    await waitFor(() => {
      expect(screen.getAllByTestId('sidebar-workspace-entry').some((el) => el.className.includes('active'))).toBe(true);
      expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_main')).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
    });

    // 2. Exit back to srv-1 and test hot proOpenVoice to srv-shared.
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    });
    act(() => {
      proEventListeners.get('proOpenVoice')?.({ serverId: 'srv-shared', sessionName: 'deck_shared_main' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
    });
    expect(deferredControllers.ownedSharedCalls).toEqual([]);
  }, 30_000);

  it('P0 #1b: share-only account (servers: []) preserves pendingProRoute/proOpenSession until /api/shares finishes', async () => {
    installNativeIosBridge();
    const now = Date.now();
    serversState.length = 0;
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    deferredControllers.deferShares = true;
    const shareEntry = {
      id: 'share-only-main',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      ownerUserId: 'owner-2',
      ownerUsername: 'alice',
      target: { kind: 'main', sessionName: 'deck_shared_main' },
      targetLabel: 'Shared Main',
      role: 'participant',
      status: 'active',
      createdAt: now,
    };
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared-main', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(proEventListeners.has('proOpenSession')).toBe(true);
    });

    // Fire proOpenSession BEFORE /api/shares finishes on a share-only account (servers.length === 0)
    act(() => {
      proEventListeners.get('proOpenSession')?.({ serverId: 'srv-shared', sessionName: 'deck_shared_main' });
    });

    sharedEntriesState.push(shareEntry);
    await waitFor(() => expect(deferredControllers.resolveShares).toBeTypeOf('function'));
    await act(async () => {
      deferredControllers.resolveShares?.(makeJsonResponse({ entries: [shareEntry] }));
    });

    await waitFor(() => {
      expect(screen.getAllByTestId('sidebar-workspace-entry').some((el) => el.className.includes('active'))).toBe(true);
      expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_main')).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
    });
    expect(deferredControllers.ownedSharedCalls).toEqual([]);
  }, 15_000);

  it('P0 #2: queues external notification for pinned shared server when sharedEntriesLoaded is still false and resolves cleanly once /api/shares completes', async () => {
    const now = Date.now();
    deferredControllers.deferShares = true;
    const shareEntry = {
      id: 'share-delayed-main',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      ownerUserId: 'owner-2',
      ownerUsername: 'alice',
      target: { kind: 'main', sessionName: 'deck_shared_main' },
      targetLabel: 'Shared Main',
      role: 'participant',
      status: 'active',
      createdAt: now,
    };
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared-main', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(deferredControllers.resolveShares).toBeTypeOf('function');
    });

    // Fire notification BEFORE /api/shares resolves
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_main', quote: 'delayed share quote', preferWorkspaceAggregate: true },
      }));
    });

    sharedEntriesState.push(shareEntry);
    await act(async () => {
      deferredControllers.resolveShares?.(makeJsonResponse({ entries: [shareEntry] }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_main')).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-pending-prefill')).toContain('> delayed share quote');
    });
    expect(deferredControllers.ownedSharedCalls).toEqual([]);
  }, 15_000);

  it('P0 #2b: queues external notification for pinned shared server when sharedEntriesLoaded is false and fails closed if delayed /api/shares has no grant', async () => {
    const now = Date.now();
    deferredControllers.deferShares = true;
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared-main', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(deferredControllers.resolveShares).toBeTypeOf('function');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_main', preferWorkspaceAggregate: true },
      }));
    });

    await act(async () => {
      deferredControllers.resolveShares?.(makeJsonResponse({ entries: [] }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getAllByText('Session unavailable').length).toBeGreaterThan(0);
    });
    expect(openedShareTargets).toEqual([]);
    expect(deferredControllers.ownedSharedCalls).toEqual([]);
  }, 15_000);

  it('P0 #3: resolves unvisited shared server sub-session via main-only share grants without falling back to owned switch and fails closed when uncovered', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'share-main-other',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_other' },
        targetLabel: 'Shared Other',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-pinned',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_main' },
        targetLabel: 'Shared Main',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared-main', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    sharedOpenOverrides.set('deck_shared_other', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_other' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-other'], primaryShareId: 'share-main-other', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_other', title: 'Shared Other', state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    }));
    sharedOpenOverrides.set('deck_shared_main', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_main' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-pinned'], primaryShareId: 'share-main-pinned', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_main', title: 'Shared Main', state: 'idle', agentType: 'claude-code' }],
      subSessions: [
        { subSessionId: 'shared1', sessionName: 'deck_sub_shared1', parentSessionName: 'deck_shared_main', type: 'claude-code', state: 'idle', title: 'Sub Shared 1' },
      ],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Sub-session on unvisited srv-shared covered only by main grant -> probes pinned main grant first, enters Workspace, opens parent + sub-session window.
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
    });
    expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_other')).toBe(false);
    expect(deferredControllers.ownedSharedCalls).toEqual([]);

    // 2. Uncovered sub-session on unvisited srv-shared -> return to srv-1 first, then open uncovered sub-session; must fail closed without owned fallback.
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    });
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_uncovered', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getAllByText('Session unavailable').length).toBeGreaterThan(0);
    });
    expect(deferredControllers.ownedSharedCalls).toEqual([]);
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
  }, 15_000);

  it('P0 #4: uncached cold start waits for WORKSPACE_AGGREGATE_PREF_KEY hydration before routing external notification or Task Mode jump, applying prefill once', async () => {
    const now = Date.now();
    deferredControllers.deferAggPref = true;
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(deferredControllers.resolveAggPref).toBeTypeOf('function');
    });

    // Dispatch external notification BEFORE WORKSPACE_AGGREGATE_PREF_KEY resolves
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-2', session: 'deck_beta_brain', quote: 'sync wait check', preferWorkspaceAggregate: true },
      }));
    });
    expect(screen.queryByTestId('session-pane-deck_decoy_brain')).toBeNull();

    await act(async () => {
      deferredControllers.resolveAggPref?.(makeJsonResponse({ value: serverPrefs.get(WORKSPACE_AGGREGATE_PREF_KEY) }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-pending-prefill')).toContain('> sync wait check');
    });
  }, 15_000);

  it('P0 #4b: uncached cold start waits for WORKSPACE_AGGREGATE_PREF_KEY before routing Task Mode jump and falls back to single server if remote pref is empty', async () => {
    deferredControllers.deferAggPref = true;
    // Ensure serverPrefs has NO aggregate preference (empty remote pref)
    serverPrefs.delete(WORKSPACE_AGGREGATE_PREF_KEY);

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(deferredControllers.resolveAggPref).toBeTypeOf('function');
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Task Mode' })[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('global-task-mode')).toBeTruthy();
    });
    act(() => {
      taskModeHandlers.onJumpToSession?.('srv-2', 'deck_beta_brain', { title: 'Cold Task' });
    });

    // Should still wait cleanly before jumping to single-server until hydration resolves
    expect(screen.queryByTestId('session-pane-deck_decoy_brain')).toBeNull();

    await act(async () => {
      deferredControllers.resolveAggPref?.(makeJsonResponse({ value: null }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-task-quote')).toContain('Cold Task');
    });
  }, 15_000);

  it('P0 #5: exiting Workspace Aggregate cross-server to an unlisted session via notification or Task Mode preserves leaving server tab memory', async () => {
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    // Simulate prior single-server tab memory on srv-1 while entering Workspace Aggregate on deck_alpha_brain
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');

    // Enter Workspace Aggregate on k1-srv (deck_alpha_brain)
    fireEvent.click(screen.getByTestId('sidebar-workspace-entry'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Cross-server unlisted jump via external notification -> must NOT overwrite rcc_session_srv-1 with deck_alpha_brain
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-2', session: 'deck_decoy_brain', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // Return to Workspace (k1-srv deck_alpha_brain), then test cross-server unlisted jump via Global Task Mode
    fireEvent.click(screen.getByTestId('sidebar-workspace-entry'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Task Mode' })[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('global-task-mode')).toBeTruthy();
    });
    act(() => {
      taskModeHandlers.onJumpToSession?.('srv-2', 'deck_decoy_brain', { title: 'Unlisted Cross Server' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // Clicking k1-srv in sidebar must restore deck_alpha_other (single-server tab memory intact)
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('Round 3 P0 #1: same-server shared switch A -> delayed B preserves quote, Task Mode taskQuote, and native proOpenVoice across pinned and unlisted grants', async () => {
    installNativeIosBridge();
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'share-grant-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-grant-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-grant-c-unlisted',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_c' },
        targetLabel: 'Shared C Unlisted',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const buildGrantResponse = (id: string, sessionName: string, label: string) => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: [id], primaryShareId: id, authorizedAt: now },
      sessions: [{ sessionName, title: label, state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    });

    sharedOpenOverrides.set('deck_shared_a', async () => buildGrantResponse('share-grant-a', 'deck_shared_a', 'Shared A'));
    sharedOpenOverrides.set('deck_shared_b', async () => {
      await new Promise((r) => setTimeout(r, 180));
      return buildGrantResponse('share-grant-b', 'deck_shared_b', 'Shared B');
    });
    sharedOpenOverrides.set('deck_shared_c', async () => {
      await new Promise((r) => setTimeout(r, 180));
      return buildGrantResponse('share-grant-c-unlisted', 'deck_shared_c', 'Shared C Unlisted');
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Open pinned Grant A on srv-shared
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_a', quote: 'quote-a', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getAllByTestId('sidebar-workspace-entry').some((el) => el.className.includes('active'))).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-pending-prefill')).toContain('> quote-a');
    });

    // 2. Switch on SAME srv-shared to pinned Grant B (180ms delayed /api/shares/open) -> must wait for Grant B and preserve quote-b!
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_b', quote: 'audit-deck_shared_b', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getAllByTestId('sidebar-workspace-entry').some((el) => el.className.includes('active'))).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-pending-prefill')).toContain('> audit-deck_shared_b');
    });

    // 3. Switch via native proOpenVoice (origin branch) back to delayed Grant A (make A delayed too)
    sharedOpenOverrides.set('deck_shared_a', async () => {
      await new Promise((r) => setTimeout(r, 180));
      return buildGrantResponse('share-grant-a', 'deck_shared_a', 'Shared A');
    });
    act(() => {
      proEventListeners.get('proOpenVoice')?.({ serverId: 'srv-shared', sessionName: 'deck_shared_a' });
    });
    await waitFor(() => {
      expect(screen.getAllByTestId('sidebar-workspace-entry').some((el) => el.className.includes('active'))).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('Round 3 P0 #1b: same-server shared switch from pinned Grant A to delayed unlisted Grant C via Task Mode preserves taskQuote', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'share-grant-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-grant-c-unlisted',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_c' },
        targetLabel: 'Shared C Unlisted',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const buildGrantResponse = (id: string, sessionName: string, label: string) => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: [id], primaryShareId: id, authorizedAt: now },
      sessions: [{ sessionName, title: label, state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    });

    sharedOpenOverrides.set('deck_shared_a', async () => buildGrantResponse('share-grant-a', 'deck_shared_a', 'Shared A'));
    sharedOpenOverrides.set('deck_shared_c', async () => {
      await new Promise((r) => setTimeout(r, 180));
      return buildGrantResponse('share-grant-c-unlisted', 'deck_shared_c', 'Shared C Unlisted');
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_a', quote: 'quote-a', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-pending-prefill')).toContain('> quote-a');
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Task Mode' })[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('global-task-mode')).toBeTruthy();
    });
    act(() => {
      taskModeHandlers.onJumpToSession?.('srv-shared', 'deck_shared_c', { title: 'Task On Grant C' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_c').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_c').getAttribute('data-task-quote')).toContain('Task On Grant C');
    });
  }, 15_000);

  it('Round 3 P0 #2: fast return to already-open shared Grant A aborts/supersedes slow in-flight Grant B so late B cannot steal focus', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'share-race-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-race-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const buildGrantResponse = (id: string, sessionName: string, label: string) => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: [id], primaryShareId: id, authorizedAt: now },
      sessions: [{ sessionName, title: label, state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    });

    sharedOpenOverrides.set('deck_shared_a', async () => buildGrantResponse('share-race-a', 'deck_shared_a', 'Shared A'));
    let resolveSlowB!: (res: Response) => void;
    sharedOpenOverrides.set('deck_shared_b', async () => await new Promise<Response>((resolve) => {
      resolveSlowB = resolve;
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Open pinned Grant A on srv-shared
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_a', quote: 'quote-a', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-pending-prefill')).toContain('> quote-a');
    });

    // 2. Navigate to slow Grant B (request starts and hangs on resolveSlowB)
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_b', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => expect(resolveSlowB).toBeTypeOf('function'));

    // 3. Before Grant B returns, user navigates back to Grant A (fast path on alreadyOpenSameSharedEntry)
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_a', quote: 'returned-to-a', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-pending-prefill')).toContain('> returned-to-a');
    });

    // 4. Slow Grant B finally resolves -> MUST be superseded and NEVER steal focus from Grant A!
    await act(async () => {
      resolveSlowB(buildGrantResponse('share-race-b', 'deck_shared_b', 'Shared B'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      expect(screen.queryByTestId('session-pane-deck_shared_b')?.getAttribute('data-active')).not.toBe('true');
    });

    // 5. Repeat via Workspace tab-bar click (selectAggregateTab fast path): slow Grant B -> tab click back to Grant A -> late B still cannot steal focus!
    let resolveSlowB2!: (res: Response) => void;
    sharedOpenOverrides.set('deck_shared_b', async () => await new Promise<Response>((resolve) => {
      resolveSlowB2 = resolve;
    }));
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_b').closest('button')!);
    await waitFor(() => expect(resolveSlowB2).toBeTypeOf('function'));
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a').closest('button')!);
    await act(async () => {
      resolveSlowB2(buildGrantResponse('share-race-b', 'deck_shared_b', 'Shared B'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      expect(screen.queryByTestId('session-pane-deck_shared_b')?.getAttribute('data-active')).not.toBe('true');
    });
  }, 15_000);

  it('Round 4 P0 #2 (CE1): whole-server viewer -> main participant upgrade preserves sub-window visibility and delivers quote once', async () => {
    const now = Date.now();
    const subRow = {
      subSessionId: 'shared1',
      sessionName: 'deck_sub_shared1',
      parentSessionName: 'deck_shared_b',
      title: 'Shared Sub 1',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    const buildResp = (id: string, target: Record<string, unknown>, role: 'viewer' | 'participant') => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', ...target },
      coverage: { effectiveRole: role, historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: [id], primaryShareId: id, authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRow],
    });
    sharedEntriesState.push(
      {
        id: 'share-whole',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'viewer',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));
    sharedOpenOverrides.set('server:srv-shared', async () => buildResp('share-whole', { kind: 'server' }, 'viewer'));
    sharedOpenOverrides.set('deck_shared_b', async () => {
      await new Promise((r) => setTimeout(r, 40));
      return buildResp('share-main-b', { kind: 'main', sessionName: 'deck_shared_b' }, 'participant');
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'ce1-whole-to-main', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
      const prefill = screen.getByTestId('subsession-window-shared1').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> ce1-whole-to-main');
      expect(prefill.split('> ce1-whole-to-main').length - 1).toBe(1);
    });
    expect(openedShareTargets.some((t) => t.kind === 'server')).toBe(true);
    expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_b')).toBe(true);
  }, 15_000);

  it('Round 4 P0 #2 (CE2): direct subsession grant -> main grant upgrade preserves sub-window visibility and delivers quote once', async () => {
    const now = Date.now();
    const subRow = {
      subSessionId: 'shared1',
      sessionName: 'deck_sub_shared1',
      parentSessionName: 'deck_shared_b',
      title: 'Shared Sub 1',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    sharedEntriesState.push(
      {
        id: 'share-sub-1',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'subsession', subSessionId: 'shared1', subSessionDisplayName: 'deck_sub_shared1' },
        targetLabel: 'Shared Sub 1',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));
    sharedOpenOverrides.set('subsession:shared1', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'subsession', subSessionId: 'shared1' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-sub-1'], primaryShareId: 'share-sub-1', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRow],
    }));
    sharedOpenOverrides.set('deck_shared_b', async () => {
      await new Promise((r) => setTimeout(r, 40));
      return makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-b'], primaryShareId: 'share-main-b', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
        subSessions: [subRow],
      });
    });

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'ce2-sub-to-main', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
      const prefill = screen.getByTestId('subsession-window-shared1').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> ce2-sub-to-main');
      expect(prefill.split('> ce2-sub-to-main').length - 1).toBe(1);
    });
    expect(openedShareTargets.some((t) => t.kind === 'subsession' && t.subSessionId === 'shared1')).toBe(true);
    expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_b')).toBe(true);
  }, 15_000);

  it('Round 4 P0 #2 (control): whole-server viewer only opens once and preserves sub-window visibility and quote', async () => {
    const now = Date.now();
    const subRow = {
      subSessionId: 'shared1',
      sessionName: 'deck_sub_shared1',
      parentSessionName: 'deck_shared_b',
      title: 'Shared Sub 1',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    sharedEntriesState.push({
      id: 'share-whole-only',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      ownerUserId: 'owner-2',
      ownerUsername: 'alice',
      target: { kind: 'server', serverId: 'srv-shared' },
      targetLabel: 'Partner Box',
      role: 'viewer',
      status: 'active',
      createdAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));
    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'server' },
      coverage: { effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-whole-only'], primaryShareId: 'share-whole-only', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRow],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'ctrl-whole-only', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
      const prefill = screen.getByTestId('subsession-window-shared1').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> ctrl-whole-only');
      expect(prefill.split('> ctrl-whole-only').length - 1).toBe(1);
    });
    expect(openedShareTargets).toHaveLength(1);
    expect(openedShareTargets[0]?.kind).toBe('server');
  }, 15_000);

  it('Round 4 P0 #2 (CE3 + stale response guard): 403 whole-server fallback to valid main delivers sub-window & quote once, while superseded late response cannot steal focus', async () => {
    const now = Date.now();
    const subRow = {
      subSessionId: 'shared1',
      sessionName: 'deck_sub_shared1',
      parentSessionName: 'deck_shared_b',
      title: 'Shared Sub 1',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    sharedEntriesState.push(
      {
        id: 'share-whole-403',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({ error: 'forbidden' }, 403));
    sharedOpenOverrides.set('deck_shared_b', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_b' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-b'], primaryShareId: 'share-main-b', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRow],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. 403 whole-server recursively falls back to share-main-b and delivers sub-window + quote once
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'ce3-403-fallback', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
      const prefill = screen.getByTestId('subsession-window-shared1').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> ce3-403-fallback');
      expect(prefill.split('> ce3-403-fallback').length - 1).toBe(1);
    });
    expect(openedShareTargets.some((t) => t.kind === 'server')).toBe(true);
    expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_b')).toBe(true);

    // 2. Stale response during superseded grant switch: start switching to slow deck_shared_a, then jump back to deck_shared_b; late deck_shared_a resolution must NOT steal focus
    let resolveSlowA!: (res: Response) => void;
    sharedOpenOverrides.set('deck_shared_a', async () => await new Promise<Response>((resolve) => {
      resolveSlowA = resolve;
    }));
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_a', quote: 'stale-a-quote', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => expect(resolveSlowA).toBeTypeOf('function'));
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_b', quote: 'keep-b-quote', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-pending-prefill')).toContain('> keep-b-quote');
    });
    await act(async () => {
      resolveSlowA(makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_a' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-a'], primaryShareId: 'share-main-a', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.queryByTestId('session-pane-deck_shared_a')?.getAttribute('data-active')).not.toBe('true');
    });
  }, 15_000);

  it('Round 4 P0 #2 (unrelated fallback isolation): 403 fallback to an unrelated session grant drops pending quote without leaking it', async () => {
    const now = Date.now();
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: { version: 1, items: [] },
      t: now,
    }));
    sharedEntriesState.push(
      {
        id: 'share-whole-403',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({ error: 'forbidden' }, 403));
    sharedOpenOverrides.set('deck_shared_a', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_a' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-a'], primaryShareId: 'share-main-a', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_b', quote: 'never-leak-to-a', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
    expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-pending-prefill')).toBe('');
  }, 15_000);

  it('Round 5 P0 #2 (CE3 pinned A-before-B): 403 whole-server probes A (no sub) then opens actual parent B, shows sub-window, and delivers quote once', async () => {
    const now = Date.now();
    const subRow = {
      subSessionId: 'shared1',
      sessionName: 'deck_sub_shared1',
      parentSessionName: 'deck_shared_b',
      title: 'Shared Sub 1',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    sharedEntriesState.push(
      {
        id: 'share-whole-403',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({ error: 'forbidden' }, 403));
    sharedOpenOverrides.set('deck_shared_a', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_a' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-a'], primaryShareId: 'share-main-a', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    }));
    sharedOpenOverrides.set('deck_shared_b', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_b' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-b'], primaryShareId: 'share-main-b', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRow],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'ce3-a-before-b', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.queryByTestId('session-pane-deck_shared_a')?.getAttribute('data-active')).not.toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
      const prefill = screen.getByTestId('subsession-window-shared1').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> ce3-a-before-b');
      expect(prefill.split('> ce3-a-before-b').length - 1).toBe(1);
    });
    expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_a')).toBe(true);
    expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_b')).toBe(true);
  }, 15_000);

  it('Round 5 P0 #2 (CE3 miss): when A grant excludes target sub-session and B is unshared after 403 whole-server, fails closed without opening A or leaking quote', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'share-whole-403',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({ error: 'forbidden' }, 403));
    sharedOpenOverrides.set('deck_shared_a', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_a' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-a'], primaryShareId: 'share-main-a', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' }],
      subSessions: [],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'ce3-miss-no-leak', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getAllByText('Session unavailable').length).toBeGreaterThan(0);
    });
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    expect(screen.queryByTestId('session-pane-deck_shared_a')).toBeNull();
    expect(screen.queryByTestId('subsession-window-shared1')).toBeNull();
  }, 15_000);

  it('Round 6 P0 #2 (CE4 shared request sub A -> sub B under delayed 403): opens latest sub-window, delivers latest quote once, never activates old sub/main', async () => {
    const now = Date.now();
    const subRowA = {
      subSessionId: 'shared2',
      sessionName: 'deck_sub_shared2',
      parentSessionName: 'deck_shared_a',
      title: 'Shared Sub 2',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    const subRowB = {
      subSessionId: 'shared1',
      sessionName: 'deck_sub_shared1',
      parentSessionName: 'deck_shared_b',
      title: 'Shared Sub 1',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    sharedEntriesState.push(
      {
        id: 'share-whole-403',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-b',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    let resolveWhole403!: (res: Response) => void;
    sharedOpenOverrides.set('server:srv-shared', async () => await new Promise<Response>((resolve) => {
      resolveWhole403 = resolve;
    }));
    sharedOpenOverrides.set('deck_shared_a', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_a' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-a'], primaryShareId: 'share-main-a', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRowA],
    }));
    sharedOpenOverrides.set('deck_shared_b', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_b' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-b'], primaryShareId: 'share-main-b', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRowB],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. First click starts delayed whole-server open for deck_sub_shared2
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared2', quote: 'old-shared2-quote', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => expect(resolveWhole403).toBeTypeOf('function'));

    // 2. While whole-server request is in flight, second click targets deck_sub_shared1 (reusing the in-flight server open)
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared1', quote: 'new-shared1-quote', preferWorkspaceAggregate: true },
      }));
    });
    expect(openedShareTargets.filter((t) => t.kind === 'server')).toHaveLength(1);

    // 3. Delayed whole-server returns 403 -> must probe using latest deck_sub_shared1 (NOT stale deck_sub_shared2)
    await act(async () => {
      resolveWhole403(makeJsonResponse({ error: 'forbidden' }, 403));
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(screen.queryByTestId('session-pane-deck_shared_a')?.getAttribute('data-active')).not.toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
      const prefill = screen.getByTestId('subsession-window-shared1').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> new-shared1-quote');
      expect(prefill.split('> new-shared1-quote').length - 1).toBe(1);
    });
    expect(openedShareTargets.filter((t) => t.kind === 'server')).toHaveLength(1);
    expect(screen.queryByTestId('subsession-window-shared2')?.getAttribute('data-visible')).not.toBe('true');
    expect(screen.queryByTestId('subsession-window-shared2')?.getAttribute('data-pending-prefill') ?? '').toBe('');
  }, 15_000);

  it('Round 6 P0 #2 (CE5 shared request sub -> main under delayed 403): opens latest main session, delivers latest quote once, never opens old sub-window', async () => {
    const now = Date.now();
    const subRowA = {
      subSessionId: 'shared2',
      sessionName: 'deck_sub_shared2',
      parentSessionName: 'deck_shared_a',
      title: 'Shared Sub 2',
      agentType: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    };
    sharedEntriesState.push(
      {
        id: 'share-whole-403',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'share-main-a',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        ownerUserId: 'owner-2',
        ownerUsername: 'alice',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        role: 'participant',
        status: 'active',
        createdAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    let resolveWhole403!: (res: Response) => void;
    sharedOpenOverrides.set('server:srv-shared', async () => await new Promise<Response>((resolve) => {
      resolveWhole403 = resolve;
    }));
    sharedOpenOverrides.set('deck_shared_a', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_a' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-a'], primaryShareId: 'share-main-a', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' }],
      subSessions: [subRowA],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. First click starts delayed whole-server open for sub-session deck_sub_shared2
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared2', quote: 'stale-sub2-quote', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => expect(resolveWhole403).toBeTypeOf('function'));

    // 2. While whole-server open is in flight, second click targets main deck_shared_a (reusing the same server open)
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_a', quote: 'latest-main-a-quote', preferWorkspaceAggregate: true },
      }));
    });
    expect(openedShareTargets.filter((t) => t.kind === 'server')).toHaveLength(1);

    // 3. Delayed whole-server returns 403 -> clears old sub hint and opens deck_shared_a with latest quote once
    await act(async () => {
      resolveWhole403(makeJsonResponse({ error: 'forbidden' }, 403));
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
      const prefill = screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-pending-prefill') ?? '';
      expect(prefill).toContain('> latest-main-a-quote');
      expect(prefill.split('> latest-main-a-quote').length - 1).toBe(1);
    });
    expect(openedShareTargets.filter((t) => t.kind === 'server')).toHaveLength(1);
    expect(screen.queryByTestId('subsession-window-shared2')?.getAttribute('data-visible')).not.toBe('true');
    expect(screen.queryByTestId('subsession-window-shared2')?.getAttribute('data-pending-prefill') ?? '').toBe('');
  }, 15_000);

  it('Collab jump in Aggregate Workspace switches directly to pinned cross-server tab (and stays on active tab) without exiting', async () => {
    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-2',
        serverName: 'mini',
        sessionName: 'deck_beta_brain',
        project: 'beta',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });

    // Jumping to the already-active aggregate tab stays safely in Aggregate Workspace
    act(() => {
      collabJumpHandlers.get('deck_beta_brain')!({
        serverId: 'srv-2',
        serverName: 'mini',
        sessionName: 'deck_beta_brain',
        project: 'beta',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('Collab jump in Aggregate Workspace falls back to single-server view for an unpinned main session', async () => {
    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-2',
        serverName: 'mini',
        sessionName: 'deck_decoy_brain',
        project: 'decoy',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('Collab jump in Aggregate Workspace keeps aggregate mode for a sub-session under a pinned parent and exits for an unpinned parent', async () => {
    subSessionsByServerState.set('srv-2', [
      {
        id: 'pinnedsub',
        server_id: 'srv-2',
        session_name: 'deck_sub_pinnedsub',
        parent_session: 'deck_beta_brain',
        label: 'Pinned Sub',
        type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'idle',
        closed_at: null,
      },
      {
        id: 'unpinnedsub',
        server_id: 'srv-2',
        session_name: 'deck_sub_unpinnedsub',
        parent_session: 'deck_decoy_brain',
        label: 'Unpinned Sub',
        type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'idle',
        closed_at: null,
      },
    ]);

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    // Sub-session whose parent (deck_beta_brain) IS pinned -> stays in Aggregate Workspace
    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-2',
        serverName: 'mini',
        sessionName: 'deck_sub_pinnedsub',
        project: 'beta',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-pinnedsub').getAttribute('data-visible')).toBe('true');
    });

    // Sub-session whose parent (deck_decoy_brain) is NOT pinned -> exits Aggregate Workspace
    act(() => {
      collabJumpHandlers.get('deck_sub_pinnedsub')!({
        serverId: 'srv-2',
        serverName: 'mini',
        sessionName: 'deck_sub_unpinnedsub',
        project: 'decoy',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-unpinnedsub').getAttribute('data-visible')).toBe('true');
    });
  }, 15_000);

  it('Collab jump outside Aggregate Workspace stays in single-server view even when target is pinned in Aggregate Workspace', async () => {
    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-2',
        serverName: 'mini',
        sessionName: 'deck_beta_brain',
        project: 'beta',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('Collab jump in Aggregate Workspace resolves an unvisited shared-server sub-session under a pinned shared parent and rejects unshared server', async () => {
    const now = Date.now();
    sharedEntriesState.push({
      id: 'share-main-pinned',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      ownerUserId: 'owner-2',
      ownerUsername: 'alice',
      target: { kind: 'main', sessionName: 'deck_shared_main' },
      targetLabel: 'Shared Main',
      role: 'participant',
      status: 'active',
      createdAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));
    sharedOpenOverrides.set('deck_shared_main', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_main' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-pinned'], primaryShareId: 'share-main-pinned', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_main', title: 'Shared Main', state: 'idle', agentType: 'claude-code' }],
      subSessions: [{ subSessionId: 'shared1', sessionName: 'deck_sub_shared1', parentSessionName: 'deck_shared_main', type: 'claude-code', state: 'idle', title: 'Shared Sub 1' }],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    // Control: unauthorized/unshared server sub-session must NOT call /api/shares/open and must keep current tab
    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-unshared',
        serverName: 'No Access',
        sessionName: 'deck_sub_secret',
        project: 'secret',
      });
    });
    expect(openedShareTargets).toHaveLength(0);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');

    // Authorized unvisited shared server with pinned parent tab -> stays in Aggregate Workspace and opens sub-window
    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        sessionName: 'deck_sub_shared1',
        project: 'shared',
      });
    });

    await waitFor(() => {
      expect(openedShareTargets.length).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
    });
  }, 15_000);

  it('Collab jump in Aggregate Workspace falls back to single-server view for an unpinned authorized shared-server sub-session', async () => {
    const now = Date.now();
    sharedEntriesState.push({
      id: 'share-main-unpinned',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      ownerUserId: 'owner-2',
      ownerUsername: 'alice',
      target: { kind: 'main', sessionName: 'deck_shared_main' },
      targetLabel: 'Shared Main',
      role: 'participant',
      status: 'active',
      createdAt: now,
    });
    // srv-shared is NOT pinned in Aggregate Workspace
    sharedOpenOverrides.set('deck_shared_main', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-shared', kind: 'main', sessionName: 'deck_shared_main' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-unpinned'], primaryShareId: 'share-main-unpinned', authorizedAt: now },
      sessions: [{ sessionName: 'deck_shared_main', title: 'Shared Main', state: 'idle', agentType: 'claude-code' }],
      subSessions: [{ subSessionId: 'shared1', sessionName: 'deck_sub_shared1', parentSessionName: 'deck_shared_main', type: 'claude-code', state: 'idle', title: 'Shared Sub 1' }],
    }));

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    // Control: unknown/unauthorized server still reports unavailable with zero share opens
    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-unshared',
        serverName: 'No Access',
        sessionName: 'deck_sub_secret',
        project: 'secret',
      });
    });
    expect(openedShareTargets).toHaveLength(0);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Authorized unpinned shared server -> exits Aggregate Workspace to single-server view and opens sub-window
    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        sessionName: 'deck_sub_shared1',
        project: 'shared',
      });
    });

    await waitFor(() => {
      expect(openedShareTargets.length).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-shared1').getAttribute('data-visible')).toBe('true');
    });
  }, 15_000);

  it('Collab jump in Aggregate Workspace exits to single-server view for a same-server parentless legacy sub-session', async () => {
    subSessionsByServerState.set('srv-1', [
      {
        id: 'orphan1',
        server_id: 'srv-1',
        session_name: 'deck_sub_orphan1',
        parent_session: null,
        label: 'Orphan Sub',
        type: 'claude-code',
        runtime_type: 'process',
        state: 'idle',
        closed_at: null,
      },
    ]);

    const { App } = await import('../src/app.js');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(collabJumpHandlers.has('deck_alpha_brain')).toBe(true);
    });

    act(() => {
      collabJumpHandlers.get('deck_alpha_brain')!({
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_sub_orphan1',
        project: 'alpha',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('subsession-window-orphan1').getAttribute('data-visible')).toBe('true');
    });
  }, 15_000);
});
