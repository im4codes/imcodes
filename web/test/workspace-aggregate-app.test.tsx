/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { WORKSPACE_AGGREGATE_PREF_KEY } from '@shared/workspace-aggregate.js';
import { GLOBAL_TASK_MODE_MSG } from '@shared/global-task-mode.js';
import {
  RECENT_TOPICS_API_PATH,
  formatTopicMountQuote,
  type RecentTopicRecord,
} from '@shared/recent-topics.js';
import { readCachedServerSessions, writeCachedServerSessions } from '../src/session-list-cache.js';
import { resetSessionTabsTransientStateForTests } from '../src/components/SessionTabs.js';
import { captureSessionSwitchBaseline } from '../src/session-state-updates.js';
import { resetAggregateWsPoolForTests } from '../src/aggregate-ws-pool.js';
import { recordNavDebug, resetNavDebugForTests } from '../src/nav-debug.js';
import { runRegisteredTestCacheResets } from '../src/test-cache-reset-registry.js';
import { peekPendingWebDeepLink, persistPendingWebDeepLink } from '../src/native-deep-link.js';
import type { SessionInfo } from '../src/types.js';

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
  srv1SessionsState,
  srv2SessionsState,
  subSessionsByServerState,
  openedShareTargets,
  sharedOpenOverrides,
  subSessionListOverrides,
  proEventListeners,
  appUrlListeners,
  watchCommandHandlers,
  taskModeHandlers,
  chatScrollBottomCalls,
  sessionRevealCallbacks,
  panePropsByKey,
  subSessionBarHandlers,
  askDismissCtxRef,
  activeAskDismissRef,
  cloudDocsMainChatSnapshots,
  useRealUsePref,
} = vi.hoisted(() => ({
  nativeState: {
    isNative: false,
    platform: 'web' as 'web' | 'ios' | 'android',
    serverUrl: null as string | null,
  },
  wsInstances: [] as Array<{
    baseUrl: string | undefined;
    serverId: string | undefined;
    accountUserId: string | null;
    shareTarget: Record<string, unknown> | null;
    externalRelayOrigin: string | null;
    disconnected: boolean;
    connected: boolean;
    messageHandlers: Array<(msg: Record<string, unknown>) => void>;
    emitMessage: (msg: Record<string, unknown>) => void;
    disconnect: ReturnType<typeof vi.fn>;
    subscribeTransportSession: ReturnType<typeof vi.fn>;
    unsubscribeTransportSession: ReturnType<typeof vi.fn>;
    subscribeTimelineSession: ReturnType<typeof vi.fn>;
    unsubscribeTimelineSession: ReturnType<typeof vi.fn>;
    sendTimelineHistoryRequest: ReturnType<typeof vi.fn>;
    sendSessionCommand: ReturnType<typeof vi.fn>;
    sendSessionCommandUrgent: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    getExternalRelayOrigin: () => string | null;
    subSessionStop: ReturnType<typeof vi.fn>;
    subSessionRestart: ReturnType<typeof vi.fn>;
    targetsServer: (id: string) => boolean;
    askAnswer: ReturnType<typeof vi.fn>;
    sendAskCancel: ReturnType<typeof vi.fn>;
    sendInput: ReturnType<typeof vi.fn>;
    fsReadFile: ReturnType<typeof vi.fn>;
    setClaudeWeeklyQuotaOptIn: ReturnType<typeof vi.fn>;
    setAgyBankedResetsOptIn: ReturnType<typeof vi.fn>;
  }>,
  fetchMock: vi.fn(),
  serverPrefs: new Map<string, unknown>(),
  sharedEntriesState: [] as Array<Record<string, unknown>>,
  srv1SessionsState: [] as Array<Record<string, unknown>>,
  srv2SessionsState: [] as Array<Record<string, unknown>>,
  subSessionsByServerState: new Map<string, Array<Record<string, unknown>>>(),
  openedShareTargets: [] as Array<Record<string, unknown>>,
  sharedOpenOverrides: new Map<string, () => Promise<Response>>(),
  subSessionListOverrides: new Map<string, () => Promise<Response>>(),
  proEventListeners: new Map<string, (raw?: unknown) => void>(),
  appUrlListeners: new Set<(ev: { url: string }) => void>(),
  watchCommandHandlers: new Set<(cmd: { action: string; serverId?: string; sessionName?: string }) => void>(),
  taskModeHandlers: {
    onJumpToSession: null as null | ((serverId: string, sessionName: string, taskContext?: Record<string, unknown>) => void),
  },
  panePropsByKey: new Map<string, {
    ws: unknown;
    connected: boolean;
    externalRelayOrigin?: string | null;
    keepAlive: boolean;
    subSessions: Array<{ id?: string; sessionName: string; label?: string | null }>;
    onAskAnswer?: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
    onOpenRemoteDesktop?: (machine: unknown) => void;
  }>(),
  useRealUsePref: { enabled: false },
  cloudDocsMainChatSnapshots: [] as Array<{
    serverId: string;
    sessionName: string;
    ws: unknown;
    connected: boolean;
    externalRelayOrigin?: string | null;
  }>,
  subSessionBarHandlers: {
    onClose: null as null | ((id: string) => void),
    onRestart: null as null | ((id: string) => void),
    subSessions: [] as Array<{ id: string; sessionName: string; label?: string | null }>,
  },
  askDismissCtxRef: { current: null as unknown },
  activeAskDismissRef: {
    current: null as null | {
      serverId: string;
      submittedAnswers?: ReadonlyMap<string, string>;
      dismissInline?: (sessionName: string, toolUseId: string, eventId: string) => void;
    },
  },
  chatScrollBottomCalls: [] as Array<{ kind: 'main' | 'sub'; id: string }>,
  sessionRevealCallbacks: new Map<string, (req: any) => void>(),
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
const nativePreferencesState = new Map<string, string>();

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: nativePreferencesState.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => { nativePreferencesState.set(key, value); }),
    remove: vi.fn(async ({ key }: { key: string }) => { nativePreferencesState.delete(key); }),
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
    baseUrl: string | undefined;
    serverId: string | undefined;
    accountUserId: string | null = null;
    shareTarget: Record<string, unknown> | null = null;
    externalRelayOrigin: string | null = null;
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
    onSessionMessage = vi.fn((session: string, fn: (msg: Record<string, unknown>) => void) => {
      let set = this.sessionHandlers.get(session);
      if (!set) {
        set = new Set();
        this.sessionHandlers.set(session, set);
      }
      set.add(fn);
      return () => { set?.delete(fn); };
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
    subscribeTransportSession = vi.fn();
    unsubscribeTransportSession = vi.fn();
    subscribeTimelineSession = vi.fn();
    unsubscribeTimelineSession = vi.fn();
    sendTimelineHistoryRequest = vi.fn(() => 'req-hist');
    sendSessionCommand = vi.fn();
    sendSessionCommandUrgent = vi.fn();
    getExternalRelayOrigin = () => this.externalRelayOrigin;
    subSessionStop = vi.fn();
    subSessionRestart = vi.fn();
    targetsServer = (id: string) => id === this.serverId;
    askAnswer = vi.fn(() => ({ ok: true, commandId: `cmd-${this.serverId}` }));
    sendAskCancel = vi.fn();
    sendInput = vi.fn();
    fsReadFile = vi.fn(() => `req-fs-${this.serverId}`);
    setPendingAskAnswerEventId = vi.fn();
    sendResize = vi.fn();
    send = vi.fn();
    setClaudeWeeklyQuotaOptIn = vi.fn();
    setAgyBankedResetsOptIn = vi.fn();
    emitMessage = (msg: Record<string, unknown>) => {
      for (const fn of [...this.messageHandlers]) fn(msg);
      const sess = (msg as { sessionName?: string; event?: { sessionId?: string } }).sessionName
        ?? (msg as { event?: { sessionId?: string } }).event?.sessionId;
      if (sess) {
        for (const fn of [...(this.sessionHandlers.get(sess) ?? [])]) fn(msg);
      }
    };
    constructor(baseUrl?: string, serverId?: string, opts?: { accountUserId?: string | null; shareTarget?: Record<string, unknown> | null; externalRelayOrigin?: string | null }) {
      this.baseUrl = baseUrl;
      this.serverId = serverId;
      this.accountUserId = opts?.accountUserId ?? null;
      this.shareTarget = opts?.shareTarget ?? null;
      this.externalRelayOrigin = opts?.externalRelayOrigin ?? null;
      wsInstances.push(this);
    }
  },
}));

vi.mock('../src/hooks/useProviderStatus.js', () => ({ useProviderStatus: () => ({ statuses: {}, refresh: vi.fn() }) }));
vi.mock('../src/hooks/useSwipeBack.js', () => ({ useSwipeBack: vi.fn() }));
vi.mock('../src/hooks/usePref.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/usePref.js')>();
  const { useState } = await import('preact/hooks');
  return {
    ...actual,
    usePref: (key: string | null, optsOrDefault: unknown) => {
      if (useRealUsePref.enabled) {
        return actual.usePref(key, optsOrDefault as any);
      }
      return useState(optsOrDefault);
    },
  };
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
vi.mock('../src/components/ErrorBoundary.js', () => ({
  ErrorBoundary: ({ children }: any) => children,
  recordErrorBoundaryCrash: vi.fn(),
  safeBoundaryT: (_key: string, fallback?: string) => fallback ?? _key,
}));
vi.mock('../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../src/components/VoiceLanguageSwitcher.js', () => ({ VoiceLanguageSwitcher: () => null }));
vi.mock('../src/components/R2RelayToggle.js', () => ({ R2RelayToggle: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: ({ children }: any) => <div data-testid="sidebar">{children}</div>,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({
  SessionTree: ({ serverId, unreadCounts, idleFlashTokens }: any) => (
    <div
      data-testid="session-tree-mock"
      data-server-id={serverId ?? ''}
      data-unread={JSON.stringify(Object.fromEntries(unreadCounts instanceof Map ? unreadCounts.entries() : Object.entries(unreadCounts ?? {})))}
      data-idle={JSON.stringify(Object.fromEntries(idleFlashTokens instanceof Map ? idleFlashTokens.entries() : Object.entries(idleFlashTokens ?? {})))}
    />
  ),
}));
vi.mock('../src/components/SessionPane.js', () => ({
  SessionPane: ({ isActive, serverId, session, onRevealDirectory }: any) => {
    if (onRevealDirectory) sessionRevealCallbacks.set(session.name, onRevealDirectory);
    return <div data-testid={`session-pane-${session.name}`} data-server-id={serverId ?? ''} data-active={String(Boolean(isActive))} />;
  },
}));
vi.mock('../src/ask-question-dismiss.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ask-question-dismiss.js')>();
  askDismissCtxRef.current = actual.AskQuestionDismissContext;
  return actual;
});

vi.mock('../src/components/StableSessionPane.js', async () => {
  const { useContext, useEffect } = await import('preact/hooks');
  return {
    StableSessionPane: ({ isActive, serverId, externalRelayOrigin, session, ws, connected, keepAlive, subSessions, viewMode, sessionPinned, stopBlockedByPinned, pendingPrefillText, pendingTaskQuote, onChatScrollFn, onInputRef, onRevealDirectory, onAskAnswer, onOpenRemoteDesktop, onDiff, onHistory, getLatestSession, onSessionSwitchCommit, onSessionSaved }: any) => {
      const ctx = askDismissCtxRef.current
        ? useContext(askDismissCtxRef.current as import('preact').Context<{ serverId: string; submittedAnswers?: ReadonlyMap<string, string> } | null>)
        : null;
      if (isActive && ctx) {
        activeAskDismissRef.current = ctx;
      }
      const scopedPaneMeta = {
        ws,
        connected: Boolean(connected),
        externalRelayOrigin,
        keepAlive: Boolean(keepAlive),
        subSessions: Array.isArray(subSessions) ? subSessions : [],
        onAskAnswer,
        onOpenRemoteDesktop,
        getLatestSession,
        onSessionSwitchCommit,
        onSessionSaved,
      };
      panePropsByKey.set(`${serverId ?? ''}:${session.name}`, scopedPaneMeta);
      panePropsByKey.set(`${serverId ?? ''}:${externalRelayOrigin || 'primary'}:${session.name}`, scopedPaneMeta);
      useEffect(() => {
        return onDiff?.((d: unknown) => {
          chatScrollBottomCalls.push({ kind: 'main', id: `diff:${externalRelayOrigin ?? 'primary'}:${serverId ?? ''}:${(d as { sessionName?: string })?.sessionName ?? ''}` });
        });
      }, [externalRelayOrigin, onDiff, serverId]);
      useEffect(() => {
        return onHistory?.(() => {
          chatScrollBottomCalls.push({ kind: 'main', id: `history:${externalRelayOrigin ?? 'primary'}:${serverId ?? ''}` });
        });
      }, [externalRelayOrigin, onHistory, serverId]);
      useEffect(() => {
        return onChatScrollFn?.(() => {
          chatScrollBottomCalls.push({ kind: 'main', id: session.name });
        });
      }, [onChatScrollFn, session.name]);
      useEffect(() => {
        if (onRevealDirectory) sessionRevealCallbacks.set(session.name, onRevealDirectory);
      }, [onRevealDirectory, session.name]);
      return (
        <div
          data-testid={`session-pane-${session.name}`}
          data-server-id={serverId ?? ''}
          data-relay-origin={externalRelayOrigin ?? ''}
          data-view-mode={viewMode ?? ''}
          data-session-pinned={String(Boolean(sessionPinned))}
          data-stop-blocked={String(Boolean(stopBlockedByPinned))}
          data-active={String(Boolean(isActive))}
          data-keep-alive={String(Boolean(keepAlive))}
          data-pending-prefill={pendingPrefillText ?? ''}
          data-task-quote={pendingTaskQuote?.quote ?? ''}
        >
          <div
            data-testid={`composer-input-${serverId ?? ''}-${externalRelayOrigin || 'primary'}-${session.name}`}
            tabIndex={0}
            ref={(el: HTMLDivElement | null) => onInputRef?.(el)}
          />
        </div>
      );
    },
  };
});
vi.mock('../src/components/StableSubSessionWindow.js', async () => {
  const { useEffect } = await import('preact/hooks');
  return {
    StableSubSessionWindow: ({ sub, visible, pendingPrefillText, pendingTaskQuote, onChatScrollFn, onFocus }: any) => {
      useEffect(() => {
        onChatScrollFn?.(() => {
          chatScrollBottomCalls.push({ kind: 'sub', id: sub.id });
        });
      }, [onChatScrollFn, sub.id]);
      return (
        <div
          data-testid={`subsession-window-${sub.id}`}
          data-visible={String(Boolean(visible))}
          data-pending-prefill={pendingPrefillText ?? ''}
          data-task-quote={pendingTaskQuote?.quote ?? ''}
          onClick={() => onFocus?.()}
        />
      );
    },
  };
});
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: ({ subSessions, onClose, onRestart }: any) => {
    subSessionBarHandlers.subSessions = Array.isArray(subSessions) ? subSessions : [];
    subSessionBarHandlers.onClose = onClose ?? null;
    subSessionBarHandlers.onRestart = onRestart ?? null;
    return null;
  },
}));
vi.mock('../src/components/DashboardPage.js', () => ({ DashboardPage: () => <div data-testid="dashboard-page" /> }));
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
vi.mock('../src/components/RemoteDesktopPanel.js', () => ({
  RemoteDesktopPanel: () => <div data-testid="mock-rd-panel" />,
}));
vi.mock('../src/components/ControlledNodeQuickMenu.js', () => ({ ControlledNodeQuickMenu: () => null }));
vi.mock('../src/components/AccountSwitcher.js', () => ({ AccountSwitcher: () => null }));
vi.mock('../src/components/CloudDocsPanel.js', () => ({
  CloudDocsPanel: ({ mainChat }: any) => {
    if (mainChat) {
      cloudDocsMainChatSnapshots.push({
        serverId: mainChat.serverId,
        sessionName: mainChat.session?.name,
        ws: mainChat.ws,
        connected: Boolean(mainChat.connected),
        externalRelayOrigin: mainChat.externalRelayOrigin,
      });
    }
    return null;
  },
  CloudDocsGlyphIcon: () => null,
}));
vi.mock('../src/components/AskQuestionDialog.js', () => ({ AskQuestionDialog: () => null }));
vi.mock('../src/components/ServerLatencyIndicator.js', () => ({ ServerLatencyIndicator: () => null }));
vi.mock('../src/components/ServerSwitchWatermark.js', () => ({ ServerSwitchWatermark: () => null }));
// Conditionally mounted heavy overlays/dialogs/pages with empirically verified 0 renders across all 95 tests
vi.mock('../src/components/WorkReportsView.js', () => ({ WorkReportsView: () => null }));
vi.mock('../src/components/CcPresetManager.js', () => ({ CcPresetManagerDialog: () => null }));
vi.mock('../src/components/ShareSessionDialog.js', () => ({ ShareSessionDialog: () => null }));
vi.mock('../src/components/DocShareDialog.js', () => ({ ExternalDocShareSpace: () => null }));
vi.mock('../src/components/ProviderAuthModal.js', () => ({ ProviderAuthModal: () => null }));
vi.mock('../src/components/QrAuthConfirmModal.js', () => ({ QrAuthConfirmModal: () => null }));
vi.mock('../src/pages/SettingsPage.js', () => ({ SettingsPage: () => null }));
vi.mock('../src/pages/AdminPage.js', () => ({ AdminPage: () => null }));
vi.mock('../src/pages/CronManager.js', () => ({ CronManager: () => null }));
vi.mock('../src/pages/RepoPage.js', () => ({ RepoPage: () => null }));
vi.mock('../src/components/ControlledNodesPanel.js', () => ({ ControlledNodesPanel: () => null }));
vi.mock('../src/components/RemoteDesktopWall.js', () => ({ RemoteDesktopWall: () => null, REMOTE_DESKTOP_WALL_WINDOW_ID: 'remote-desktop-wall' }));
vi.mock('../src/components/SharedContextManagementPanel.js', () => ({ SharedContextManagementPanel: () => null }));
vi.mock('../src/components/ContextDiagnosticsPanel.js', () => ({ ContextDiagnosticsPanel: () => null }));
vi.mock('../src/components/ClientDownloadsModal.js', () => ({ ClientDownloadsModal: () => null }));
vi.mock('../src/components/LocalWebPreviewPanel.js', () => ({ LocalWebPreviewPanel: () => null }));
vi.mock('../src/components/NewSessionDialog.js', () => ({ NewSessionDialog: () => null }));
vi.mock('../src/components/StartSubSessionDialog.js', () => ({ StartSubSessionDialog: () => null }));
vi.mock('../src/components/CloneSessionGroupDialog.js', () => ({ CloneSessionGroupDialog: () => null }));
vi.mock('../src/components/SessionSettingsDialog.js', () => ({ SessionSettingsDialog: () => null }));
vi.mock('../src/components/StartDiscussionDialog.js', () => ({ StartDiscussionDialog: () => null }));
vi.mock('../src/components/ShareTargetModal.js', () => ({ ShareTargetModal: () => null }));
vi.mock('../src/components/AskAnswerFailedDialog.js', () => ({ AskAnswerFailedDialog: () => null }));
vi.mock('../src/pages/DesktopAuthBridge.js', () => ({ DesktopAuthBridge: () => null }));
vi.mock('../src/pages/ServerSetupPage.js', () => ({ ServerSetupPage: () => null }));
vi.mock('../src/pages/NativeAuthBridge.js', () => ({ NativeAuthBridge: () => null }));
vi.mock('../src/components/remote-desktop-guest-lazy.js', () => ({ RemoteDesktopGuestAccess: () => null }));

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface CachedAppEpoch {
  appModule: typeof import('../src/app.js');
  resetSessionTabs: () => void;
  resetWsPool: () => void;
  resetNavDebug: () => void;
  resetDeliverableNav: () => void;
  resetDeepLink: () => void;
  resetRemotePrefRevisions: () => void;
  resetTimelineCache: () => void;
  clearSelectedServerScope: () => void;
  clearApiIdentity: () => void;
}

let cachedEpoch: CachedAppEpoch | null = null;

async function ensureAppEpoch(): Promise<CachedAppEpoch> {
  if (!cachedEpoch) {
    const [
      appModule,
      sessionTabs,
      wsPool,
      navDebug,
      deliverableNav,
      deepLink,
      api,
      timeline,
    ] = await Promise.all([
      import('../src/app.js'),
      import('../src/components/SessionTabs.js'),
      import('../src/aggregate-ws-pool.js'),
      import('../src/nav-debug.js'),
      import('../src/deliverable-navigation.js'),
      import('../src/native-deep-link.js'),
      import('../src/api.js'),
      import('../src/hooks/useTimeline.js'),
    ]);
    cachedEpoch = {
      appModule,
      resetSessionTabs: sessionTabs.resetSessionTabsTransientStateForTests,
      resetWsPool: wsPool.resetAggregateWsPoolForTests,
      resetNavDebug: navDebug.resetNavDebugForTests,
      resetDeliverableNav: deliverableNav.__resetDeliverableNavigationForTests,
      resetDeepLink: deepLink.__resetExternalDeepLinkStateForTests,
      resetRemotePrefRevisions: api.__resetRemotePrefRevisionsForTests,
      resetTimelineCache: timeline.__resetTimelineCacheForTests,
      clearSelectedServerScope: () => api.setSelectedServerAccountScope(null),
      clearApiIdentity: () => {
        api.configureExpectedUserId(null);
        api.clearApiKey();
        api.resetRefreshStateForTesting();
      },
    };
  }
  return cachedEpoch;
}

async function loadApp(): Promise<typeof import('../src/app.js')> {
  return (await ensureAppEpoch()).appModule;
}

function resetMemoryCachesForSimulatedReload(): void {
  runRegisteredTestCacheResets();
  if (cachedEpoch) {
    cachedEpoch.resetSessionTabs();
    cachedEpoch.resetWsPool();
    cachedEpoch.resetNavDebug();
    cachedEpoch.resetDeliverableNav();
    cachedEpoch.resetDeepLink();
    cachedEpoch.resetRemotePrefRevisions();
    cachedEpoch.resetTimelineCache();
    cachedEpoch.clearSelectedServerScope();
  } else {
    resetSessionTabsTransientStateForTests();
    resetAggregateWsPoolForTests();
    resetNavDebugForTests();
  }
}

function resetAllAppSingletonsForTests(): void {
  cachedEpoch?.clearApiIdentity();
  resetMemoryCachesForSimulatedReload();
}

/**
 * Isolated cold-module reload reserved ONLY for tests sensitive to Preact's
 * resolved `lazy(DashboardPage)` chunk cache across logout/re-login.
 */
async function loadFreshColdApp(): Promise<typeof import('../src/app.js')> {
  resetMemoryCachesForSimulatedReload();
  cachedEpoch = null;
  vi.resetModules();
  return (await ensureAppEpoch()).appModule;
}

