/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { WORKSPACE_AGGREGATE_PREF_KEY } from '@shared/workspace-aggregate.js';

const {
  nativeState,
  wsInstances,
  fetchMock,
  serverPrefs,
  sharedEntriesState,
  srv2SessionsState,
  openedShareTargets,
  sharedOpenOverrides,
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
  srv2SessionsState: [] as Array<Record<string, unknown>>,
  openedShareTargets: [] as Array<Record<string, unknown>>,
  sharedOpenOverrides: new Map<string, () => Promise<Response>>(),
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
    'workspace.waiting_for_daemon': '等待守护进程响应...',
    'workspace.connecting': '正在连接...',
    'workspace.open_failed': '加载会话失败',
    'workspace.retry': '重试',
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
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  })),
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
vi.mock('../src/watch-bridge.js', () => ({ onWatchCommand: vi.fn(async () => vi.fn()), resolveWatchApiKey: vi.fn(async () => null), syncSnapshotToWatch: vi.fn(async () => undefined) }));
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
  StableSessionPane: ({ isActive, session }: any) => (
    <div data-testid={`session-pane-${session.name}`} data-active={String(Boolean(isActive))} />
  ),
}));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: () => null,
}));
vi.mock('../src/components/DashboardPage.js', () => ({ DashboardPage: () => <div data-testid="dashboard-page" /> }));
vi.mock('../src/components/GlobalTaskModeView.js', () => ({ GlobalTaskModeView: () => null, TaskModeGlyphIcon: () => null }));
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