describe('App Workspace Aggregate integration', () => {
  beforeEach(() => {
    resetAllAppSingletonsForTests();
    vi.clearAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    localStorage.clear();
    sessionStorage.clear();
    wsInstances.length = 0;
    cloudDocsMainChatSnapshots.length = 0;
    useRealUsePref.enabled = false;
    serverPrefs.clear();
    nativePreferencesState.clear();
    sharedEntriesState.length = 0;
    openedShareTargets.length = 0;
    sharedOpenOverrides.clear();
    subSessionListOverrides.clear();
    subSessionsByServerState.clear();
    subSessionBarHandlers.onClose = null;
    subSessionBarHandlers.onRestart = null;
    subSessionBarHandlers.subSessions = [];
    activeAskDismissRef.current = null;
    proEventListeners.clear();
    appUrlListeners.clear();
    watchCommandHandlers.clear();
    taskModeHandlers.onJumpToSession = null;
    nativeState.isNative = false;
    nativeState.platform = 'web';
    nativeState.serverUrl = null;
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
      if (url.endsWith('/api/auth/user/me/keys')) {
        return makeJsonResponse({ keys: [] });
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
      if (url.split('?')[0].endsWith('/api/shares/open')) {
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
          sessions: srv1SessionsState,
        });
      }
      if (url.includes('/api/server/srv-2/sessions')) {
        // Put a decoy session first to verify pendingAggregateTarget prevents restoreLastTab/fallback from stealing focus!
        return makeJsonResponse({
          sessions: srv2SessionsState,
        });
      }
      const subMatch = url.match(/\/api\/server\/([^/]+)\/sub-sessions/);
      if (subMatch) {
        const sid = subMatch[1]!;
        const override = subSessionListOverrides.get(sid);
        if (override) return override();
        return makeJsonResponse({
          subSessions: subSessionsByServerState.get(sid) ?? [],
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
    delete (globalThis as Record<string, unknown>).Capacitor;
    cleanup();
    vi.unstubAllGlobals();
  });

  it('pins Workspace entry across desktop/mobile switchers, stays in Workspace on cross-server tab click, and avoids focus stealing', async () => {
    const { App } = await loadApp();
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
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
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
    const { App } = await loadApp();
    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain')).toBeTruthy();
    });

    // Bulky drag handles are removed; touch long-press + slide on the tab button reorders srv-1::deck_alpha_brain after srv-2::deck_beta_brain
    expect(screen.queryByTestId('workspace-tab-drag-handle-srv-1::deck_alpha_brain')).toBeNull();
    const wraps = Array.from(container.querySelectorAll<HTMLElement>('.tab-wrap'));
    vi.spyOn(wraps[0]!, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, width: 100, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => {} });
    vi.spyOn(wraps[1]!, 'getBoundingClientRect').mockReturnValue({ left: 103, right: 203, width: 100, top: 0, bottom: 34, height: 34, x: 103, y: 0, toJSON: () => {} });
    const tabAlpha = screen.getByTestId('workspace-tab-server-srv-1::deck_alpha_brain').closest('[role="tab"]')!;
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
    dispatchPointer(tabAlpha, 'pointerdown', { clientX: 20, clientY: 16 });
    await new Promise((r) => setTimeout(r, 550));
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

    const { App } = await loadApp();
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

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    // Desktop useDesktopAndSecurityNotifications holds 1 acquisition on mount even with notifications off;
    // entering Workspace acquires its own ref (2 total).
    await waitFor(() => {
      expect(acquireSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(acquireSpy).toHaveBeenCalledTimes(2);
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

    const { App } = await loadApp();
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
    expect(openedShareTargets[0]).toEqual({ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Same-server switch from Shared B to Shared A opens grant A AND preserves Workspace perspective!
    const sharedATab = screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a').closest('[role="tab"]')!;
    fireEvent.click(sharedATab);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
    expect(openedShareTargets[1]).toEqual({ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_a' });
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

    const { App } = await loadApp();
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

    const { App } = await loadApp();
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
    expect(openedShareTargets).toEqual([{ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' }]);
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

    const { App } = await loadApp();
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

    const { App } = await loadApp();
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
    expect(openedShareTargets).toEqual([{ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' }]);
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

    const { App } = await loadApp();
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

    const { App } = await loadApp();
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
    expect(openedShareTargets).toEqual([{ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' }]);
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

    const { App } = await loadApp();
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
      resetAllAppSingletonsForTests();
      vi.clearAllMocks();
      localStorage.clear();
      sessionStorage.clear();
      resetSessionTabsTransientStateForTests();
      resetAggregateWsPoolForTests();
      resetNavDebugForTests();
      wsInstances.length = 0;
    cloudDocsMainChatSnapshots.length = 0;
    useRealUsePref.enabled = false;
      serverPrefs.clear();
    nativePreferencesState.clear();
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

      const { App } = await loadApp();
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
      expect(openedShareTargets).toEqual([{ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' }]);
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

    const { App } = await loadApp();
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
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' },
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' },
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

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('Session unavailable')).toBeTruthy();
    });
    expect(openedShareTargets).toEqual([]);
  }, 15_000);

  it('restores saved main session and open sub-session windows when returning from empty, degraded, or active Workspace back to same owned server', async () => {
    const now = Date.now();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    subSessionsByServerState.set('srv-1', [
      {
        id: 'sub-alpha-1',
        server_id: 'srv-1',
        type: 'claude-code',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'claude-code-sdk',
        provider_session_id: null,
        cwd: '/tmp/alpha',
        label: 'Worker 1',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_alpha_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ]);
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-alpha-1']));
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_other', serverName: 'k1-srv', label: 'Alpha Other', project: 'alpha-other', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-1', sessionName: 'deck_missing_srv1', serverName: 'k1-srv', label: 'Missing', project: 'missing', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-1')!.emitMessage({ type: 'session.event', event: 'connected' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
    });

    // 1) Active aggregate tab on the same server (deck_alpha_other) -> click srv-1 -> restores deck_alpha_brain + sub-alpha-1
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_brain');

    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();

    // 2) Degraded missing tab on the same server -> click srv-1 -> restores deck_alpha_brain + sub-alpha-1
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    const missingTab = (await screen.findByTestId('workspace-tab-server-srv-1::deck_missing_srv1')).closest('[role="tab"]')!;
    fireEvent.click(missingTab);
    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();

    // 3) Empty Workspace (activeSession === null, + New Session empty state) -> click srv-1 -> restores deck_alpha_brain + sub-alpha-1
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    for (const tabKey of ['srv-1::deck_alpha_other', 'srv-1::deck_missing_srv1']) {
      const tab = screen.getByTestId(`workspace-tab-server-${tabKey}`).closest('[role="tab"]')!;
      fireEvent.contextMenu(tab, { clientX: 40, clientY: 20 });
      fireEvent.click(await screen.findByTestId(`tab-ctx-workspace-remove-${tabKey}`));
    }
    await waitFor(() => {
      expect(screen.getByTestId('workspace-empty-state')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();
  }, 15_000);

  it('restores uncached and cached target owned servers with sub-windows and preserves outgoing server saved session across aggregate tab switches', async () => {
    const now = Date.now();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    subSessionsByServerState.set('srv-2', [
      {
        id: 'sub-decoy-1',
        server_id: 'srv-2',
        type: 'codex-sdk',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        provider_session_id: null,
        cwd: '/tmp/decoy',
        label: 'Decoy Worker',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_decoy_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ]);
    localStorage.setItem('rcc_session', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-2', 'deck_decoy_brain');
    localStorage.setItem('rcc_open_subs_deck_decoy_brain', JSON.stringify(['sub-decoy-1']));

    // Delay srv-2 REST session response slightly to prove uncached cross-server switch restores after async load
    const origFetch = fetchMock.getMockImplementation()!;
    let resolveDelayedSrv2!: () => void;
    const delayedSrv2Gate = new Promise<void>((r) => { resolveDelayedSrv2 = r; });
    let holdSrv2FirstRest = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (holdSrv2FirstRest && url.includes('/api/server/srv-2/sessions')) {
        holdSrv2FirstRest = false;
        await delayedSrv2Gate;
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });

    // Enter Workspace -> clicks srv-1::deck_alpha_brain -> then switch to srv-2::deck_beta_brain
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    const betaTab = (await screen.findByTestId('workspace-tab-server-srv-2::deck_beta_brain')).closest('[role="tab"]')!;
    fireEvent.click(betaTab);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });

    // Clicking tabs in Workspace Aggregate must NOT overwrite standalone saved sessions of srv-1 or srv-2
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
    expect(localStorage.getItem('rcc_session_srv-2')).toBe('deck_decoy_brain');

    // Switch back to srv-1 from Workspace Aggregate (while underlying server is srv-2) -> restores deck_alpha_other!
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();

    // Re-enter Workspace (returns to last active Workspace tab deck_beta_brain), then switch back to alphaTab
    // and clear srv-2 cache so next switch tests uncached async REST arrival after leaving Workspace Aggregate
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    const alphaTab = (await screen.findByTestId('workspace-tab-server-srv-1::deck_alpha_brain')).closest('[role="tab"]')!;
    fireEvent.click(alphaTab);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    localStorage.removeItem('rcc_cached_sessions_srv-2');

    holdSrv2FirstRest = true;
    fireEvent.click(screen.getByRole('button', { name: 'mini' }));
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session.event', event: 'connected' });
    });
    resolveDelayedSrv2();

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-decoy-1').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
  }, 15_000);

  it('recovers saved session when startup Workspace auto-exits due to empty persisted items', async () => {
    const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: { version: 1, items: [] },
      t: Date.now(),
    }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();
  }, 15_000);

  it('restores shared server remembered session and sub-windows when returning from Workspace Aggregate while keeping share boundaries', async () => {
    const now = Date.now();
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
    localStorage.setItem('rcc_shared_session_srv-shared', 'deck_shared_saved');
    localStorage.setItem('rcc_open_subs_deck_shared_saved', JSON.stringify(['sub-shared-1']));

    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: Record<string, unknown> } : { target: {} };
        const target = body.target;
        openedShareTargets.push(target);
        if (target.kind === 'server') {
          return makeJsonResponse({
            server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
            target: { kind: 'server', serverId: 'srv-shared' },
            coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-srv'] },
            sessions: [
              { sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' },
              { sessionName: 'deck_shared_saved', title: 'Shared Saved', state: 'idle', agentType: 'claude-code' },
            ],
            subSessions: [
              {
                subSessionId: 'sub-shared-1',
                sessionName: 'deck_sub_sub-shared-1',
                parentSessionName: 'deck_shared_saved',
                title: 'Shared Worker',
                state: 'idle',
                agentType: 'claude-code',
                runtimeType: 'transport',
              },
            ],
          });
        }
      }
      return origFetch(input, init);
    });

    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Open srv-shared once so lastSharedEntryIdByServerRef prefers entry-srv
    fireEvent.click(await screen.findByRole('button', { name: 'Partner Box' }));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_saved').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-shared-1').getAttribute('data-visible')).toBe('true');
    });

    // Enter Workspace -> opens deck_shared_b (must NOT clobber rcc_shared_session_srv-shared or entry-srv preference)
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    const sharedBTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
    fireEvent.click(sharedBTab);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_shared_session_srv-shared')).toBe('deck_shared_saved');

    // Return from Workspace to Partner Box -> exits Workspace, opens entry-srv with deck_shared_saved + sub-shared-1
    fireEvent.click(screen.getByRole('button', { name: 'Partner Box' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_saved').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-shared-1').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();

    // Also switch from srv-1 Workspace tab straight to Partner Box -> still restores entry-srv & deck_shared_saved
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    const alphaTab = (await screen.findByTestId('workspace-tab-server-srv-1::deck_alpha_brain')).closest('[role="tab"]')!;
    fireEvent.click(alphaTab);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Partner Box' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_saved').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('still shows + New Session empty state when switching from Workspace Aggregate to a server with zero navigable sessions', async () => {
    const now = Date.now();
    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({
          servers: [
            { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
            { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now },
            { id: 'srv-empty', name: 'empty-box', status: 'online', lastHeartbeatAt: now, createdAt: now },
          ],
        });
      }
      if (url.includes('/api/server/srv-empty/sessions')) {
        return makeJsonResponse({ sessions: [] });
      }
      if (url.includes('/api/server/srv-empty/sub-sessions')) {
        return makeJsonResponse({ subSessions: [] });
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    });

    fireEvent.click(screen.getByRole('button', { name: 'empty-box' }));
    const emptyWs = wsInstances.find((w) => w.serverId === 'srv-empty');
    if (emptyWs) {
      act(() => {
        emptyWs.emitMessage({ type: 'session_list', sessions: [] });
      });
    }

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByText('+ New Session')).toBeTruthy();
    });
  }, 15_000);

  it('supports mobile dropdown return and explicit Jump to Server from Workspace without losing prior server state', async () => {
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    localStorage.setItem('rcc_session', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-2', 'deck_decoy_brain');

    const { App } = await loadApp();
    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Mobile dropdown click back to k1-srv exits Workspace and restores deck_alpha_other
    const mobileBtn = container.querySelector<HTMLButtonElement>('.mobile-server-btn')!;
    fireEvent.click(mobileBtn);
    const mobileK1Btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.mobile-server-menu-server'))
      .find((btn) => btn.querySelector('.mobile-server-menu-name')?.textContent === 'k1-srv')!;
    fireEvent.click(mobileK1Btn);

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });

    // Re-enter Workspace and explicitly Jump to Server on srv-2::deck_beta_brain -> opens deck_beta_brain while keeping srv-1 saved session intact
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    const liveBetaTab = (await screen.findByTestId('workspace-tab-server-srv-2::deck_beta_brain')).closest('[role="tab"]')!;
    fireEvent.contextMenu(liveBetaTab, { clientX: 40, clientY: 20 });
    fireEvent.click(await screen.findByTestId('tab-ctx-workspace-jump-srv-2::deck_beta_brain'));

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
  }, 15_000);

  it('exits Workspace degraded state on a main-only shared server when selecting that server and restores accessible grant while isolating revoked grant', async () => {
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
    sharedOpenOverrides.set('deck_shared_b', async () => makeJsonResponse({ error: 'share_revoked' }, 403));
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await loadApp();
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

    fireEvent.click(screen.getByRole('button', { name: 'Partner Box' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
    expect(screen.queryByTestId('session-pane-deck_shared_b')).toBeNull();
    expect(screen.queryByText('+ New Session')).toBeNull();
  }, 15_000);

  it('preserves leaving server saved session during shared 403 fallback recursion out of Workspace Aggregate', async () => {
    const now = Date.now();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    localStorage.setItem('rcc_session', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');

    sharedEntriesState.push(
      {
        id: 'entry-a',
        shareId: 'sh-a',
        role: 'viewer',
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
    sharedOpenOverrides.set('deck_shared_b', async () => makeJsonResponse({ error: 'share_revoked' }, 403));

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // Click Partner Box -> tries participant entry-b first, hits 403 share_revoked, falls back recursively to entry-a
    fireEvent.click(screen.getByRole('button', { name: 'Partner Box' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
    expect(openedShareTargets).toEqual([
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' },
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_a' },
    ]);
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // Return to srv-1 -> must restore deck_alpha_other, NOT deck_alpha_brain!
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('exits Workspace Aggregate and restores saved main session and sub-windows via keyboard server quick-switch for current server', async () => {
    const now = Date.now();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    subSessionsByServerState.set('srv-1', [
      {
        id: 'sub-alpha-1',
        server_id: 'srv-1',
        type: 'claude-code',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'claude-code-sdk',
        provider_session_id: null,
        cwd: '/tmp/alpha',
        label: 'Worker 1',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_alpha_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ]);
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-alpha-1']));
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_other', serverName: 'k1-srv', label: 'Alpha Other', project: 'alpha-other', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-1')!.emitMessage({ type: 'session.event', event: 'connected' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
    });

    // Enter Workspace Aggregate -> active tab is srv-1::deck_alpha_other while current underlying server is still srv-1
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });

    // Press Meta+1 while in Workspace Aggregate: stays in Workspace Aggregate (aria-pressed="true")
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Press Meta+2 (server quick-switch for slot #2 = k1-srv / current underlying server)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', metaKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.queryByText('+ New Session')).toBeNull();
  }, 15_000);

  it('opens Workspace Aggregate windows from external notifications (main, quote, and delayed cross-server sub-session) while keeping internal jumps and unlisted targets isolated', async () => {
    const now = Date.now();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    srv2SessionsState.push(
      { name: 'deck_beta_unlisted', project_name: 'beta-unlisted', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Beta Unlisted' },
    );
    localStorage.setItem('rcc_session', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    });

    // 1. Internal deck:navigate (no preferWorkspaceAggregate) stays in single-server view.
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-1', session: 'deck_alpha_brain' },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');

    // Switch back to deck_alpha_other in single-server view and remember it.
    fireEvent.click(screen.getByText('Alpha Other'));
    await waitFor(() => {
      expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
    });

    // 2. External notification (preferWorkspaceAggregate: true) for pinned same-server main session with quote -> enters Workspace without polluting rcc_session_srv-1.
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-1', session: 'deck_alpha_brain', quote: 'build failure', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-pending-prefill')).toContain('> build failure');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // 3. External notification for cross-server sub-session whose srv-2 subSessions hydrate AFTER switch -> stays in Workspace parent tab + opens sub-session window.
    let resolveSrv2Subs!: (res: Response) => void;
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/server/srv-2/sub-sessions')) {
        return new Promise<Response>((resolve) => {
          resolveSrv2Subs = resolve;
        });
      }
      return baseFetch(input, init);
    });
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-2', session: 'deck_sub_beta1', quote: 'sub quote', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session.event', event: 'connected' });
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(typeof resolveSrv2Subs).toBe('function');
    });
    const srv2SubsPayload = [
      {
        id: 'beta1',
        server_id: 'srv-2',
        type: 'codex-sdk',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        provider_session_id: null,
        cwd: '/tmp/beta',
        label: 'Beta Sub',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_beta_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ];
    subSessionsByServerState.set('srv-2', srv2SubsPayload);
    fetchMock.mockImplementation(baseFetch);
    act(() => {
      resolveSrv2Subs(makeJsonResponse({ subSessions: srv2SubsPayload }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-beta1').getAttribute('data-visible')).toBe('true');
      expect(screen.getByTestId('subsession-window-beta1').getAttribute('data-pending-prefill')).toContain('> sub quote');
    });

    // 4. External notification for an UNLISTED session -> exits Workspace cleanly into single-server view.
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-2', session: 'deck_beta_unlisted', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_beta_unlisted').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('routes Live Activity / Widget proOpenSession, Watch openSession, and external imcodes:// deep links into Workspace Aggregate when pinned and falls back to single server when unlisted', async () => {
    const now = Date.now();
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

    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    srv2SessionsState.push(
      { name: 'deck_beta_unlisted', project_name: 'beta-unlisted', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Beta Unlisted' },
    );
    subSessionsByServerState.set('srv-2', [
      {
        id: 'beta-w1',
        server_id: 'srv-2',
        type: 'codex-sdk',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        provider_session_id: null,
        cwd: '/tmp/beta',
        label: 'Beta Worker',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_beta_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ]);
    localStorage.setItem('rcc_session', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
      expect(proEventListeners.has('proOpenSession')).toBe(true);
      expect(watchCommandHandlers.size).toBeGreaterThan(0);
      expect(appUrlListeners.size).toBeGreaterThan(0);
    });

    // 1. Live Activity / Widget proOpenSession targeting pinned cross-server sub-session -> enters Workspace + opens sub-window.
    act(() => {
      proEventListeners.get('proOpenSession')?.({ serverId: 'srv-2', sessionName: 'deck_sub_beta-w1' });
    });
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session.event', event: 'connected' });
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({
        type: 'subsession.list',
        subSessions: subSessionsByServerState.get('srv-2'),
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-workspace-entry').className).toContain('active');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('subsession-window-beta-w1').getAttribute('data-visible')).toBe('true');
    });

    // 2. Unlisted deep link imcodes:// -> exits Workspace to single-server view with raw prefill intact.
    act(() => {
      for (const listener of appUrlListeners) {
        listener({ url: 'imcodes://open?action=session&serverId=srv-2&session=deck_beta_unlisted&prefill=single%20server%20check' });
      }
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-workspace-entry').className).not.toContain('active');
      expect(screen.getByTestId('session-pane-deck_beta_unlisted').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_unlisted').getAttribute('data-pending-prefill')).toBe('single server check');
    });

    // 3. Pinned cross-server imcodes:// deep link from single-server view -> enters Workspace + preserves prefill.
    act(() => {
      for (const listener of appUrlListeners) {
        listener({ url: 'imcodes://open?action=session&serverId=srv-1&session=deck_alpha_brain&prefill=from%20deeplink' });
      }
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-workspace-entry').className).toContain('active');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-pending-prefill')).toBe('from deeplink');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // 4. Exit Workspace via server click, then Watch openSession targeting pinned srv-2/deck_beta_brain -> enters Workspace.
    fireEvent.click(screen.getByTitle('k1-srv'));
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-workspace-entry').className).not.toContain('active');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
    act(() => {
      for (const handler of watchCommandHandlers) {
        handler({ action: 'openSession', serverId: 'srv-2', sessionName: 'deck_beta_brain' });
      }
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-workspace-entry').className).toContain('active');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
  }, 15_000);

  it('routes Global Task Mode jumps into Workspace Aggregate with taskQuote preserved when pinned, and returns to single server when unlisted', async () => {
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    localStorage.setItem('rcc_session', 'deck_alpha_other');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });

    // Open Task Mode, then jump to pinned cross-server session -> dismisses Task Mode, enters Workspace, preserves taskQuote.
    fireEvent.click(screen.getAllByRole('button', { name: 'Task Mode' })[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('global-task-mode')).toBeTruthy();
      expect(typeof taskModeHandlers.onJumpToSession).toBe('function');
    });
    act(() => {
      taskModeHandlers.onJumpToSession?.('srv-2', 'deck_beta_brain', { title: 'Pinned Task Title' });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('global-task-mode')).toBeNull();
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-task-quote')).toContain('Pinned Task Title');
    });

    // Re-open Task Mode and jump to unlisted session while Workspace is active -> exits Workspace into single-server view with taskQuote preserved.
    fireEvent.click(screen.getAllByRole('button', { name: 'Task Mode' })[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('global-task-mode')).toBeTruthy();
    });
    act(() => {
      taskModeHandlers.onJumpToSession?.('srv-1', 'deck_alpha_other', { title: 'Unlisted Task Title' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-task-quote')).toContain('Unlisted Task Title');
    });
  }, 15_000);

  it('routes external openings of shared Workspace targets through share authorization and fails closed when share access is revoked', async () => {
    const now = Date.now();
    sharedEntriesState.push({
      id: 'share-agg-main',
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

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Authorized external notification targeting shared Workspace item -> opens via /api/shares/open inside Workspace.
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_main', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(openedShareTargets.some((t) => t.kind === 'main' && t.sessionName === 'deck_shared_main')).toBe(true);
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
    });

    // 2. Revoked grant (removed from sharedEntriesState + 403 fallback) -> fails closed inside degraded Workspace and subsequent taps make zero /api/shares/open calls.
    sharedEntriesState.length = 0;
    sharedOpenOverrides.set('deck_shared_main', async () => makeJsonResponse({ error: 'share_revoked' }, 403));

    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_main', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getAllByText('Session unavailable').length).toBeGreaterThan(0);
    });

    // Subsequent tap after share removal/denial must fail closed synchronously with zero extra /api/shares/open requests.
    const opensAfterRevocation = openedShareTargets.length;
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    });
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_shared_main', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getAllByText('Session unavailable').length).toBeGreaterThan(0);
    });
    expect(openedShareTargets.length).toBe(opensAfterRevocation);
  }, 15_000);

  it('numbers Workspace as #1 and servers #2/#3 in ServerIconBar, cycles via Alt+I/Alt+K, and quick-switches via Cmd+1..3 (including empty Workspace & 1-server toggle)', async () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-ws-1', username: 'k1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('server-icon-seq-workspace').textContent).toBe('1');
        expect(screen.getByTestId('server-icon-seq-srv-1').textContent).toBe('2');
        expect(screen.getByTestId('server-icon-seq-srv-2').textContent).toBe('3');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      // Alt+I (serverPrev) from 1st unfolded server (srv-1) enters Workspace Aggregate
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });

      // Alt+K (serverNext) from Workspace enters 1st unfolded server (srv-1), then Alt+K enters srv-2, then Alt+K wraps into Workspace
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
      });

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });

      // Alt+I from Workspace wraps to last server (srv-2)
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
      });

      // Meta+1 enters Workspace directly, Meta+2 switches to srv-1, Meta+3 switches to srv-2
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', metaKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', metaKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      // Ctrl+W (macOS secondary serverPrev) from srv-1 also enters Workspace cleanly
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });

      // Ctrl+S (macOS secondary serverNext) exits Workspace back to srv-1
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 20_000);

  it('exits Workspace cleanly via Alt+K and Alt+I while an aggregate shared tab open is still pending, without stale resolution stealing focus', async () => {
    const now = Date.now();
    sharedEntriesState.push({
      id: 'grant-shared-server',
      shareId: 'sh-srv',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-shared' },
      targetLabel: 'Partner Box',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared Main', project: 'shared-main', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
        ],
      },
      t: now,
    }));

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-ws-1', username: 'k1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const shareOpenResolvers: Array<(resp: Response) => void> = [];
    sharedOpenOverrides.set('server:srv-shared', () => new Promise<Response>((resolve) => {
      shareOpenResolvers.push(resolve);
    }));

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-seq-workspace').textContent).toBe('1');
      expect(screen.getByTestId('server-icon-seq-srv-1').textContent).toBe('2');
      expect(screen.getByTestId('server-icon-seq-srv-2').textContent).toBe('3');
      expect(screen.getByTestId('server-icon-seq-srv-shared').textContent).toBe('4');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Part A: Enter Workspace (defaults to first item: shared tab deck_shared_main, in-flight & delayed),
    // then press Alt+K -> must step to owned server srv-1 (slot #2), NOT wrap back to Workspace!
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(openedShareTargets.some((t) => t.kind === 'server' && t.serverId === 'srv-shared')).toBe(true);
      expect(shareOpenResolvers.length).toBe(1);
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Stale delayed Workspace shared open resolves late -> must NOT revive Workspace or switch to srv-shared
    await act(async () => {
      shareOpenResolvers[0]!(makeJsonResponse({
        target: { kind: 'server', serverId: 'srv-shared' },
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['grant-shared-server'],
          primaryShareId: 'grant-shared-server',
          authorizedAt: now,
        },
        sessions: [{
          sessionName: 'deck_shared_main',
          title: 'Shared Main',
          agentType: 'claude-code',
          state: 'idle',
        }],
        subSessions: [],
      }));
      await Promise.resolve();
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');

    // Part B: Enter Workspace again while deck_shared_main is delayed, then press Alt+I (serverPrev) ->
    // must exit Workspace directly to the last unfolded rail server (shared server srv-shared, slot #4),
    // superseding the aggregate request with preserveAggregateView: false.
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(shareOpenResolvers.length).toBe(2);
    });

    const opensBeforeAltI = openedShareTargets.length;
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(openedShareTargets.length).toBeGreaterThan(opensBeforeAltI);
      expect(shareOpenResolvers.length).toBe(3);
    });

    // Resolve the stale aggregate open first -> must NOT revive Workspace or override the newer shared-server open
    await act(async () => {
      shareOpenResolvers[1]!(makeJsonResponse({
        target: { kind: 'server', serverId: 'srv-shared' },
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['grant-shared-server'],
          primaryShareId: 'grant-shared-server',
          authorizedAt: now,
        },
        sessions: [{
          sessionName: 'deck_shared_main',
          title: 'Shared Main',
          agentType: 'claude-code',
          state: 'idle',
        }],
        subSessions: [],
      }));
      await Promise.resolve();
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');

    // Now resolve the authoritative non-aggregate shared-server open -> stays outside Workspace on srv-shared
    await act(async () => {
      shareOpenResolvers[2]!(makeJsonResponse({
        target: { kind: 'server', serverId: 'srv-shared' },
        server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['grant-shared-server'],
          primaryShareId: 'grant-shared-server',
          authorizedAt: now,
        },
        sessions: [{
          sessionName: 'deck_shared_main',
          title: 'Shared Main',
          agentType: 'claude-code',
          state: 'idle',
        }],
        subSessions: [],
      }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_shared_main').getAttribute('data-active')).toBe('true');
    });
  }, 20_000);

  it('keeps a single active server WsClient while syncing non-active aggregate tab busy/idle states via BRAIN_STATE and snapshotting outgoing live idle state on switch', async () => {
    srv1SessionsState.length = 0;
    srv1SessionsState.push(
      { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code', state: 'running', label: 'Alpha' },
    );

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Live active server WS reports deck_alpha_brain transitioned running -> idle
    await act(async () => {
      wsInstances[wsInstances.length - 1]!.emitMessage({
        type: 'session.idle',
        session: 'deck_alpha_brain',
        project: 'alpha',
      });
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain')).toBeTruthy();
    });

    // Only srv-1 has an active WsClient (never srv-2)
    expect(wsInstances.filter((w) => !w.disconnected).map((w) => w.serverId)).toEqual(['srv-1']);

    // Simulate incoming globalTaskModeStore snapshot + live BRAIN_STATE frames for non-active srv-2
    await act(async () => {
      (globalTaskModeStore as unknown as {
        handleServerFrame: (frame: unknown) => void;
      }).handleServerFrame({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 1000,
        servers: [
          { id: 'srv-1', name: 'k1-srv', online: true, accessScope: 'owner' },
          { id: 'srv-2', name: 'mini', online: true, accessScope: 'owner' },
        ],
        brains: [
          { serverId: 'srv-1', serverName: 'k1-srv', serverOnline: true, sessionName: 'deck_alpha_brain', projectName: 'alpha', label: 'Alpha', state: 'running', agentType: 'claude-code', accessScope: 'owner' },
          { serverId: 'srv-2', serverName: 'mini', serverOnline: true, sessionName: 'deck_beta_brain', projectName: 'beta', label: 'Beta', state: 'running', agentType: 'codex-sdk', accessScope: 'owner' },
        ],
        tasks: [],
        stats: null,
      });
    });

    await waitFor(() => {
      const betaDot = screen.getByTestId('workspace-tab-status-srv-2::deck_beta_brain');
      expect(betaDot.classList.contains('is-busy')).toBe(true);
      expect(betaDot.closest('.tab')?.classList.contains('busy')).toBe(true);
    });

    // Live BRAIN_STATE transitions non-active srv-2 running -> idle -> marquee bar clears without opening srv-2 WS
    await act(async () => {
      (globalTaskModeStore as unknown as {
        handleServerFrame: (frame: unknown) => void;
      }).handleServerFrame({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
        serverId: 'srv-2',
        sessionName: 'deck_beta_brain',
        state: 'idle',
        ts: 2000,
      });
    });

    await waitFor(() => {
      const betaDot = screen.getByTestId('workspace-tab-status-srv-2::deck_beta_brain');
      expect(betaDot.classList.contains('is-busy')).toBe(false);
      expect(betaDot.closest('.tab')?.classList.contains('busy')).toBe(false);
      expect(betaDot.closest('.tab')?.classList.contains('idle')).toBe(true);
    });
    expect(wsInstances.filter((w) => !w.disconnected).map((w) => w.serverId)).toEqual(['srv-1']);

    // In Aggregate Workspace, switching to srv-2 parks srv-1 warm inside AggregateWsPool (bounded LRU)
    // instead of cold-disconnecting it, while keeping Alpha's snapshotted idle state cleanly.
    await act(async () => {
      (globalTaskModeStore as unknown as {
        handleServerFrame: (frame: unknown) => void;
      }).handleServerFrame({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
        state: 'idle',
        ts: 2001,
      });
    });

    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    expect(wsInstances.filter((w) => !w.disconnected).map((w) => w.serverId)).toEqual(['srv-1', 'srv-2']);
    const alphaDotAfterSwitch = screen.getByTestId('workspace-tab-status-srv-1::deck_alpha_brain');
    expect(alphaDotAfterSwitch.classList.contains('is-busy')).toBe(false);
    expect(alphaDotAfterSwitch.closest('.tab')?.classList.contains('busy')).toBe(false);
  }, 20_000);

  it('keeps Aggregated Workbench active when opening parented, unparented, or cross-server sub-sessions via deck:navigate, while exiting on unpinned main sessions', async () => {
    const now = Date.now();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    subSessionsByServerState.set('srv-1', [
      {
        id: 'alpha-1',
        server_id: 'srv-1',
        type: 'claude-code',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'claude-code-sdk',
        provider_session_id: null,
        cwd: '/tmp/alpha',
        label: 'Alpha Exec',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_alpha_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
      {
        id: 'legacy',
        server_id: 'srv-1',
        type: 'codex',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        provider_session_id: null,
        cwd: '/tmp/alpha',
        label: 'Legacy Sub',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: null,
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ]);
    subSessionsByServerState.set('srv-2', [
      {
        id: 'beta1',
        server_id: 'srv-2',
        type: 'codex',
        shell_bin: null,
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        provider_session_id: null,
        cwd: '/tmp/beta',
        label: 'Beta Worker',
        closed_at: null,
        created_at: now,
        updated_at: now,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_beta_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    ]);

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-1')!.emitMessage({ type: 'session.event', event: 'connected' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/api/server/srv-1/sub-sessions'))).toBe(true);
    });

    // Enter Aggregated Workbench
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain')).toBeTruthy();
    });

    // 1. Task Bar / chip click omitting preferWorkspaceAggregate -> stays in Aggregated Workbench and opens sub-session window
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { session: 'deck_sub_alpha-1' },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain')).toBeTruthy();
      expect(screen.getByTestId('subsession-window-alpha-1').getAttribute('data-visible')).toBe('true');
    });

    // 2. Unparented same-server sub-session (parent_session: null) -> stays attached in Aggregated Workbench
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-1', session: 'deck_sub_legacy', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain')).toBeTruthy();
      expect(screen.getByTestId('subsession-window-legacy').getAttribute('data-visible')).toBe('true');
    });

    // 3. Cross-server sub-session jump from Task Bar / audit modal -> switches aggregate tab and opens sub-session inside Aggregated Workbench
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-2', session: 'deck_sub_beta1', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session.event', event: 'connected' });
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('workspace-tab-server-srv-1::deck_alpha_brain')).toBeTruthy();
      expect(screen.getByTestId('subsession-window-beta1').getAttribute('data-visible')).toBe('true');
    });

    // 4. Negative boundary: navigating to an unpinned main session cleanly exits Aggregated Workbench
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-1', session: 'deck_alpha_other' },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
  }, 20_000);

  it('opens an unparented sub-session on an active shared-server Aggregated Workbench tab without re-opening the share or jumping tabs', async () => {
    const now = Date.now();
    sharedEntriesState.push({
      id: 'entry-srv-unparented',
      shareId: 'sh-srv-unparented',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'server', serverId: 'srv-shared' },
      targetLabel: 'Partner Box',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({
      server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
      target: { kind: 'server', serverId: 'srv-shared' },
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['entry-srv-unparented'],
        primaryShareId: 'entry-srv-unparented',
        authorizedAt: now,
      },
      sessions: [
        { sessionName: 'deck_shared_saved', title: 'Shared Saved', state: 'idle', agentType: 'claude-code' },
        { sessionName: 'deck_shared_a', title: 'Shared A', state: 'idle', agentType: 'claude-code' },
      ],
      subSessions: [
        {
          subSessionId: 'shared-legacy',
          sessionName: 'deck_sub_shared-legacy',
          parentSessionName: null,
          title: 'Shared Unparented',
          state: 'idle',
          agentType: 'claude-code',
          runtimeType: 'transport',
        },
      ],
    }));

    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Enter Aggregated Workbench and select the shared-server tab
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    const sharedTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_a')).closest('[role="tab"]')!;
    fireEvent.click(sharedTab);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    });
    expect(openedShareTargets).toHaveLength(1);

    // Click an unparented sub-session in Task Bar passing serverId + preferWorkspaceAggregate while already on that shared tab
    act(() => {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { serverId: 'srv-shared', session: 'deck_sub_shared-legacy', preferWorkspaceAggregate: true },
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('subsession-window-shared-legacy').getAttribute('data-visible')).toBe('true');
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('session-pane-deck_shared_a').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('workspace-tab-server-srv-1::deck_alpha_brain')).toBeTruthy();
    expect(openedShareTargets).toHaveLength(1);
  }, 20_000);

  it('redirects directly to Dashboard devices (bind server) page when clicking Workspace add with 0 owned servers and 0 shared entries', async () => {
    const now = Date.now();
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: { version: 1, items: [] },
      t: now,
    }));
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({ servers: [] });
      }
      return baseFetch(input, init);
    });

    const { App } = await loadApp();
    const { container } = render(<App />);

    // Initially lands on Dashboard devices tab with GettingStarted bind-server guide.
    const keysTab = await screen.findByRole('tab', { id: 'dashboard-tab-keys' }).catch(() => null)
      ?? await waitFor(() => {
        const el = container.querySelector('#dashboard-tab-keys') as HTMLElement | null;
        expect(el).toBeTruthy();
        return el!;
      });
    expect(container.querySelector('.getting-started-card')).toBeTruthy();

    // Switch Dashboard to API Keys tab first to verify add-redirect forces switch back to devices tab.
    fireEvent.click(keysTab);
    await waitFor(() => {
      expect(container.querySelector('#dashboard-tab-keys')?.getAttribute('aria-selected')).toBe('true');
    });

    // Enter Aggregated Workbench (empty state).
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('workspace-empty-state')).toBeTruthy();
    });

    // Click empty-state "+ Add sessions" CTA -> exits Workspace, skips empty picker modal, lands on Dashboard devices tab (<GettingStarted />).
    fireEvent.click(screen.getByTestId('workspace-empty-add-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('.getting-started-card')).toBeTruthy();
    });
    expect(screen.queryByTestId('workspace-picker-overlay')).toBeNull();

    // Switch back to keys, re-enter Workspace, and click top bar "+ Add sessions" button -> also redirects to devices tab.
    fireEvent.click(container.querySelector('#dashboard-tab-keys')!);
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    const topAddBtn = await screen.findByTestId('workspace-add-session-btn');
    fireEvent.click(topAddBtn);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('.getting-started-card')).toBeTruthy();
    });
    expect(screen.queryByTestId('workspace-picker-overlay')).toBeNull();
  }, 20_000);

  it('still opens WorkspaceSessionPickerModal when 0 owned servers exist but an active non-denied shared entry is available', async () => {
    const now = Date.now();
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    sharedEntriesState.push({
      id: 'entry-only-share',
      shareId: 'sh-only',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'main', sessionName: 'deck_shared_a' },
      targetLabel: 'Shared A',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: { version: 1, items: [] },
      t: now,
    }));
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({ servers: [] });
      }
      return baseFetch(input, init);
    });

    const { App } = await loadApp();
    const { container } = render(<App />);

    await waitFor(() => {
      expect(container.querySelector('#dashboard-tab-devices')).toBeTruthy();
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-empty-add-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('workspace-empty-add-btn'));
    expect(await screen.findByTestId('workspace-picker-overlay')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-item-srv-shared-deck_shared_a')).toBeTruthy();
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
  }, 20_000);

  it('redirects to bind-server page when 0 owned servers exist and the only shared entry is denied, and avoids premature redirect while /api/shares is loading', async () => {
    const now = Date.now();
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');

    // Case A: Only shared entry fails with 403 -> deniedSharedEntryIds contains it -> clicking add redirects to Dashboard devices tab.
    sharedEntriesState.push({
      id: 'entry-denied',
      shareId: 'sh-denied',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'main', sessionName: 'deck_shared_denied' },
      targetLabel: 'Denied Share',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    sharedOpenOverrides.set('deck_shared_denied', async () => makeJsonResponse({ error: 'Share access denied' }, 403));
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_denied', serverName: 'Partner Box', label: 'Denied Share', project: 'denied', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({ servers: [] });
      }
      return baseFetch(input, init);
    });

    const { App } = await loadApp();
    const firstRender = render(<App />);

    // Enter Workspace -> auto-opens denied share -> 403 puts entry-denied into deniedSharedEntryIds
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(openedShareTargets.length).toBeGreaterThanOrEqual(1);
    });
    // Click top bar + Add sessions -> all shared entries are denied and 0 owned servers -> redirects to Dashboard devices tab showing GettingStarted alongside denied entry
    fireEvent.click(await screen.findByTestId('workspace-add-session-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(firstRender.container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
      expect(firstRender.container.querySelector('.getting-started-card')).toBeTruthy();
    });
    expect(firstRender.container.querySelector('#dashboard-tabpanel-devices')?.textContent).toContain('Denied Share');
    expect(screen.queryByTestId('workspace-picker-overlay')).toBeNull();
    firstRender.unmount();
    cleanup();

    // Case A2: Only shared whole-server entry returns 403 -> denied shared server remains listed in unifiedServers/ServerIconBar,
    // yet Workspace add still redirects to Dashboard devices tab with GettingStarted visible.
    resetMemoryCachesForSimulatedReload();
    wsInstances.length = 0;
    cloudDocsMainChatSnapshots.length = 0;
    useRealUsePref.enabled = false;
    sharedEntriesState.length = 0;
    openedShareTargets.length = 0;
    sharedOpenOverrides.clear();
    sharedEntriesState.push({
      id: 'entry-server-denied',
      shareId: 'sh-srv-denied',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      target: { kind: 'server', serverId: 'srv-shared' },
      targetLabel: 'Partner Box',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    sharedOpenOverrides.set('server:srv-shared', async () => makeJsonResponse({ error: 'Share access denied' }, 403));
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'Partner Box', label: 'Shared A', project: 'shared-a', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));
    const { App: AppSrvDenied } = await loadApp();
    const srvDeniedRender = render(<AppSrvDenied />);
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(openedShareTargets.length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getAllByRole('button', { name: 'Partner Box' }).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(await screen.findByTestId('workspace-add-session-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(srvDeniedRender.container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
      expect(srvDeniedRender.container.querySelector('.getting-started-card')).toBeTruthy();
    });
    expect(screen.getAllByRole('button', { name: 'Partner Box' }).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('workspace-picker-overlay')).toBeNull();
    srvDeniedRender.unmount();
    cleanup();

    // Case B: While /api/shares is still pending (sharedEntriesLoaded=false), clicking add does not jump prematurely;
    // once /api/shares resolves empty, the empty picker closes and redirects to bind-server page.
    resetMemoryCachesForSimulatedReload();
    wsInstances.length = 0;
    cloudDocsMainChatSnapshots.length = 0;
    useRealUsePref.enabled = false;
    sharedEntriesState.length = 0;
    let resolveShares!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({ servers: [] });
      }
      if (url.endsWith('/api/shares')) {
        return await new Promise<Response>((resolve) => {
          resolveShares = resolve;
        });
      }
      return baseFetch(input, init);
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: { version: 1, items: [] },
      t: now,
    }));

    const { App: App2 } = await loadApp();
    const secondRender = render(<App2 />);
    await waitFor(() => {
      expect(secondRender.container.querySelector('#dashboard-tab-devices')).toBeTruthy();
    });
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    fireEvent.click(await screen.findByTestId('workspace-empty-add-btn'));

    // Still loading /api/shares -> stays in Workspace with picker open (no premature redirect)
    expect(await screen.findByTestId('workspace-picker-overlay')).toBeTruthy();
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');

    // Finish /api/shares with empty list -> closes empty picker and jumps to Dashboard devices (<GettingStarted />)
    act(() => {
      resolveShares(makeJsonResponse({ entries: [] }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('workspace-picker-overlay')).toBeNull();
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(secondRender.container.querySelector('#dashboard-tab-devices')?.getAttribute('aria-selected')).toBe('true');
      expect(secondRender.container.querySelector('.getting-started-card')).toBeTruthy();
    });
  }, 20_000);

  it('deterministically restores the exact last Workspace tab after killing and reopening the app across owned, offline/missing, and async shared tabs', async () => {
    const now = Date.now();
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
    srv1SessionsState.push(
      { name: 'deck_alpha_extra', project_name: 'alpha-extra', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Extra' },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
          { serverId: 'srv-1', sessionName: 'deck_alpha_extra', serverName: 'k1-srv', label: 'Alpha Extra', project: 'alpha-extra', agentType: 'claude-code', addedAt: 3 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 4 },
        ],
      },
      t: now,
    }));

    // Seed stale single-server localStorage pointing at tab1 (deck_alpha_brain) to simulate prior single-server memory
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');

    const { readWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
    const { App: App1 } = await loadApp();
    const first = render(<App1 />);

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1) Switch sequentially tab1 -> tab2 -> tab3 (no background events), verify immediate persistence to tab3
    const tab2Btn = await screen.findByTestId('workspace-tab-server-srv-2::deck_beta_brain');
    fireEvent.click(tab2Btn.closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    const tab3Btn = await screen.findByTestId('workspace-tab-server-srv-1::deck_alpha_extra');
    fireEvent.click(tab3Btn.closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_extra').getAttribute('data-active')).toBe('true');
    });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_alpha_extra',
    });

    // Kill & reopen App (empty URL hash & empty sessionStorage, while old rcc_server/rcc_session still point at tab1)
    first.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    resetMemoryCachesForSimulatedReload();

    const { App: App2 } = await loadApp();
    const second = render(<App2 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_extra').getAttribute('data-active')).toBe('true');
    });

    // 2) Switch back to tab2 (srv-2:deck_beta_brain), then kill & reopen while srv-2 is offline AND missing sessions!
    fireEvent.click((await screen.findByTestId('workspace-tab-server-srv-2::deck_beta_brain')).closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    second.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    srv2SessionsState.length = 0; // tab2 session missing on cold start while srv-1 is online with tab1!
    const prevFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        return makeJsonResponse({
          servers: [
            { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
            { id: 'srv-2', name: 'mini', status: 'offline', lastHeartbeatAt: now, createdAt: now },
          ],
        });
      }
      return prevFetch(input, init);
    });
    resetMemoryCachesForSimulatedReload();

    const { App: App3 } = await loadApp();
    const third = render(<App3 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      const betaTabEl = screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain').closest('[role="tab"]');
      expect(betaTabEl?.getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
    });
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_extra')).toBeNull();

    // Restore online srv-2 sessions and retry -> recovers exact remembered tab2 without jumping to alpha!
    srv2SessionsState.push(
      { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', state: 'idle', label: 'Beta' },
    );
    fetchMock.mockImplementation(prevFetch);
    fireEvent.click(await screen.findByTestId('workspace-degraded-retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });

    // 3) Switch to shared Workspace tab (srv-shared:deck_shared_b), then kill & reopen while /api/shares lags behind /api/server!
    const sharedTabBadge = await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b');
    await waitFor(() => {
      expect(sharedTabBadge.classList.contains('is-offline')).toBe(false);
    });
    fireEvent.click(sharedTabBadge.closest('[role="tab"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    third.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    openedShareTargets.length = 0;

    let resolveDelayedShares!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/shares')) {
        return await new Promise<Response>((resolve) => {
          resolveDelayedShares = resolve;
        });
      }
      return prevFetch(input, init);
    });
    resetMemoryCachesForSimulatedReload();

    const { App: App4 } = await loadApp();
    const fourth = render(<App4 />);

    // While /api/shares has NOT settled yet, serversLoaded=true is already here -> must wait, NEVER jump to deck_alpha_brain!
    await waitFor(() => {
      expect(resolveDelayedShares).toBeTypeOf('function');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_extra')).toBeNull();
    expect(
      screen.getByTestId('workspace-tab-server-srv-1::deck_alpha_brain').closest('[role="tab"]')?.getAttribute('aria-selected'),
    ).toBe('false');

    act(() => {
      resolveDelayedShares(makeJsonResponse({ entries: sharedEntriesState }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(openedShareTargets).toEqual([{ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' }]);

    // 4) Explicitly remove the remembered shared tab -> safely switches to a remaining tab and updates saved target!
    fetchMock.mockImplementation(prevFetch);
    const sharedTabEl = screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_b').closest('[role="tab"]')!;
    fireEvent.contextMenu(sharedTabEl, { clientX: 40, clientY: 20 });
    fireEvent.click(await screen.findByTestId('tab-ctx-workspace-remove-srv-shared::deck_shared_b'));
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    const { readWorkspaceAggregateLastTarget: readTargetAfterRemove } = await import('../src/workspace-aggregate.js');
    expect(readTargetAfterRemove('user-ws-1')).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
    });

    // Reopen again after removal -> must open remaining alpha, NOT deleted shared tab!
    fourth.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    resetMemoryCachesForSimulatedReload();

    const { App: App5 } = await loadApp();
    const fifth = render(<App5 />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    fifth.unmount();
    cleanup();
    sessionStorage.clear();

    // 5) Reopen with explicit URL hash outside Workspace -> honors explicit URL hash instead of forcing Workspace
    srv1SessionsState.push(
      { name: 'deck_alpha_outside', project_name: 'alpha-outside', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Outside' },
    );
    window.history.replaceState(null, '', '/#/srv-1/deck_alpha_outside');
    resetMemoryCachesForSimulatedReload();

    const { App: App6 } = await loadApp();
    const sixth = render(<App6 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_outside').getAttribute('data-active')).toBe('true');
    });
    expect(readTargetAfterRemove('user-ws-1')).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
    });
    sixth.unmount();
  }, 30_000);

  it('syncs explicit startup shared hash inside Workspace (before and after pref hydration) without polluting single-server memory and ignores stale superseded opens', async () => {
    const now = Date.now();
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
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const {
      readWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateViewActive,
    } = await import('../src/workspace-aggregate.js');

    // Case 1: Pre-stored Workspace active on srv-1/Alpha + stale single-server memory, open startup shared hash B
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');
    window.history.replaceState(null, '', '/#/srv-shared/deck_shared_b?shared=entry-b');
    resetMemoryCachesForSimulatedReload();

    const { App: App1 } = await loadApp();
    const first = render(<App1 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      expect(
        screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_b').closest('[role="tab"]')?.getAttribute('aria-selected'),
      ).toBe('true');
    });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-shared',
      sessionName: 'deck_shared_b',
    });
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // Cold kill & reopen with empty hash -> must restore deck_shared_b!
    first.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    resetMemoryCachesForSimulatedReload();

    const { App: App2 } = await loadApp();
    const second = render(<App2 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    second.unmount();
    cleanup();
    sessionStorage.clear();

    // Case 2: Delayed /api/preferences settles AFTER /api/shares/open succeeds -> post-hydration reconciles target to B
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');
    window.history.replaceState(null, '', '/#/srv-shared/deck_shared_b?shared=entry-b');
    const prevFetch = fetchMock.getMockImplementation()!;
    let resolveDelayedPref!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/api/preferences/${encodeURIComponent(WORKSPACE_AGGREGATE_PREF_KEY)}`)) {
        return await new Promise<Response>((resolve) => {
          resolveDelayedPref = resolve;
        });
      }
      return prevFetch(input, init);
    });
    resetMemoryCachesForSimulatedReload();

    const { App: App3 } = await loadApp();
    const third = render(<App3 />);
    await waitFor(() => {
      expect(resolveDelayedPref).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    // Single-server memory untouched while waiting for Workspace preference hydration
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
    });

    act(() => {
      resolveDelayedPref(makeJsonResponse({
        value: JSON.stringify({
          v: {
            version: 1,
            items: [
              { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
              { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
            ],
          },
          t: now,
        }),
      }));
    });
    await waitFor(() => {
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-shared',
        sessionName: 'deck_shared_b',
      });
    });
    third.unmount();
    cleanup();
    sessionStorage.clear();

    // Case 3: Stale async shared open cannot overwrite manual switch made before resolution
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    window.history.replaceState(null, '', '/');
    fetchMock.mockImplementation(prevFetch);
    resetMemoryCachesForSimulatedReload();

    const { App: App4 } = await loadApp();
    const fourth = render(<App4 />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    let resolveStaleShareOpen!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        return await new Promise<Response>((resolve) => {
          resolveStaleShareOpen = resolve;
        });
      }
      return prevFetch(input, init);
    });
    await act(async () => {
      window.location.hash = '#/srv-shared/deck_shared_b?shared=entry-b';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(resolveStaleShareOpen).toBeTypeOf('function');
    });
    // User manually returns to tab1 before delayed shared open resolves -> supersedes B!
    fireEvent.click((await screen.findByTestId('workspace-tab-server-srv-1::deck_alpha_brain')).closest('[role="tab"]')!);
    await waitFor(() => {
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });
    });
    act(() => {
      resolveStaleShareOpen(makeJsonResponse({
        server: { id: 'srv-shared', name: 'Partner Box', status: 'online', lastHeartbeatAt: now },
        target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['sh-b'], primaryShareId: 'sh-b' },
        sessions: [{ sessionName: 'deck_shared_b', agentType: 'claude-code', state: 'idle', title: 'Shared B' }],
        subSessions: [],
      }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
    });
    fourth.unmount();
  }, 30_000);

  it('syncs runtime hashchange/popstate Workspace navigation across owned and shared tabs without single-server leakage and exits cleanly on non-Workspace targets', async () => {
    const now = Date.now();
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
    srv1SessionsState.push(
      { name: 'deck_alpha_outside', project_name: 'alpha-outside', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Outside' },
    );
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const {
      readWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateViewActive,
    } = await import('../src/workspace-aggregate.js');

    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');
    resetMemoryCachesForSimulatedReload();

    const { App: App1 } = await loadApp();
    const first = render(<App1 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Runtime hashchange to owned cross-server Workspace tab (srv-2/deck_beta_brain)
    await act(async () => {
      window.location.hash = '#/srv-2/deck_beta_brain';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-2',
      sessionName: 'deck_beta_brain',
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');

    // Kill & reopen -> restores deck_beta_brain!
    first.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    resetMemoryCachesForSimulatedReload();

    const { App: App2 } = await loadApp();
    const second = render(<App2 />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });

    // 2. Runtime popstate to shared Workspace tab (#/srv-shared/deck_shared_b?shared=entry-b)
    await act(async () => {
      window.history.replaceState(null, '', '/#/srv-shared/deck_shared_b?shared=entry-b');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-shared',
      sessionName: 'deck_shared_b',
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');

    // Kill & reopen -> restores deck_shared_b!
    second.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    resetMemoryCachesForSimulatedReload();

    const { App: App3 } = await loadApp();
    const third = render(<App3 />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });

    // 3. Runtime hashchange to an owned session OUTSIDE Workspace -> exits Workspace & keeps Workspace memory intact
    await act(async () => {
      window.location.hash = '#/srv-1/deck_alpha_outside';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_outside').getAttribute('data-active')).toBe('true');
    });
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_outside');
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-shared',
      sessionName: 'deck_shared_b',
    });
    third.unmount();
  }, 30_000);

  it('holds remembered shared Workspace tab when first /api/shares fails with retry pending and restores it once retry succeeds', async () => {
    const now = Date.now();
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
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const {
      readWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateViewActive,
    } = await import('../src/workspace-aggregate.js');

    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-shared', sessionName: 'deck_shared_b' });
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');

    let shareCalls = 0;
    const prevFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/shares')) {
        shareCalls += 1;
        if (shareCalls === 1) {
          throw new TypeError('Failed to fetch');
        }
        return makeJsonResponse({ entries: sharedEntriesState });
      }
      return prevFetch(input, init);
    });
    resetMemoryCachesForSimulatedReload();

    const { App } = await loadApp();
    const view = render(<App />);

    // First /api/shares fails -> sharedEntriesLoaded=true AND sharedDiscoveryRetryPending=true (1500ms retry pending).
    await waitFor(() => {
      expect(shareCalls).toBe(1);
    });
    // Verify over the retry window that Alpha is NEVER auto-selected and saved target stays srv-shared::deck_shared_b!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-shared',
      sessionName: 'deck_shared_b',
    });

    // Bounded retry fires at 1500ms and succeeds -> restores shared B cleanly!
    await waitFor(() => {
      expect(shareCalls).toBe(2);
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    }, { timeout: 5_000 });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-shared',
      sessionName: 'deck_shared_b',
    });
    view.unmount();
  }, 20_000);

  it('ignores stale cross-server shared-tab markers when launching an explicit owned Workspace hash and restores that owned tab on empty reopen while keeping single-server memory isolated', async () => {
    const now = Date.now();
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
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const {
      readWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateLastTarget,
      writeWorkspaceAggregateViewActive,
    } = await import('../src/workspace-aggregate.js');
    const { rememberSharedTab } = await import('../src/shared-tab-restore.js');

    // Seed Workspace active on Alpha, single-server memory on srv-1, AND stale shared marker for srv-shared/entry-b
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_other');
    rememberSharedTab(sharedEntriesState[0]!);
    window.history.replaceState(null, '', '/#/srv-2/deck_beta_brain');
    resetMemoryCachesForSimulatedReload();

    const { App: App1 } = await loadApp();
    const first = render(<App1 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      expect(
        screen.getByTestId('workspace-tab-server-srv-2::deck_beta_brain').closest('[role="tab"]')?.getAttribute('aria-selected'),
      ).toBe('true');
    });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-2',
      sessionName: 'deck_beta_brain',
    });
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');

    // Clear sessionStorage + hash and reopen -> must restore Beta (never Alpha or Shared B)
    first.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    resetMemoryCachesForSimulatedReload();

    const { App: App2 } = await loadApp();
    const second = render(<App2 />);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
      serverId: 'srv-2',
      sessionName: 'deck_beta_brain',
    });
    expect(localStorage.getItem('rcc_server')).toBe('srv-1');
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_other');
    second.unmount();
  }, 20_000);

  it('shows waiting state instead of server_missing when reopening Workspace while /api/shares is pending or retrying, and auto-selects remembered shared tab on discovery', async () => {
    const now = Date.now();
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
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
        ],
      },
      t: now,
    }));

    const { writeWorkspaceAggregateLastTarget, writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-shared', sessionName: 'deck_shared_b' });
    localStorage.setItem('rcc_server', 'srv-2');
    localStorage.setItem('rcc_session', 'deck_decoy_brain');

    // Case A: Reopen Workspace while /api/shares is still in flight (serversLoaded=true, sharedEntriesLoaded=false).
    let resolveDelayedShares!: (res: Response) => void;
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/shares')) {
        return await new Promise<Response>((resolve) => {
          resolveDelayedShares = resolve;
        });
      }
      return baseFetch(input, init);
    });
    resetMemoryCachesForSimulatedReload();

    const { App: App1 } = await loadApp();
    const first = render(<App1 />);
    await waitFor(() => {
      expect(resolveDelayedShares).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByText(/正在连接\.\.\.|等待守护进程响应\.\.\./)).toBeTruthy();
    });
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();
    expect(screen.queryByText('Server missing')).toBeNull();
    expect(screen.queryByText('Remove from Workspace')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();

    act(() => {
      resolveDelayedShares(makeJsonResponse({ entries: sharedEntriesState }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    });
    first.unmount();
    cleanup();

    // Case B: Reopen Workspace while /api/shares failed once and sharedDiscoveryRetryPending=true.
    let shareCalls = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/shares')) {
        shareCalls += 1;
        if (shareCalls === 1) {
          throw new TypeError('Failed to fetch');
        }
        return makeJsonResponse({ entries: sharedEntriesState });
      }
      return baseFetch(input, init);
    });
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-shared', sessionName: 'deck_shared_b' });
    resetMemoryCachesForSimulatedReload();

    const { App: App2 } = await loadApp();
    const second = render(<App2 />);
    await waitFor(() => {
      expect(shareCalls).toBe(1);
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();
    expect(screen.queryByText('Server missing')).toBeNull();
    expect(screen.queryByText('Remove from Workspace')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();

    await waitFor(() => {
      expect(shareCalls).toBe(2);
      expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
    }, { timeout: 5_000 });
    second.unmount();
  }, 25_000);

  it('recovers Workspace on transient initial /api/server failure for both reopen and cold restore, and drops pending intent when returning to Dashboard', async () => {
    const now = Date.now();
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const { writeWorkspaceAggregateViewActive, writeWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
    const baseFetch = fetchMock.getMockImplementation()!;

    // Part A: Cold startup restore holds waiting state across /api/server retry without locking out restore.
    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    let serverCalls = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/server')) {
        serverCalls += 1;
        if (serverCalls === 1) {
          throw new TypeError('NetworkError when attempting to fetch resource');
        }
      }
      return baseFetch(input, init);
    });
    resetMemoryCachesForSimulatedReload();

    const { App: AppCold } = await loadApp();
    const coldView = render(<AppCold />);
    await waitFor(() => {
      expect(serverCalls).toBe(1);
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();
    expect(screen.queryByText('Server missing')).toBeNull();
    expect(screen.queryByText('Remove from Workspace')).toBeNull();

    await waitFor(() => {
      expect(serverCalls).toBe(2);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    }, { timeout: 5_000 });
    coldView.unmount();
    cleanup();

    // Part B: Reopen Workspace while initial /api/server failed once -> waits, then recovers on retry.
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    serverCalls = 0;
    resetMemoryCachesForSimulatedReload();

    const { App: AppReopen } = await loadApp();
    const reopenView = render(<AppReopen />);
    await waitFor(() => {
      expect(serverCalls).toBe(1);
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();
    expect(screen.queryByText('Server missing')).toBeNull();

    await waitFor(() => {
      expect(serverCalls).toBe(2);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    }, { timeout: 5_000 });
    reopenView.unmount();
    cleanup();

    // Part C: Leaving for Dashboard mid-wait cancels pending restore intent so later sync never pulls user back.
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    serverCalls = 0;
    resetMemoryCachesForSimulatedReload();

    const { App: AppCancel } = await loadApp();
    const cancelView = render(<AppCancel />);
    await waitFor(() => {
      expect(serverCalls).toBe(1);
      expect(screen.getByTestId('server-icon-workspace')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    });
    fireEvent.click(screen.getByTitle('Home'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      expect(cancelView.container.querySelector('#dashboard-tab-devices')).toBeTruthy();
    });

    await waitFor(() => {
      expect(serverCalls).toBe(2);
    }, { timeout: 5_000 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
    expect(cancelView.container.querySelector('#dashboard-tab-devices')).toBeTruthy();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    cancelView.unmount();
  }, 30_000);

  it('degrades missing servers and exhausted retries accurately, and clears loadServers retry timers on logout', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive, writeWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
    const baseFetch = fetchMock.getMockImplementation()!;

    // Case A: Confirmed deleted owned server (serversSynced=true, sharedEntriesLoaded=true) promptly degrades.
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-deleted', sessionName: 'deck_deleted_brain', serverName: 'Ghost', label: 'Ghost', project: 'ghost', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-deleted', sessionName: 'deck_deleted_brain' });
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_unlisted_origin');
    resetMemoryCachesForSimulatedReload();

    const { App: AppDeleted } = await loadApp();
    const deletedView = render(<AppDeleted />);
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/api/shares'))).toBe(true);
    });
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
      expect(screen.getByText('Server missing')).toBeTruthy();
      expect(screen.getByTestId('workspace-degraded-remove-btn')).toBeTruthy();
    });
    deletedView.unmount();
    cleanup();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');

    // Case B: Exhausting all bounded /api/server retries transitions from waiting to workspace-degraded-state.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let failedServerCalls = 0;
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/server')) {
          failedServerCalls += 1;
          throw new TypeError('Failed to fetch');
        }
        return baseFetch(input, init);
      });
      writeWorkspaceAggregateViewActive('user-ws-1', true);
      resetMemoryCachesForSimulatedReload();

      const { App: AppExhausted } = await loadApp();
      const exhaustedView = render(<AppExhausted />);
      await waitFor(() => {
        expect(failedServerCalls).toBe(1);
      });
      expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      await waitFor(() => {
        expect(failedServerCalls).toBe(2);
      });
      expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_600);
      });
      await waitFor(() => {
        expect(failedServerCalls).toBe(3);
      });
      expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_200);
      });
      await waitFor(() => {
        expect(failedServerCalls).toBe(4);
        expect(screen.getByTestId('workspace-degraded-state')).toBeTruthy();
        expect(screen.getByText('Server missing')).toBeTruthy();
        expect(screen.getByTestId('workspace-degraded-remove-btn')).toBeTruthy();
      });
      exhaustedView.unmount();
      cleanup();

      // Case C: Logging out while a loadServers retry timer is pending clears the timer (no post-logout /api/server call).
      let logoutServerCalls = 0;
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/server')) {
          logoutServerCalls += 1;
          throw new TypeError('Failed to fetch');
        }
        return baseFetch(input, init);
      });
      writeWorkspaceAggregateViewActive('user-ws-1', true);
      resetMemoryCachesForSimulatedReload();

      const { App: AppLogout } = await loadApp();
      const logoutView = render(<AppLogout />);
      await waitFor(() => {
        expect(logoutServerCalls).toBe(1);
      });

      const logoutBtn = await screen.findByText('Log Out');
      expect(logoutServerCalls).toBe(1);

      fireEvent.click(logoutBtn);
      await waitFor(() => {
        expect(localStorage.getItem('rcc_auth')).toBeNull();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(logoutServerCalls).toBe(1);
      logoutView.unmount();
    } finally {
      vi.useRealTimers();
    }
  }, 25_000);

  it('ignores stale pre-logout /api/server success and failure responses after re-logging in as the same user on the same endpoint', async () => {
    const now = Date.now();
    const { writeWorkspaceAggregateViewActive, writeWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
    nativeState.isNative = true;
    nativeState.platform = 'ios';
    nativeState.serverUrl = window.location.origin;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
        ],
      },
      t: now,
    }));

    const baseFetch = fetchMock.getMockImplementation()!;
    const submitNativeLogin = async (viewContainer: HTMLElement) => {
      const passwordSigninBtn = await screen.findByText('login.password_signin');
      fireEvent.click(passwordSigninBtn);
      const userInput = await waitFor(() => {
        const el = viewContainer.querySelector<HTMLInputElement>('input[autocomplete="username"]');
        expect(el).toBeTruthy();
        return el!;
      });
      const passInput = viewContainer.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!;
      fireEvent.input(userInput, { target: { value: 'k1' } });
      fireEvent.input(passInput, { target: { value: 'SecretPass123!' } });
      fireEvent.submit(userInput.closest('form')!);
    };

    // Case A: Stale delayed /api/server success arrives after logout + same-user re-login while new session has retry pending.
    localStorage.setItem('deck_server_url', window.location.origin);
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    let serverCallsA = 0;
    let resolveStaleServer1!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return makeJsonResponse({ ok: true, apiKey: 'native-routing-test-key', keyId: 'key-1', userId: 'user-ws-1' });
      }
      if (url.endsWith('/api/server')) {
        serverCallsA += 1;
        if (serverCallsA === 1) {
          return await new Promise<Response>((resolve) => {
            resolveStaleServer1 = resolve;
          });
        }
        if (serverCallsA === 2) {
          throw new TypeError('Failed to fetch');
        }
      }
      return baseFetch(input, init);
    });
    const { App: AppA } = await loadFreshColdApp();
    const viewA = render(<AppA />);
    await waitFor(() => {
      expect(resolveStaleServer1).toBeTypeOf('function');
    });
    fireEvent.click(await screen.findByText('Log Out'));
    await waitFor(() => {
      expect(localStorage.getItem('rcc_auth')).toBeNull();
    });

    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    await submitNativeLogin(viewA.container);
    await waitFor(() => {
      expect(serverCallsA).toBe(2);
      expect(screen.getByTestId('sidebar-workspace-entry').className).toContain('active');
    });

    // Late resolution of pre-logout request must NOT apply stale inventory, clear new retry, or flip synced.
    await act(async () => {
      resolveStaleServer1(makeJsonResponse({
        servers: [
          { id: 'srv-stale', name: 'Stale Box', status: 'online', lastHeartbeatAt: now, createdAt: now },
        ],
      }));
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(screen.queryByTitle('Stale Box')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_alpha_brain')).toBeNull();
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

    // New login session's retry still fires on schedule and recovers srv-1 cleanly.
    await waitFor(() => {
      expect(serverCallsA).toBe(3);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    }, { timeout: 5_000 });
    expect(screen.queryByTitle('Stale Box')).toBeNull();
    viewA.unmount();
    cleanup();

    // Case B: Stale delayed /api/server failure arrives after logout + same-user re-login while new request is in flight.
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    localStorage.setItem('deck_server_url', window.location.origin);
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-ws-1', baseUrl: window.location.origin }));
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_session');
    writeWorkspaceAggregateViewActive('user-ws-1', false);
    let serverCallsB = 0;
    let rejectStaleServer1!: (err: unknown) => void;
    let resolveFreshServer2!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return makeJsonResponse({ ok: true, apiKey: 'native-routing-test-key', keyId: 'key-1', userId: 'user-ws-1' });
      }
      if (url.endsWith('/api/server')) {
        serverCallsB += 1;
        if (serverCallsB === 1) {
          return await new Promise<Response>((_, reject) => {
            rejectStaleServer1 = reject;
          });
        }
        if (serverCallsB === 2) {
          return await new Promise<Response>((resolve) => {
            resolveFreshServer2 = resolve;
          });
        }
      }
      return baseFetch(input, init);
    });
    const { App: AppB } = await loadFreshColdApp();
    const viewB = render(<AppB />);
    await waitFor(() => {
      expect(rejectStaleServer1).toBeTypeOf('function');
    });
    fireEvent.click(await screen.findByText('Log Out'));
    await waitFor(() => {
      expect(localStorage.getItem('rcc_auth')).toBeNull();
    });

    writeWorkspaceAggregateViewActive('user-ws-1', true);
    writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    await submitNativeLogin(viewB.container);
    await waitFor(() => {
      expect(serverCallsB).toBe(2);
      expect(resolveFreshServer2).toBeTypeOf('function');
    });

    // Reject stale pre-logout request -> must NOT schedule rogue retry or mark serversLoaded/degraded.
    await act(async () => {
      rejectStaleServer1(new TypeError('stale pre-logout failure'));
      await new Promise((r) => setTimeout(r, 1_700));
    });
    expect(serverCallsB).toBe(2);
    expect(screen.queryByTestId('workspace-degraded-state')).toBeNull();

    act(() => {
      resolveFreshServer2(makeJsonResponse({
        servers: [
          { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
        ],
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });
    viewB.unmount();
  }, 30_000);

  describe('independent Workspace Aggregate active tab memory', () => {
    it('restores cross-server Workspace tab A after switching to single server B (also in Workspace) and preserves both memories', async () => {
      const { readWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
      const { readServerSession } = await import('../src/server-tab-state.js');
      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      // Enter Workspace and confirm srv-1:deck_alpha_brain is active & remembered.
      fireEvent.click(await screen.findByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });

      // Leave Workspace into single server srv-2 (mini), select deck_beta_brain (which is ALSO in Workspace).
      fireEvent.click(screen.getByRole('button', { name: 'mini' }));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
      });
      fireEvent.click(screen.getByRole('tab', { name: /Beta/i }));
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readServerSession('srv-2')).toBe('deck_beta_brain');

      // Return to Workspace -> MUST restore srv-1:deck_alpha_brain, NOT overwrite with srv-2:deck_beta_brain!
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });
      // Bidirectional isolation: srv-2 single-server memory stays deck_beta_brain.
      expect(readServerSession('srv-2')).toBe('deck_beta_brain');
    }, 20_000);

    it('restores same-server Workspace tab A after selecting same-server listed tab B in single-server mode', async () => {
      const now = Date.now();
      srv1SessionsState.push(
        { name: 'deck_alpha2_brain', project_name: 'alpha2', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha2' },
      );
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
            { serverId: 'srv-1', sessionName: 'deck_alpha2_brain', serverName: 'k1-srv', label: 'Alpha2', project: 'alpha2', agentType: 'claude-code', addedAt: 2 },
          ],
        },
        t: now,
      }));
      const { readWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
      const { readServerSession } = await import('../src/server-tab-state.js');
      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      // Enter Workspace -> deck_alpha_brain is active & remembered.
      fireEvent.click(await screen.findByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });

      // Switch to single server srv-1 and click Alpha2 (also in Workspace).
      fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('false');
      });
      fireEvent.click(screen.getByRole('tab', { name: /Alpha2/i }));
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha2_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readServerSession('srv-1')).toBe('deck_alpha2_brain');

      // Return to Workspace -> MUST restore deck_alpha_brain while preserving srv-1 memory as deck_alpha2_brain.
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });
      expect(readServerSession('srv-1')).toBe('deck_alpha2_brain');
    }, 20_000);

    it('restores Workspace tab A after visiting an unlisted tab on single server and keeps single-server memory intact', async () => {
      const { readWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
      const { readServerSession } = await import('../src/server-tab-state.js');
      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      fireEvent.click(await screen.findByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });

      fireEvent.click(screen.getByRole('button', { name: 'mini' }));
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
      });
      fireEvent.click(screen.getByRole('tab', { name: /Decoy/i }));
      await waitFor(() => {
        expect(readServerSession('srv-2')).toBe('deck_decoy_brain');
      });

      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });
      expect(readServerSession('srv-2')).toBe('deck_decoy_brain');
    }, 20_000);

    it('falls back safely when the remembered Workspace tab has been removed from Workspace items', async () => {
      const now = Date.now();
      const {
        readWorkspaceAggregateLastTarget,
        writeWorkspaceAggregateLastTarget,
      } = await import('../src/workspace-aggregate.js');
      writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_removed_brain' });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 1 },
          ],
        },
        t: now,
      }));
      localStorage.setItem('rcc_server', 'srv-2');
      localStorage.setItem('rcc_session', 'deck_beta_brain');

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      });
      fireEvent.click(await screen.findByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-2',
        sessionName: 'deck_beta_brain',
      });
    }, 20_000);

    it('preserves an offline (non-missing) remembered Workspace tab when returning from an online listed tab', async () => {
      const now = Date.now();
      const baseFetch = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/server')) {
          return makeJsonResponse({
            servers: [
              { id: 'srv-1', name: 'k1-srv', status: 'offline', lastHeartbeatAt: now - 600_000, createdAt: now },
              { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now },
            ],
          });
        }
        return baseFetch(input, init);
      });
      const {
        readWorkspaceAggregateLastTarget,
        writeWorkspaceAggregateLastTarget,
      } = await import('../src/workspace-aggregate.js');
      writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
      localStorage.setItem('rcc_server', 'srv-2');
      localStorage.setItem('rcc_session', 'deck_beta_brain');

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('2');
      });

      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });
    }, 20_000);

    it('does not overwrite lastTarget while Workspace hydration is still pending on return from a single server', async () => {
      const now = Date.now();
      let releasePref!: () => void;
      const prefGate = new Promise<void>((resolve) => { releasePref = resolve; });
      const baseFetch = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes(`/api/preferences/${encodeURIComponent(WORKSPACE_AGGREGATE_PREF_KEY)}`)) {
          await prefGate;
        }
        return baseFetch(input, init);
      });
      const {
        readWorkspaceAggregateLastTarget,
        writeWorkspaceAggregateLastTarget,
      } = await import('../src/workspace-aggregate.js');
      writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
      localStorage.setItem('rcc_server', 'srv-2');
      localStorage.setItem('rcc_session', 'deck_beta_brain');
      // Seed local synced-preference cache so the Workspace button has tabs while server hydration is still pending.
      localStorage.setItem(`rcc_sync_user-ws-1:${WORKSPACE_AGGREGATE_PREF_KEY}`, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
            { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
          ],
        },
        t: now,
      }));

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      });

      // Return to Workspace while server pref hydration is still blocked.
      fireEvent.click(await screen.findByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });

      // Clicking Workspace AGAIN while hydration is still pending MUST NOT overwrite lastTarget with srv-2:deck_beta_brain.
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });

      releasePref();
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
      });
      expect(now).toBeGreaterThan(0);
    }, 20_000);

    it('does not overwrite lastTarget on repeated Workspace clicks while shared discovery is still pending', async () => {
      const now = Date.now();
      let releaseShares!: () => void;
      const sharesGate = new Promise<void>((resolve) => { releaseShares = resolve; });
      sharedEntriesState.length = 0;
      sharedEntriesState.push({
        id: 'share-entry-b',
        ownerId: 'owner-2',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        status: 'active',
        role: 'participant',
        createdAt: now,
        updatedAt: now,
      });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', isSharedIn: true, addedAt: 1 },
            { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
          ],
        },
        t: now,
      }));
      const baseFetch = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/shares')) {
          await sharesGate;
        }
        return baseFetch(input, init);
      });
      const {
        readWorkspaceAggregateLastTarget,
        writeWorkspaceAggregateLastTarget,
      } = await import('../src/workspace-aggregate.js');
      const { readServerSession } = await import('../src/server-tab-state.js');
      writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-shared', sessionName: 'deck_shared_b' });
      localStorage.setItem('rcc_server', 'srv-2');
      localStorage.setItem('rcc_session', 'deck_beta_brain');

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
      });
      // Explicitly select Beta on srv-2 so single-server memory is recorded as deck_beta_brain.
      fireEvent.click(screen.getByRole('tab', { name: /Beta/i }));
      await waitFor(() => {
        expect(readServerSession('srv-2')).toBe('deck_beta_brain');
      });
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('2');
      });

      // Click Workspace twice while /api/shares discovery is still blocked.
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-shared',
        sessionName: 'deck_shared_b',
      });
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-shared',
        sessionName: 'deck_shared_b',
      });

      // Release /api/shares -> must restore deck_shared_b and leave srv-2 memory as deck_beta_brain.
      releaseShares();
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      });
      expect(readWorkspaceAggregateLastTarget('user-ws-1')).toEqual({
        serverId: 'srv-shared',
        sessionName: 'deck_shared_b',
      });
      expect(readServerSession('srv-2')).toBe('deck_beta_brain');
    }, 20_000);
  });

  describe('cross-server tab switch stability (no bounce)', () => {
    const getActiveTabKey = () =>
      document.querySelector('[role="tab"][aria-selected="true"]')?.closest('[data-tab-key]')?.getAttribute('data-tab-key') ?? null;

    async function setupTwoServerAggregate(opts: {
      cachedB?: SessionInfo[];
      rccSessionB?: string;
      includeShared?: boolean;
      delayRestB?: boolean;
      restBMissingJdzs?: boolean;
    }) {
      const now = Date.now();
      window.location.hash = '';
      srv1SessionsState.splice(
        0,
        srv1SessionsState.length,
        { name: 'deck_ai_radar_brain', project_name: 'ai_radar', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'ai_radar' },
        { name: 'deck_materials_brain', project_name: 'materials', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'materials_prod_rules' },
      );
      srv2SessionsState.splice(
        0,
        srv2SessionsState.length,
        ...(opts.restBMissingJdzs
          ? [{ name: 'deck_imcodes_brain', project_name: 'imcodes', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'imcodes' }]
          : [
              { name: 'deck_imcodes_brain', project_name: 'imcodes', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'imcodes' },
              { name: 'deck_jdzs_brain', project_name: 'jdzs', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'jdzs' },
            ]),
      );
      const items = [
        { serverId: 'srv-1', sessionName: 'deck_ai_radar_brain', serverName: '100管理机', label: 'ai_radar', project: 'ai_radar', agentType: 'claude-code', addedAt: 1 },
        { serverId: 'srv-1', sessionName: 'deck_materials_brain', serverName: '100管理机', label: 'materials_prod_rules', project: 'materials', agentType: 'claude-code', addedAt: 2 },
        { serverId: 'srv-2', sessionName: 'deck_imcodes_brain', serverName: '1-215', label: 'imcodes', project: 'imcodes', agentType: 'claude-code', addedAt: 3 },
        { serverId: 'srv-2', sessionName: 'deck_jdzs_brain', serverName: '1-215', label: 'jdzs', project: 'jdzs', agentType: 'claude-code', addedAt: 4 },
      ];
      if (opts.includeShared) {
        sharedEntriesState.push({
          id: 'entry-srv-shared',
          serverId: 'srv-shared',
          serverName: 'shared-host',
          target: { kind: 'server' },
          status: 'active',
          role: 'participant',
        });
        items.push(
          { serverId: 'srv-shared', sessionName: 'deck_shared_a', serverName: 'shared-host', label: 'shared_a', project: 'shared_a', agentType: 'claude-code', addedAt: 5 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'shared-host', label: 'shared_b', project: 'shared_b', agentType: 'claude-code', addedAt: 6 },
        );
      }
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: { version: 1, items },
        t: now,
      }));
      serverPrefs.set('tab_order', JSON.stringify({ v: ['deck_imcodes_brain', 'deck_jdzs_brain'], t: now }));
      if (opts.rccSessionB) localStorage.setItem('rcc_session_srv-2', opts.rccSessionB);
      if (opts.cachedB) {
        writeCachedServerSessions('srv-2', opts.cachedB);
        expect(readCachedServerSessions('srv-2').map((s) => s.name)).toEqual(opts.cachedB.map((s) => s.name));
      }
      const { writeWorkspaceAggregateViewActive, writeWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
      writeWorkspaceAggregateViewActive('user-ws-1', true);
      writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-1', sessionName: 'deck_materials_brain' });
    }

    it('stays on clicked cross-server tab across cached sessions, REST response, and WS session_list while preserving single-server memory', async () => {
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
        ],
      });
      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain'));

      const targetTab = (await screen.findByTestId('workspace-tab-server-srv-2::deck_jdzs_brain')).closest('[role="tab"]')!;
      fireEvent.click(targetTab);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      await waitFor(() => {
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/server/srv-2/sessions'))).toBe(true);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      act(() => {
        wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({
          type: 'session_list',
          sessions: [
            { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
            { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
          ],
        });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');
      expect(localStorage.getItem('rcc_session_srv-2')).toBe('deck_imcodes_brain');
    }, 20_000);

    it('cancels a stale pendingNav targeting another session on the destination server when clicking a Workspace tab', async () => {
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain'));

      // Trigger a delayed notification navigation to srv-2::deck_imcodes_brain (leaves pendingNav alive while srv-2 REST is pending).
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: { serverId: 'srv-2', session: 'deck_imcodes_brain', preferWorkspaceAggregate: true },
        }));
      });
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-2::deck_imcodes_brain'));

      // Before srv-2 REST resolves, user explicitly clicks srv-2::deck_jdzs_brain.
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      // Now srv-2 REST resolves (while WS is still connecting): must NOT bounce back to deck_imcodes_brain!
      await act(async () => {
        releaseSrv2Rest?.();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');
      expect(localStorage.getItem('rcc_session_srv-2')).toBe('deck_imcodes_brain');
    }, 20_000);

    it('settles on the final tab across rapid cross-server A -> B1 -> A -> B2 clicks with out-of-order REST and WS', async () => {
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      const srv2Resolvers: Array<() => void> = [];
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await new Promise<void>((resolve) => { srv2Resolvers.push(resolve); });
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain'));
      const tap = (key: string) => fireEvent.click(screen.getByTestId(`workspace-tab-server-${key}`).closest('[role="tab"]')!);

      tap('srv-2::deck_imcodes_brain');
      const firstWs = wsInstances.findLast((w) => w.serverId === 'srv-2');
      tap('srv-1::deck_materials_brain');
      tap('srv-2::deck_jdzs_brain');
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      // Flush stale first REST + stale first WS, then latest REST + WS.
      await act(async () => {
        srv2Resolvers[0]?.();
        firstWs?.emitMessage({
          type: 'session_list',
          sessions: [
            { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          ],
        });
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      await act(async () => {
        for (const r of srv2Resolvers.slice(1)) r();
        wsInstances.findLast((w) => w.serverId === 'srv-2')?.emitMessage({
          type: 'session_list',
          sessions: [
            { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
            { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
          ],
        });
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');
      expect(localStorage.getItem('rcc_session_srv-2')).toBe('deck_imcodes_brain');
    }, 20_000);

    it('never bounces cross-server click to single-server memory when REST arrives after Workspace target memory is cleared or session is temporarily absent', async () => {
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        restBMissingJdzs: true,
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
        ],
      });
      const { App } = await loadApp();
      const { writeWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
      render(<App />);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain'));

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      // Simulate cleared Workspace last-target memory while REST & WS settle.
      writeWorkspaceAggregateLastTarget('user-ws-1', null);

      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      act(() => {
        wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({
          type: 'session_list',
          sessions: [
            { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          ],
        });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(localStorage.getItem('rcc_session_srv-2')).toBe('deck_imcodes_brain');
    }, 20_000);

    it('switches to a cross-server shared-in tab without bouncing to remembered shared session and syncs runtime hashchange cleanly', async () => {
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        includeShared: true,
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      localStorage.setItem('rcc_shared_session_srv-shared', 'deck_shared_a');
      const baseFetch = fetchMock.getMockImplementation();
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/shares/open')) {
          return new Response(JSON.stringify({
            server: { id: 'srv-shared', name: 'shared-host', online: true },
            target: { kind: 'server' },
            role: 'participant',
            sessions: [
              { name: 'deck_shared_a', project: 'shared_a', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'shared_a' },
              { name: 'deck_shared_b', project: 'shared_b', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'shared_b' },
            ],
            subSessions: [],
          }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain'));

      const sharedTab = (await screen.findByTestId('workspace-tab-server-srv-shared::deck_shared_b')).closest('[role="tab"]')!;
      fireEvent.click(sharedTab);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-shared::deck_shared_b'));
      expect(localStorage.getItem('rcc_shared_session_srv-shared')).toBe('deck_shared_a');

      // Runtime hashchange to another Workspace owned tab switches directly without leaking single-server memory.
      act(() => {
        window.location.hash = '#/srv-2/deck_jdzs_brain';
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain'));
      expect(localStorage.getItem('rcc_session_srv-2')).toBe('deck_imcodes_brain');
    }, 20_000);

    it('cancels a stale buffered session deep link on explicit Workspace tab click while allowing newer links afterward', async () => {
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
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain');
        expect(appUrlListeners.size).toBeGreaterThan(0);
      });

      // Switch to srv-2::deck_imcodes_brain while srv-2 REST is suspended, then buffer a warm iOS deep link for deck_imcodes_brain.
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_imcodes_brain').closest('[role="tab"]')!);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-2::deck_imcodes_brain'));
      act(() => {
        for (const listener of appUrlListeners) {
          listener({ url: 'imcodes://open?action=session&serverId=srv-2&session=deck_imcodes_brain' });
        }
      });

      // Explicitly click srv-2::deck_jdzs_brain before REST resolves.
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      // Release REST: tab, active pane content, and hash must ALL stay on deck_jdzs_brain.
      await act(async () => {
        releaseSrv2Rest?.();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');

      // A NEW deep link delivered AFTER the explicit click must still navigate normally.
      act(() => {
        for (const listener of appUrlListeners) {
          listener({ url: 'imcodes://open?action=session&serverId=srv-2&session=deck_imcodes_brain' });
        }
      });
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-2::deck_imcodes_brain');
        expect(screen.getByTestId('session-pane-deck_imcodes_brain').getAttribute('data-active')).toBe('true');
      });
    }, 20_000);

    it('cancels a stale buffered voice deep link and clears conflicting persisted web deep link on explicit Workspace tab click', async () => {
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
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain');
        expect(appUrlListeners.size).toBeGreaterThan(0);
      });

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_imcodes_brain').closest('[role="tab"]')!);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-2::deck_imcodes_brain'));
      act(() => {
        for (const listener of appUrlListeners) {
          listener({ url: 'imcodes://open?action=voice&serverId=srv-2&session=deck_imcodes_brain' });
        }
      });

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      await act(async () => {
        releaseSrv2Rest?.();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');
    }, 20_000);

    it('clears a conflicting persisted web deep link when explicitly clicking a different Workspace tab', async () => {
      nativeState.isNative = false;
      nativeState.platform = 'web';
      nativeState.serverUrl = null;
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const { writeWorkspaceAggregateLastTarget } = await import('../src/workspace-aggregate.js');
      window.location.hash = '#/srv-2/deck_imcodes_brain';
      writeWorkspaceAggregateLastTarget('user-ws-1', { serverId: 'srv-2', sessionName: 'deck_imcodes_brain' });
      persistPendingWebDeepLink(
        `${window.location.origin}/open?action=session&serverId=srv-2&session=deck_imcodes_brain`,
        'user-ws-1',
        window.location.origin,
      );
      expect(peekPendingWebDeepLink()).not.toBeNull();
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => expect(getActiveTabKey()).toBe('srv-2::deck_imcodes_brain'));
      // While srv-2 REST is suspended, the persisted web deep link is still buffered in sessionStorage.
      expect(peekPendingWebDeepLink()).not.toBeNull();

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(peekPendingWebDeepLink()).toBeNull();

      await act(async () => {
        releaseSrv2Rest?.();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');
    }, 20_000);

    it('cancels a delayed cold launch session deep link resolving after explicit cross-server Workspace tab click while allowing newer appUrlOpen links', async () => {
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
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      let resolveLaunch: ((value: { url?: string | null }) => void) | null = null;
      const launchPromise = new Promise<{ url?: string | null }>((resolve) => {
        resolveLaunch = resolve;
      });
      const { App: NativeApp } = await import('@capacitor/app');
      vi.mocked(NativeApp.getLaunchUrl).mockReturnValueOnce(launchPromise as Promise<{ url: string }>);

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain');
        expect(appUrlListeners.size).toBeGreaterThan(0);
        expect(NativeApp.getLaunchUrl).toHaveBeenCalledTimes(1);
      });

      // Click directly across servers from srv-1 to srv-2::deck_jdzs_brain BEFORE getLaunchUrl resolves.
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      // Delayed cold launch URL now resolves with a conflicting target while REST is still pending.
      await act(async () => {
        resolveLaunch?.({ url: 'imcodes://open?action=session&serverId=srv-2&session=deck_imcodes_brain' });
        await new Promise((r) => setTimeout(r, 25));
      });
      await act(async () => {
        releaseSrv2Rest?.();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');

      // A genuinely new warm appUrlOpen delivered AFTER the explicit click must still navigate.
      act(() => {
        for (const listener of appUrlListeners) {
          listener({ url: 'imcodes://open?action=session&serverId=srv-2&session=deck_imcodes_brain' });
        }
      });
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-2::deck_imcodes_brain');
        expect(screen.getByTestId('session-pane-deck_imcodes_brain').getAttribute('data-active')).toBe('true');
      });
    }, 20_000);

    it('cancels a delayed cold launch voice deep link resolving after explicit cross-server Workspace tab click', async () => {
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
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      let resolveLaunch: ((value: { url?: string | null }) => void) | null = null;
      const launchPromise = new Promise<{ url?: string | null }>((resolve) => {
        resolveLaunch = resolve;
      });
      const { App: NativeApp } = await import('@capacitor/app');
      vi.mocked(NativeApp.getLaunchUrl).mockReturnValueOnce(launchPromise as Promise<{ url: string }>);

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain');
        expect(NativeApp.getLaunchUrl).toHaveBeenCalledTimes(1);
      });

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      await act(async () => {
        resolveLaunch?.({ url: 'imcodes://open?action=voice&serverId=srv-2&session=deck_imcodes_brain' });
        await new Promise((r) => setTimeout(r, 25));
      });
      await act(async () => {
        releaseSrv2Rest?.();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-2/deck_jdzs_brain');
    }, 20_000);

    it('preserves a delayed cold launch same-target prefill after explicit cross-server Workspace tab click', async () => {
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
      await setupTwoServerAggregate({
        rccSessionB: 'deck_imcodes_brain',
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const baseFetch = fetchMock.getMockImplementation();
      let releaseSrv2Rest: (() => void) | null = null;
      const srv2RestGate = new Promise<void>((resolve) => {
        releaseSrv2Rest = resolve;
      });
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/server/srv-2/sessions')) {
          await srv2RestGate;
          return new Response(JSON.stringify({ sessions: srv2SessionsState }), { status: 200 });
        }
        return baseFetch ? baseFetch(input, init) : new Response('{}', { status: 200 });
      });

      let resolveLaunch: ((value: { url?: string | null }) => void) | null = null;
      const launchPromise = new Promise<{ url?: string | null }>((resolve) => {
        resolveLaunch = resolve;
      });
      const { App: NativeApp } = await import('@capacitor/app');
      vi.mocked(NativeApp.getLaunchUrl).mockReturnValueOnce(launchPromise as Promise<{ url: string }>);

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain');
        expect(NativeApp.getLaunchUrl).toHaveBeenCalledTimes(1);
      });

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');

      await act(async () => {
        resolveLaunch?.({ url: 'imcodes://open?action=session&serverId=srv-2&session=deck_jdzs_brain&prefill=cold%20launch%20note' });
        await new Promise((r) => setTimeout(r, 25));
      });
      await act(async () => {
        releaseSrv2Rest?.();
      });
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
        expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-pending-prefill')).toBe('cold launch note');
      });
    }, 20_000);

    it('suppresses compatibility mouse/click events across SessionTabs remount after a touch cross-server tap', async () => {
      await setupTwoServerAggregate({
        includeShared: true,
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a')).toBeTruthy();
      });

      // Land on shared-in server first (mirrors 39825.mov starting on 100管理机).
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a').closest('[role="tab"]')!);
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-shared::deck_shared_a');
      });
      const sharesOpenedBeforeTap = openedShareTargets.length;

      // Tap owned srv-2 tab via touch pointerdown/pointerup (triggers layout key={selectedServerId} remount).
      const ownedTab = screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!;
      const dispatchTouch = (el: Element, type: 'pointerdown' | 'pointerup' | 'PointerDown' | 'PointerUp') => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          pointerId: number;
          pointerType: string;
          button: number;
          clientX: number;
          clientY: number;
          isPrimary: boolean;
        };
        ev.pointerId = 9;
        ev.pointerType = 'touch';
        ev.button = 0;
        ev.clientX = 120;
        ev.clientY = 20;
        ev.isPrimary = true;
        el.dispatchEvent(ev);
      };
      dispatchTouch(ownedTab, 'pointerdown');
      dispatchTouch(ownedTab, 'PointerDown');
      dispatchTouch(ownedTab, 'pointerup');
      dispatchTouch(ownedTab, 'PointerUp');

      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      });

      // Immediately dispatch compatibility mousedown/mouseup/click on the remounted shared-in tab.
      const remountedSharedTab = screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a').closest('[role="tab"]')!;
      fireEvent.mouseDown(remountedSharedTab, { button: 0, clientX: 120, clientY: 20 });
      fireEvent.mouseUp(remountedSharedTab, { button: 0, clientX: 120, clientY: 20 });
      fireEvent.click(remountedSharedTab, { detail: 1, clientX: 120, clientY: 20 });
      await new Promise((r) => setTimeout(r, 80));

      expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      expect(screen.getByTestId('session-pane-deck_jdzs_brain').getAttribute('data-active')).toBe('true');
      expect(openedShareTargets).toHaveLength(sharesOpenedBeforeTap);

      // Immediately after (still within 400ms), a genuine physical mouse click at another coordinate selects target!
      const dispatchMousePtr = (el: Element, type: 'pointerdown' | 'pointerup' | 'PointerDown' | 'PointerUp', x: number, y: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          pointerId: number; pointerType: string; button: number; clientX: number; clientY: number; isPrimary: boolean;
        };
        ev.pointerId = 1; ev.pointerType = 'mouse'; ev.button = 0; ev.clientX = x; ev.clientY = y; ev.isPrimary = true;
        el.dispatchEvent(ev);
      };
      dispatchMousePtr(remountedSharedTab, 'pointerdown', 300, 20);
      dispatchMousePtr(remountedSharedTab, 'PointerDown', 300, 20);
      fireEvent.mouseDown(remountedSharedTab, { button: 0, clientX: 300, clientY: 20 });
      dispatchMousePtr(remountedSharedTab, 'pointerup', 300, 20);
      dispatchMousePtr(remountedSharedTab, 'PointerUp', 300, 20);
      fireEvent.mouseUp(remountedSharedTab, { button: 0, clientX: 300, clientY: 20 });
      fireEvent.click(remountedSharedTab, { detail: 1, clientX: 300, clientY: 20 });
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-shared::deck_shared_a');
      });
      expect(openedShareTargets.length).toBeGreaterThan(sharesOpenedBeforeTap);

      // Touch-tap owned tab again, then immediately activate shared tab via keyboard click (detail === 0).
      const ownedTabAgain = screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!;
      dispatchTouch(ownedTabAgain, 'pointerdown');
      dispatchTouch(ownedTabAgain, 'PointerDown');
      dispatchTouch(ownedTabAgain, 'pointerup');
      dispatchTouch(ownedTabAgain, 'PointerUp');
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
      });
      const remountedSharedForKbd = screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_a').closest('[role="tab"]')!;
      fireEvent.click(remountedSharedForKbd, { detail: 0, clientX: 0, clientY: 0 });
      await waitFor(() => {
        expect(getActiveTabKey()).toBe('srv-shared::deck_shared_a');
      });
    }, 20_000);

    it('restores .tab-bar scrollLeft synchronously before rAF on cross-server SessionTabs remount', async () => {
      await setupTwoServerAggregate({
        cachedB: [
          { name: 'deck_imcodes_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'imcodes' },
          { name: 'deck_jdzs_brain', project: 'jdzs', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'jdzs' },
        ],
      });
      const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
      const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
        configurable: true,
        get() { return this.classList?.contains('tab-bar') ? 1000 : 0; },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get() { return this.classList?.contains('tab-bar') ? 390 : 0; },
      });
      const queuedRafs: FrameRequestCallback[] = [];
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        queuedRafs.push(cb);
        return queuedRafs.length;
      });
      try {
        const { App } = await loadApp();
        const { container } = render(<App />);
        await waitFor(() => {
          expect(getActiveTabKey()).toBe('srv-1::deck_materials_brain');
        });
        const initialBar = container.querySelector<HTMLDivElement>('.tab-bar')!;
        initialBar.scrollLeft = 440;
        initialBar.dispatchEvent(new Event('scroll'));

        queuedRafs.length = 0;
        fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_jdzs_brain').closest('[role="tab"]')!);
        await waitFor(() => {
          expect(getActiveTabKey()).toBe('srv-2::deck_jdzs_brain');
        });
        const activeBarAfterSwitch = container.querySelector<HTMLDivElement>('.tab-bar')!;
        // In Aggregate Workspace mode, .layout stays mounted across owned cross-server switches
        // so .tab-bar retains the exact DOM node and scrollLeft synchronously with zero remount flash.
        expect(activeBarAfterSwitch).toBe(initialBar);
        expect(activeBarAfterSwitch.scrollLeft).toBe(440);
      } finally {
        rafSpy.mockRestore();
        if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', origScrollWidth);
        if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      }
    }, 20_000);

    it('keeps __imcodesNavDebug off by default, redacts secrets/PII, and avoids false-positive warnings', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        window.history.replaceState(null, '', '/#/secret-srv/secret-sess?shared=tok-123&apiKey=super-secret');
        // Default OFF: zero entries, zero warnings, zero info logs.
        recordNavDebug({ event: 'selectAggregateTab', fromServerId: 'secret-srv', toServerId: 'srv-2', explicit: true });
        recordNavDebug({ event: 'handleOpenSharedEntry:commit', source: 'external', fromServerId: 'srv-2', toServerId: 'secret-srv' });
        expect(window.__imcodesNavDebug).toBeUndefined();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(infoSpy).not.toHaveBeenCalled();

        // Explicit opt-in enables bounded capture with strict anonymization & stack URL scrubbing.
        localStorage.setItem('imcodes_nav_debug', '1');
        for (let i = 0; i < 120; i += 1) {
          recordNavDebug({
            event: 'trace',
            toServerId: `secret-srv-${i}`,
            toSession: `secret-sess-${i}`,
            sharedEntryId: `tok-${i}`,
            stack: [
              'at fn (https://example.com/app.js?token=abc:def&x=1#frag:2:3:12:3)',
              'at paren (https://example.com/app.js?q=before)after_sentinel&z=2#h)end:15:4)',
              'at webview (capacitor://localhost/assets/index.js?session=cap:secret#h:4:42:9)',
              'at local (file:///data/user/0/app/index.js?key=s1:s2#hh:7:8)',
              'at weird (unparseable?secret=nope#x:9:1)',
            ],
          });
        }
        const api = window.__imcodesNavDebug!;
        api.setConsoleEnabled(false);
        expect(api.getEntries()).toHaveLength(api.maxEntries);
        expect(api.maxEntries).toBe(100);
        const serialized = JSON.stringify(api.getEntries());
        expect(serialized).not.toContain('secret-srv');
        expect(serialized).not.toContain('secret-sess');
        expect(serialized).not.toContain('tok-123');
        expect(serialized).not.toContain('super-secret');
        expect(serialized).not.toContain('token=abc');
        expect(serialized).not.toContain('abc:def');
        expect(serialized).not.toContain('after_sentinel');
        expect(serialized).not.toContain('cap:secret');
        expect(serialized).not.toContain('s1:s2');
        expect(serialized).not.toContain('secret=nope');
        expect(serialized).not.toContain('#frag');
        expect(api.getEntries()[0]!.hash).toMatch(/^#\/srv#\d+\/ses#\d+\?shared=shr#\d+$/);
        expect(api.getEntries()[0]!.stack).toEqual([
          'at fn (https://example.com/app.js:12:3)',
          'at paren (https://example.com/app.js:15:4)',
          'at webview (capacitor://localhost/assets/index.js:42:9)',
          'at local (file:///data/user/0/app/index.js:7:8)',
          '<redacted>:9:1',
        ]);
        expect(warnSpy).not.toHaveBeenCalled();

        // Explicit owned switch -> fast explicit shared menu open OR real browser history (`external`) to a different server within 2s must NOT warn.
        recordNavDebug({ event: 'handleSelectServer', fromServerId: 'srv-shared', toServerId: 'srv-owned', explicit: true });
        recordNavDebug({ event: 'handleOpenSharedEntry:commit', source: 'ui', fromServerId: 'srv-owned', toServerId: 'srv-shared', explicit: true });
        recordNavDebug({ event: 'handleOpenSharedEntry:commit', source: 'external', fromServerId: 'srv-shared', toServerId: 'srv-history' });
        expect(warnSpy).not.toHaveBeenCalled();
        expect(api.getEntries().some((e) => e.source === 'external')).toBe(true);

        // Non-explicit recovery commit flipping away from the explicit target within 2s warns once.
        recordNavDebug({ event: 'handleOpenSharedEntry:commit', source: 'fallback_recovery', fromServerId: 'srv-owned', toServerId: 'srv-other' });
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        localStorage.removeItem('imcodes_nav_debug');
        warnSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });

    it('routes hashchange to a companion server as companion-owned without calling /api/shares/open', async () => {
      const now = Date.now();
      const baseFetch = fetchMock.getMockImplementation();
      const companionSessionRequests: Array<{ expectedUser: string | null; auth: string | null }> = [];
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        const expectedUser = headers.get('X-IMCodes-Expected-User-Id');
        if (url.endsWith('/api/auth/accounts')) {
          return makeJsonResponse({
            accounts: [],
            companionAccounts: [{ userId: 'user-comp-2', username: 'companion', displayName: 'Companion', source: 'plugin' }],
          });
        }
        if (url.endsWith('/api/auth/companion-tokens')) {
          return makeJsonResponse({
            tokens: {
              'user-comp-2': {
                userId: 'user-comp-2',
                token: 'tok_comp_2',
                expiresAt: now + 300_000,
                source: 'plugin',
              },
            },
          });
        }
        if (url.endsWith('/api/server') && expectedUser === 'user-comp-2') {
          return makeJsonResponse({
            servers: [{ id: 'srv-comp', name: 'Companion Box', status: 'online', lastHeartbeatAt: now, createdAt: now }],
          });
        }
        if (url.includes('/api/server/srv-comp/sessions')) {
          companionSessionRequests.push({ expectedUser, auth: headers.get('Authorization') });
          return makeJsonResponse({
            sessions: [{ name: 'deck_comp_brain', project_name: 'comp', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Comp' }],
          });
        }
        return baseFetch ? baseFetch(input, init) : makeJsonResponse({});
      });

      const { App } = await loadApp();
      render(<App />);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      });
      // Wait for companion inventory to finish merging into companionServerIdsRef.
      await waitFor(() => {
        expect(fetchMock.mock.calls.some(([u, init]) => {
          const url = String(u);
          return url.endsWith('/api/server') && new Headers(init?.headers).get('X-IMCodes-Expected-User-Id') === 'user-comp-2';
        })).toBe(true);
      });
      await new Promise((r) => setTimeout(r, 50));

      const sharesOpenedBefore = openedShareTargets.length;
      act(() => {
        window.history.replaceState(null, '', '/#/srv-comp/deck_comp_brain');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_comp_brain').getAttribute('data-active')).toBe('true');
      });
      expect(openedShareTargets).toHaveLength(sharesOpenedBefore);
      expect(companionSessionRequests.length).toBeGreaterThan(0);
      expect(companionSessionRequests.some((r) => r.expectedUser === 'user-comp-2' && r.auth === 'Bearer tok_comp_2')).toBe(true);
    }, 20_000);
  });

  it('routes deliverable source jumps across sessions, servers, and Aggregate Workspace, and emits offline notice on dead server', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableSourceJump,
      requestDeliverableSourceJump,
      subscribeDeliverableActionNotice,
    } = await import('../src/deliverable-navigation.js');
    __resetDeliverableNavigationForTests();
    srv1SessionsState.push(
      { name: 'deck_alpha_other', project_name: 'alpha-other', role: 'brain', agent_type: 'claude-code', state: 'idle', label: 'Alpha Other' },
    );
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');

    const { App } = await loadApp();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Offline / missing server jump clears pending jump and emits an error notice.
    const notices: Array<{ message: string; tone?: string }> = [];
    const unsubNotice = subscribeDeliverableActionNotice((d) => notices.push({ message: d.message, tone: d.tone }));
    try {
      act(() => {
        requestDeliverableSourceJump({
          serverId: 'srv-offline-missing',
          sessionName: 'deck_missing_brain',
          eventId: 'evt_dead_1',
        });
      });
      await waitFor(() => {
        expect(notices.some((n) => n.tone === 'error')).toBe(true);
      });
      expect(peekPendingDeliverableSourceJump()).toBeNull();
    } finally {
      unsubNotice();
    }

    // 2. Single-server mode same-server jump switches session cleanly and preserves pending jump for target ChatView.
    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv-1',
        sessionName: 'deck_alpha_other',
        eventId: 'evt_alpha_other_1',
        sourceSessionName: 'deck_alpha_brain',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_other').getAttribute('data-active')).toBe('true');
    });
    expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_alpha_other_1');
    __resetDeliverableNavigationForTests();

    // 3. Aggregate Workspace mode cross-server jump (srv-1 -> pinned srv-2::deck_beta_brain)
    // keeps Workspace active, switches to deck_beta_brain, suppresses scrollToBottom across
    // pre-activation and pendingNav recovery, and preserves pending jump.
    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    });
    await new Promise((r) => setTimeout(r, 40));
    chatScrollBottomCalls.length = 0;

    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv-2',
        sessionName: 'deck_beta_brain',
        eventId: 'evt_beta_src_1',
        sourceSessionName: 'deck_alpha_other',
      });
    });
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session.event', event: 'connected' });
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(chatScrollBottomCalls.filter((c) => c.id === 'deck_beta_brain')).toHaveLength(0);
    expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_beta_src_1');
    __resetDeliverableNavigationForTests();

    // 4. Delayed same-server sub-session arrival (not in subSessions yet when jump fires)
    // must keep scrollToBottom: false through pendingNav retry and open the sub-session window.
    chatScrollBottomCalls.length = 0;
    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv-2',
        sessionName: 'deck_sub_beta_late',
        eventId: 'evt_beta_sub_src_1',
        sourceSessionName: 'deck_beta_brain',
      });
    });
    // Hydrate late sub-session via the real daemon WS subsession.created event.
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({
        type: 'subsession.created',
        id: 'beta_late',
        sessionName: 'deck_sub_beta_late',
        sessionType: 'codex-sdk',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        cwd: '/tmp/beta',
        label: 'Beta Late Sub',
        parentSession: 'deck_beta_brain',
        state: 'idle',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('subsession-window-beta_late').getAttribute('data-visible')).toBe('true');
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(chatScrollBottomCalls.filter((c) => c.id === 'beta_late')).toHaveLength(0);
    expect(chatScrollBottomCalls.filter((c) => c.id === 'deck_beta_brain')).toHaveLength(0);
    expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_beta_sub_src_1');
    __resetDeliverableNavigationForTests();
  }, 20_000);

  it('preserves scrollToBottom: false across awaitingTargetDispatch when aggregate manifest hydration is delayed', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableSourceJump,
      requestDeliverableSourceJump,
    } = await import('../src/deliverable-navigation.js');
    __resetDeliverableNavigationForTests();
    const baseFetch = fetchMock.getMockImplementation()!;
    let resolveDelayedPref!: (res: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/api/preferences/${encodeURIComponent(WORKSPACE_AGGREGATE_PREF_KEY)}`)) {
        return await new Promise<Response>((resolve) => {
          resolveDelayedPref = resolve;
        });
      }
      return baseFetch(input, init);
    });
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(resolveDelayedPref).toBeTypeOf('function');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // Enter Workspace mode while the aggregate manifest preference is still unhydrated.
    const wsBtn = await screen.findByTestId('server-icon-workspace');
    fireEvent.click(wsBtn);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    });
    chatScrollBottomCalls.length = 0;

    // Trigger cross-server deliverable jump before aggregate manifest hydrates -> hits awaitingTargetDispatch.
    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv-2',
        sessionName: 'deck_beta_brain',
        eventId: 'evt_beta_delayed_agg_1',
        sourceSessionName: 'deck_alpha_brain',
      });
    });

    // Now hydrate aggregate manifest containing srv-1::deck_alpha_brain and srv-2::deck_beta_brain.
    fetchMock.mockImplementation(baseFetch);
    act(() => {
      resolveDelayedPref(makeJsonResponse({
        value: JSON.stringify({
          v: {
            version: 1,
            items: [
              { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
              { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'srv-2', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
            ],
          },
          t: Date.now(),
        }),
      }));
    });
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    act(() => {
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session.event', event: 'connected' });
      wsInstances.findLast((w) => w.serverId === 'srv-2')!.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-active')).toBe('true');
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(chatScrollBottomCalls.filter((c) => c.id === 'deck_beta_brain')).toHaveLength(0);
    expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_beta_delayed_agg_1');
    __resetDeliverableNavigationForTests();
  }, 20_000);

  it('routes deliverable source jumps to authorized online shared main and sub-session targets without offline error or scrollToBottom, while rejecting explicitly offline shared servers', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableSourceJump,
      requestDeliverableSourceJump,
      subscribeDeliverableActionNotice,
    } = await import('../src/deliverable-navigation.js');
    __resetDeliverableNavigationForTests();
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'entry-shared-b',
        shareId: 'sh-shared-b',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main', sessionName: 'deck_shared_b' },
        targetLabel: 'Shared B',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-shared-sub',
        shareId: 'sh-shared-sub',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'subsession', subSessionId: 'shchild1' },
        parentSessionName: 'deck_shared_b',
        targetLabel: 'Shared Child',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-shared-offline',
        shareId: 'sh-shared-offline',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared-off',
        serverName: 'Offline Partner',
        target: { kind: 'main', sessionName: 'deck_shared_off' },
        targetLabel: 'Shared Off',
        serverStatus: 'offline',
        lastHeartbeatAt: now - 300_000,
      },
    );
    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: Record<string, unknown> } : { target: {} };
        const target = body.target;
        if (target.kind === 'subsession' && target.subSessionId === 'shchild1') {
          openedShareTargets.push(target);
          return makeJsonResponse({
            server: { id: 'srv-shared', name: 'Partner Box', status: 'active', lastHeartbeatAt: now },
            target: { serverId: 'srv-shared', kind: 'subsession', subSessionId: 'shchild1' },
            coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-shared-sub'] },
            sessions: [{ sessionName: 'deck_shared_b', title: 'Shared B', state: 'idle', agentType: 'claude-code' }],
            subSessions: [{
              subSessionId: 'shchild1',
              sessionName: 'deck_sub_shchild1',
              parentSessionName: 'deck_shared_b',
              title: 'Shared Child',
              state: 'idle',
              agentType: 'claude-code',
              runtimeType: 'transport',
            }],
          });
        }
      }
      return origFetch(input, init);
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner Box', label: 'Shared B', project: 'shared-b', agentType: 'claude-code', addedAt: 2 },
          { serverId: 'srv-deleted-stale', sessionName: 'deck_deleted_stale', serverName: 'Deleted Box', label: 'Deleted Stale', project: 'deleted', agentType: 'claude-code', addedAt: 3 },
        ],
      },
      t: now,
    }));

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    fireEvent.click(await screen.findByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('workspace-tab-server-srv-shared::deck_shared_b')).toBeTruthy();
    });
    chatScrollBottomCalls.length = 0;

    const notices: Array<{ message: string; tone?: string }> = [];
    const unsubNotice = subscribeDeliverableActionNotice((d) => notices.push({ message: d.message, tone: d.tone }));
    try {
      // 1. Authorized online shared main Workspace tab (not opened yet).
      act(() => {
        requestDeliverableSourceJump({
          serverId: 'srv-shared',
          sessionName: 'deck_shared_b',
          eventId: 'evt_shared_main_1',
          sourceSessionName: 'deck_alpha_brain',
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_shared_b').getAttribute('data-active')).toBe('true');
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(openedShareTargets).toContainEqual({ kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_b' });
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(notices).toHaveLength(0);
      expect(chatScrollBottomCalls.filter((c) => c.id === 'deck_shared_b')).toHaveLength(0);
      expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_shared_main_1');
      __resetDeliverableNavigationForTests();

      // 2. Direct authorized online shared sub-session (not opened yet).
      chatScrollBottomCalls.length = 0;
      act(() => {
        requestDeliverableSourceJump({
          serverId: 'srv-shared',
          sessionName: 'deck_sub_shchild1',
          eventId: 'evt_shared_sub_1',
          sourceSessionName: 'deck_shared_b',
        });
      });
      await waitFor(() => {
        expect(openedShareTargets.some((t) => t.kind === 'subsession' && t.subSessionId === 'shchild1')).toBe(true);
      });
      await waitFor(() => {
        expect(screen.getByTestId('subsession-window-shchild1').getAttribute('data-visible')).toBe('true');
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(openedShareTargets.some((t) => t.kind === 'subsession' && t.subSessionId === 'shchild1')).toBe(true);
      expect(notices).toHaveLength(0);
      expect(chatScrollBottomCalls.filter((c) => c.id === 'shchild1')).toHaveLength(0);
      expect(chatScrollBottomCalls.filter((c) => c.id === 'deck_shared_b')).toHaveLength(0);
      expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_shared_sub_1');
      __resetDeliverableNavigationForTests();

      // 3. Explicitly offline shared server emits offline notice without calling /api/shares/open.
      const opensBeforeOffline = openedShareTargets.length;
      act(() => {
        requestDeliverableSourceJump({
          serverId: 'srv-shared-off',
          sessionName: 'deck_shared_off',
          eventId: 'evt_shared_off_1',
        });
      });
      await waitFor(() => {
        expect(notices.some((n) => n.tone === 'error')).toBe(true);
      });
      expect(openedShareTargets).toHaveLength(opensBeforeOffline);
      expect(peekPendingDeliverableSourceJump()).toBeNull();

      // 4. Deleted server still pinned as a stale Workspace tab must emit deliverable error
      // notice and clear pending jump by requestId instead of stalling on waiting/share-missing.
      notices.length = 0;
      const opensBeforeDeleted = openedShareTargets.length;
      act(() => {
        requestDeliverableSourceJump({
          serverId: 'srv-deleted-stale',
          sessionName: 'deck_deleted_stale',
          eventId: 'evt_deleted_stale_1',
        });
      });
      await waitFor(() => {
        expect(notices.some((n) => n.tone === 'error')).toBe(true);
      });
      expect(openedShareTargets).toHaveLength(opensBeforeDeleted);
      expect(peekPendingDeliverableSourceJump()).toBeNull();
    } finally {
      unsubNotice();
    }
  }, 20_000);

  it('routes cross-server deliverable file reveals through /api/shares/open for first-visit shared sub-sessions, resolves relative paths from sub cwd, and rejects offline/deleted servers', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableOpenRemote,
      requestDeliverableOpenRemote,
      subscribeDeliverableActionNotice,
    } = await import('../src/deliverable-navigation.js');
    const { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES } = await import('@shared/deliverables.js');
    __resetDeliverableNavigationForTests();
    const now = Date.now();
    sharedEntriesState.push(
      {
        id: 'entry-reveal-sub',
        shareId: 'sh-reveal-sub',
        role: 'viewer',
        status: 'active',
        serverId: 'srv-shared-reveal',
        serverName: 'Shared Reveal Box',
        target: { kind: 'subsession', subSessionId: 'rvchild1' },
        parentSessionName: 'deck_shared_main',
        targetLabel: 'Reveal Child',
        serverStatus: 'active',
        lastHeartbeatAt: now,
      },
      {
        id: 'entry-reveal-off',
        shareId: 'sh-reveal-off',
        role: 'participant',
        status: 'active',
        serverId: 'srv-shared-reveal-off',
        serverName: 'Offline Reveal Box',
        target: { kind: 'main', sessionName: 'deck_shared_off' },
        targetLabel: 'Offline Main',
        serverStatus: 'offline',
        lastHeartbeatAt: now - 300_000,
      },
    );
    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: Record<string, unknown> } : { target: {} };
        const target = body.target;
        if (target.kind === 'subsession' && target.subSessionId === 'rvchild1') {
          openedShareTargets.push(target);
          return makeJsonResponse({
            server: { id: 'srv-shared-reveal', name: 'Shared Reveal Box', status: 'active', lastHeartbeatAt: now },
            target: { serverId: 'srv-shared-reveal', kind: 'subsession', subSessionId: 'rvchild1' },
            coverage: { effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-reveal-sub'] },
            sessions: [{ sessionName: 'deck_shared_main', title: 'Shared Main', state: 'idle', agentType: 'claude-code', projectDir: '/shared-main' }],
            subSessions: [{
              subSessionId: 'rvchild1',
              sessionName: 'deck_sub_rvchild1',
              parentSessionName: 'deck_shared_main',
              title: 'Reveal Child',
              state: 'idle',
              agentType: 'claude-code',
              runtimeType: 'transport',
              cwd: '/shared-sub-cwd',
            }],
          });
        }
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    const notices: Array<{ message: string; tone?: string }> = [];
    const unsubNotice = subscribeDeliverableActionNotice((d) => notices.push({ message: d.message, tone: d.tone }));
    try {
      const makeRec = (sid: string, sess: string, path: string, projectDir: string | null = null) => ({
        id: `d_${sid}`,
        serverId: sid,
        serverName: sid,
        sessionName: sess,
        projectName: 'p',
        projectDir,
        sourceEventId: null,
        sourceEventTs: now,
        title: 'Pack',
        summary: '',
        tags: [],
        dedupKey: null,
        source: DELIVERABLE_SOURCES.MANUAL,
        pinned: false,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        items: [{
          id: `i_${sid}`,
          deliverableId: `d_${sid}`,
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'out.txt',
          note: '',
          serverId: sid,
          serverName: sid,
          targetPath: path,
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
          mimeType: 'text/plain',
          sizeBytes: 10,
          createdAt: now,
        }],
      });

      // 1. Offline shared server -> error notice, no /api/shares/open call, pending cleared.
      act(() => {
        const rec = makeRec('srv-shared-reveal-off', 'deck_shared_off', 'out.txt');
        requestDeliverableOpenRemote({ serverId: 'srv-shared-reveal-off', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
      });
      await waitFor(() => {
        expect(notices.some((n) => n.tone === 'error')).toBe(true);
      });
      expect(openedShareTargets).toHaveLength(0);
      expect(peekPendingDeliverableOpenRemote()).toBeNull();

      // 2. Deleted unknown server -> error notice, no /api/shares/open call, pending cleared.
      notices.length = 0;
      act(() => {
        const rec = makeRec('srv-deleted-missing', 'deck_missing', 'out.txt');
        requestDeliverableOpenRemote({ serverId: 'srv-deleted-missing', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
      });
      await waitFor(() => {
        expect(notices.some((n) => n.tone === 'error')).toBe(true);
      });
      expect(openedShareTargets).toHaveLength(0);
      expect(peekPendingDeliverableOpenRemote()).toBeNull();

      // 3. First-visit shared sub-session (NOT in owned servers list) -> opens via /api/shares/open
      // and opens the standalone deliverable file browser window after hydrating.
      notices.length = 0;
      act(() => {
        const rec = makeRec('srv-shared-reveal', 'deck_sub_rvchild1', 'sub/out.txt');
        requestDeliverableOpenRemote({ serverId: 'srv-shared-reveal', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
      });
      await waitFor(() => {
        expect(openedShareTargets).toEqual([{ serverId: 'srv-shared-reveal', kind: 'subsession', subSessionId: 'rvchild1' }]);
      });
      await waitFor(() => {
        const panel = screen.getByTestId('floating-panel-deliverable-filebrowser');
        expect(panel).toBeTruthy();
        expect(panel.textContent).toContain('out.txt');
      }, { timeout: 5_000 });
      expect(notices).toEqual([]);
      expect(peekPendingDeliverableOpenRemote()).toBeNull();
    } finally {
      unsubNotice();
      __resetDeliverableNavigationForTests();
    }
  }, 20_000);

  it('cancels an in-flight cross-server deliverable reveal when the user manually switches to server C (srv-2) so stale B never hijacks navigation back', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableOpenRemote,
      requestDeliverableOpenRemote,
    } = await import('../src/deliverable-navigation.js');
    const { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES } = await import('@shared/deliverables.js');
    __resetDeliverableNavigationForTests();
    const now = Date.now();
    // srv-1 (A) and srv-2 (C, label "mini" / deck_beta_brain) are already owned in this fixture;
    // register shared server B with a delayed /api/shares/open response.
    sharedEntriesState.push({
      id: 'entry-delayed-b',
      shareId: 'sh-delayed-b',
      role: 'participant',
      status: 'active',
      serverId: 'srv-delayed-b',
      serverName: 'Delayed B',
      target: { kind: 'main', sessionName: 'deck_delayed_b' },
      targetLabel: 'Delayed B',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    let resolveDelayedB: ((res: Response) => void) | null = null;
    let bOpenCalls = 0;
    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: { serverId?: string } } : { target: {} };
        if (body.target.serverId === 'srv-delayed-b') {
          bOpenCalls += 1;
          return new Promise<Response>((resolve) => {
            resolveDelayedB = resolve;
          });
        }
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    // 1. Trigger reveal for shared server B (stays in-flight waiting on /api/shares/open).
    act(() => {
      const rec = {
        id: 'd_delayed_b',
        serverId: 'srv-delayed-b',
        serverName: 'Delayed B',
        sessionName: 'deck_delayed_b',
        projectName: 'b',
        projectDir: '/b',
        sourceEventId: null,
        sourceEventTs: now,
        title: 'B Pack',
        summary: '',
        tags: [],
        dedupKey: null,
        source: DELIVERABLE_SOURCES.MANUAL,
        pinned: false,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        items: [{
          id: 'i_b',
          deliverableId: 'd_delayed_b',
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'b.txt',
          note: '',
          serverId: 'srv-delayed-b',
          serverName: 'Delayed B',
          targetPath: '/b/b.txt',
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
          mimeType: 'text/plain',
          sizeBytes: 10,
          createdAt: now,
        }],
      };
      requestDeliverableOpenRemote({ serverId: 'srv-delayed-b', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
    });
    await waitFor(() => {
      expect(bOpenCalls).toBe(1);
    });

    // 2. Manually switch to Server C (srv-2 "mini") while B's /api/shares/open is still pending.
    fireEvent.click(await screen.findByLabelText('mini'));
    await waitFor(() => {
      expect(screen.getByLabelText('mini').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
    });
    expect(peekPendingDeliverableOpenRemote()).toBeNull();

    // 3. Resolve the delayed B share response -> srv-2 MUST remain active, NO reveal window for B, NO re-dispatch!
    act(() => {
      resolveDelayedB?.(makeJsonResponse({
        server: { id: 'srv-delayed-b', name: 'Delayed B', status: 'active', lastHeartbeatAt: now },
        target: { serverId: 'srv-delayed-b', kind: 'main', sessionName: 'deck_delayed_b' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-delayed-b'] },
        sessions: [{ sessionName: 'deck_delayed_b', title: 'Delayed B', state: 'idle', agentType: 'claude-code', projectDir: '/b' }],
        subSessions: [],
      }));
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.getByLabelText('mini').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('session-pane-deck_decoy_brain').getAttribute('data-active')).toBe('true');
    expect(screen.queryByTestId('floating-panel-deliverable-filebrowser')).toBeNull();
    expect(bOpenCalls).toBe(1);
    __resetDeliverableNavigationForTests();
  }, 20_000);

  it('cancels an in-flight cross-server deliverable reveal when a newer local deliverable reveal is clicked on server A', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableOpenRemote,
      requestDeliverableOpenRemote,
    } = await import('../src/deliverable-navigation.js');
    const { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES } = await import('@shared/deliverables.js');
    __resetDeliverableNavigationForTests();
    sessionRevealCallbacks.clear();
    const now = Date.now();
    sharedEntriesState.push({
      id: 'entry-delayed-local-race',
      shareId: 'sh-delayed-local-race',
      role: 'participant',
      status: 'active',
      serverId: 'srv-delayed-race',
      serverName: 'Delayed B',
      target: { kind: 'main', sessionName: 'deck_delayed_race' },
      targetLabel: 'Delayed B',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    let resolveDelayedB: ((res: Response) => void) | null = null;
    let delayedBSignal: AbortSignal | undefined;
    let bOpenCalls = 0;
    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: { serverId?: string } } : { target: {} };
        if (body.target.serverId === 'srv-delayed-race') {
          bOpenCalls += 1;
          delayedBSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveDelayedB = resolve;
          });
        }
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(sessionRevealCallbacks.has('deck_alpha_brain')).toBe(true);
    });

    // 1. Trigger delayed cross-server reveal for shared server B.
    act(() => {
      const rec = {
        id: 'd_race_b',
        serverId: 'srv-delayed-race',
        serverName: 'Delayed B',
        sessionName: 'deck_delayed_race',
        projectName: 'b',
        projectDir: '/b',
        sourceEventId: null,
        sourceEventTs: now,
        title: 'B Pack',
        summary: '',
        tags: [],
        dedupKey: null,
        source: DELIVERABLE_SOURCES.MANUAL,
        pinned: false,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        items: [{
          id: 'i_race_b',
          deliverableId: 'd_race_b',
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'b.txt',
          note: '',
          serverId: 'srv-delayed-race',
          serverName: 'Delayed B',
          targetPath: '/b/b.txt',
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
          mimeType: 'text/plain',
          sizeBytes: 10,
          createdAt: now,
        }],
      };
      requestDeliverableOpenRemote({ serverId: 'srv-delayed-race', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
    });
    await waitFor(() => {
      expect(bOpenCalls).toBe(1);
    });

    // 2. Before B responds, click a newer local deliverable reveal on server A.
    act(() => {
      sessionRevealCallbacks.get('deck_alpha_brain')!({
        dir: '/alpha',
        highlightPath: '/alpha/newest.txt',
        sessionName: 'deck_alpha_brain',
        rootPath: '/alpha',
        serverId: 'srv-1',
      });
    });
    await waitFor(() => {
      const panel = screen.getByTestId('floating-panel-deliverable-filebrowser');
      expect(panel.textContent).toContain('newest.txt');
    });
    expect(peekPendingDeliverableOpenRemote()).toBeNull();
    expect(delayedBSignal?.aborted).toBe(true);

    // 3. Even if the delayed B response resolves ignoring AbortSignal, server A and newest.txt MUST win!
    act(() => {
      resolveDelayedB?.(makeJsonResponse({
        server: { id: 'srv-delayed-race', name: 'Delayed B', status: 'active', lastHeartbeatAt: now },
        target: { serverId: 'srv-delayed-race', kind: 'main', sessionName: 'deck_delayed_race' },
        coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-delayed-local-race'] },
        sessions: [{ sessionName: 'deck_delayed_race', title: 'Delayed B', state: 'idle', agentType: 'claude-code', projectDir: '/b' }],
        subSessions: [],
      }));
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    const panel = screen.getByTestId('floating-panel-deliverable-filebrowser');
    expect(panel.textContent).toContain('newest.txt');
    expect(panel.textContent).not.toContain('b.txt');
    expect(bOpenCalls).toBe(1);
    __resetDeliverableNavigationForTests();
  }, 20_000);

  it('cancels the second shared-open continuation after parent-session probe when a newer local deliverable reveal is clicked on server A', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableOpenRemote,
      requestDeliverableOpenRemote,
    } = await import('../src/deliverable-navigation.js');
    const { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES } = await import('@shared/deliverables.js');
    __resetDeliverableNavigationForTests();
    sessionRevealCallbacks.clear();
    const now = Date.now();
    // Server B ONLY has a parent main-session share grant covering target sub-session `deck_sub_probechild`.
    sharedEntriesState.push({
      id: 'entry-probe-parent-b',
      shareId: 'sh-probe-parent-b',
      role: 'participant',
      status: 'active',
      serverId: 'srv-probe-b',
      serverName: 'Probe B',
      target: { kind: 'main', sessionName: 'deck_probe_parent' },
      targetLabel: 'Probe Parent',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    let resolveSecondOpen: ((res: Response) => void) | null = null;
    let secondOpenSignal: AbortSignal | undefined;
    let bOpenCalls = 0;
    const origFetch = fetchMock.getMockImplementation()!;
    const probePayload = {
      server: { id: 'srv-probe-b', name: 'Probe B', status: 'active', lastHeartbeatAt: now },
      target: { serverId: 'srv-probe-b', kind: 'main', sessionName: 'deck_probe_parent' },
      coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-probe-parent-b'] },
      sessions: [{ sessionName: 'deck_probe_parent', title: 'Probe Parent', state: 'idle', agentType: 'claude-code', projectDir: '/pb' }],
      subSessions: [{
        id: 'probechild',
        subSessionId: 'probechild',
        sessionName: 'deck_sub_probechild',
        parentSessionName: 'deck_probe_parent',
        title: 'Probe Child',
        state: 'idle',
        agentType: 'claude-code',
        cwd: '/pb/sub',
      }],
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: { serverId?: string } } : { target: {} };
        if (body.target.serverId === 'srv-probe-b') {
          bOpenCalls += 1;
          if (bOpenCalls === 1) {
            // 1st call: parent-session probe resolves immediately with the matching sub-session.
            return makeJsonResponse(probePayload);
          }
          // 2nd call: follow-up handleOpenSharedEntry stays delayed in flight!
          secondOpenSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveSecondOpen = resolve;
          });
        }
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
      expect(sessionRevealCallbacks.has('deck_alpha_brain')).toBe(true);
    });

    // 1. Trigger cross-server reveal for sub-session on server B (only parent grant exists).
    act(() => {
      const rec = {
        id: 'd_probe_b',
        serverId: 'srv-probe-b',
        serverName: 'Probe B',
        sessionName: 'deck_sub_probechild',
        projectName: 'pb',
        projectDir: '/pb/sub',
        sourceEventId: null,
        sourceEventTs: now,
        title: 'Probe B Pack',
        summary: '',
        tags: [],
        dedupKey: null,
        source: DELIVERABLE_SOURCES.MANUAL,
        pinned: false,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        items: [{
          id: 'i_probe_b',
          deliverableId: 'd_probe_b',
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'probe.txt',
          note: '',
          serverId: 'srv-probe-b',
          serverName: 'Probe B',
          targetPath: '/pb/sub/probe.txt',
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
          mimeType: 'text/plain',
          sizeBytes: 10,
          createdAt: now,
        }],
      };
      requestDeliverableOpenRemote({ serverId: 'srv-probe-b', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
    });

    // Wait until the 1st probe finished AND the 2nd follow-up handleOpenSharedEntry is in flight.
    await waitFor(() => {
      expect(bOpenCalls).toBe(2);
    });

    // 2. While the 2nd shared-open is still in flight, click a local deliverable reveal on server A.
    act(() => {
      sessionRevealCallbacks.get('deck_alpha_brain')!({
        dir: '/alpha',
        highlightPath: '/alpha/newest.txt',
        sessionName: 'deck_alpha_brain',
        rootPath: '/alpha',
        serverId: 'srv-1',
      });
    });
    await waitFor(() => {
      const panel = screen.getByTestId('floating-panel-deliverable-filebrowser');
      expect(panel.textContent).toContain('newest.txt');
    });
    expect(peekPendingDeliverableOpenRemote()).toBeNull();
    expect(secondOpenSignal?.aborted).toBe(true);

    // 3. Even if the delayed 2nd response resolves ignoring AbortSignal, server A and newest.txt MUST stay intact!
    act(() => {
      resolveSecondOpen?.(makeJsonResponse(probePayload));
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    const panel = screen.getByTestId('floating-panel-deliverable-filebrowser');
    expect(panel.textContent).toContain('newest.txt');
    expect(panel.textContent).not.toContain('probe.txt');
    expect(bOpenCalls).toBe(2);
    __resetDeliverableNavigationForTests();
  }, 20_000);

  it('preserves forward-slash UNC //server/share dir in cross-server deliverable reveal when projectDir and session cwd are missing', async () => {
    const {
      __resetDeliverableNavigationForTests,
      peekPendingDeliverableOpenRemote,
      requestDeliverableOpenRemote,
    } = await import('../src/deliverable-navigation.js');
    const { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES } = await import('@shared/deliverables.js');
    __resetDeliverableNavigationForTests();
    const now = Date.now();
    sharedEntriesState.push({
      id: 'entry-unc-missing-base',
      shareId: 'sh-unc-missing-base',
      role: 'participant',
      status: 'active',
      serverId: 'srv-unc-win',
      serverName: 'Win UNC',
      target: { kind: 'main', sessionName: 'deck_unc_win' },
      targetLabel: 'Win UNC',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });
    const origFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { target: { serverId?: string } } : { target: {} };
        if (body.target.serverId === 'srv-unc-win') {
          return makeJsonResponse({
            server: { id: 'srv-unc-win', name: 'Win UNC', status: 'active', lastHeartbeatAt: now },
            target: { serverId: 'srv-unc-win', kind: 'main', sessionName: 'deck_unc_win' },
            coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['entry-unc-missing-base'] },
            // Explicitly omit projectDir so app.tsx falls through with no directory base.
            sessions: [{ sessionName: 'deck_unc_win', title: 'Win UNC', state: 'idle', agentType: 'claude-code' }],
            subSessions: [],
          });
        }
      }
      return origFetch(input, init);
    });

    const { App } = await loadApp();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-active')).toBe('true');
    });

    act(() => {
      const rec = {
        id: 'd_unc_missing',
        serverId: 'srv-unc-win',
        serverName: 'Win UNC',
        sessionName: 'deck_unc_win',
        projectName: 'win',
        projectDir: null,
        sourceEventId: null,
        sourceEventTs: now,
        title: 'Win UNC Pack',
        summary: '',
        tags: [],
        dedupKey: null,
        source: DELIVERABLE_SOURCES.MANUAL,
        pinned: false,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        items: [{
          id: 'i_unc_missing',
          deliverableId: 'd_unc_missing',
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'file.txt',
          note: '',
          serverId: 'srv-unc-win',
          serverName: 'Win UNC',
          targetPath: '//srv/share/sub/file.txt',
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
          mimeType: 'text/plain',
          sizeBytes: 10,
          createdAt: now,
        }],
      };
      requestDeliverableOpenRemote({ serverId: 'srv-unc-win', item: rec.items[0]!, deliverable: rec, mode: 'reveal' });
    });

    await waitFor(() => {
      const panel = screen.getByTestId('floating-panel-deliverable-filebrowser');
      expect(panel).toBeTruthy();
      expect(panel.textContent).toContain('//srv/share/sub');
    }, { timeout: 5_000 });
    expect(peekPendingDeliverableOpenRemote()).toBeNull();
    __resetDeliverableNavigationForTests();
  }, 20_000);

  it('reuses pooled WsClient and keeps same-name deck_cd_brain panes resident across aggregate cross-server switches, then cleans up on exit', async () => {
    const now = Date.now();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      state: 'idle',
      label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      state: 'idle',
      label: 'CD',
    });
    writeCachedServerSessions('srv-1', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      state: 'idle',
      label: 'CD',
    }]);
    writeCachedServerSessions('srv-2', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      state: 'idle',
      label: 'CD',
    }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    // Enter Workspace Aggregate mode explicitly
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => {
      expect(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain')).toBeTruthy();
      expect(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain')).toBeTruthy();
    });

    // Wait for srv-1 socket to be connected & session_list received
    await waitFor(() => {
      const ws1 = wsInstances.find((w) => w.serverId === 'srv-1');
      expect(ws1).toBeTruthy();
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
    });
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });

    // Switch to srv-2:deck_cd_brain
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });

    // Both same-name panes remain mounted simultaneously; srv-1 is NOT disconnected
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('false');
    });
    const srv1SocketsAfterSwitch = wsInstances.filter((w) => w.serverId === 'srv-1');
    const liveWs1 = srv1SocketsAfterSwitch[srv1SocketsAfterSwitch.length - 1]!;
    expect(liveWs1.disconnect).not.toHaveBeenCalled();

    const ws1CountBefore = wsInstances.filter((w) => w.serverId === 'srv-1').length;
    const ws2CountBefore = wsInstances.filter((w) => w.serverId === 'srv-2').length;

    // Background session_list on parked srv-1 updates ONLY srv-1's pool snapshot without mutating active srv-2
    act(() => {
      ws1.emitMessage({
        type: 'session_list',
        daemonVersion: '1.0.0',
        sessions: [{ ...srv1SessionsState[0], state: 'running' }],
      });
    });

    // Switch back to srv-1:deck_cd_brain -> hot reuse: 0 new WsClient, 0 disconnect, zero unmount
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('false');
    });
    expect(wsInstances.filter((w) => w.serverId === 'srv-1').length).toBe(ws1CountBefore);
    expect(wsInstances.filter((w) => w.serverId === 'srv-2').length).toBe(ws2CountBefore);
    expect(ws1.disconnect).not.toHaveBeenCalled();
    expect(ws2.disconnect).not.toHaveBeenCalled();

    // Exit aggregate view by selecting single-server srv-1 (k1-srv) -> parked srv-2 must be disconnected & unmounted
    fireEvent.click(screen.getByRole('button', { name: 'k1-srv' }));
    await waitFor(() => {
      expect(ws2.disconnect).toHaveBeenCalled();
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')).toBeNull();
    });
  }, 20_000);

  it('isolates identical-catalog transport subscriptions, keeps daemon.offline false, restores hot subSessions, and scopes askAnswer to the pane server', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'CD',
    });
    subSessionsByServerState.set('srv-1', [{
      id: 'sub-srv1-1',
      server_id: 'srv-1',
      type: 'codex-sdk',
      shell_bin: null,
      runtime_type: 'transport',
      provider_id: 'codex-sdk',
      provider_session_id: null,
      cwd: '/tmp/s1',
      label: 'Srv1 Worker',
      closed_at: null,
      created_at: now,
      updated_at: now,
      cc_session_id: null,
      gemini_session_id: null,
      parent_session: 'deck_cd_brain',
      description: null,
      cc_preset_id: null,
      requested_model: null,
      active_model: null,
    }]);
    writeCachedServerSessions('srv-1', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'CD',
    }]);
    writeCachedServerSessions('srv-2', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'CD',
    }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true);
    });
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });

    await waitFor(() => {
      expect(ws1.subscribeTransportSession).toHaveBeenCalledWith('deck_cd_brain', { replayHistory: false });
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.keepAlive).toBe(true);
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.ws).toBe(ws1);
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv1-1')).toBe(true);
    });

    // Switch to srv-2 with IDENTICAL deck_cd_brain catalog
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
    });
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });

    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
      expect(ws1.unsubscribeTransportSession).toHaveBeenCalledWith('deck_cd_brain');
      expect(ws2.subscribeTransportSession).toHaveBeenCalledWith('deck_cd_brain', { replayHistory: false });
      expect(panePropsByKey.get('srv-2:deck_cd_brain')?.ws).toBe(ws2);
    });

    // Ask answer invoked on parked srv-1 resident pane must route strictly to ws1 (never ws2)
    act(() => {
      panePropsByKey.get('srv-1:deck_cd_brain')?.onAskAnswer?.('tu-1', 'yes-srv1', 'ev-1');
    });
    expect(ws1.askAnswer).toHaveBeenCalledWith('deck_cd_brain', 'yes-srv1', { toolUseId: 'tu-1' });
    expect(ws2.askAnswer).not.toHaveBeenCalled();

    // Parked srv-1 receives explicit daemon.offline while browser WS stays connected
    act(() => {
      ws1.emitMessage({ type: 'daemon.offline' });
    });

    // Switch back to srv-1 -> must NOT turn daemonOnline back to true, must re-subscribe on ws1, and preserve srv-1 subSessions
    ws1.subscribeTransportSession.mockClear();
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      expect(ws2.unsubscribeTransportSession).toHaveBeenCalledWith('deck_cd_brain');
      expect(ws1.subscribeTransportSession).toHaveBeenCalledWith('deck_cd_brain', { replayHistory: false });
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.ws).toBe(ws1);
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv1-1')).toBe(true);
    });
    // Pool snapshot must retain daemonOnline === false strictly
    const { aggregateWsPool } = await import('../src/aggregate-ws-pool.js');
    const srv1Entry = aggregateWsPool.getKeys().map((k) => aggregateWsPool.get(k)).find((e) => e?.serverId === 'srv-1');
    expect(srv1Entry?.snapshot.daemonOnline).toBe(false);
  }, 20_000);

  it('keeps sub-session events and close/restart scoped to the active server socket across hot switch (P0 #1)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    subSessionsByServerState.set('srv-1', [{
      id: 'sub-srv1-1', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk',
      provider_session_id: null, cwd: '/tmp/s1', label: 'Srv1 Worker', closed_at: null, created_at: now, updated_at: now,
      cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null,
    }]);
    subSessionsByServerState.set('srv-2', [{
      id: 'sub-srv2-1', server_id: 'srv-2', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk',
      provider_session_id: null, cwd: '/tmp/s2', label: 'Srv2 Worker', closed_at: null, created_at: now, updated_at: now,
      cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null,
    }]);
    writeCachedServerSessions('srv-1', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    writeCachedServerSessions('srv-2', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true));
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });
    await waitFor(() => {
      expect(subSessionBarHandlers.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv1-1')).toBe(true);
    });

    // Switch to srv-2 and inject srv-1 subsession create/remove events immediately across the switch boundary
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    act(() => {
      ws1.emitMessage({ type: 'subsession.created', id: 'sub-leak-from-srv1', sessionName: 'deck_sub_sub-leak-from-srv1', sessionType: 'codex-sdk', parentSession: 'deck_cd_brain', label: 'Leak', state: 'idle' });
      ws1.emitMessage({ type: 'subsession.removed', id: 'sub-srv2-1', sessionName: 'deck_sub_sub-srv2-1' });
    });

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true));
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });

    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
      expect(subSessionBarHandlers.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv2-1')).toBe(true);
    });
    expect(subSessionBarHandlers.subSessions.some((s) => s.sessionName === 'deck_sub_sub-leak-from-srv1')).toBe(false);

    // Hot switch back to srv-1 then right back to srv-2; send close/restart on srv-2 -> must route ONLY to ws2
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true'));
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true'));

    act(() => {
      ws1.emitMessage({ type: 'subsession.created', id: 'sub-leak-2', sessionName: 'deck_sub_sub-leak-2', sessionType: 'codex-sdk', parentSession: 'deck_cd_brain', label: 'Leak2', state: 'idle' });
      ws1.emitMessage({ type: 'subsession.removed', id: 'sub-srv2-1', sessionName: 'deck_sub_sub-srv2-1' });
      subSessionBarHandlers.onRestart?.('sub-srv2-1');
      subSessionBarHandlers.onClose?.('sub-srv2-1');
    });

    expect(subSessionBarHandlers.subSessions.some((s) => s.sessionName === 'deck_sub_sub-leak-2')).toBe(false);
    expect(subSessionBarHandlers.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv2-1')).toBe(true);
    expect(ws2.subSessionRestart).toHaveBeenCalledWith('deck_sub_sub-srv2-1');
    expect(ws2.subSessionStop).toHaveBeenCalledWith('deck_sub_sub-srv2-1');
    expect(ws1.subSessionRestart).not.toHaveBeenCalled();
    expect(ws1.subSessionStop).not.toHaveBeenCalled();
  }, 20_000);

  it('updates parked srv-1 sub-session catalog immediately on hot return even while HTTP /sub-sessions is delayed (P0 #2)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    subSessionsByServerState.set('srv-1', [{
      id: 'sub-srv1-old', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk',
      provider_session_id: null, cwd: '/tmp/s1', label: 'Old Worker', closed_at: null, created_at: now, updated_at: now,
      cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null,
    }]);
    writeCachedServerSessions('srv-1', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    writeCachedServerSessions('srv-2', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true));
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });
    await waitFor(() => {
      expect(subSessionBarHandlers.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv1-old')).toBe(true);
    });

    // Switch to srv-2 so srv-1 is parked
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true));
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });
    await waitFor(() => expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true'));

    // While srv-1 is parked, add sub-srv1-live and remove sub-srv1-old
    act(() => {
      ws1.emitMessage({
        type: 'subsession.created',
        id: 'sub-srv1-live',
        sessionName: 'deck_sub_sub-srv1-live',
        sessionType: 'codex-sdk',
        parentSession: 'deck_cd_brain',
        label: 'Live Worker',
        state: 'running',
      });
      ws1.emitMessage({ type: 'subsession.removed', id: 'sub-srv1-old', sessionName: 'deck_sub_sub-srv1-old' });
    });

    // Hold srv-1 HTTP /sub-sessions open so the first frame MUST come from the live parked pool snapshot
    let resolveDelayed!: (res: Response) => void;
    subSessionListOverrides.set('srv-1', () => new Promise<Response>((resolve) => { resolveDelayed = resolve; }));

    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv1-live')).toBe(true);
    });
    expect(panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.some((s) => s.sessionName === 'deck_sub_sub-srv1-old')).toBe(false);

    // Release delayed HTTP request cleanly
    if (resolveDelayed) {
      resolveDelayed(makeJsonResponse({
        subSessions: [{
          id: 'sub-srv1-live', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk',
          provider_session_id: null, cwd: '/tmp/s1', label: 'Live Worker', closed_at: null, created_at: now, updated_at: now,
          cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null,
        }],
      }));
    }
  }, 20_000);

  it('stores primary-account AskQuestion submitted answers under auth.userId\\0serverId (not default) and isolates same-name tabs (P0 #3)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    writeCachedServerSessions('srv-1', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    writeCachedServerSessions('srv-2', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true));
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });

    await waitFor(() => {
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.onAskAnswer).toBeTruthy();
      expect(activeAskDismissRef.current?.serverId).toBe('srv-1');
    });

    // Submit answer on srv-1 while active
    act(() => {
      panePropsByKey.get('srv-1:deck_cd_brain')?.onAskAnswer?.('tu-p03', 'answer-for-srv1', 'ev-p03');
    });
    expect(ws1.askAnswer).toHaveBeenCalledWith('deck_cd_brain', 'answer-for-srv1', { toolUseId: 'tu-p03' });

    const {
      ASK_QUESTION_DISMISS_STORAGE_KEY,
      buildAskQuestionDismissScope,
      getPendingQuestionIdentityKey,
      getPendingQuestionKey,
      loadPersistedAskDismissals,
    } = await import('../src/ask-question-dismiss.js');
    const primaryScopeSrv1 = buildAskQuestionDismissScope('user-ws-1', 'srv-1');
    const defaultScopeSrv1 = buildAskQuestionDismissScope('default', 'srv-1');
    const companionScopeSrv1 = buildAskQuestionDismissScope('companion-u2', 'srv-1');
    const primaryScopeSrv2 = buildAskQuestionDismissScope('user-ws-1', 'srv-2');
    const cardKey = getPendingQuestionKey('deck_cd_brain', 'tu-p03', 'ev-p03');
    const identityKey = getPendingQuestionIdentityKey('deck_cd_brain', 'tu-p03', 'ev-p03');
    expect(primaryScopeSrv1).toBe('user-ws-1\0srv-1');
    const rawPersisted = JSON.parse(localStorage.getItem(ASK_QUESTION_DISMISS_STORAGE_KEY) ?? '[]') as Array<[string, string, string]>;
    expect(rawPersisted.some(([scope, key, code]) => scope === primaryScopeSrv1 && key === identityKey && code === 'a')).toBe(true);
    expect(rawPersisted.some(([scope, key]) => scope === primaryScopeSrv1 && key === cardKey)).toBe(false);
    expect(rawPersisted.some(([scope]) => scope === defaultScopeSrv1)).toBe(false);
    expect(loadPersistedAskDismissals(primaryScopeSrv1).get(identityKey)).toBe('answered');
    expect(loadPersistedAskDismissals(primaryScopeSrv1).has(cardKey)).toBe(false);
    expect(loadPersistedAskDismissals(defaultScopeSrv1).size).toBe(0);
    expect(loadPersistedAskDismissals(companionScopeSrv1).size).toBe(0);
    expect(loadPersistedAskDismissals(primaryScopeSrv2).size).toBe(0);
    await waitFor(() => {
      expect(activeAskDismissRef.current?.submittedAnswers?.get(cardKey)).toBe('answer-for-srv1');
    });

    // Switch to srv-2 (identical sessionName) -> srv-1 submitted answer MUST NOT leak into srv-2
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true));
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
      expect(activeAskDismissRef.current?.serverId).toBe('srv-2');
    });
    expect(activeAskDismissRef.current?.submittedAnswers?.get(cardKey)).toBeUndefined();

    // Submit from resident srv-1 pane while srv-2 is active -> must write into user-ws-1\0srv-1 (never default\0srv-1 or srv-2)
    act(() => {
      panePropsByKey.get('srv-1:deck_cd_brain')?.onAskAnswer?.('tu-p03-resident', 'answer-resident-srv1', 'ev-p03-r');
    });
    const residentKey = getPendingQuestionKey('deck_cd_brain', 'tu-p03-resident', 'ev-p03-r');
    expect(ws1.askAnswer).toHaveBeenCalledWith('deck_cd_brain', 'answer-resident-srv1', { toolUseId: 'tu-p03-resident' });
    expect(activeAskDismissRef.current?.submittedAnswers?.get(residentKey)).toBeUndefined();

    // Switch back to srv-1 -> BOTH active and resident answers are read back from user-ws-1\0srv-1
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      expect(activeAskDismissRef.current?.serverId).toBe('srv-1');
    });
    expect(activeAskDismissRef.current?.submittedAnswers?.get(cardKey)).toBe('answer-for-srv1');
    expect(activeAskDismissRef.current?.submittedAnswers?.get(residentKey)).toBe('answer-resident-srv1');
  }, 20_000);

  it('keeps companion share WS, hooks, and AskQuestion scope working when primary also owns the same serverId (Round 4 P0 #1)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    writeCachedServerSessions('srv-1', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    sharedEntriesState.splice(0, sharedEntriesState.length, {
      id: 'entry-overlap-comp',
      serverId: 'srv-1',
      serverName: 'k1-srv-comp',
      accountUserId: 'user-comp-2',
      accountBadge: 'Comp',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_shared_comp' },
      targetLabel: 'Shared Comp',
      effectiveRole: 'participant',
      status: 'active',
      createdAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-1', sessionName: 'deck_shared_comp', serverName: 'k1-srv-comp', project: 'comp', label: 'Shared Comp', agentType: 'codex-sdk', addedAt: 2, sharedEntryId: 'entry-overlap-comp' },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const baseFetch = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const expectedUser = headers.get('X-IMCodes-Expected-User-Id');
      if (url.endsWith('/api/auth/accounts')) {
        return makeJsonResponse({
          accounts: [],
          companionAccounts: [{ userId: 'user-comp-2', username: 'companion', displayName: 'Companion', source: 'plugin' }],
        });
      }
      if (url.endsWith('/api/auth/companion-tokens')) {
        return makeJsonResponse({
          tokens: {
            'user-comp-2': {
              userId: 'user-comp-2',
              token: 'tok_comp_2',
              expiresAt: now + 300_000,
              source: 'plugin',
            },
          },
        });
      }
      if (url.endsWith('/api/server') && expectedUser === 'user-comp-2') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'k1-srv-comp', status: 'online', lastHeartbeatAt: now, createdAt: now }],
        });
      }
      if (url.endsWith('/api/shares')) {
        return makeJsonResponse({ entries: expectedUser === 'user-comp-2' ? sharedEntriesState : [] });
      }
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        return makeJsonResponse({
          server: { id: 'srv-1', name: 'k1-srv-comp', status: 'active', lastHeartbeatAt: now },
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_shared_comp' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['entry-overlap-comp'],
            primaryShareId: 'entry-overlap-comp',
            authorizedAt: now,
          },
          sessions: [{ sessionName: 'deck_shared_comp', title: 'Shared Comp', state: 'idle', agentType: 'codex-sdk' }],
          subSessions: [],
        });
      }
      return baseFetch ? baseFetch(input, init) : makeJsonResponse({});
    });

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-1' && !w.shareTarget)).toBe(true));
    const wsOwned = wsInstances.find((w) => w.serverId === 'srv-1' && !w.shareTarget)!;
    act(() => {
      wsOwned.connected = true;
      wsOwned.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      wsOwned.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });
    await waitFor(() => {
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.ws).toBe(wsOwned);
    });

    // Open companion share on the EXACT SAME serverId srv-1 via the real SharedEntriesPanel row
    await waitFor(() => {
      const shareBadge = view.container.querySelector('[data-testid="shared-entry-account-badge-entry-overlap-comp"]');
      expect(shareBadge).toBeTruthy();
    });
    const shareRow = view.container.querySelector('[data-testid="shared-entry-account-badge-entry-overlap-comp"]')!.closest('button.shared-entry-row')!;
    fireEvent.click(shareRow);

    await waitFor(() => {
      const shareWs = wsInstances.find((w) => w.serverId === 'srv-1' && w.shareTarget && w.accountUserId === 'user-comp-2');
      expect(shareWs).toBeTruthy();
      expect(panePropsByKey.get('srv-1:deck_shared_comp')?.ws).toBe(shareWs);
      expect(panePropsByKey.get('srv-1:deck_shared_comp')?.connected).toBe(true);
    });
    const wsShare = wsInstances.find((w) => w.serverId === 'srv-1' && w.shareTarget && w.accountUserId === 'user-comp-2')!;
    act(() => {
      wsShare.connected = true;
      wsShare.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
    });

    const { getPendingQuestionKey } = await import('../src/ask-question-dismiss.js');
    // Answer on active companion share MUST route to wsShare and store under user-comp-2\0srv-1
    act(() => {
      panePropsByKey.get('srv-1:deck_shared_comp')?.onAskAnswer?.('tu-comp', 'ans-comp', 'ev-comp');
    });
    expect(wsShare.askAnswer).toHaveBeenCalledWith('deck_shared_comp', 'ans-comp', { toolUseId: 'tu-comp' });
    expect(wsOwned.askAnswer).not.toHaveBeenCalled();
    const compCardKey = getPendingQuestionKey('deck_shared_comp', 'tu-comp', 'ev-comp');
    await waitFor(() => {
      expect(activeAskDismissRef.current?.submittedAnswers?.get(compCardKey)).toBe('ans-comp');
    });

    // Return to primary owned srv-1 via Workspace -> ws, askAnswer, and submittedAnswers revert to primary scope
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => expect(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain')).toBeTruthy());
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      const returnedWs = panePropsByKey.get('srv-1:deck_cd_brain')?.ws as { serverId?: string; accountUserId: string | null; shareTarget: Record<string, unknown> | null } | undefined;
      expect(returnedWs?.serverId).toBe('srv-1');
      expect(returnedWs?.accountUserId).toBeNull();
      expect(returnedWs?.shareTarget).toBeNull();
      expect(returnedWs).not.toBe(wsShare);
    });
    const wsOwnedReturn = panePropsByKey.get('srv-1:deck_cd_brain')?.ws as typeof wsOwned;
    expect(activeAskDismissRef.current?.submittedAnswers?.get(compCardKey)).toBeUndefined();
    act(() => {
      panePropsByKey.get('srv-1:deck_cd_brain')?.onAskAnswer?.('tu-own', 'ans-own', 'ev-own');
    });
    expect(wsOwnedReturn.askAnswer).toHaveBeenCalledWith('deck_cd_brain', 'ans-own', { toolUseId: 'tu-own' });
    expect(wsShare.askAnswer).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('prevents stale parked HTTP /sub-sessions from resurrecting deleted rows, resetting live state, or dropping incognito sub-sessions (Round 4 P0 #2)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    subSessionsByServerState.set('srv-1', [{
      id: 'sub-del', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk',
      provider_session_id: null, cwd: '/tmp/s1', label: 'Will Delete', closed_at: null, created_at: now, updated_at: now,
      cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null,
    }]);
    writeCachedServerSessions('srv-1', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    writeCachedServerSessions('srv-2', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true));
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
      ws1.emitMessage({
        type: 'subsession.created',
        id: 'sub-incog',
        sessionName: 'deck_sub_sub-incog',
        sessionType: 'shell',
        parentSession: 'deck_cd_brain',
        label: 'Secret Worker',
        state: 'running',
        incognito: true,
      });
    });
    await waitFor(() => {
      const names = panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.map((s) => s.sessionName) ?? [];
      expect(names).toContain('deck_sub_sub-del');
      expect(names).toContain('deck_sub_sub-incog');
    });

    // Switch to srv-2 so srv-1 is parked
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true));
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });
    await waitFor(() => expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true'));

    // Hold parked HTTP /sub-sessions open while reconnect triggers background refresh
    let resolveStale!: (res: Response) => void;
    let staleGetStarted!: () => void;
    const staleStartedPromise = new Promise<void>((r) => { staleGetStarted = r; });
    subSessionListOverrides.set('srv-1', () => {
      staleGetStarted();
      return new Promise<Response>((resolve) => { resolveStale = resolve; });
    });

    act(() => {
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'reconnect' });
    });
    await staleStartedPromise;

    // Newer WS events arrive WHILE stale HTTP GET is in flight
    act(() => {
      ws1.emitMessage({ type: 'subsession.removed', id: 'sub-del', sessionName: 'deck_sub_sub-del' });
      ws1.emitMessage({
        type: 'subsession.created',
        id: 'sub-live',
        sessionName: 'deck_sub_sub-live',
        sessionType: 'codex-sdk',
        parentSession: 'deck_cd_brain',
        label: 'Live After Reconnect',
        state: 'running',
      });
    });

    // Now deliver the stale HTTP response that still has sub-del and lacks sub-live & sub-incog
    resolveStale(makeJsonResponse({
      subSessions: [{
        id: 'sub-del', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk',
        provider_session_id: null, cwd: '/tmp/s1', label: 'Will Delete', closed_at: null, created_at: now, updated_at: now,
        cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null,
      }],
    }));
    await act(async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 20)); });

    // Hold return HTTP GET open so hot switch first frame comes purely from the reconciled pool snapshot
    let resolveReturn!: (res: Response) => void;
    subSessionListOverrides.set('srv-1', () => new Promise<Response>((resolve) => { resolveReturn = resolve; }));

    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      const names = panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.map((s) => s.sessionName) ?? [];
      expect(names).toContain('deck_sub_sub-live');
      expect(names).toContain('deck_sub_sub-incog');
    });
    expect(panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.map((s) => s.sessionName)).not.toContain('deck_sub_sub-del');

    resolveReturn?.(makeJsonResponse({ subSessions: [] }));
  }, 20_000);

  it('pins parked owned /sub-sessions HTTP reconcile to primary account even while a companion share of the same serverId is active (Round 5 P0 #2)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain', project_name: 'cd', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle', label: 'CD',
    });
    writeCachedServerSessions('srv-1', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    writeCachedServerSessions('srv-2', [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle', label: 'CD' }]);
    sharedEntriesState.splice(0, sharedEntriesState.length, {
      id: 'entry-overlap-reconcile',
      serverId: 'srv-1',
      serverName: 'k1-srv-comp',
      accountUserId: 'user-comp-2',
      accountBadge: 'Comp',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_shared_comp' },
      targetLabel: 'Shared Comp',
      effectiveRole: 'participant',
      status: 'active',
      createdAt: now,
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    const parkedSubRequests: Array<{ expectedUser: string | null; auth: string | null }> = [];
    let recordParkedRequests = false;
    const baseFetch = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const expectedUser = headers.get('X-IMCodes-Expected-User-Id');
      if (url.endsWith('/api/auth/accounts')) {
        return makeJsonResponse({
          accounts: [],
          companionAccounts: [{ userId: 'user-comp-2', username: 'companion', displayName: 'Companion', source: 'plugin' }],
        });
      }
      if (url.endsWith('/api/auth/companion-tokens')) {
        return makeJsonResponse({
          tokens: {
            'user-comp-2': { userId: 'user-comp-2', token: 'tok_comp_2', expiresAt: now + 300_000, source: 'plugin' },
          },
        });
      }
      if (url.endsWith('/api/server') && expectedUser === 'user-comp-2') {
        return makeJsonResponse({
          servers: [{ id: 'srv-1', name: 'k1-srv-comp', status: 'online', lastHeartbeatAt: now, createdAt: now }],
        });
      }
      if (url.endsWith('/api/shares')) {
        return makeJsonResponse({ entries: expectedUser === 'user-comp-2' ? sharedEntriesState : [] });
      }
      if (url.split('?')[0].endsWith('/api/shares/open')) {
        return makeJsonResponse({
          server: { id: 'srv-1', name: 'k1-srv-comp', status: 'active', lastHeartbeatAt: now },
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_shared_comp' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['entry-overlap-reconcile'],
            primaryShareId: 'entry-overlap-reconcile',
            authorizedAt: now,
          },
          sessions: [{ sessionName: 'deck_shared_comp', title: 'Shared Comp', state: 'idle', agentType: 'codex-sdk' }],
          subSessions: [],
        });
      }
      if (url.includes('/api/server/srv-1/sub-sessions')) {
        if (recordParkedRequests) {
          parkedSubRequests.push({ expectedUser, auth: headers.get('Authorization') });
        }
        return makeJsonResponse({
          subSessions: expectedUser === 'user-comp-2'
            ? [{ id: 'sub-comp-only', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk', provider_session_id: null, cwd: '/c', label: 'Comp Only', closed_at: null, created_at: now, updated_at: now, cc_session_id: null, gemini_session_id: null, parent_session: 'deck_shared_comp', description: null, cc_preset_id: null, requested_model: null, active_model: null }]
            : [{ id: 'sub-owned-only', server_id: 'srv-1', type: 'codex-sdk', shell_bin: null, runtime_type: 'transport', provider_id: 'codex-sdk', provider_session_id: null, cwd: '/o', label: 'Owned Only', closed_at: null, created_at: now, updated_at: now, cc_session_id: null, gemini_session_id: null, parent_session: 'deck_cd_brain', description: null, cc_preset_id: null, requested_model: null, active_model: null }],
        });
      }
      return baseFetch ? baseFetch(input, init) : makeJsonResponse({});
    });

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-1' && !w.shareTarget)).toBe(true));
    const wsOwned = wsInstances.find((w) => w.serverId === 'srv-1' && !w.shareTarget)!;
    act(() => {
      wsOwned.connected = true;
      wsOwned.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      wsOwned.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });
    await waitFor(() => {
      expect(panePropsByKey.get('srv-1:deck_cd_brain')?.subSessions.some((s) => s.sessionName === 'deck_sub_sub-owned-only')).toBe(true);
    });

    // Switch to srv-2 so primary owned srv-1 is parked in aggregateWsPool
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true));
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
    });

    // Directly set active server account scope to companion on overlapping srv-1 (simulating active companion share)
    const { setSelectedServerAccountScope } = await import('../src/api.js');
    const { aggregateWsPool } = await import('../src/aggregate-ws-pool.js');
    setSelectedServerAccountScope({ serverId: 'srv-1', accountUserId: 'user-comp-2' });

    // Trigger parked primary owned srv-1 reconnect while companion scope is active on srv-1
    recordParkedRequests = true;
    act(() => {
      wsOwned.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'reconnect' });
    });
    await waitFor(() => {
      expect(parkedSubRequests.length).toBeGreaterThanOrEqual(1);
    });
    expect(parkedSubRequests.every((r) => r.expectedUser !== 'user-comp-2' && r.auth !== 'Bearer tok_comp_2')).toBe(true);
    await waitFor(() => {
      const ownedEntry = aggregateWsPool.getKeys().map((k) => aggregateWsPool.get(k)).find((e) => e?.ws === wsOwned);
      expect(ownedEntry?.snapshot.subSessions.map((s) => s.id)).toEqual(['sub-owned-only']);
    });
    setSelectedServerAccountScope(null);
  }, 20_000);

  it('keeps synced external relay items with colliding serverId/sessionName non-routable on plain web browsers', async () => {
    const now = Date.now();
    const extRelay = 'https://external-relay.example';
    const extTabId = `relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`;
    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'running',
      label: 'Primary CD',
    });
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Ext Relay', serverName: 'Ext Srv', project: 'ext', label: 'Ext CD', agentType: 'codex-sdk', addedAt: 1 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_cd_brain');

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace')).toBeTruthy();
      expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('1');
    });
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => {
      expect(screen.getByTestId(`workspace-tab-server-${extTabId}`)).toBeTruthy();
    });

    const extTabButton = screen.getByTestId(`workspace-tab-server-${extTabId}`).closest('[role="tab"]')!;
    fireEvent.click(extTabButton);
    await new Promise((r) => setTimeout(r, 80));

    // External tab with same serverId/sessionName must NOT mount or route into primary srv-1 pane
    expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-active="true"]')).toBeNull();
    // And clicking it must NOT spawn an aggregate pool WS for srv-1 via the external tab
    const { aggregateWsPool } = await import('../src/aggregate-ws-pool.js');
    expect(aggregateWsPool.getKeys()).toHaveLength(0);
  }, 15_000);

  it('isolates context-menu remove and hides jump/live actions for external tabs colliding with a primary same-ID session (including supported client with serverMissing=false)', async () => {
    const now = Date.now();
    const extRelay = 'https://external-relay.example';
    const extTabId = `relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`;
    const primaryTabId = 'srv-1::deck_cd_brain';
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    // Simulate Electron PC App so multiRelaySupported === true and external tab has serverMissing: false (no catalog loaded)
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      relays: {
        listSaved: async () => ({ ok: true, relays: [] }),
        addRelay: async ({ url }: { url: string }) => ({ ok: true, origin: url, addedAt: 1 }),
        authorizeFromSession: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        loginWithPassword: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        saveApiKey: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        removeCredential: async () => ({ ok: true }),
        fetch: async () => ({ ok: false, error: 'unused' }),
      },
    };
    try {
      srv1SessionsState.splice(0, srv1SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'running',
        label: 'Primary CD',
      });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'Primary CD', agentType: 'codex-sdk', addedAt: 1 },
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Ext Relay', serverName: 'Ext Srv', project: 'ext', label: 'Ext CD', agentType: 'codex-sdk', addedAt: 2 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_cd_brain');

      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('2');
      });
      fireEvent.click(screen.getByTestId('server-icon-workspace'));

      await waitFor(() => {
        expect(screen.getByTestId(`workspace-tab-server-${primaryTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`workspace-tab-server-${extTabId}`)).toBeTruthy();
      });

      // Open context menu on the external tab
      const extTabButton = screen.getByTestId(`workspace-tab-server-${extTabId}`).closest('[role="tab"]')!;
      fireEvent.contextMenu(extTabButton, { clientX: 80, clientY: 80 });

      await waitFor(() => {
        expect(screen.getByTestId(`tab-ctx-workspace-remove-${extTabId}`)).toBeTruthy();
      });
      // Jump to server & primary live-server actions must NOT appear on the external tab even when serverMissing=false
      expect(screen.queryByTestId(`tab-ctx-workspace-jump-${extTabId}`)).toBeNull();
      expect(screen.queryByText('Restart')).toBeNull();
      expect(screen.queryByText('Rename')).toBeNull();

      // Remove external tab -> ONLY external item removed; primary item and remembered primary target survive intact
      fireEvent.click(screen.getByTestId(`tab-ctx-workspace-remove-${extTabId}`));

      await waitFor(() => {
        expect(screen.queryByTestId(`workspace-tab-server-${extTabId}`)).toBeNull();
        expect(screen.getByTestId(`workspace-tab-server-${primaryTabId}`)).toBeTruthy();
        expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('1');
      });

      const savedPrefRaw = serverPrefs.get(WORKSPACE_AGGREGATE_PREF_KEY);
      expect(savedPrefRaw).toBeTruthy();
      const savedPref = JSON.parse(savedPrefRaw!) as {
        v: { items: Array<{ serverId: string; sessionName: string; relayUrl?: string; label?: string }> };
      };
      expect(savedPref.v.items).toHaveLength(1);
      expect(savedPref.v.items[0]).toMatchObject({ serverId: 'srv-1', sessionName: 'deck_cd_brain', label: 'Primary CD' });
      expect(savedPref.v.items[0]?.relayUrl).toBeUndefined();
      // Primary remembered target must remain intact (not wiped by removing colliding external tab)
      const { WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX } = await import('@shared/workspace-aggregate.js');
      const lastTargetKey = Object.keys(localStorage).find((k) => k.startsWith(WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX));
      expect(lastTargetKey).toBeTruthy();
      expect(JSON.parse(localStorage.getItem(lastTargetKey!)!)).toEqual({
        serverId: 'srv-1',
        sessionName: 'deck_cd_brain',
      });
    } finally {
      if (prevPcApp === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      }
    }
  }, 15_000);

  it('switches cleanly to an external relay tab with colliding serverId/sessionName, routes sub-sessions via external bridge, survives external 401 without logging out primary, and evicts on exit', async () => {
    const now = Date.now();
    const extRelay = 'https://relay-b.example';
    const extTabId = `relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`;
    const primaryTabId = 'srv-1::deck_cd_brain';
    const extBridgeCalls: string[] = [];
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      relays: {
        listSaved: async () => ({
          ok: true,
          relays: [{
            origin: extRelay,
            label: 'Office Relay',
            addedAt: now,
            hasCredential: true,
            userId: 'ext-user-1',
            username: 'office',
          }],
        }),
        addRelay: async ({ url }: { url: string }) => ({ ok: true, origin: url, addedAt: now }),
        authorizeFromSession: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        loginWithPassword: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        saveApiKey: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        removeCredential: async () => ({ ok: true }),
        fetch: async ({ path }: { path: string }) => {
          extBridgeCalls.push(path);
          if (path === '/api/server') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                servers: [{ id: 'srv-1', name: 'Office Srv', status: 'online', lastHeartbeatAt: now }],
              }),
            };
          }
          if (path === '/api/server/srv-1/sub-sessions') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                subSessions: [{
                  id: 'extsub1',
                  server_id: 'srv-1',
                  type: 'shell',
                  runtime_type: 'process',
                  provider_id: null,
                  provider_session_id: null,
                  shell_bin: '/bin/bash',
                  cwd: '/tmp',
                  label: 'Ext Sub',
                  closed_at: null,
                  created_at: now,
                  updated_at: now,
                  cc_session_id: null,
                  gemini_session_id: null,
                  parent_session: 'deck_cd_brain',
                  description: null,
                  cc_preset_id: null,
                  requested_model: null,
                  active_model: null,
                  effort: null,
                  transport_config: null,
                }],
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: '{}',
          };
        },
      },
    };
    try {
      srv1SessionsState.splice(0, srv1SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'running',
        label: 'Primary CD',
      });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'Primary CD', agentType: 'codex-sdk', addedAt: 1 },
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Office Relay', serverName: 'Office Srv', project: 'ext', label: 'Office CD', agentType: 'codex-sdk', addedAt: 2 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_cd_brain');

      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('server-icon-workspace-count').textContent).toBe('2');
      });
      fireEvent.click(screen.getByTestId('server-icon-workspace'));

      await waitFor(() => {
        expect(screen.getByTestId(`workspace-tab-server-${primaryTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`workspace-tab-server-${extTabId}`)).toBeTruthy();
      });

      const primaryWs = wsInstances.find((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin);
      expect(primaryWs).toBeTruthy();

      // Switch to colliding external relay tab (same serverId='srv-1', same sessionName='deck_cd_brain'!)
      const extTabBtn = screen.getByTestId(`workspace-tab-server-${extTabId}`).closest('[role="tab"]')!;
      const primaryTabBtn = screen.getByTestId(`workspace-tab-server-${primaryTabId}`).closest('[role="tab"]')!;
      fireEvent.click(extTabBtn);

      await waitFor(() => {
        const extWs = wsInstances.find((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay);
        expect(extWs).toBeTruthy();
        expect(extTabBtn.getAttribute('aria-selected')).toBe('true');
        expect(primaryTabBtn.getAttribute('aria-selected')).toBe('false');
      });

      const extWs = wsInstances.find((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)!;
      // Deliver external session_list so the external pane mounts with its own isolated state & sub-sessions
      act(() => {
        extWs.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        extWs.emitMessage({
          type: 'session_list',
          sessions: [{
            name: 'deck_cd_brain',
            project: 'ext',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'running',
            label: 'Office CD',
          }],
        });
      });

      await waitFor(() => {
        expect(extBridgeCalls).toContain('/api/server/srv-1/sub-sessions');
      });

      // Emit ws_auth_401 on the EXTERNAL relay socket -> MUST NOT log out primary user!
      act(() => {
        extWs.emitMessage({ type: 'session.event', event: 'connect_error', session: '', state: 'stopped', reason: 'ws_auth_401' });
      });

      await waitFor(() => {
        expect(extWs.disconnect).toHaveBeenCalled();
        // Primary auth & Workspace shell remain intact!
        expect(screen.getByTestId(`workspace-tab-server-${primaryTabId}`)).toBeTruthy();
      });

      // Switching back to primary tab restores primary socket cleanly
      fireEvent.click(primaryTabBtn);
      await waitFor(() => {
        expect(primaryTabBtn.getAttribute('aria-selected')).toBe('true');
        expect(extTabBtn.getAttribute('aria-selected')).toBe('false');
      });

      // Exiting Aggregate Workbench keeps zero leaked external sockets
      expect(extWs.disconnected).toBe(true);
    } finally {
      if (prevPcApp === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      }
    }
  }, 15_000);

  it('never leaks stale server WS into minimized RemoteDesktopWorkspace mainChat, send, p2p.config.save, or timeline across real aggregate hot switch (Round 2 P0 #3)', async () => {
    const now = Date.now();
    panePropsByKey.clear();
    cloudDocsMainChatSnapshots.length = 0;
    useRealUsePref.enabled = true;
    const { __getTimelineCacheForTests, __resetTimelineCacheForTests } = await import('../src/hooks/useTimeline.js');
    __resetTimelineCacheForTests();

    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'CD',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'CD',
    });
    writeCachedServerSessions('srv-1', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'CD',
    }]);
    writeCachedServerSessions('srv-2', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'CD',
    }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));
    // Seed a real p2p_session_config pref for srv-2 so SessionControls inside minimized RemoteDesktopWorkspace
    // genuinely triggers P2P_CONFIG_MSG.SAVE over the bound WS after hot-switching to srv-2!
    serverPrefs.set('p2p_session_config:srv-2:deck_cd_brain', JSON.stringify({
      sessions: { deck_sub_w1: { enabled: true, mode: 'audit' } },
      rounds: 2,
      updatedAt: now,
    }));

    const { App } = await loadApp();
    const view = render(<App />);

    await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
    fireEvent.click(screen.getByTestId('server-icon-workspace'));

    await waitFor(() => {
      const ws1 = wsInstances.find((w) => w.serverId === 'srv-1');
      expect(ws1).toBeTruthy();
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
    });
    const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
    act(() => {
      ws1.connected = true;
      ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
    });

    // Open real RemoteDesktopWorkspace via the wired App -> SessionPane callback, then minimize it so
    // the real CloudDocsMainChatFloat stays continuously mounted across the hot switch!
    const openRd = panePropsByKey.get('srv-1:deck_cd_brain')?.onOpenRemoteDesktop;
    expect(openRd).toBeTypeOf('function');
    act(() => {
      openRd!({
        id: 'rd-srv-1',
        serverId: 'srv-1',
        nodeId: 'node-srv-1',
        name: 'RD Host',
        displayName: 'RD Host',
        status: 'online',
        online: true,
        os: 'linux',
        capabilities: { remoteDesktop: true },
      });
    });
    await waitFor(() => expect(view.container.querySelector('.remote-desktop-workspace-window')).toBeTruthy());
    const rdWindow = view.container.querySelector('.remote-desktop-workspace-window') as HTMLElement;
    const minBtn = rdWindow.querySelector('button[aria-label="Minimize"], button[aria-label="window.minimize"]') as HTMLButtonElement;
    expect(minBtn).toBeTruthy();
    fireEvent.click(minBtn);
    await waitFor(() => expect(rdWindow.getAttribute('aria-hidden')).toBe('true'));

    // Also open CloudDocsPanel so we capture every cloudDocsMainChatContext snapshot across the switch
    fireEvent.click(screen.getByTestId('desktop-cloud-docs-btn'));
    await waitFor(() => {
      expect(cloudDocsMainChatSnapshots.length).toBeGreaterThan(0);
      expect(cloudDocsMainChatSnapshots.at(-1)?.serverId).toBe('srv-1');
    });

    // Verify real CloudDocsMainChatFloat mounted inside minimized RemoteDesktopWorkspace subscribed to ws1
    await waitFor(() => expect(ws1.subscribeTimelineSession).toHaveBeenCalled());

    // Clear counters before hot-switching srv-1 -> srv-2 (with connected staying true)
    ws1.subscribeTimelineSession.mockClear();
    ws1.sendTimelineHistoryRequest.mockClear();
    ws1.sendSessionCommand.mockClear();
    ws1.sendSessionCommandUrgent.mockClear();
    ws1.send.mockClear();
    cloudDocsMainChatSnapshots.length = 0;

    // Hot switch to srv-2:deck_cd_brain while RemoteDesktopWorkspace remains open & minimized
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
    });
    const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
    act(() => {
      ws2.connected = true;
      ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
      ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
    });

    // Expand the real CloudDocsMainChatFloat inside minimized RemoteDesktopWorkspace so its real
    // SessionControls mounts, syncs p2p.config.save on ws2, and sends through ws2!
    const rdFab = rdWindow.querySelector('[data-testid="cloud-docs-main-chat-fab"]') as HTMLButtonElement | null;
    if (rdFab) fireEvent.click(rdFab);
    await waitFor(() => expect(rdWindow.querySelector('[data-testid="cloud-docs-mini-chat"] [role="textbox"]')).toBeTruthy());

    await waitFor(() => {
      expect(ws2.subscribeTimelineSession).toHaveBeenCalled();
      expect(ws2.send.mock.calls.some(([msg]) => msg?.type === 'p2p.config.save' && msg?.scopeSession === 'deck_cd_brain')).toBe(true);
    });

    // Trigger real send through the real CloudDocsMainChatFloat -> SessionControls inside minimized RemoteDesktopWorkspace
    const miniInput = rdWindow.querySelector('[data-testid="cloud-docs-mini-chat"] [role="textbox"]') as HTMLDivElement;
    miniInput.textContent = 'hello from real minimized rd';
    fireEvent.input(miniInput);
    fireEvent.keyDown(miniInput, { key: 'Enter', shiftKey: false });
    await waitFor(() => {
      expect(ws2.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'deck_cd_brain', text: expect.stringContaining('hello from real minimized rd') }),
      );
    });

    // Emit live event on old srv-1 socket after switching to srv-2
    act(() => {
      ws1.emitMessage({
        type: 'timeline.event',
        event: {
          eventId: 'ev-srv1-after-switch',
          sessionId: 'deck_cd_brain',
          type: 'assistant.text',
          ts: Date.now(),
          epoch: 1,
          seq: 77,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'SRV1 ONLY' },
        },
      });
    });

    // EVERY single mainChat snapshot emitted during the hot switch must bind ws strictly to serverId!
    for (const snap of cloudDocsMainChatSnapshots) {
      if (snap.ws) {
        const wsLike = snap.ws as { targetsServer: (id: string) => boolean };
        expect(wsLike.targetsServer(snap.serverId)).toBe(true);
      }
    }
    const latestMainChat = cloudDocsMainChatSnapshots.at(-1);
    expect(latestMainChat?.serverId).toBe('srv-2');
    expect((latestMainChat?.ws as { serverId?: string } | null)?.serverId).toBe('srv-2');

    // Old srv-1 WS must receive ZERO timeline/send/p2p.config.save commands for srv-2!
    expect(ws1.subscribeTimelineSession).not.toHaveBeenCalled();
    expect(ws1.sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(ws1.sendSessionCommand).not.toHaveBeenCalled();
    expect(ws1.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(ws1.send.mock.calls.filter(([msg]) => msg?.type === 'p2p.config.save')).toHaveLength(0);

    // srv-2 cache must contain ZERO events emitted by srv-1
    expect((__getTimelineCacheForTests('srv-2:deck_cd_brain') ?? []).map((e) => e.eventId)).not.toContain('ev-srv1-after-switch');

    // Verify resident panes stay bound to their own exact sockets and relay origin
    expect(panePropsByKey.get('srv-1:deck_cd_brain')?.ws).toBe(ws1);
    expect(panePropsByKey.get('srv-2:deck_cd_brain')?.ws).toBe(ws2);
    expect(panePropsByKey.get('srv-1:deck_cd_brain')?.externalRelayOrigin).toBeNull();
    expect(panePropsByKey.get('srv-2:deck_cd_brain')?.externalRelayOrigin).toBeNull();

    // Switch back to srv-1 (hot reuse with connected=true) and verify zero mismatched mainChat frames
    cloudDocsMainChatSnapshots.length = 0;
    fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
    });
    for (const snap of cloudDocsMainChatSnapshots) {
      if (snap.ws) {
        expect((snap.ws as { targetsServer: (id: string) => boolean }).targetsServer(snap.serverId)).toBe(true);
      }
    }
    expect(cloudDocsMainChatSnapshots.at(-1)?.serverId).toBe('srv-1');
    expect((cloudDocsMainChatSnapshots.at(-1)?.ws as { serverId?: string } | null)?.serverId).toBe('srv-1');
  }, 25_000);

  it('binds weeklyQuotaOptIn, agyBankedResetsOptIn, sendAskCancel, global voice send, and deliverable download to the target server WS across hot switch', async () => {
    const now = Date.now();
    const { CLAUDE_WEEKLY_QUOTA_PREF_KEY } = await import('@shared/claude-quota.js');
    const { AGY_BANKED_RESETS_PREF_KEY } = await import('@shared/agy-banked-resets.js');
    const { requestDeliverableOpenRemote, clearPendingDeliverableOpenRemote } = await import('../src/deliverable-navigation.js');
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    let voiceSendListener: ((payload: any) => void) | null = null;
    const ackSendToActive = vi.fn();
    const setActiveTarget = vi.fn();
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      voice: {
        setActiveTarget,
        subscribeSendToActive: (listener: (payload: any) => void) => {
          voiceSendListener = listener;
          return () => {
            if (voiceSendListener === listener) voiceSendListener = null;
          };
        },
        ackSendToActive,
      },
    };
    useRealUsePref.enabled = true;
    serverPrefs.set(CLAUDE_WEEKLY_QUOTA_PREF_KEY, 'true');
    serverPrefs.set(AGY_BANKED_RESETS_PREF_KEY, 'true');

    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'CD-1',
    });
    srv2SessionsState.splice(0, srv2SessionsState.length, {
      name: 'deck_cd_brain',
      project_name: 'cd',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'CD-2',
    });
    writeCachedServerSessions('srv-1', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'CD-1',
    }]);
    writeCachedServerSessions('srv-2', [{
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'CD-2',
    }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD-1', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD-2', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      },
      t: now,
    }));

    try {
      const { App } = await loadApp();
      const view = render(<App />);

      await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
      fireEvent.click(screen.getByTestId('server-icon-workspace'));

      await waitFor(() => {
        const ws1 = wsInstances.find((w) => w.serverId === 'srv-1');
        expect(ws1).toBeTruthy();
        expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      });
      const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
      act(() => {
        ws1.connected = true;
        ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
      });

      await waitFor(() => {
        expect(ws1.setClaudeWeeklyQuotaOptIn).toHaveBeenCalledWith(true);
        expect(ws1.setAgyBankedResetsOptIn).toHaveBeenCalledWith(true);
        expect(activeAskDismissRef.current?.serverId).toBe('srv-1');
      });
      const staleSrv1Dismiss = activeAskDismissRef.current!;

      // Clear ws1 counters before hot-switching srv-1 -> srv-2 (with connected staying true)
      ws1.setClaudeWeeklyQuotaOptIn.mockClear();
      ws1.setAgyBankedResetsOptIn.mockClear();
      ws1.sendAskCancel.mockClear();
      ws1.sendSessionCommandUrgent.mockClear();
      ws1.fsReadFile.mockClear();

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
        expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
      });
      const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
      act(() => {
        ws2.connected = true;
        ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
      });

      // 1. Both opt-in effects must fire on srv-2's WS (never skipped, never re-fired on old srv-1 WS)
      await waitFor(() => {
        expect(ws2.setClaudeWeeklyQuotaOptIn).toHaveBeenCalledWith(true);
        expect(ws2.setAgyBankedResetsOptIn).toHaveBeenCalledWith(true);
        expect(activeAskDismissRef.current?.serverId).toBe('srv-2');
      });
      expect(ws1.setClaudeWeeklyQuotaOptIn).not.toHaveBeenCalled();
      expect(ws1.setAgyBankedResetsOptIn).not.toHaveBeenCalled();

      // 2. sendAskCancel binds strictly to srv-2 WS; stale srv-1 dismiss handler is rejected
      act(() => {
        activeAskDismissRef.current!.dismissInline?.('deck_cd_brain', 'tu-srv2', 'ev-srv2');
        staleSrv1Dismiss.dismissInline?.('deck_cd_brain', 'tu-stale', 'ev-stale');
      });
      expect(ws2.sendAskCancel).toHaveBeenCalledWith('deck_cd_brain', { toolUseId: 'tu-srv2', eventId: 'ev-srv2' });
      expect(ws1.sendAskCancel).not.toHaveBeenCalled();

      // 3. Global voice send binds strictly to srv-2 WS (never old srv-1 WS) and carries accountUserId
      const { MSG_COMMAND_ACK } = await import('@shared/ack-protocol.js');
      expect(voiceSendListener).toBeTypeOf('function');
      await waitFor(() => {
        expect(setActiveTarget).toHaveBeenCalledWith(expect.objectContaining({
          serverId: 'srv-2',
          sessionName: 'deck_cd_brain',
          accountUserId: 'user-ws-1',
        }));
      });
      act(() => {
        voiceSendListener!({
          requestId: 'voice-req-srv2',
          text: 'hello voice srv2',
          target: {
            serverId: 'srv-2',
            serverName: 'mini',
            sessionName: 'deck_cd_brain',
            accountUserId: 'user-ws-1',
            label: 'CD-2',
            state: 'idle',
          },
        });
      });
      await waitFor(() => {
        expect(ws2.sendSessionCommandUrgent).toHaveBeenCalledWith(
          'send',
          expect.objectContaining({ sessionName: 'deck_cd_brain', text: expect.stringContaining('hello voice srv2') }),
        );
      });
      expect(ws1.sendSessionCommandUrgent).not.toHaveBeenCalled();
      const voicePayload = ws2.sendSessionCommandUrgent.mock.calls.find(
        ([cmd, p]) => cmd === 'send' && String(p?.text ?? '').includes('hello voice srv2'),
      )?.[1] as { commandId?: string } | undefined;
      expect(voicePayload?.commandId).toBeTruthy();
      act(() => {
        ws2.emitMessage({ type: MSG_COMMAND_ACK, commandId: voicePayload!.commandId, status: 'ok' });
      });
      await waitFor(() => {
        expect(ackSendToActive).toHaveBeenCalledWith('voice-req-srv2', expect.objectContaining({ ok: true }));
      });

      // 4. Deliverable remote download binds strictly to srv-2 WS (never old srv-1 WS)
      act(() => {
        requestDeliverableOpenRemote({
          serverId: 'srv-2',
          mode: 'download',
          deliverable: {
            id: 'deliv-1',
            serverId: 'srv-2',
            serverName: 'mini',
            sessionName: 'deck_cd_brain',
            projectDir: '/tmp',
            title: 'Report',
            kind: 'file',
            createdAt: now,
            items: [],
          } as any,
          item: {
            id: 'item-1',
            kind: 'local_file',
            label: 'report.txt',
            targetPath: '/tmp/report.txt',
          } as any,
        });
      });
      await waitFor(() => {
        expect(ws2.fsReadFile).toHaveBeenCalledWith('/tmp/report.txt', 'deck_cd_brain', { chatFileReference: true });
      });
      expect(ws1.fsReadFile).not.toHaveBeenCalled();
      clearPendingDeliverableOpenRemote();

      // 5. Hot-switch back to srv-1 (reusing pooled ws1 with connected=true): opt-ins fire on ws1, never ws2
      ws1.setClaudeWeeklyQuotaOptIn.mockClear();
      ws1.setAgyBankedResetsOptIn.mockClear();
      ws2.setClaudeWeeklyQuotaOptIn.mockClear();
      ws2.setAgyBankedResetsOptIn.mockClear();
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
        expect(ws1.setClaudeWeeklyQuotaOptIn).toHaveBeenCalledWith(true);
        expect(ws1.setAgyBankedResetsOptIn).toHaveBeenCalledWith(true);
      });
      expect(ws2.setClaudeWeeklyQuotaOptIn).not.toHaveBeenCalled();
      expect(ws2.setAgyBankedResetsOptIn).not.toHaveBeenCalled();
    } finally {
      clearPendingDeliverableOpenRemote();
      if (prevPcApp === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      }
    }
  }, 25_000);

  it('keeps companion <-> owned pre-warmed WS pool lookup atomic across hot switches (Round 1 REWORK P0 #1)', async () => {
    const now = Date.now();
    const { CLAUDE_WEEKLY_QUOTA_PREF_KEY } = await import('@shared/claude-quota.js');
    const { requestDeliverableOpenRemote, clearPendingDeliverableOpenRemote } = await import('../src/deliverable-navigation.js');
    serverPrefs.set(CLAUDE_WEEKLY_QUOTA_PREF_KEY, 'true');
    useRealUsePref.enabled = true;

    srv1SessionsState.splice(0, srv1SessionsState.length, {
      name: 'deck_owned_brain',
      project_name: 'owned',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'Owned',
    });
    const compSessions = [{
      name: 'deck_comp_brain',
      project_name: 'comp',
      role: 'brain',
      agent_type: 'codex-sdk',
      runtime_type: 'transport',
      state: 'idle',
      label: 'Comp',
    }];
    writeCachedServerSessions('srv-1', [{
      name: 'deck_owned_brain',
      project: 'owned',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'Owned',
    }]);
    writeCachedServerSessions('srv-comp', [{
      name: 'deck_comp_brain',
      project: 'comp',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      label: 'Comp',
    }]);
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_owned_brain', serverName: 'k1-srv', project: 'owned', label: 'Owned', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-comp', sessionName: 'deck_comp_brain', serverName: 'comp-srv', project: 'comp', label: 'Comp', agentType: 'codex-sdk', addedAt: 2 },
        ],
        lastTarget: { serverId: 'srv-1', sessionName: 'deck_owned_brain' },
      },
      t: now,
    }));

    const baseFetch = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const expectedUser = headers.get('X-IMCodes-Expected-User-Id');
      if (url.endsWith('/api/auth/accounts')) {
        return makeJsonResponse({
          accounts: [],
          companionAccounts: [{ userId: 'user-comp-2', username: 'companion', displayName: 'Companion', source: 'plugin' }],
        });
      }
      if (url.endsWith('/api/auth/companion-tokens')) {
        return makeJsonResponse({
          tokens: {
            'user-comp-2': {
              userId: 'user-comp-2',
              token: 'tok_comp_2',
              expiresAt: now + 300_000,
              source: 'plugin',
            },
          },
        });
      }
      if (url.endsWith('/api/server') && expectedUser === 'user-comp-2') {
        return makeJsonResponse({
          servers: [{ id: 'srv-comp', name: 'comp-srv', status: 'online', lastHeartbeatAt: now, createdAt: now }],
        });
      }
      if (url.includes('/api/server/srv-comp/sessions')) {
        return makeJsonResponse({ sessions: compSessions });
      }
      if (url.includes('/api/server/srv-comp/sub-sessions')) {
        return makeJsonResponse({ subSessions: [] });
      }
      return baseFetch ? baseFetch(input, init) : makeJsonResponse({});
    });

    try {
      const { App } = await loadApp();
      const view = render(<App />);

      await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
      fireEvent.click(screen.getByTestId('server-icon-workspace'));

      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && !w.accountUserId)).toBe(true);
        expect(view.container.querySelector('[data-testid="session-pane-deck_owned_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      });
      const wsOwned = wsInstances.find((w) => w.serverId === 'srv-1' && !w.accountUserId)!;
      act(() => {
        wsOwned.connected = true;
        wsOwned.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        wsOwned.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
      });
      await waitFor(() => {
        expect(wsOwned.setClaudeWeeklyQuotaOptIn).toHaveBeenCalledWith(true);
        expect(activeAskDismissRef.current?.serverId).toBe('srv-1');
      });
      const staleOwnedDismiss = activeAskDismissRef.current!;

      // Wait for companion server inventory AND pre-warmed tab, then switch owned -> companion
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'comp-srv' })).toBeTruthy();
        expect(screen.getByTestId('workspace-tab-server-srv-comp::deck_comp_brain')).toBeTruthy();
      });
      wsOwned.setClaudeWeeklyQuotaOptIn.mockClear();
      wsOwned.sendAskCancel.mockClear();
      wsOwned.fsReadFile.mockClear();

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-comp::deck_comp_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-comp' && w.accountUserId === 'user-comp-2')).toBe(true);
        expect(view.container.querySelector('[data-testid="session-pane-deck_comp_brain"][data-server-id="srv-comp"]')?.getAttribute('data-active')).toBe('true');
      });
      const wsComp = wsInstances.find((w) => w.serverId === 'srv-comp' && w.accountUserId === 'user-comp-2')!;
      act(() => {
        wsComp.connected = true;
        wsComp.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        wsComp.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: compSessions });
      });
      await waitFor(() => {
        expect(wsComp.setClaudeWeeklyQuotaOptIn).toHaveBeenCalledWith(true);
        expect(activeAskDismissRef.current?.serverId).toBe('srv-comp');
      });

      // Verify imperative calls resolve wsComp (never null and never wsOwned)
      act(() => {
        activeAskDismissRef.current!.dismissInline?.('deck_comp_brain', 'tu-comp', 'ev-comp');
        staleOwnedDismiss.dismissInline?.('deck_owned_brain', 'tu-stale-owned', 'ev-stale-owned');
        requestDeliverableOpenRemote({
          serverId: 'srv-comp',
          mode: 'download',
          deliverable: {
            id: 'deliv-comp',
            serverId: 'srv-comp',
            serverName: 'comp-srv',
            sessionName: 'deck_comp_brain',
            projectDir: '/tmp',
            title: 'Comp Report',
            kind: 'file',
            createdAt: now,
            items: [],
          } as any,
          item: {
            id: 'item-comp',
            kind: 'local_file',
            label: 'comp.txt',
            targetPath: '/tmp/comp.txt',
          } as any,
        });
      });
      await waitFor(() => {
        expect(wsComp.sendAskCancel).toHaveBeenCalledWith('deck_comp_brain', { toolUseId: 'tu-comp', eventId: 'ev-comp' });
        expect(wsComp.fsReadFile).toHaveBeenCalledWith('/tmp/comp.txt', 'deck_comp_brain', { chatFileReference: true });
      });
      expect(wsOwned.setClaudeWeeklyQuotaOptIn).not.toHaveBeenCalled();
      expect(wsOwned.sendAskCancel).not.toHaveBeenCalled();
      expect(wsOwned.fsReadFile).not.toHaveBeenCalled();
      clearPendingDeliverableOpenRemote();

      // Now hot-switch back companion -> owned (both pre-warmed in pool with different accountUserId!)
      wsOwned.setClaudeWeeklyQuotaOptIn.mockClear();
      wsOwned.sendAskCancel.mockClear();
      wsOwned.fsReadFile.mockClear();
      wsComp.setClaudeWeeklyQuotaOptIn.mockClear();
      wsComp.sendAskCancel.mockClear();
      wsComp.fsReadFile.mockClear();

      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_owned_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        expect(view.container.querySelector('[data-testid="session-pane-deck_owned_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
        expect(wsOwned.setClaudeWeeklyQuotaOptIn).toHaveBeenCalledWith(true);
        expect(activeAskDismissRef.current?.serverId).toBe('srv-1');
      });
      act(() => {
        activeAskDismissRef.current!.dismissInline?.('deck_owned_brain', 'tu-owned-2', 'ev-owned-2');
        requestDeliverableOpenRemote({
          serverId: 'srv-1',
          mode: 'download',
          deliverable: {
            id: 'deliv-owned',
            serverId: 'srv-1',
            serverName: 'k1-srv',
            sessionName: 'deck_owned_brain',
            projectDir: '/tmp',
            title: 'Owned Report',
            kind: 'file',
            createdAt: now,
            items: [],
          } as any,
          item: {
            id: 'item-owned',
            kind: 'local_file',
            label: 'owned.txt',
            targetPath: '/tmp/owned.txt',
          } as any,
        });
      });
      await waitFor(() => {
        expect(wsOwned.sendAskCancel).toHaveBeenCalledWith('deck_owned_brain', { toolUseId: 'tu-owned-2', eventId: 'ev-owned-2' });
        expect(wsOwned.fsReadFile).toHaveBeenCalledWith('/tmp/owned.txt', 'deck_owned_brain', { chatFileReference: true });
      });
      expect(wsComp.setClaudeWeeklyQuotaOptIn).not.toHaveBeenCalled();
      expect(wsComp.sendAskCancel).not.toHaveBeenCalled();
      expect(wsComp.fsReadFile).not.toHaveBeenCalled();
      // Both pooled sockets stayed alive and reused without recreation
      expect(wsInstances.filter((w) => w.serverId === 'srv-1' && !w.accountUserId)).toHaveLength(1);
      expect(wsInstances.filter((w) => w.serverId === 'srv-comp' && w.accountUserId === 'user-comp-2')).toHaveLength(1);
    } finally {
      clearPendingDeliverableOpenRemote();
    }
  }, 25_000);

  it('blocks stale global keydown and paste listeners from sending an old session name to a pre-warmed target server across hot switch (Round 1 REWORK P0 #2)', async () => {
    const now = Date.now();
    const keydownListeners: Array<(e: KeyboardEvent) => void> = [];
    const pasteListeners: Array<(e: ClipboardEvent) => void> = [];
    const origAdd = document.addEventListener.bind(document);
    const origRemove = document.removeEventListener.bind(document);
    const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: any, opts?: any) => {
      if (type === 'keydown' && typeof listener === 'function') keydownListeners.push(listener);
      if (type === 'paste' && typeof listener === 'function') pasteListeners.push(listener);
      return origAdd(type, listener, opts);
    });
    const removeSpy = vi.spyOn(document, 'removeEventListener').mockImplementation((type: string, listener: any, opts?: any) => {
      return origRemove(type, listener, opts);
    });

    try {
      srv1SessionsState.splice(0, srv1SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'claude-code',
        runtime_type: 'process',
        state: 'idle',
        label: 'CD-1',
      });
      srv2SessionsState.splice(0, srv2SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'claude-code',
        runtime_type: 'process',
        state: 'idle',
        label: 'CD-2',
      });
      writeCachedServerSessions('srv-1', [{
        name: 'deck_cd_brain',
        project: 'cd',
        role: 'brain',
        agentType: 'claude-code',
        runtimeType: 'process',
        state: 'idle',
        label: 'CD-1',
      }]);
      writeCachedServerSessions('srv-2', [{
        name: 'deck_cd_brain',
        project: 'cd',
        role: 'brain',
        agentType: 'claude-code',
        runtimeType: 'process',
        state: 'idle',
        label: 'CD-2',
      }]);
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'CD-1', agentType: 'claude-code', addedAt: 1 },
            { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'CD-2', agentType: 'claude-code', addedAt: 2 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      }));

      const { App } = await loadApp();
      const view = render(<App />);

      await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
      fireEvent.click(screen.getByTestId('server-icon-workspace'));

      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1')).toBe(true);
        expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      });
      const ws1 = wsInstances.find((w) => w.serverId === 'srv-1')!;
      act(() => {
        ws1.connected = true;
        ws1.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        ws1.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
      });

      // Baseline sanity check: live srv-1 listener sends keydown & paste to ws1
      const makeKeyEvent = (key: string) => new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      const makePasteEvent = (text: string) => {
        const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
        Object.defineProperty(ev, 'clipboardData', { value: { getData: () => text } });
        return ev;
      };
      await waitFor(() => expect(keydownListeners.length).toBeGreaterThan(0));
      document.dispatchEvent(makeKeyEvent('a'));
      document.dispatchEvent(makePasteEvent('xyz'));
      expect(ws1.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'a');
      expect(ws1.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'xyz');

      // Capture the exact srv-1 closures before switching to srv-2
      const staleSrv1Keydowns = [...keydownListeners];
      const staleSrv1Pastes = [...pasteListeners];
      ws1.sendInput.mockClear();

      // Hot-switch to pre-warmed/new srv-2 carrying the exact same session name deck_cd_brain
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-2')).toBe(true);
        expect(view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"]')?.getAttribute('data-active')).toBe('true');
      });
      const ws2 = wsInstances.find((w) => w.serverId === 'srv-2')!;
      act(() => {
        ws2.connected = true;
        ws2.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        ws2.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv2SessionsState });
      });
      ws2.sendInput.mockClear();

      // Replicate the transition race: invoke captured stale srv-1 listeners while activeBoundTargetRef points to srv-2
      for (const fn of staleSrv1Keydowns) {
        fn(makeKeyEvent('x'));
      }
      for (const fn of staleSrv1Pastes) {
        fn(makePasteEvent('LEAKED-FROM-SRV1'));
      }
      expect(ws2.sendInput).not.toHaveBeenCalled();
      expect(ws1.sendInput).not.toHaveBeenCalled();

      // Current srv-2 listeners continue delivering terminal input cleanly to ws2
      document.dispatchEvent(makeKeyEvent('b'));
      document.dispatchEvent(makePasteEvent('ok'));
      expect(ws2.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'b');
      expect(ws2.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'ok');
      expect(ws1.sendInput).not.toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  }, 25_000);

  it('keeps committed external relay identity intact and sends zero commands to pre-warmed primary WS when returning to a missing or pending-auth primary tab (Round 2 REWORK P0 #1)', async () => {
    const now = Date.now();
    const extRelay = 'https://ext-r2.example';
    const primaryTabId = 'srv-1::deck_cd_brain';
    const extTabId = `relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`;
    const missingTabId = 'srv-missing::deck_cd_brain';
    const pendingSharedTabId = 'srv-shared::deck_cd_brain';
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;

    let resolvePendingShareOpen: ((res: Response) => void) | null = null;
    sharedOpenOverrides.set('deck_cd_brain', () => new Promise<Response>((resolve) => {
      resolvePendingShareOpen = resolve;
    }));
    sharedEntriesState.splice(0, sharedEntriesState.length, {
      id: 'entry-shared-r2',
      shareId: 'sh-shared-r2',
      role: 'participant',
      status: 'active',
      serverId: 'srv-shared',
      serverName: 'Shared Box',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_cd_brain' },
      targetLabel: 'Shared CD',
      serverStatus: 'active',
      lastHeartbeatAt: now,
    });

    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      relays: {
        listSaved: async () => ({
          ok: true,
          relays: [{
            origin: extRelay,
            label: 'Ext R2',
            addedAt: now,
            hasCredential: true,
            userId: 'ext-user-r2',
            username: 'extuser',
          }],
        }),
        addRelay: async ({ url }: { url: string }) => ({ ok: true, origin: url, addedAt: 1 }),
        authorizeFromSession: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        loginWithPassword: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        saveApiKey: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        removeCredential: async () => ({ ok: true }),
        fetch: async ({ path }: { path: string }) => {
          if (path === '/api/server') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                servers: [{ id: 'srv-1', name: 'Ext Srv R2', status: 'online', lastHeartbeatAt: now, createdAt: now }],
              }),
            };
          }
          if (path.includes('/api/server/srv-1/sessions')) {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                sessions: [{
                  name: 'deck_cd_brain',
                  project_name: 'ext',
                  role: 'brain',
                  agent_type: 'claude-code',
                  runtime_type: 'process',
                  state: 'running',
                  label: 'Ext CD',
                }],
              }),
            };
          }
          if (path.includes('/api/server/srv-1/sub-sessions')) {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({ subSessions: [] }),
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: '{}',
          };
        },
      },
    };

    try {
      const { writeWorkspaceAggregateViewActive } = await import('../src/workspace-aggregate.js');
      writeWorkspaceAggregateViewActive('user-ws-1', true);
      srv1SessionsState.splice(0, srv1SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'claude-code',
        runtime_type: 'process',
        state: 'running',
        label: 'Primary CD',
      });
      writeCachedServerSessions('srv-1', [{
        name: 'deck_cd_brain',
        project: 'cd',
        role: 'brain',
        agentType: 'claude-code',
        runtimeType: 'process',
        state: 'running',
        label: 'Primary CD',
      }]);
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'Primary CD', agentType: 'claude-code', addedAt: 1 },
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Ext R2', serverName: 'Ext Srv R2', project: 'ext', label: 'Ext CD', agentType: 'claude-code', addedAt: 2 },
            { serverId: 'srv-missing', sessionName: 'deck_cd_brain', serverName: 'Missing Srv', project: 'miss', label: 'Missing CD', agentType: 'claude-code', addedAt: 3 },
            { serverId: 'srv-shared', sessionName: 'deck_cd_brain', serverName: 'Shared Box', project: 'sh', label: 'Shared CD', agentType: 'claude-code', addedAt: 4 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_cd_brain');

      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId(`workspace-tab-server-${primaryTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`workspace-tab-server-${extTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`workspace-tab-server-${missingTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`workspace-tab-server-${pendingSharedTabId}`)).toBeTruthy();
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)).toBe(true);
      });

      // Pre-warm primary srv-1 WS inside Workspace mode (pooled with canPoolSocket === true)
      const primaryWs = wsInstances.find((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)!;
      expect(primaryWs).toBeTruthy();
      act(() => {
        primaryWs.connected = true;
        primaryWs.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        primaryWs.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: srv1SessionsState });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
      });
      const primaryWsCountBeforeSwitch = wsInstances.filter((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin).length;

      const extTabBtn = screen.getByTestId(`workspace-tab-server-${extTabId}`).closest('[role="tab"]')!;
      const primaryTabBtn = screen.getByTestId(`workspace-tab-server-${primaryTabId}`).closest('[role="tab"]')!;
      const missingTabBtn = screen.getByTestId(`workspace-tab-server-${missingTabId}`).closest('[role="tab"]')!;
      const pendingSharedTabBtn = screen.getByTestId(`workspace-tab-server-${pendingSharedTabId}`).closest('[role="tab"]')!;

      // Switch to colliding external relay tab
      fireEvent.click(extTabBtn);
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)).toBe(true);
        expect(extTabBtn.getAttribute('aria-selected')).toBe('true');
      });
      const extWs = wsInstances.find((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)!;
      act(() => {
        extWs.connected = true;
        extWs.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        extWs.emitMessage({
          type: 'session_list',
          daemonVersion: '1.0.0',
          sessions: [{
            name: 'deck_cd_brain',
            project_name: 'ext',
            role: 'brain',
            agent_type: 'claude-code',
            runtime_type: 'process',
            state: 'running',
            label: 'Ext CD',
          }],
        });
      });

      const makeKeyEvent = (key: string) => new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      const makePasteEvent = (text: string) => {
        const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
        Object.defineProperty(ev, 'clipboardData', { value: { getData: () => text } });
        return ev;
      };

      primaryWs.sendInput.mockClear();
      primaryWs.sendAskCancel.mockClear();
      extWs.sendInput.mockClear();
      extWs.sendAskCancel.mockClear();

      // 1. Click missing primary tab -> MUST keep external identity intact (zero primary commands, ext continues working)
      fireEvent.click(missingTabBtn);
      await act(async () => { await Promise.resolve(); });
      document.dispatchEvent(makeKeyEvent('m'));
      document.dispatchEvent(makePasteEvent('still-ext-1'));
      expect(extWs.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'm');
      expect(extWs.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'still-ext-1');
      expect(primaryWs.sendInput).not.toHaveBeenCalled();
      expect(primaryWs.sendAskCancel).not.toHaveBeenCalled();

      // 2. Click shared primary tab whose /api/shares/open is still in-flight -> MUST NOT publish primary identity early
      extWs.sendInput.mockClear();
      fireEvent.click(pendingSharedTabBtn);
      await waitFor(() => expect(resolvePendingShareOpen).not.toBeNull());
      document.dispatchEvent(makeKeyEvent('p'));
      document.dispatchEvent(makePasteEvent('still-ext-2'));
      expect(extWs.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'p');
      expect(extWs.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'still-ext-2');
      expect(primaryWs.sendInput).not.toHaveBeenCalled();
      expect(primaryWs.sendAskCancel).not.toHaveBeenCalled();

      // 3. Valid return to colliding owned primary srv-1::deck_cd_brain reuses pre-warmed primaryWs cleanly
      primaryWs.sendInput.mockClear();
      extWs.sendInput.mockClear();
      fireEvent.click(primaryTabBtn);
      await waitFor(() => {
        expect(primaryTabBtn.getAttribute('aria-selected')).toBe('true');
        expect(extTabBtn.getAttribute('aria-selected')).toBe('false');
        expect(document.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
        expect(document.title).toContain('Primary CD');
      });
      // Resolve the abandoned shared open late -> must not hijack back
      await act(async () => {
        resolvePendingShareOpen?.(makeJsonResponse({ error: 'cancelled' }, 403));
        await Promise.resolve();
      });
      document.dispatchEvent(makeKeyEvent('r'));
      document.dispatchEvent(makePasteEvent('back-primary'));
      expect(primaryWs.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'r');
      expect(primaryWs.sendInput).toHaveBeenCalledWith('deck_cd_brain', 'back-primary');
      expect(extWs.sendInput).not.toHaveBeenCalled();
      // Pre-warmed primary socket was reused without recreation
      expect(wsInstances.filter((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)).toHaveLength(primaryWsCountBeforeSwitch);
    } finally {
      if (prevPcApp === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      }
    }
  }, 25_000);

  it('forwards external relayOrigin (and omits primary accountUserId) through real App PC global voice target and dispatch on colliding serverId', async () => {
    const now = Date.now();
    const extRelay = 'https://relay-voice.example';
    const extTabId = `relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`;
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    let voiceSendListener: ((payload: any) => void) | null = null;
    const setActiveTarget = vi.fn();
    const ackSendToActive = vi.fn();
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      voice: {
        setActiveTarget,
        subscribeSendToActive: (listener: (payload: any) => void) => {
          voiceSendListener = listener;
          return () => { if (voiceSendListener === listener) voiceSendListener = null; };
        },
        ackSendToActive,
      },
      relays: {
        listSaved: async () => ({
          ok: true,
          relays: [{
            origin: extRelay,
            label: 'Voice Relay',
            addedAt: now,
            hasCredential: true,
            userId: 'ext-voice-user',
            username: 'voice',
          }],
        }),
        addRelay: async ({ url }: { url: string }) => ({ ok: true, origin: url, addedAt: now }),
        authorizeFromSession: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        loginWithPassword: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        saveApiKey: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        removeCredential: async () => ({ ok: true }),
        fetch: async ({ path }: { path: string }) => {
          if (path === '/api/server') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                servers: [{ id: 'srv-1', name: 'Ext Voice Srv', status: 'online', lastHeartbeatAt: now }],
              }),
            };
          }
          if (path === '/api/server/srv-1/sub-sessions') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({ subSessions: [] }),
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: '{}',
          };
        },
      },
    };
    try {
      srv1SessionsState.splice(0, srv1SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'codex-sdk',
        runtime_type: 'transport',
        state: 'idle',
        label: 'Primary CD',
      });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'Primary CD', agentType: 'codex-sdk', addedAt: 1 },
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Voice Relay', serverName: 'Ext Voice Srv', project: 'ext', label: 'Ext Voice CD', agentType: 'codex-sdk', addedAt: 2 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_cd_brain');

      const { App } = await loadApp();
      render(<App />);

      await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
      fireEvent.click(screen.getByTestId('server-icon-workspace'));
      await waitFor(() => expect(screen.getByTestId(`workspace-tab-server-${extTabId}`)).toBeTruthy());

      const primaryWs = wsInstances.find((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)!;
      expect(primaryWs).toBeTruthy();
      primaryWs.sendSessionCommandUrgent.mockClear();

      fireEvent.click(screen.getByTestId(`workspace-tab-server-${extTabId}`).closest('[role="tab"]')!);
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)).toBe(true);
      });
      const extWs = wsInstances.find((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)!;
      act(() => {
        extWs.connected = true;
        extWs.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        extWs.emitMessage({
          type: 'session_list',
          daemonVersion: '1.0.0',
          sessions: [{
            name: 'deck_cd_brain',
            project_name: 'ext',
            role: 'brain',
            agent_type: 'codex-sdk',
            runtime_type: 'transport',
            state: 'idle',
            label: 'Ext Voice CD',
          }],
        });
      });

      await waitFor(() => {
        const calls = setActiveTarget.mock.calls.map(([p]) => p);
        expect(calls.some((p) => p && p.relayOrigin === extRelay && p.serverId === 'srv-1' && p.sessionName === 'deck_cd_brain' && p.accountUserId === undefined)).toBe(true);
      });

      // Mismatched primary account voice send must be rejected without touching either WS
      extWs.sendSessionCommandUrgent.mockClear();
      primaryWs.sendSessionCommandUrgent.mockClear();
      expect(voiceSendListener).toBeTypeOf('function');
      act(() => {
        voiceSendListener!({
          requestId: 'voice-wrong-primary',
          text: 'must not land on ext',
          target: {
            serverId: 'srv-1',
            serverName: 'k1-srv',
            sessionName: 'deck_cd_brain',
            accountUserId: 'user-ws-1',
            label: 'Primary CD',
            state: 'idle',
          },
        });
      });
      await waitFor(() => {
        expect(ackSendToActive).toHaveBeenCalledWith('voice-wrong-primary', expect.objectContaining({ ok: false }));
      });
      expect(extWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
      expect(primaryWs.sendSessionCommandUrgent).not.toHaveBeenCalled();

      // Matching external relay voice send lands strictly on extWs (never primaryWs)
      act(() => {
        voiceSendListener!({
          requestId: 'voice-ext-ok',
          text: 'hello external voice',
          target: {
            relayOrigin: extRelay,
            serverId: 'srv-1',
            serverName: 'Ext Voice Srv',
            sessionName: 'deck_cd_brain',
            label: 'Ext Voice CD',
            state: 'idle',
          },
        });
      });
      await waitFor(() => {
        expect(extWs.sendSessionCommandUrgent).toHaveBeenCalledWith(
          'send',
          expect.objectContaining({ sessionName: 'deck_cd_brain', text: expect.stringContaining('hello external voice') }),
        );
      });
      expect(primaryWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
    } finally {
      if (prevPcApp === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      }
    }
  }, 25_000);

  it('isolates 3 same-named deck_cd_brain targets (srv-1, srv-2, colliding relay::srv-1) across legacy pins, viewModes, diff/history dispatch, and atomic push intent', async () => {
    const now = Date.now();
    const extRelay = 'https://relay-three.example';
    const extTabId = `relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`;
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      relays: {
        listSaved: async () => ({
          ok: true,
          relays: [{
            origin: extRelay,
            label: 'Relay Three',
            addedAt: now,
            hasCredential: true,
            userId: 'ext-three-user',
            username: 'three',
          }],
        }),
        addRelay: async ({ url }: { url: string }) => ({ ok: true, origin: url, addedAt: now }),
        authorizeFromSession: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        loginWithPassword: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        saveApiKey: async ({ origin }: { origin: string }) => ({ ok: true, origin }),
        removeCredential: async () => ({ ok: true }),
        fetch: async ({ path }: { path: string }) => {
          if (path === '/api/server') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({
                servers: [{ id: 'srv-1', name: 'Ext Three Srv', status: 'online', lastHeartbeatAt: now }],
              }),
            };
          }
          if (path === '/api/server/srv-1/sub-sessions') {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({ subSessions: [] }),
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: '{}',
          };
        },
      },
    };
    try {
      // Seed legacy bare pin + viewMode owned by srv-1 ONLY, plus a bare push quote that must NOT splice
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_cd_brain');
      localStorage.setItem('rcc_tab_pinned', JSON.stringify(['deck_cd_brain']));
      localStorage.setItem('rcc_viewModes', JSON.stringify({ deck_cd_brain: 'chat' }));
      localStorage.setItem('rcc_push_quote', 'SHOULD_NOT_SPLICE');

      srv1SessionsState.splice(0, srv1SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'claude-code',
        runtime_type: 'process',
        state: 'idle',
        label: 'Primary-1',
      });
      srv2SessionsState.splice(0, srv2SessionsState.length, {
        name: 'deck_cd_brain',
        project_name: 'cd',
        role: 'brain',
        agent_type: 'claude-code',
        runtime_type: 'process',
        state: 'idle',
        label: 'Primary-2',
      });
      serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
        v: {
          version: 1,
          items: [
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', project: 'cd', label: 'Primary-1', agentType: 'claude-code', addedAt: 1 },
            { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', project: 'cd', label: 'Primary-2', agentType: 'claude-code', addedAt: 2 },
            { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Relay Three', serverName: 'Ext Three Srv', project: 'cd', label: 'Ext-3', agentType: 'claude-code', addedAt: 3 },
          ],
          lastTarget: { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
        },
        t: now,
      }));

      const { App } = await loadApp();
      const view = render(<App />);

      await waitFor(() => expect(screen.getByTestId('server-icon-workspace')).toBeTruthy());
      fireEvent.click(screen.getByTestId('server-icon-workspace'));

      // Target 1: srv-1 owns legacy bare pin + chat viewMode
      await waitFor(() => {
        const pane1 = view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-relay-origin=""]');
        expect(pane1?.getAttribute('data-active')).toBe('true');
        expect(pane1?.getAttribute('data-session-pinned')).toBe('true');
        expect(pane1?.getAttribute('data-stop-blocked')).toBe('true');
        expect(pane1?.getAttribute('data-view-mode')).toBe('chat');
      });

      // Capture primary srv-1 quick-switch callbacks before switching to colliding extRelay::srv-1 (Round 5 P0)
      const primaryPaneBeforeSwitch = panePropsByKey.get('srv-1:primary:deck_cd_brain')!;
      expect(primaryPaneBeforeSwitch?.onSessionSwitchCommit).toBeTruthy();
      expect(primaryPaneBeforeSwitch?.onSessionSaved).toBeTruthy();
      const delayedPrimaryCommit = primaryPaneBeforeSwitch.onSessionSwitchCommit;
      const delayedPrimarySaved = primaryPaneBeforeSwitch.onSessionSaved;

      // Target 2: srv-2 MUST NOT inherit srv-1's legacy bare pin or chat viewMode
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        const pane2 = view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"][data-relay-origin=""]');
        expect(pane2?.getAttribute('data-active')).toBe('true');
        expect(pane2?.getAttribute('data-session-pinned')).toBe('false');
        expect(pane2?.getAttribute('data-stop-blocked')).toBe('false');
        expect(pane2?.getAttribute('data-view-mode')).toBe('terminal');
      });

      // Target 3: colliding external relay::srv-1 MUST NOT inherit srv-1's legacy bare pin or chat viewMode
      fireEvent.click(screen.getByTestId(`workspace-tab-server-${extTabId}`).closest('[role="tab"]')!);
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)).toBe(true);
      });
      const extWs = wsInstances.find((w) => w.serverId === 'srv-1' && w.externalRelayOrigin === extRelay)!;
      act(() => {
        extWs.connected = true;
        extWs.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle', reason: 'socket_open' });
        extWs.emitMessage({
          type: 'session_list',
          daemonVersion: '1.0.0',
          sessions: [{
            name: 'deck_cd_brain',
            project_name: 'cd',
            role: 'brain',
            agent_type: 'claude-code',
            runtime_type: 'process',
            state: 'idle',
            label: 'Ext-3',
          }],
        });
      });
      await waitFor(() => {
        const pane3 = view.container.querySelector(`[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-relay-origin="${extRelay}"]`);
        expect(pane3?.getAttribute('data-active')).toBe('true');
        expect(pane3?.getAttribute('data-session-pinned')).toBe('false');
        expect(pane3?.getAttribute('data-stop-blocked')).toBe('false');
        expect(pane3?.getAttribute('data-view-mode')).toBe('terminal');
      });

      // Round 5 P0 regression: delayed quick-switch commit & save from primary srv-1 while colliding
      // extRelay::srv-1 is active MUST update ONLY primary srv-1's parked pool snapshot and NEVER overwrite
      // extRelay's or srv-2's activeModel / requestedModel!
      const extPanePropsNow = panePropsByKey.get(`srv-1:${extRelay}:deck_cd_brain`)!;
      const primaryPaneParked = panePropsByKey.get('srv-1:primary:deck_cd_brain')!;
      const srv2PanePropsNow = panePropsByKey.get('srv-2:primary:deck_cd_brain')!;
      const extModelBefore = extPanePropsNow.getLatestSession().activeModel;
      const srv2ModelBefore = srv2PanePropsNow.getLatestSession().activeModel;
      const primaryBaseline = captureSessionSwitchBaseline(primaryPaneParked.getLatestSession());
      act(() => {
        delayedPrimaryCommit(
          'deck_cd_brain',
          primaryBaseline,
          { agentType: 'claude-code', activeModel: 'primary-delayed-model', requestedModel: 'primary-delayed-model', modelDisplay: 'Primary Delayed', ccPreset: undefined, runtimeEpoch: undefined },
        );
        delayedPrimarySaved({
          activeModel: 'primary-delayed-model',
          requestedModel: 'primary-delayed-model',
          modelDisplay: 'Primary Delayed',
        });
      });
      await waitFor(() => {
        expect(primaryPaneParked.getLatestSession().activeModel).toBe('primary-delayed-model');
      });
      expect(extPanePropsNow.getLatestSession().activeModel).toBe(extModelBefore);
      expect(extPanePropsNow.getLatestSession().modelDisplay).not.toBe('Primary Delayed');
      expect(srv2PanePropsNow.getLatestSession().activeModel).toBe(srv2ModelBefore);

      // Diff dispatch on extWs must hit ONLY ext pane (never resident primary srv-1 pane)
      chatScrollBottomCalls.length = 0;
      act(() => {
        extWs.emitMessage({
          type: 'terminal.diff',
          diff: { sessionName: 'deck_cd_brain', lines: [], cols: 80, rowCount: 24, full: true },
        });
      });
      expect(chatScrollBottomCalls.some((c) => c.id === `diff:${extRelay}:srv-1:deck_cd_brain`)).toBe(true);
      expect(chatScrollBottomCalls.some((c) => c.id === 'diff:primary:srv-1:deck_cd_brain')).toBe(false);

      // Bidirectional check: explicit externalRelayOrigin: null registered primary resident pane receives
      // zero cross-talk from extWs and still resolves cleanly under primary scope.
      const primaryWs = wsInstances.find((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)!;
      expect(primaryWs).toBeTruthy();
      chatScrollBottomCalls.length = 0;
      act(() => {
        extWs.emitMessage({
          type: 'terminal.diff',
          diff: { sessionName: 'deck_cd_brain', lines: [[0, 'ext-only']], cols: 80, rowCount: 24, full: true },
        });
      });
      expect(chatScrollBottomCalls.filter((c) => c.id.startsWith('diff:')).map((c) => c.id)).toEqual([
        `diff:${extRelay}:srv-1:deck_cd_brain`,
      ]);

      // Immutable legacy owner record stays anchored to srv-1 even after switching to srv-2 / extRelay (Round 3 P0 #2)
      const legacyOwner = JSON.parse(localStorage.getItem('rcc_legacy_session_pref_owner_v1') || '{}');
      expect(legacyOwner.serverId).toBe('srv-1');

      // Stale cross-relay deck:navigate quote MUST be rejected (Round 3 P0 #3)
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: {
            serverId: 'srv-1',
            session: 'deck_cd_brain',
            quote: 'WRONG_RELAY_QUOTE',
            externalRelayOrigin: 'https://stale-relay.example',
            accountUserId: null,
          },
        }));
      });
      await act(async () => { await Promise.resolve(); });
      const extPaneAfterStale = view.container.querySelector(`[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-relay-origin="${extRelay}"]`);
      expect(extPaneAfterStale?.getAttribute('data-pending-prefill') ?? '').toBe('');

      // Register distinct mock composer input nodes and spy on .focus() to verify quote focuses ONLY ext target (Round 4 P0 #2)
      const srv1Input = view.container.querySelector('[data-testid="composer-input-srv-1-primary-deck_cd_brain"]') as HTMLDivElement;
      const srv2Input = view.container.querySelector('[data-testid="composer-input-srv-2-primary-deck_cd_brain"]') as HTMLDivElement;
      const extInput = view.container.querySelector(`[data-testid="composer-input-srv-1-${extRelay}-deck_cd_brain"]`) as HTMLDivElement;
      expect(srv1Input).toBeTruthy();
      expect(srv2Input).toBeTruthy();
      expect(extInput).toBeTruthy();
      const srv1FocusSpy = vi.spyOn(srv1Input, 'focus');
      const srv2FocusSpy = vi.spyOn(srv2Input, 'focus');
      const extFocusSpy = vi.spyOn(extInput, 'focus');

      // Matching extRelay deck:navigate quote lands strictly on active ext target and focuses ONLY ext input (Round 4 P0 #2)
      act(() => {
        window.dispatchEvent(new CustomEvent('deck:navigate', {
          detail: {
            serverId: 'srv-1',
            session: 'deck_cd_brain',
            quote: 'scoped quote snippet',
            externalRelayOrigin: extRelay,
            accountUserId: null,
          },
        }));
      });
      await waitFor(() => {
        const extPane = view.container.querySelector(`[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-relay-origin="${extRelay}"]`);
        expect(extPane?.getAttribute('data-pending-prefill')).toContain('scoped quote snippet');
      });
      const srv1PaneAfterQuote = view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-relay-origin=""]');
      const srv2PaneAfterQuote = view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-2"][data-relay-origin=""]');
      // Confirm srv-1, srv-2, and extRelay panes are all mounted and isolated for quote prefill
      expect(srv1PaneAfterQuote).toBeTruthy();
      expect(srv2PaneAfterQuote).toBeTruthy();
      expect(srv1PaneAfterQuote!.getAttribute('data-pending-prefill') ?? '').toBe('');
      expect(srv2PaneAfterQuote!.getAttribute('data-pending-prefill') ?? '').toBe('');
      expect(srv1FocusSpy).not.toHaveBeenCalled();
      expect(srv2FocusSpy).not.toHaveBeenCalled();

      // Add inactive background session on extRelay to assert real positive unread count, :lastReadTs scoping,
      // independent idle flash tokens, and stale idle toast pruning across server switch (Round 4 P0 #1 & #2)
      act(() => {
        extWs.emitMessage({
          type: 'session_list',
          daemonVersion: '1.0.0',
          sessions: [
            {
              name: 'deck_cd_brain',
              project_name: 'cd',
              role: 'brain',
              agent_type: 'claude-code',
              runtime_type: 'process',
              state: 'idle',
              label: 'Ext-3',
            },
            {
              name: 'deck_cd_bg',
              project_name: 'cd',
              role: 'worker',
              agent_type: 'claude-code',
              runtime_type: 'process',
              state: 'idle',
              label: 'Ext-BG',
            },
          ],
        });
      });
      await waitFor(() => {
        const treeMockReady = view.container.querySelector('[data-testid="session-tree-mock"]');
        expect(treeMockReady).toBeTruthy();
      });
      act(() => {
        extWs.emitMessage({
          type: 'timeline.event',
          event: {
            eventId: 'ev-unread-ext-bg',
            sessionId: 'deck_cd_bg',
            ts: 9001,
            seq: 1,
            epoch: 1,
            type: 'assistant.text',
            payload: { text: 'unread ext msg', streaming: false },
          },
        });
        extWs.emitMessage({
          type: 'session.idle',
          session: 'deck_cd_brain',
          project: 'cd',
        });
      });
      await waitFor(() => {
        const treeMock = view.container.querySelector('[data-testid="session-tree-mock"]');
        expect(treeMock).toBeTruthy();
        const unreadMap = JSON.parse(treeMock!.getAttribute('data-unread') || '{}') as Record<string, number>;
        const idleMap = JSON.parse(treeMock!.getAttribute('data-idle') || '{}') as Record<string, number>;
        expect(unreadMap.deck_cd_bg).toBe(1);
        expect(unreadMap.deck_cd_brain ?? 0).toBe(0);
        expect(idleMap.deck_cd_brain).toBeGreaterThanOrEqual(1);
        expect(view.container.querySelector('.toast-idle')).toBeTruthy();
      });
      // Actual persisted :lastReadTs key must be scoped by extRelay + srv-1 (never bare sessionName).
      // getCurrentAuthScope encodes origin once and useUnreadCounts encodes scopeKey again.
      const extLastReadKeys = Object.keys(localStorage).filter((k) => k.endsWith(':deck_cd_brain:lastReadTs'));
      expect(extLastReadKeys.some((k) => {
        const decoded = decodeURIComponent(decodeURIComponent(k));
        return decoded.includes(extRelay) && decoded.includes('srv-1');
      })).toBe(true);
      expect(localStorage.getItem('deck_cd_brain:lastReadTs')).toBeNull();

      // Switch to srv-2: extRelay's unread count, idle flash token, AND stale idle toast MUST be cleared/isolated
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-2::deck_cd_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        const treeMock = view.container.querySelector('[data-testid="session-tree-mock"]');
        expect(treeMock).toBeTruthy();
        expect(treeMock!.getAttribute('data-server-id')).toBe('srv-2');
        const unreadMap = JSON.parse(treeMock!.getAttribute('data-unread') || '{}') as Record<string, number>;
        const idleMap = JSON.parse(treeMock!.getAttribute('data-idle') || '{}') as Record<string, number>;
        expect(unreadMap.deck_cd_bg ?? 0).toBe(0);
        expect(unreadMap.deck_cd_brain ?? 0).toBe(0);
        expect(idleMap.deck_cd_brain ?? 0).toBe(0);
        expect(view.container.querySelector('.toast-idle')).toBeNull();
      });
      // srv-2 gets its own independent idle alert + :lastReadTs key distinct from extRelay
      const srv2Ws = wsInstances.find((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)!;
      expect(srv2Ws).toBeTruthy();
      act(() => {
        srv2Ws.emitMessage({
          type: 'session.idle',
          session: 'deck_cd_brain',
          project: 'cd',
        });
      });
      await waitFor(() => {
        const treeMock = view.container.querySelector('[data-testid="session-tree-mock"]');
        expect(treeMock).toBeTruthy();
        const idleMap = JSON.parse(treeMock!.getAttribute('data-idle') || '{}') as Record<string, number>;
        expect(idleMap.deck_cd_brain).toBeGreaterThanOrEqual(1);
        expect(view.container.querySelector('.toast-idle')).toBeTruthy();
      });
      const srv2LastReadKeys = Object.keys(localStorage).filter((k) => k.endsWith(':deck_cd_brain:lastReadTs'));
      expect(srv2LastReadKeys.some((k) => {
        const decoded = decodeURIComponent(decodeURIComponent(k));
        return decoded.includes('srv-2') && !decoded.includes(extRelay);
      })).toBe(true);

      // Switch back to primary srv-1 (chat mode) while srv-2 remains mounted (external relay unmounts on switch);
      // dispatch a real Enter keydown and verify App's own composer focus router focuses ONLY primary srv-1's input node.
      fireEvent.click(screen.getByTestId('workspace-tab-server-srv-1::deck_cd_brain').closest('[role="tab"]')!);
      await waitFor(() => {
        const p1 = view.container.querySelector('[data-testid="session-pane-deck_cd_brain"][data-server-id="srv-1"][data-relay-origin=""]');
        expect(p1?.getAttribute('data-active')).toBe('true');
        expect(p1?.getAttribute('data-view-mode')).toBe('chat');
      });
      const srv1InputNow = view.container.querySelector('[data-testid="composer-input-srv-1-primary-deck_cd_brain"]') as HTMLDivElement;
      const srv2InputNow = view.container.querySelector('[data-testid="composer-input-srv-2-primary-deck_cd_brain"]') as HTMLDivElement;
      expect(srv1InputNow).toBeTruthy();
      expect(srv2InputNow).toBeTruthy();
      expect(view.container.querySelector(`[data-testid="composer-input-srv-1-${extRelay}-deck_cd_brain"]`)).toBeNull();
      extFocusSpy.mockClear();
      const s1Spy = vi.spyOn(srv1InputNow, 'focus');
      const s2Spy = vi.spyOn(srv2InputNow, 'focus');
      act(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      await waitFor(() => {
        expect(s1Spy).toHaveBeenCalled();
      });
      expect(s2Spy).not.toHaveBeenCalled();
      expect(extFocusSpy).not.toHaveBeenCalled();
    } finally {
      if (prevPcApp === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
      }
    }
  }, 25_000);

  it('bounds mounted same-server SessionPanes in aggregate mode via LRU and trims on background-trim and memory-warning while preserving active pane', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `deck_lru_${i}_brain`);
    srv1SessionsState.length = 0;
    for (let i = 0; i < names.length; i += 1) {
      srv1SessionsState.push({
        name: names[i]!,
        project_name: `lru${i}`,
        role: 'brain',
        agent_type: 'claude-code',
        state: 'idle',
        label: `LRU ${i}`,
      });
    }
    serverPrefs.set(WORKSPACE_AGGREGATE_PREF_KEY, JSON.stringify({
      v: {
        version: 1,
        items: names.map((sessionName, idx) => ({
          serverId: 'srv-1',
          sessionName,
          serverName: 'k1-srv',
          label: `LRU ${idx}`,
          project: `lru${idx}`,
          agentType: 'claude-code',
          addedAt: idx + 1,
        })),
      },
      t: Date.now(),
    }));

    const { App } = await loadApp();
    const view = render(<App />);
    const countSrv1Panes = () => view.container.querySelectorAll('[data-server-id="srv-1"][data-testid^="session-pane-deck_lru_"]').length;

    await waitFor(() => {
      expect(view.container.querySelector(`[data-testid="session-pane-${names[0]}"]`)?.getAttribute('data-active')).toBe('true');
    });
    const wsBtn = await screen.findByTestId('server-icon-workspace');
    fireEvent.click(wsBtn);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId(`workspace-tab-server-srv-1::${names[1]}`)).toBeTruthy();
    });

    // Visit tabs 0..5 sequentially; at most 4 same-server SessionPanes stay mounted.
    for (let i = 1; i < names.length; i += 1) {
      fireEvent.click(screen.getByTestId(`workspace-tab-server-srv-1::${names[i]}`).closest('[role="tab"]')!);
      await waitFor(() => {
        expect(view.container.querySelector(`[data-testid="session-pane-${names[i]}"]`)?.getAttribute('data-active')).toBe('true');
      });
    }
    await waitFor(() => {
      expect(countSrv1Panes()).toBeLessThanOrEqual(4);
      expect(view.container.querySelector(`[data-testid="session-pane-${names[0]}"]`)).toBeNull();
      expect(view.container.querySelector(`[data-testid="session-pane-${names[1]}"]`)).toBeNull();
      expect(view.container.querySelector(`[data-testid="session-pane-${names[5]}"]`)?.getAttribute('data-active')).toBe('true');
    });

    // background-trim shrinks mounted same-server panes down to at most 2 (active + 1 recent).
    act(() => {
      window.dispatchEvent(new CustomEvent('imcodes:background-trim'));
    });
    await waitFor(() => {
      expect(countSrv1Panes()).toBeLessThanOrEqual(2);
      expect(view.container.querySelector(`[data-testid="session-pane-${names[5]}"]`)?.getAttribute('data-active')).toBe('true');
    });

    // memory-warning shrinks mounted same-server panes to active pane only.
    act(() => {
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
    });
    await waitFor(() => {
      expect(countSrv1Panes()).toBe(1);
      expect(view.container.querySelector(`[data-testid="session-pane-${names[5]}"]`)?.getAttribute('data-active')).toBe('true');
    });
  }, 20_000);

  it('invalidates in-flight aggregate prewarm on imcodes:memory-warning so late ready callbacks and catalog updates never remount cross-server panes until explicit navigation', async () => {
    const { App } = await loadApp();
    const view = render(<App />);
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_alpha_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');
    });
    const wsBtn = await screen.findByTestId('server-icon-workspace');
    fireEvent.click(wsBtn);
    await waitFor(() => {
      expect(screen.getByTestId('server-icon-workspace').getAttribute('aria-pressed')).toBe('true');
    });

    // Fire memory-warning while aggregate prewarm for srv-2 is pending/scheduled.
    act(() => {
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
    });

    // Ordinary srv-1 session_list catalog update (label change only) recomputes
    // resolvedAggregateTabs on the same navigation identity and must NOT restart prewarm.
    const srv1Ws = wsInstances.findLast((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin);
    expect(srv1Ws).toBeTruthy();
    act(() => {
      srv1Ws!.emitMessage({
        type: 'session_list',
        sessions: srv1SessionsState.map((s) => (s.name === 'deck_alpha_brain' ? { ...s, label: 'Alpha Renamed' } : s)),
      });
    });

    // Wait past the 150ms + 120ms prewarm window and verify srv-2 stays unmounted.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    const srv2Ws = wsInstances.find((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin);
    if (srv2Ws) {
      act(() => {
        srv2Ws.emitMessage({ type: 'session.event', event: 'connected' });
        srv2Ws.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
    }
    expect(view.container.querySelector('[data-testid="session-pane-deck_beta_brain"][data-server-id="srv-2"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="session-pane-deck_alpha_brain"][data-server-id="srv-1"]')?.getAttribute('data-active')).toBe('true');

    // Explicit user re-entry into Workspace Aggregate clears the pause and allows prewarm again.
    fireEvent.click(screen.getByTestId('server-icon-workspace'));
    await waitFor(() => {
      expect(wsInstances.some((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)).toBe(true);
    }, { timeout: 3_000 });
    act(() => {
      const resumedSrv2 = wsInstances.findLast((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)!;
      resumedSrv2.emitMessage({ type: 'session.event', event: 'connected' });
      resumedSrv2.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
    });
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="session-pane-deck_beta_brain"][data-server-id="srv-2"]')).toBeTruthy();
    }, { timeout: 3_000 });
  }, 20_000);

  it('jumps from RecentTopicsPanel across servers with intact taskQuote and chatLocateOnly anchor, follows focused sub-session, and reports deleted session', async () => {
    const now = Date.now();
    const alphaSub = {
      id: 'sub-alpha-1',
      server_id: 'srv-1',
      type: 'claude-code-sdk',
      runtime_type: 'transport',
      provider_id: 'claude-code-sdk',
      provider_session_id: null,
      cwd: '/tmp/alpha',
      label: 'Alpha Worker',
      closed_at: null,
      created_at: now,
      updated_at: now,
      cc_session_id: null,
      gemini_session_id: null,
      parent_session: 'deck_alpha_brain',
      description: null,
      cc_preset_id: null,
      requested_model: null,
      active_model: null,
      effort: null,
      transport_config: null,
    };
    const crossTopic: RecentTopicRecord = {
      id: 'rtop_cross',
      userId: 'user-ws-1',
      serverId: 'srv-2',
      serverName: 'mini',
      sessionName: 'deck_beta_brain',
      mainSessionName: 'deck_beta_brain',
      mainSessionLabel: 'Beta',
      projectName: 'beta',
      projectDir: '/tmp/beta',
      topicKey: 'beta-1',
      title: 'Fix cross-server jump',
      summary: 'Keep quote capsule attached after switching to srv-2.',
      status: 'active',
      startEventId: 'ev-s1',
      startEventTs: now - 120_000,
      endEventId: 'ev-e1',
      endEventTs: now - 30_000,
      turnCount: 2,
      pinned: false,
      archived: false,
      createdAt: now - 120_000,
      updatedAt: now - 30_000,
    };
    const deletedTopic: RecentTopicRecord = {
      ...crossTopic,
      id: 'rtop_deleted',
      serverId: 'srv-1',
      serverName: 'k1-srv',
      sessionName: 'deck_deleted_session',
      mainSessionName: 'deck_deleted_session',
      title: 'Deleted session topic',
      endEventId: null,
      endEventTs: null,
      startEventId: null,
      startEventTs: null,
    };
    const expectedQuote = formatTopicMountQuote(crossTopic, 'en');

    subSessionsByServerState.set('srv-1', [alphaSub]);
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-alpha-1']));
    localStorage.setItem('imcodes_recent_topics_open', '1');
    localStorage.setItem('imcodes_recent_topics_collapsed', '0');

    const seenTopicUrls: string[] = [];
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(RECENT_TOPICS_API_PATH)) {
        seenTopicUrls.push(url);
        return makeJsonResponse({
          items: [crossTopic, deletedTopic],
          total: 2,
          page: 1,
          pageSize: 30,
          totalPages: 1,
          counts: { total: 2, pinned: 0, active: 2 },
        });
      }
      return baseFetch(input, init);
    });

    let clearTopics: (() => void) | undefined;
    try {
      const { App } = await loadApp();
      const { clearRecentTopicsStore } = await import('../src/recent-topics-store.js');
      const { peekPendingDeliverableSourceJump } = await import('../src/deliverable-navigation.js');
      clearTopics = clearRecentTopicsStore;
      render(<App />);

      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)).toBe(true);
      });
      act(() => {
        const srv1Ws = wsInstances.findLast((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)!;
        srv1Ws.emitMessage({ type: 'session.event', event: 'connected' });
        srv1Ws.emitMessage({ type: 'session_list', sessions: srv1SessionsState });
      });

      await waitFor(() => {
        expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('recent-topic-card-rtop_cross')).toBeTruthy();
      });

      // 1) Deleted session on current server shows unavailable error toast instead of silently falling back.
      const deletedCard = screen.getByTestId('recent-topic-card-rtop_deleted');
      fireEvent.click(deletedCard.querySelector('[data-testid="recent-topic-jump-btn"]')!);
      await waitFor(() => {
        expect(screen.getByText('recentTopics.sessionUnavailable')).toBeTruthy();
      });

      // 2) Focus desktop sub-window sub-alpha-1 -> quote targets sub-window only, and scope=session queries deck_sub_sub-alpha-1.
      const crossCard = screen.getByTestId('recent-topic-card-rtop_cross');
      fireEvent.click(screen.getByTestId('subsession-window-sub-alpha-1'));
      fireEvent.click(crossCard.querySelector('[data-testid="recent-topic-quote-btn"]')!);
      await waitFor(() => {
        expect(screen.getByTestId('subsession-window-sub-alpha-1').getAttribute('data-task-quote')).toBe(expectedQuote);
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-task-quote')).toBe('');
      });

      fireEvent.click(screen.getByTestId('recent-topics-scope-session'));
      await waitFor(() => {
        expect(seenTopicUrls.some((u) => u.includes('scope=session') && u.includes('sessionName=deck_sub_sub-alpha-1'))).toBe(true);
      });

      // 3) Cross-server jump emits chatLocateOnly anchor and preserves taskQuote on srv-2 pane after server finishes loading.
      fireEvent.click(crossCard.querySelector('[data-testid="recent-topic-jump-btn"]')!);
      const pendingLocate = peekPendingDeliverableSourceJump();
      expect(pendingLocate?.chatLocateOnly).toBe(true);
      expect(pendingLocate?.serverId).toBe('srv-2');
      expect(pendingLocate?.eventId).toBe('ev-s1');
      expect(pendingLocate?.fallbackEventId).toBe('ev-e1');
      expect(pendingLocate?.allowTimestampFallback).toBe(true);

      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)).toBe(true);
      });
      act(() => {
        const srv2Ws = wsInstances.findLast((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)!;
        srv2Ws.emitMessage({ type: 'session.event', event: 'connected' });
        srv2Ws.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
      });

      await waitFor(() => {
        const betaPane = screen.getByTestId('session-pane-deck_beta_brain');
        expect(betaPane.getAttribute('data-active')).toBe('true');
        expect(betaPane.getAttribute('data-task-quote')).toBe(expectedQuote);
      }, { timeout: 4_000 });
    } finally {
      clearTopics?.();
      fetchMock.mockImplementation(baseFetch);
    }
  }, 20_000);

  it('waits for authoritative catalog when REST snapshot is incomplete and preserves missing toast/locate cleanup after aggregate hydration', async () => {
    const now = Date.now();
    const restOnlySession = srv1SessionsState[0]!;
    const lateSession = {
      name: 'deck_late_brain',
      project_name: 'late',
      role: 'brain',
      agent_type: 'claude-code',
      state: 'idle',
      label: 'Late',
    };
    const lateTopic: RecentTopicRecord = {
      id: 'rtop_late',
      userId: 'user-ws-1',
      serverId: 'srv-1',
      serverName: 'k1-srv',
      sessionName: 'deck_late_brain',
      mainSessionName: 'deck_late_brain',
      mainSessionLabel: 'Late',
      projectName: 'late',
      projectDir: '/tmp/late',
      topicKey: 'late-1',
      title: 'Jump to late session',
      summary: 'Present only after authoritative WS session_list.',
      status: 'active',
      startEventId: null,
      startEventTs: null,
      endEventId: 'ev-late',
      endEventTs: now - 10_000,
      turnCount: 1,
      pinned: false,
      archived: false,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    };
    const missingCrossTopic: RecentTopicRecord = {
      ...lateTopic,
      id: 'rtop_missing_cross',
      serverId: 'srv-2',
      serverName: 'mini',
      sessionName: 'deck_gone_cross',
      mainSessionName: 'deck_gone_cross',
      title: 'Missing cross-server session',
      endEventId: 'ev-gone',
    };

    localStorage.setItem('rcc_session_srv-1', String(restOnlySession.name));
    localStorage.setItem('imcodes_recent_topics_open', '1');
    localStorage.setItem('imcodes_recent_topics_collapsed', '0');

    let resolveAggregatePrefs: ((resp: Response) => void) | null = null;
    const aggPrefPath = `/api/preferences/${encodeURIComponent(WORKSPACE_AGGREGATE_PREF_KEY)}`;
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/server/srv-1/sessions')) {
        return makeJsonResponse({ sessions: [restOnlySession] });
      }
      if (method === 'GET' && url.includes(aggPrefPath)) {
        return new Promise<Response>((resolve) => { resolveAggregatePrefs = resolve; });
      }
      if (url.includes(RECENT_TOPICS_API_PATH)) {
        return makeJsonResponse({
          items: [lateTopic, missingCrossTopic],
          total: 2,
          page: 1,
          pageSize: 30,
          totalPages: 1,
          counts: { total: 2, pinned: 0, active: 2 },
        });
      }
      return baseFetch(input, init);
    });

    let clearTopics: (() => void) | undefined;
    try {
      const { App } = await loadApp();
      const { clearRecentTopicsStore } = await import('../src/recent-topics-store.js');
      const { clearPendingDeliverableSourceJump, peekPendingDeliverableSourceJump } = await import('../src/deliverable-navigation.js');
      clearTopics = clearRecentTopicsStore;
      render(<App />);

      await waitFor(() => {
        expect(screen.getByTestId('recent-topic-card-rtop_late')).toBeTruthy();
        expect(screen.getByTestId(`session-pane-${String(restOnlySession.name)}`)).toBeTruthy();
      });

      // 1) REST snapshot is incomplete (complete=false) AND aggregate prefs are still pending:
      //    clicking late topic must NOT show unavailable toast and must keep its locate request.
      fireEvent.click(screen.getByTestId('recent-topic-card-rtop_late').querySelector('[data-testid="recent-topic-jump-btn"]')!);
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.queryByText('recentTopics.sessionUnavailable')).toBeNull();
      expect(peekPendingDeliverableSourceJump()?.eventId).toBe('ev-late');

      // Hydrate aggregate prefs, then send authoritative srv-1 WS session_list containing deck_late_brain.
      expect(resolveAggregatePrefs).not.toBeNull();
      resolveAggregatePrefs?.(makeJsonResponse({ value: serverPrefs.get(WORKSPACE_AGGREGATE_PREF_KEY) ?? null }));
      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)).toBe(true);
      });
      act(() => {
        const srv1Ws = wsInstances.findLast((w) => w.serverId === 'srv-1' && !w.externalRelayOrigin)!;
        srv1Ws.emitMessage({ type: 'session.event', event: 'connected' });
        srv1Ws.emitMessage({ type: 'session_list', sessions: [...srv1SessionsState, lateSession] });
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_late_brain').getAttribute('data-active')).toBe('true');
      });
      clearPendingDeliverableSourceJump();

      // 2) Cross-server jump to deleted session must preserve missingSessionToast and clearPendingLocateRequestId.
      fireEvent.click(screen.getByTestId('recent-topic-card-rtop_missing_cross').querySelector('[data-testid="recent-topic-jump-btn"]')!);
      expect(peekPendingDeliverableSourceJump()?.eventId).toBe('ev-gone');

      await waitFor(() => {
        expect(wsInstances.some((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)).toBe(true);
      });
      act(() => {
        const srv2Ws = wsInstances.findLast((w) => w.serverId === 'srv-2' && !w.externalRelayOrigin)!;
        srv2Ws.emitMessage({ type: 'session.event', event: 'connected' });
        srv2Ws.emitMessage({ type: 'session_list', sessions: srv2SessionsState });
      });

      await waitFor(() => {
        expect(screen.getByText('recentTopics.sessionUnavailable')).toBeTruthy();
        expect(peekPendingDeliverableSourceJump()).toBeNull();
      });
    } finally {
      clearTopics?.();
      fetchMock.mockImplementation(baseFetch);
    }
  }, 20_000);
});