describe('App Workspace Aggregate integration', () => {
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
    srv2SessionsState.length = 0;
    srv2SessionsState.push(
      { name: 'deck_decoy_brain', project_name: 'decoy', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Decoy' },
      { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', state: 'idle', label: 'Beta' },
    );
    window.history.replaceState(null, '', '/');

    const now = Date.now();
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
        return makeJsonResponse({
          servers: [
            { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
            { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now },
          ],
        });
      }
      if (url.endsWith('/api/shares')) {
        return makeJsonResponse({ entries: sharedEntriesState });
      }
      if (url.endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: Record<string, unknown> } : { target: {} };
        const target = body.target;
        openedShareTargets.push(target);
        const sessionName = typeof target.sessionName === 'string' ? target.sessionName : 'deck_shared_a';
        const overrideKey = target.kind === 'server'
          ? `server:${String(target.serverId ?? 'srv-shared')}`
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
      if (url.includes('/api/global-task-mode/snapshot')) {
        return makeJsonResponse({ servers: [], tasks: [], brains: [], latestBrainTexts: {}, stats: null });
      }
      if (url.includes('/api/global-task-mode/ticket')) {
        return makeJsonResponse({ ticket: 'test-ticket' });
      }
      if (url.includes('/api/server/srv-1/sessions')) {
        return makeJsonResponse({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha' },
          ],
        });
      }
      if (url.includes('/api/server/srv-2/sessions')) {
        // Put a decoy session first to verify pendingAggregateTarget prevents restoreLastTab/fallback from stealing focus!
        return makeJsonResponse({
          sessions: srv2SessionsState,
        });
      }
      if (url.includes('/api/preferences/')) {
        const key = decodeURIComponent(url.split('/api/preferences/')[1]!.split('?')[0]!);
        if (method === 'PUT' && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { value: unknown };
          serverPrefs.set(key, parsed.value);
          return makeJsonResponse({ ok: true });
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
    cleanup();
    vi.unstubAllGlobals();
  });

  it('pins Workspace entry across desktop/mobile switchers, stays in Workspace on cross-server tab click, and avoids focus stealing', async () => {
    const { App } = await import('../src/app.js');
    const { container } = render(<App />);

    // Initial load lands on srv-1 deck_alpha_brain
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Desktop ServerIconBar has pinned Workspace icon above real servers with synced count = 2
    const wsIcon = await screen.findByTestId('server-icon-workspace');
    expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('2');

    // Mobile dropdown also pins Workspace above all real server items
    const mobileBtn = container.querySelector<HTMLButtonElement>('.mobile-server-btn')!;
    fireEvent.click(mobileBtn);
    const mobileWsItem = await screen.findByTestId('mobile-server-menu-workspace');
    const mobileMenuChildren = Array.from(container.querySelectorAll('.mobile-server-menu-body > button'));
    expect(mobileMenuChildren[0]).toBe(mobileWsItem);
    expect(screen.getByTestId('mobile-menu-workspace-count').textContent).toBe('2');

    // Sidebar server list also pins Workspace above real servers
    const sidebarWsItem = screen.getByTestId('sidebar-workspace-entry');
    const sidebarItems = Array.from(container.querySelectorAll('.server-list > button'));
    expect(sidebarItems[0]).toBe(sidebarWsItem);

    // Click Workspace entry from mobile dropdown -> enters Workspace mode & closes dropdown
    fireEvent.click(mobileWsItem);
    await waitFor(() => {
      expect(wsIcon.getAttribute('aria-pressed')).toBe('true');
    });

    // Aggregate tab bar shows both srv-1 and srv-2 tabs with server badges
    const betaTabBadge = await screen.findByTestId('workspace-tab-server-srv-2::deck_beta_brain');
    expect(betaTabBadge.textContent).toBe('mini');

    // Click srv-2's Beta tab -> switches underlying server to srv-2 and targets deck_beta_brain (NOT deck_decoy_brain!)
    const betaTab = betaTabBadge.closest('[role="tab"]')!;
    fireEvent.click(betaTab);

    await waitFor(() => {
      const betaPane = screen.getByTestId('session-pane-deck_beta_brain');
      expect(betaPane.getAttribute('data-active')).toBe('true');
    });

    // UI remains in Workspace perspective after cross-server switch!
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    // Unlisted sessions on srv-2 are not rendered or activated inside Workspace
    expect(screen.queryByTestId('session-pane-deck_decoy_brain')).toBeNull();

    // Verify synced preference is written on remove (re-query live tab after layout key={selectedServerId} remount)
    const liveBetaTab = screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain').closest('[role="tab"]')!;
    fireEvent.contextMenu(liveBetaTab, { clientX: 40, clientY: 20 });
    const removeMenuBtn = await screen.findByTestId('tab-ctx-workspace-remove-srv-2::deck_beta_brain');
    fireEvent.click(removeMenuBtn);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('1');
    });
    expect(serverPrefs.has(WORKSPACE_AGGREGATE_PREF_KEY)).toBe(true);
    expect(String(serverPrefs.get(WORKSPACE_AGGREGATE_PREF_KEY))).not.toContain('deck_beta_brain');

    // Open + cross-server picker modal from Workspace bar and switch to srv-2 tab
    fireEvent.click(screen.getByTestId('workspace-add-session-btn'));
    expect(await screen.findByTestId('workspace-picker-overlay')).toBeTruthy();
    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-2'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-item-srv-2-deck_beta_brain')).toBeTruthy();
    });
  }, 15_000);

  it('reorders via touch handle in App, immediately switches off current session when unchecked in Picker, and empties cleanly', async () => {
    const { App } = await import('../src/app.js');
    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain')).toBeTruthy();
    });

    // Touch drag via handle reorders srv-1::deck_alpha_brain after srv-2::deck_beta_brain
    const wraps = Array.from(container.querySelectorAll<HTMLElement>('.tab-wrap'));
    vi.spyOn(wraps[0]!, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, width: 100, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => {} });
    vi.spyOn(wraps[1]!, 'getBoundingClientRect').mockReturnValue({ left: 104, right: 204, width: 100, top: 0, bottom: 34, height: 34, x: 104, y: 0, toJSON: () => {} });
    const handleAlpha = screen.getByTestId('workspace-tab-drag-handle-srv-1::deck_alpha_brain');
    // Use pointer event fields when dispatching in jsdom (Preact registers PointerDown when onpointerdown is absent)
    const dispatchPointer = (target: EventTarget, type: 'pointerdown' | 'pointermove' | 'pointerup', coords: { clientX: number; clientY: number }) => {
      const eventNames = target === window
        ? [type]
        : [type, type === 'pointerdown' ? 'PointerDown' : type === 'pointermove' ? 'PointerMove' : 'PointerUp'];
      for (const eventName of eventNames) {
        const ev = new Event(eventName, { bubbles: true, cancelable: true }) as Event & {
          pointerId: number;
          pointerType: string;
          clientX: number;
          clientY: number;
          button: number;
          isPrimary: boolean;
        };
        ev.pointerId = 31;
        ev.pointerType = 'touch';
        ev.clientX = coords.clientX;
        ev.clientY = coords.clientY;
        ev.button = 0;
        ev.isPrimary = true;
        target.dispatchEvent(ev);
      }
    };
    dispatchPointer(handleAlpha, 'pointerdown', { clientX: 10, clientY: 16 });
    dispatchPointer(window, 'pointermove', { clientX: 185, clientY: 16 });
    dispatchPointer(window, 'pointerup', { clientX: 185, clientY: 16 });

    await waitFor(() => {
      const saved = String(serverPrefs.get(WORKSPACE_AGGREGATE_PREF_KEY) ?? '');
      expect(saved.indexOf('deck_beta_brain')).toBeLessThan(saved.indexOf('deck_alpha_brain'));
    });

    // Wait past the 400ms synthetic-click guard after touch drag, then click Beta tab to make srv-2:deck_beta_brain active
    await new Promise((r) => setTimeout(r, 450));
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });

    // Uncheck the currently active session in Picker -> chat immediately switches off deck_beta_brain to deck_alpha_brain
    fireEvent.click(screen.getByTestId('workspace-add-session-btn'));
    const pickerBeta = await screen.findByTestId('workspace-picker-item-srv-2-deck_beta_brain');
    fireEvent.click(pickerBeta);
    await waitFor(() => {
      expect(screen.queryByTestId('session-pane-deck_beta_brain')).toBeNull();
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Uncheck the last remaining session -> switch to srv-1 tab (or Selected tab) and uncheck Alpha -> shows empty state and zero active SessionPane
    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-1'));
    fireEvent.click(screen.getByTestId('workspace-picker-item-srv-1-deck_alpha_brain'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-empty-state')).toBeTruthy();
      expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    });
  }, 15_000);

  it('never opens an unlisted decoy session when a listed Workspace target is missing on the server', async () => {
    const now = Date.now();
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_missing_brain', serverName: 'mini', label: 'Missing', project: 'missing', agentType: 'codex-sdk', addedAt: 2 },
        ],
      },
      t: now,
    }));
    // srv-2 only returns an unlisted decoy session
    srv2SessionsState.length = 0;
    srv2SessionsState.push({
      name: 'deck_decoy_brain',
      project_name: 'decoy',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      label: 'Decoy',
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));

    const missingTab = (await screen.findByTestId('workspace-tab-server-srv-2::deck_missing_brain')).closest('[role="tab"]')!;
    fireEvent.click(missingTab);

    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
    });
    // Unlisted decoy pane must NEVER be active or rendered in Workspace
    const decoy = screen.queryByTestId('session-pane-deck_decoy_brain');
    expect(decoy?.getAttribute('data-active') ?? null).not.toBe('true');
  }, 15_000);

  it('acquires globalTaskModeStore with notifications off and updates non-active server status dot live', async () => {
    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const acquireSpy = vi.spyOn(globalTaskModeStore, 'acquire');

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    // Notifications are off & Task Mode is closed before entering Workspace
    expect(acquireSpy).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(acquireSpy).toHaveBeenCalledTimes(1);
    });

    // Simulate live SSE brain status update ('running') overriding idle state on non-active srv-2
    await act(async () => {
      (globalTaskModeStore as unknown as {
        setState: (p: Record<string, unknown>) => void;
      }).setState({
        brains: [
          {
            serverId: 'srv-2',
            serverName: 'mini',
            serverOnline: true,
            sessionName: 'deck_beta_brain',
            projectName: 'beta',
            label: 'Beta',
            state: 'running',
            agentType: 'codex-sdk',
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-tab-status-srv-2::deck_beta_brain').classList.contains('is-busy')).toBe(true);
    });
  }, 15_000);

  it('opens exact grant on multi-grant shared server cross-server and same-server while preserving Workspace view', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'entry-a',
        shareId: 'sh-a',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-b',
        shareId: 'sh-b',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    const sharedBTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
    fireEvent.click(sharedBTab);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(openedShareTargets[0]).toEqual({ kind: 'main', sessionName: 'deck_shared_b' });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Same-server switch from Shared B to Shared A opens grant A AND preserves Workspace perspective!
    const sharedATab = screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a').closest('[role="tab"]')!;
    fireEvent.click(sharedATab);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
    expect(openedShareTargets[1]).toEqual({ kind: 'main', sessionName: 'deck_shared_a' });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Picker lists both explicit shared grants even without brain snapshot entries
    fireEvent.click(screen.getByTestId('workspace-add-session-btn'));
    expect(await screen.findByTestId('workspace-picker-item-srv-shared-deck_shared_a')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-item-srv-shared-deck_shared_b')).toBeTruthy();
  }, 15_000);

  it('realigns away from an unlisted session when Workspace restores on startup with selectedServerId already set', async () => {
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    localStorage.setItem('rcc_server', 'srv-2');
    localStorage.setItem('rcc_session', 'deck_decoy_brain');

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    expect(screen.queryByTestId('session-pane-deck_decoy_brain')).toBeNull();
  }, 15_000);

  it('stays in Workspace and enters degraded state without falling back to grant A when grant B returns 403 share-revoked', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'entry-a',
        shareId: 'sh-a',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-b',
        shareId: 'sh-b',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
    );
    sharedOpenOverrides.set('deck_shared_b', async () => makeJsonResponse({ error: 'share-revoked' }, 403));
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    const sharedBTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
    fireEvent.click(sharedBTab);

    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
    });
    // Must NEVER fall back to grant A (deck_shared_a) or leave Workspace!
    expect(openedShareTargets).toEqual([{ kind: 'main', sessionName: 'deck_shared_b' }]);
    expect(screen.queryByTestId('session-pane-deck_shared_a')).toBeNull();
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 15_000);

  it('shows localized waiting text, clears pending on transient failure without looping, and recovers on Retry', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_unlisted_origin');

    sharedEntriesState.push({
      id: 'entry-b',
      shareId: 'sh-b',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'main', sessionName: 'deck_shared_b' },
      targetLabel: 'Shared B',
      serverStatus: 'active',
      lastHeartbeatAt: now,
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

    let openAttempt = 0;
    let rejectFirst!: () => void;
    sharedOpenOverrides.set('deck_shared_b', async () => {
      openAttempt += 1;
      if (openAttempt === 1) {
        return await new Promise<Response>((_, reject) => {
          rejectFirst = () => reject(new Error('network timeout'));
        });
      }
      return makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-b'], primaryShareId: 'entry-b', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    // While open is in-flight and original session isn't listed, localized connecting/waiting copy is shown (no hardcoded English)
    await waitFor(() => {
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    });

    rejectFirst();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('加载会话失败')).toBeTruthy();
    });
    expect(openAttempt).toBe(1);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Clicking Retry recovers cleanly into Shared B without leaving Workspace
    fireEvent.click(screen.getByTestId('workspace-degraded-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(openAttempt).toBe(2);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 15_000);

  it('stays in Workspace degraded state without opening grant A when active grant B is revoked mid-session', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'entry-a',
        shareId: 'sh-a',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-b',
        shareId: 'sh-b',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    fireEvent.click((await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(wsInstances.some((w) => w.serverId === 'srv-shared' && w.messageHandlers.length > 0)).toBe(true);
    });

    // Revoke entry-b on server while entry-a remains active, then trigger share discovery refresh via WS event
    sharedEntriesState[1] = { ...sharedEntriesState[1]!, status: 'revoked' };
    const sharedWs = [...wsInstances].reverse().find((w) => w.serverId === 'srv-shared')!;
    await act(async () => {
      sharedWs.emitMessage({
        type: 'share.role_changed',
        target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' },
        effectiveRole: 'viewer',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.queryByTestId('session-pane-deck_shared_a')).toBeNull();
    });
    // Must stay in Workspace and must NOT open or switch to grant A (deck_shared_a)
    expect(openedShareTargets).toEqual([{ kind: 'main', sessionName: 'deck_shared_b' }]);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 15_000);

  it('preserves in-flight shared settlement when removing an unrelated tab during loading and recovers on Retry', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_unlisted_origin');

    sharedEntriesState.push({
      id: 'entry-b',
      shareId: 'sh-b',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'main', sessionName: 'deck_shared_b' },
      targetLabel: 'Shared B',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-deleted', sessionName: 'deck_old_brain', serverName: 'Old Box', label: 'Old Box', project: 'old', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    let openAttempt = 0;
    let rejectFirst!: () => void;
    sharedOpenOverrides.set('deck_shared_b', async () => {
      openAttempt += 1;
      if (openAttempt === 1) {
        return await new Promise<Response>((_, reject) => {
          rejectFirst = () => reject(new Error('network timeout'));
        });
      }
      return makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-b'], primaryShareId: 'entry-b', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    // Shared B is in flight showing localized waiting copy; remove the unrelated deleted-server tab mid-flight!
    await waitFor(() => {
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
      expect(screen.getByTestId('workspace-tab-server-srv-deleted::deck_old_brain')).toBeTruthy();
    });
    const oldTab = screen.getByTestId('workspace-tab-server-srv-deleted::deck_old_brain').closest('[role="tab"]')!;
    fireEvent.contextMenu(oldTab, { clientX: 40, clientY: 20 });
    fireEvent.click(await screen.findByTestId('tab-ctx-workspace-remove-srv-deleted::deck_old_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('workspace-tab-server-srv-deleted::deck_old_brain')).toBeNull();
    });

    // Now the in-flight request rejects: its settlement must NOT be dropped!
    rejectFirst();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('加载会话失败')).toBeTruthy();
      expect(screen.getByTestId('workspace-degraded-retry-btn')).toBeTruthy();
    });
    expect(openAttempt).toBe(1);

    // Manual Retry opens Shared B cleanly
    fireEvent.click(screen.getByTestId('workspace-degraded-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(openAttempt).toBe(2);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 15_000);

  it('reuses same-target in-flight request on repeated clicks and still shows degraded state + Retry when delayed 403 settles', async () => {
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'entry-a',
        shareId: 'sh-a',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_a' },
        targetLabel: 'Shared A',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-b',
        shareId: 'sh-b',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
    );
    let allowSuccess = false;
    sharedOpenOverrides.set('deck_shared_b', async () => {
      if (!allowSuccess) {
        await new Promise((r) => setTimeout(r, 175));
        return makeJsonResponse({ error: 'share-revoked' }, 403);
      }
      return makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-b2'], primaryShareId: 'entry-b2', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      });
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    const sharedBTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
    fireEvent.click(sharedBTab);
    await new Promise((r) => setTimeout(r, 35));
    // Repeated click on the same in-flight target/grant must reuse the live request, not drop its failure!
    fireEvent.click(sharedBTab);

    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByTestId('workspace-degraded-retry-btn')).toBeTruthy();
      expect(screen.getByTestId('workspace-degraded-remove-btn')).toBeTruthy();
    });
    expect(openedShareTargets).toEqual([{ kind: 'main', sessionName: 'deck_shared_b' }]);
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_shared_a')).toBeNull();
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Once an active covering grant is available again, manual Retry opens Shared B cleanly
    allowSuccess = true;
    sharedEntriesState[1] = { ...sharedEntriesState[1]!, status: 'revoked' };
    sharedEntriesState.push({
      id: 'entry-b2',
      shareId: 'sh-b2',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'main', sessionName: 'deck_shared_b' },
      targetLabel: 'Shared B',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    fireEvent.click(screen.getByTestId('workspace-degraded-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('starts a real new open after unchecking and re-checking an in-flight shared target, ignores stale rejection, and recovers after new failure', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_unlisted_origin');

    sharedEntriesState.push({
      id: 'entry-b',
      shareId: 'sh-b',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'main', sessionName: 'deck_shared_b' },
      targetLabel: 'Shared B',
      serverStatus: 'active',
      lastHeartbeatAt: now,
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

    let openAttempt = 0;
    let rejectFirst!: () => void;
    let rejectSecond!: () => void;
    sharedOpenOverrides.set('deck_shared_b', async () => {
      openAttempt += 1;
      if (openAttempt === 1) {
        return await new Promise<Response>((_, reject) => {
          rejectFirst = () => reject(new Error('stale first timeout'));
        });
      }
      if (openAttempt === 2) {
        return await new Promise<Response>((_, reject) => {
          rejectSecond = () => reject(new Error('second timeout'));
        });
      }
      return makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-b'], primaryShareId: 'entry-b', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(openAttempt).toBe(1);
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    });

    // Uncheck Shared B in Picker while attempt #1 is in-flight -> shows empty state
    fireEvent.click(screen.getByTestId('workspace-add-session-btn'));
    fireEvent.click(await screen.findByTestId('workspace-picker-server-tab-srv-shared'));
    const pickerB = await screen.findByTestId('workspace-picker-item-srv-shared-deck_shared_b');
    fireEvent.click(pickerB);
    await waitFor(() => {
      expect(screen.getByTestId('workspace-empty-state')).toBeTruthy();
    });

    // Immediately re-check Shared B -> must launch real request #2 (not swallowed by 'duplicate')
    fireEvent.click(screen.getByTestId('workspace-picker-item-srv-shared-deck_shared_b'));
    fireEvent.click(screen.getByTestId('workspace-picker-done'));
    await waitFor(() => {
      expect(openAttempt).toBe(2);
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    });

    // Stale request #1 settles late -> must not disrupt attempt #2
    rejectFirst();
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

    // Real request #2 settles with error -> clears pending, enters degraded state with Retry
    rejectSecond();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('加载会话失败')).toBeTruthy();
      expect(screen.getByTestId('workspace-degraded-retry-btn')).toBeTruthy();
    });
    expect(openAttempt).toBe(2);

    // Clicking Retry launches request #3 and opens Shared B
    fireEvent.click(screen.getByTestId('workspace-degraded-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(openAttempt).toBe(3);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 15_000);

  it('does not let removing currently active Alpha preempt in-flight Shared B toward Shared A (both 403 and 200)', async () => {
    const runScenario = async (mode: 'fail403' | 'succeed200') => {
      cleanup();
      localStorage.clear();
      sessionStorage.clear();
      wsInstances.length = 0;
      serverPrefs.clear();
      sharedEntriesState.length = 0;
      openedShareTargets.length = 0;
      sharedOpenOverrides.clear();
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-ws-1', baseUrl: window.location.origin }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const now = Date.now();
      sharedEntriesState.push(
        {
          id: 'entry-a',
          shareId: 'sh-a',
          role: 'participant',
          status: 'active',
          serverId: 'srv-shared',
          serverName: 'Partner Box',
          target: { kind: 'main', sessionName: 'deck_shared_a' },
          targetLabel: 'Shared A',
          serverStatus: 'active',
          lastHeartbeatAt: now,
        },
        {
          id: 'entry-b',
          shareId: 'sh-b',
          role: 'participant',
          status: 'active',
          serverId: 'srv-shared',
          serverName: 'Partner Box',
          target: { kind: 'main', sessionName: 'deck_shared_b' },
          targetLabel: 'Shared B',
          serverStatus: 'active',
          lastHeartbeatAt: now,
        },
      );
      sharedOpenOverrides.set('deck_shared_b', async () => {
        await new Promise((r) => setTimeout(r, 175));
        if (mode === 'fail403') {
          return makeJsonResponse({ error: 'share-revoked' }, 403);
        }
        return makeJsonResponse({
          server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
          target: { kind: 'main', sessionName: 'deck_shared_b' },
          coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-b'], primaryShareId: 'entry-b', authorizedAt: now },
          sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
          subSessions: [],
        });
      });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
            { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
            { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
          ],
        },
        t: now,
      }));

      const { App } = await import('../src/app.js');
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      fireEvent.click(await screen.findByTestId('server-icon-workspace'));
      const sharedBTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
      fireEvent.click(sharedBTab);

      await new Promise((r) => setTimeout(r, 35));
      // Remove previously active Alpha via context menu while Shared B is still in-flight!
      const alphaTab = screen.getByTestId('workspace-tab-server-srv-1::deck_alpha_brain').closest('[role="tab"]')!;
      fireEvent.contextMenu(alphaTab, { clientX: 40, clientY: 20 });
      fireEvent.click(await screen.findByTestId('tab-ctx-workspace-remove-srv-1::deck_alpha_brain'));

      if (mode === 'fail403') {
        await waitFor(() => {
          expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
          expect(screen.getByTestId('workspace-degraded-retry-btn')).toBeTruthy();
        });
      } else {
        await waitFor(() => {
          expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
        });
      }
      // Shared A must NEVER have been requested or activated!
      expect(openedShareTargets).toEqual([{ kind: 'main', sessionName: 'deck_shared_b' }]);
      expect(screen.queryByTestId('session-pane-deck_shared_a')).toBeNull();
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    };

    await runScenario('fail403');
    await runScenario('succeed200');
  }, 20_000);

  it('handles repeated clicks and uncheck/re-check during fallback to alternate covering grant without duplicate hang', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_unlisted_origin');

    sharedEntriesState.push(
      {
        id: 'entry-srv',
        shareId: 'sh-srv',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Box',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-b',
        shareId: 'sh-b',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        serverStatus: 'active',
        lastHeartbeatAt: now,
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

    sharedOpenOverrides.set('server:srv-shared', async () => {
      sharedEntriesState[0] = { ...sharedEntriesState[0]!, status: 'revoked' };
      return makeJsonResponse({ error: 'share-revoked' }, 403);
    });

    let mainAttempt = 0;
    let rejectMainFirst!: () => void;
    let rejectMainSecond!: () => void;
    sharedOpenOverrides.set('deck_shared_b', async () => {
      mainAttempt += 1;
      if (mainAttempt === 1) {
        return await new Promise<Response>((_, reject) => {
          rejectMainFirst = () => reject(new Error('stale fallback timeout'));
        });
      }
      if (mainAttempt === 2) {
        return await new Promise<Response>((_, reject) => {
          rejectMainSecond = () => reject(new Error('second fallback timeout'));
        });
      }
      return makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-b'], primaryShareId: 'entry-b', authorizedAt: now },
        sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      });
    });

    const { App } = await import('../src/app.js');
    render(<App />);

    // Server grant 403 automatically falls back to main grant B (`mainAttempt === 1`)
    await waitFor(() => {
      expect(mainAttempt).toBe(1);
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    });

    // Repeated click on Shared B during fallback must reuse the live fallback request
    const sharedBTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
    fireEvent.click(sharedBTab);
    await new Promise((r) => setTimeout(r, 30));
    expect(mainAttempt).toBe(1);

    // Uncheck Shared B in Picker while fallback grant is in-flight, then immediately re-check it
    fireEvent.click(screen.getByTestId('workspace-add-session-btn'));
    fireEvent.click(await screen.findByTestId('workspace-picker-server-tab-srv-shared'));
    const pickerB = await screen.findByTestId('workspace-picker-item-srv-shared-deck_shared_b');
    fireEvent.click(pickerB);
    await waitFor(() => {
      expect(screen.getByTestId('workspace-empty-state')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('workspace-picker-item-srv-shared-deck_shared_b'));
    fireEvent.click(screen.getByTestId('workspace-picker-done'));

    await waitFor(() => {
      expect(mainAttempt).toBe(2);
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    });

    // Stale fallback rejection must be ignored; new attempt failure enters degraded state with Retry
    rejectMainFirst();
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

    rejectMainSecond();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('加载会话失败')).toBeTruthy();
      expect(screen.getByTestId('workspace-degraded-retry-btn')).toBeTruthy();
    });
    expect(openedShareTargets).toEqual([
      { kind: 'server', serverId: 'srv-shared' },
      { kind: 'main', sessionName: 'deck_shared_b' },
      { kind: 'main', sessionName: 'deck_shared_b' },
    ]);

    fireEvent.click(screen.getByTestId('workspace-degraded-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(mainAttempt).toBe(3);
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 15_000);

  it('refuses to open a saved parent main session when only a subsession share grant exists', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    sharedEntriesState.push({
      id: 'entry-sub-only',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'subsession', subSessionId: 'sub-1' },
      parentSessionName: 'deck_shared_parent_brain',
      targetLabel: 'Only Child',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_parent_brain', serverName: 'Partner Box', label: 'Saved Parent', project: 'parent', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const { App } = await import('../src/app.js');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('Session unavailable')).toBeTruthy();
    });
    expect(openedShareTargets).toEqual([]);
  }, 15_000);
});
