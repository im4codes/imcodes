import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { P2P_MSG } from '@shared/p2p-messages.js';
import { DAEMON_STATS_MSG } from '@shared/daemon-stats.js';
import { PROVIDER_AUTH_MSG, PROVIDER_AUTH_STATUS } from '@shared/provider-auth.js';
import { WORKSPACE_AGGREGATE_PREF_KEY } from '@shared/workspace-aggregate.js';
import { APP_THEME_MODE, APP_THEME_STORAGE_KEY } from '@shared/theme.js';
import { CHAT_MESSAGE_ORIGINS } from '@shared/chat-message-origin.js';
import { PUSH_TIMELINE_EVENT_MAX_AGE_MS, TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';
import { WORK_REPORTS_API_PATH, emptyWorkReportCategoryCounts } from '@shared/work-reports.js';
import { clearAllSupervisionTaskConsoleCaches } from '../../src/supervision-task-console-cache.js';
import { SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY } from '../../src/supervision-task-console-preferences.js';
import {
  SUBSESSION_DESKTOP_DOCK_SIDE,
  SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY,
  SUBSESSION_DESKTOP_LAYOUT,
  SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY,
} from '../../src/subsession-desktop-layout-preference.js';
import {
  TEAM_DISCUSSION_LAYOUT,
  TEAM_DISCUSSION_LAYOUT_STORAGE_KEY,
} from '../../src/team-discussion-layout-preference.js';
import { serverSessionStorageKey } from '../../src/server-tab-state.js';
import { MACHINE_TERMINAL_MSG } from '@shared/machine-terminal.js';
import {
  readPendingMachineTerminalCloses,
  recordPendingMachineTerminalClose,
  resolveMachineTerminalAccountScope,
} from '../../src/controlled-node-terminal.js';
import { readCachedServerSessions, writeCachedServerSessions } from '../../src/session-list-cache.js';

import { collectHistoryAskQuestionSnapshot, findTrailingAskQuestion } from '../../src/find-pending-question.js';
import { __resetExternalDeepLinkStateForTests } from '../../src/native-deep-link.js';

export function getPersistedOpenSubs(mainSession: string, serverId = 'srv-1'): string | null {
  const suffix = `_${encodeURIComponent(serverId)}_${mainSession}`;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('rcc_open_subs_v2_') && key.endsWith(suffix)) {
      return localStorage.getItem(key);
    }
  }
  return localStorage.getItem(`rcc_open_subs_${mainSession}`);
}

export function getPersistedMaximizedSubs(serverId: string, mainSession: string): string | null {
  const suffix = `_${encodeURIComponent(serverId)}_${mainSession}`;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('rcc_maximized_subs_') && key.endsWith(suffix)) {
      return localStorage.getItem(key);
    }
  }
  return null;
}

const HARNESS_SINGLETON_KEY = Symbol.for('imcodes.test.appShellHarness.v1');
const harnessGlobals = globalThis as Record<symbol, any>;
export const appShellMocks: Record<string, any> = (harnessGlobals[HARNESS_SINGLETON_KEY] ??= {}).mocks ??= {
  machineTerminalHarnessState: {
    realComponent: null as any,
    emitConnectOnConnect: false,
    extraCapabilities: [] as string[],
  },
  capacitorAppState: {
    launchUrl: null as string | null,
    appUrlListeners: new Set<(event: { url?: string | null }) => void>(),
  },
  enterpriseMockState: {
    enabled: false,
    panelLabel: undefined as string | undefined,
    panelLabelKey: undefined as string | undefined,
    canAccessPanel: vi.fn((_me: unknown) => true),
    EnterpriseConsole: (() => null) as any,
  },
  auditI18nKeys: {} as Record<string, string>,
  apiConfigState: {
    baseUrl: 'http://localhost',
    expectedUserId: null as string | null,
    authEpoch: 0,
    authListeners: new Set<() => void>(),
  },
  syncedPrefs: { enabled: false, get: vi.fn(), save: vi.fn() },
  apiFetchMock: vi.fn(),
  autoRegisterChatScrollState: {
    enabled: false,
    mainCalls: [] as string[],
    subCalls: [] as string[],
    mainCallDetails: [] as Array<{ target: string; passive: boolean }>,
    subCallDetails: [] as Array<{ target: string; passive: boolean }>,
    staleMainOnce: new Set<string>(),
    staleSubOnce: new Set<string>(),
    staleDelayMs: 25,
  },
  chatScrollMock: vi.fn(),
  clearApiKeyMock: vi.fn(),
  clearAuthKeyMock: vi.fn(async () => undefined),
  clearAuthKeyIdMock: vi.fn(async () => undefined),
  clearServerUrlMock: vi.fn(async () => undefined),
  configureApiKeyMock: vi.fn(),
  discoverSharedEntriesMock: vi.fn(),
  fetchMeMock: vi.fn(),
  getAuthKeyMock: vi.fn(async () => null as string | null),
  getAuthKeyIdMock: vi.fn(async () => null as string | null),
  getServerUrlMock: vi.fn(async () => null as string | null),
  initializeServerScopedAuthMock: vi.fn(async () => undefined),
  listManagedSharesForServerMock: vi.fn(),
  listP2pRunsMock: vi.fn(),
  nativeState: { value: false },
  openSharedEntryMock: vi.fn(),
  openSharedEntryOptionsMock: vi.fn(),
  wsInstances: [] as Array<{
    connected: boolean;
    connectionAttemptInFlight: boolean;
    options?: { shareTarget?: unknown };
    messageHandlers: Array<(message: any) => void>;
    latencyHandler: ((ms: number) => void) | null;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    requestSessionList: ReturnType<typeof vi.fn>;
    setClaudeWeeklyQuotaOptIn: ReturnType<typeof vi.fn>;
    subscribeTerminal: ReturnType<typeof vi.fn>;
    unsubscribeTerminal: ReturnType<typeof vi.fn>;
    subscribeTransportSession: ReturnType<typeof vi.fn>;
    unsubscribeTransportSession: ReturnType<typeof vi.fn>;
    sendResize: ReturnType<typeof vi.fn>;
    sendInput: ReturnType<typeof vi.fn>;
    sendSessionCommand: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    p2pListDiscussions: ReturnType<typeof vi.fn>;
    p2pStatus: ReturnType<typeof vi.fn>;
    discussionList: ReturnType<typeof vi.fn>;
    discussionStop: ReturnType<typeof vi.fn>;
    askAnswer: ReturnType<typeof vi.fn>;
    sendSessionMessage: ReturnType<typeof vi.fn>;
    repoDetect: ReturnType<typeof vi.fn>;
    resumeConnection: ReturnType<typeof vi.fn>;
    reconnectNow: ReturnType<typeof vi.fn>;
    startProviderAuth: ReturnType<typeof vi.fn>;
    cancelProviderAuth: ReturnType<typeof vi.fn>;
    submitProviderAuthCode: ReturnType<typeof vi.fn>;
    onProviderAuthStart: (handler: (agentId: string, trigger: 'auto' | 'manual') => void) => () => void;
    openMachineTerminal: ReturnType<typeof vi.fn>;
    attachMachineTerminal: ReturnType<typeof vi.fn>;
    closeMachineTerminal: ReturnType<typeof vi.fn>;
    emitMachineEvent?: (terminalId: string, msg: any) => void;
    onMessage(handler: (message: any) => void): () => void;
    onLatency(handler: ((ms: number) => void) | null): void;
    onPongLiveness(handler: (() => void) | null): void;
    emit(message: any): void;
    emitLatency(ms: number): void;
    emitPongLiveness(): void;
  }>,
  useSubSessionsState: {
    subSessions: [] as any[],
    visibleSubSessions: [] as any[],
    loadedServerId: null as string | null,
    authoritativeLoadedServerId: undefined as string | null | undefined,
    createMock: null as ((...args: any[]) => Promise<any>) | null,
    renameMock: null as ((id: string, label: string) => void) | null,
    onCreateError: undefined as ((message: string) => void) | undefined,
    enableReactiveHydrateShared: false,
  },
  updateSubLocalMock: vi.fn(),
  authExpiredState: {
    handler: null as ((reason?: string) => void) | null,
  },
  loginAttemptState: {
    pending: null as Promise<void> | null,
    mode: 'native' as 'native' | 'web',
    webReloads: 0,
    useRealLoginPage: false,
  },
  loginState: {
    userId: 'user-1',
    baseUrl: 'http://localhost',
  },
};
const {
  apiFetchMock,
  autoRegisterChatScrollState,
  chatScrollMock,
  clearApiKeyMock,
  clearAuthKeyMock,
  clearAuthKeyIdMock,
  clearServerUrlMock,
  configureApiKeyMock,
  discoverSharedEntriesMock,
  fetchMeMock,
  getAuthKeyMock,
  getAuthKeyIdMock,
  getServerUrlMock,
  initializeServerScopedAuthMock,
  listManagedSharesForServerMock,
  listP2pRunsMock,
  nativeState,
  openSharedEntryMock,
  openSharedEntryOptionsMock,
  wsInstances,
  useSubSessionsState,
  updateSubLocalMock,
  authExpiredState,
  loginAttemptState,
  loginState,
  syncedPrefs,
  apiConfigState,
  enterpriseMockState,
  auditI18nKeys,
  capacitorAppState,
  machineTerminalHarnessState,
} = appShellMocks;

export const mutableState: {
  inlineAskChatView: typeof import('../../src/components/ChatView.js').ChatView | null;
  inlineAskFixtureEvents: Array<Record<string, unknown>> | null;
  mockReconcileHistoryEvents: any[];
} = (harnessGlobals[HARNESS_SINGLETON_KEY].mutableState ??= {
  inlineAskChatView: null,
  inlineAskFixtureEvents: null,
  mockReconcileHistoryEvents: [],
});

export const pushTypeListeners: Set<(types: string[]) => void> = (harnessGlobals[HARNESS_SINGLETON_KEY].pushTypeListeners ??= new Set<(types: string[]) => void>());

export const nonDevMockState: { value: string; listeners: Set<(val: string) => void>; onSave: null | ((next: string) => Promise<void> | void); set(next: string): void } = (harnessGlobals[HARNESS_SINGLETON_KEY].nonDevMockState ??= {
  value: 'developer',
  listeners: new Set<(val: string) => void>(),
  onSave: null as null | ((next: string) => Promise<void> | void),
  set(next: string) {
    this.value = next;
    for (const l of this.listeners) l(next);
  },
});

function textComponent(name: string) {
  return () => name;
}


export const auditStableT = (key: string, opt?: Record<string, unknown> & { defaultValue?: string }) => {
  if (auditI18nKeys[key] !== undefined) {
    return auditI18nKeys[key].replace(/\{\{(\w+)\}\}/g, (match, name) => (
      opt && opt[name] !== undefined ? String(opt[name]) : match
    ));
  }
  if (key.startsWith('enterprise.')) return opt?.defaultValue ?? key;
  if (key === 'mobile_menu.change_server') return opt?.defaultValue ?? '⇄ Switch Cloud Server';
  if (key === 'mobile_menu.home') return opt?.defaultValue ?? '← Home';
  return key;
};

function InlineAskFixture({ serverId, sessionId, eventId, onAskAnswer, onCollabJump }: {
  serverId: string;
  sessionId: string;
  eventId: string;
  onAskAnswer: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
  onCollabJump?: (target: { serverId: string; sessionName?: string | null; serverName?: string | null; requireOnline?: boolean }) => void;
}) {
  const ChatView = mutableState.inlineAskChatView;
  if (!ChatView) return null;
  const events = (mutableState.inlineAskFixtureEvents ?? [{
    eventId, sessionId, ts: 1_700_000_000_000, seq: 1, epoch: 1, source: 'daemon', confidence: 'high',
    type: 'ask.question', payload: { toolUseId: '', questions: [{ question: 'Fixture question?' }] },
  }]) as never;
  return (
    <div data-testid={`inline-ask-${sessionId}`}>
      <ChatView serverId={serverId} sessionId={sessionId} loading={false} onAskAnswer={onAskAnswer} onCollabJump={onCollabJump} events={events} />
    </div>
  );
}

export const mockFactory_0 = () => ({
  enterprisePlugin: enterpriseMockState,
});
export const mockFactory_1 = () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: auditStableT,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
});
export const mockFactory_2 = () => {
  class ApiError extends Error {
    status: number;
    body: unknown;

    constructor(status: number, body?: unknown) {
      super(`api ${status}`);
      this.status = status;
      this.body = body;
    }
  }

  class SharedOpenTimeoutError extends Error {
    constructor(message = 'Shared entry open timed out') {
      super(message);
      this.name = 'SharedOpenTimeoutError';
    }
  }

  return {
    ApiError,
    getUserPref: (...args: unknown[]) => syncedPrefs.get(...args),
    saveUserPref: (...args: unknown[]) => syncedPrefs.save(...args),
    SharedOpenTimeoutError,
    DEFAULT_SHARED_ENTRY_OPEN_TIMEOUT_MS: 15_000,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    exchangeNonceWithRetry: vi.fn(),
    passkeyDesktopExchange: vi.fn(),
    passkeyLoginBegin: vi.fn(),
    passkeyLoginComplete: vi.fn(),
    passkeyRegisterBegin: vi.fn(),
    passkeyRegisterComplete: vi.fn(),
    passwordLogin: vi.fn(),
    passwordChange: vi.fn(),
    passwordRegister: vi.fn(),
    clearApiKey: (...args: unknown[]) => clearApiKeyMock(...args),
    configure: vi.fn((baseUrl: string) => {
      apiConfigState.baseUrl = (baseUrl || 'http://localhost').replace(/\/$/, '');
    }),
    configureExpectedUserId: vi.fn((userId: string | null) => {
      const normalized = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
      if (apiConfigState.expectedUserId === normalized) return;
      apiConfigState.expectedUserId = normalized;
      apiConfigState.authEpoch += 1;
      for (const listener of Array.from(apiConfigState.authListeners)) listener();
    }),
    getExpectedUserId: vi.fn(() => apiConfigState.expectedUserId),
    getAuthIdentityEpoch: vi.fn(() => apiConfigState.authEpoch),
    subscribeAuthIdentityChange: vi.fn((listener: () => void) => {
      apiConfigState.authListeners.add(listener);
      return () => { apiConfigState.authListeners.delete(listener); };
    }),
    configureApiKey: (...args: unknown[]) => configureApiKeyMock(...args),
    discoverSharedEntries: (...args: unknown[]) => discoverSharedEntriesMock(...args),
    fetchMe: (...args: unknown[]) => fetchMeMock(...args),
    getApiBaseUrl: vi.fn(() => apiConfigState.baseUrl),
    getApiKey: vi.fn(() => 'api-key-1'),
    sendSessionViaHttp: vi.fn(async () => ({ ok: true })),
    listManagedSharesForServer: (...args: unknown[]) => listManagedSharesForServerMock(...args),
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
    listP2pRuns: (...args: unknown[]) => listP2pRunsMock(...args),
    normalizeLocalWebPreviewPath: (path: string) => path.startsWith('/') ? path : `/${path}`,
    openSharedEntry: (target: unknown, opts?: unknown) => {
      openSharedEntryOptionsMock(target, opts);
      return openSharedEntryMock(target);
    },
    onAuthExpired: (handler: (reason?: string) => void) => {
      authExpiredState.handler = handler;
    },
    refreshSessionIfStale: vi.fn(),
    startProactiveRefresh: vi.fn(),
    stopProactiveRefresh: vi.fn(),
  };
};
export const mockFactory_3 = () => ({
  clearServerUrl: (...args: unknown[]) => clearServerUrlMock(...args),
  getServerUrl: (...args: unknown[]) => getServerUrlMock(...args),
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  isNative: vi.fn(() => nativeState.value),
});
export const mockFactory_4 = () => ({
  StatusBar: {
    setStyle: vi.fn(async () => undefined),
    setBackgroundColor: vi.fn(async () => undefined),
  },
  Style: { Dark: 'DARK' },
});
export const mockFactory_5 = () => ({
  SplashScreen: { hide: vi.fn(async () => undefined) },
});
export const mockFactory_6 = () => ({
  App: {
    getLaunchUrl: vi.fn(async () => (
      capacitorAppState.launchUrl ? { url: capacitorAppState.launchUrl } : null
    )),
    addListener: vi.fn(async (eventName: string, listener: (event: any) => void) => {
      if (eventName === 'appUrlOpen') {
        capacitorAppState.appUrlListeners.add(listener);
      }
      return {
        remove: vi.fn(async () => {
          capacitorAppState.appUrlListeners.delete(listener);
        }),
      };
    }),
  },
});
export const mockFactory_7 = () => ({
  clearAuthKey: (...args: unknown[]) => clearAuthKeyMock(...args),
  clearAuthKeyId: (...args: unknown[]) => clearAuthKeyIdMock(...args),
  getAuthKey: (...args: unknown[]) => getAuthKeyMock(...args),
  getAuthKeyId: (...args: unknown[]) => getAuthKeyIdMock(...args),
  initializeServerScopedAuth: (...args: unknown[]) => initializeServerScopedAuthMock(...args),
});
export const mockFactory_8 = () => ({
  initPushNotifications: vi.fn(async () => undefined),
  resetPushBadge: vi.fn(async () => undefined),
  clearDeliveredAskQuestionNotifications: vi.fn(async () => 0),
  stopAndroidBackgroundPushOnLogout: vi.fn(async () => undefined),
  clearNativePushReplyAuth: vi.fn(async () => undefined),
  getLocalPushNotificationPreferences: vi.fn(() => ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop']),
  getCurrentPushNotificationEditGeneration: vi.fn(() => 0),
  getLocalPushEnabledServers: vi.fn(() => null),
  fetchPushNotificationSettings: vi.fn(async () => null),
  subscribePushNotificationPreferences: vi.fn((fn: (types: string[]) => void) => {
    pushTypeListeners.add(fn);
    return () => { pushTypeListeners.delete(fn); };
  }),
  subscribePushEnabledServers: vi.fn(() => () => {}),
  syncPushNotificationPreferences: vi.fn(async () => true),
  commitPushEnabledServers: vi.fn(async () => true),
  hasUnsyncedPushNotificationEdits: vi.fn(() => false),
  hasUnsyncedPushEnabledServerEdits: vi.fn(() => false),
});
export const mockFactory_9 = () => ({
  WsClient: class MockWsClient {
    connected = false;
    connectionAttemptInFlight = false;
    options?: { shareTarget?: unknown };
    messageHandlers: Array<(message: any) => void> = [];
    sessionHandlers = new Map<string, Set<(message: any) => void>>();
    machineEventHandlers = new Map<string, Set<(message: any) => void>>();
    latencyHandler: ((ms: number) => void) | null = null;
    pongLivenessHandler: (() => void) | null = null;
    connect = vi.fn(() => {
      this.connected = true;
      if (machineTerminalHarnessState.emitConnectOnConnect) {
        for (const h of this.sessionHandlers.get('*') ?? []) {
          h({ type: 'session.event', event: 'connected' });
        }
      }
    });
    disconnect = vi.fn(() => { this.connected = false; });
    openMachineTerminal = vi.fn((_params: any) => this.connected);
    attachMachineTerminal = vi.fn((_params: any) => this.connected);
    sendMachineTerminalInput = vi.fn((_terminalId: string, _data: string) => this.connected);
    sendMachineTerminalResize = vi.fn();
    closeMachineTerminal = vi.fn((_terminalId: string, _reason?: string) => this.connected);
    onMachineTerminalEvent = vi.fn((terminalId: string, handler: (msg: any) => void) => {
      let set = this.machineEventHandlers.get(terminalId);
      if (!set) {
        set = new Set();
        this.machineEventHandlers.set(terminalId, set);
      }
      set.add(handler);
      return () => {
        this.machineEventHandlers.get(terminalId)?.delete(handler);
      };
    });
    emitMachineEvent = (terminalId: string, msg: any) => {
      for (const h of [...(this.machineEventHandlers.get(terminalId) ?? [])]) h(msg);
    };
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
    requestSessionList = vi.fn();
    setClaudeWeeklyQuotaOptIn = vi.fn();
    subscribeTerminal = vi.fn();
    unsubscribeTerminal = vi.fn();
    subscribeTransportSession = vi.fn();
    unsubscribeTransportSession = vi.fn();
    sendResize = vi.fn();
    sendInput = vi.fn();
    sendSessionCommand = vi.fn();
    send = vi.fn();
    p2pListDiscussions = vi.fn();
    p2pStatus = vi.fn();
    discussionList = vi.fn();
    discussionStop = vi.fn();
    askAnswer = vi.fn();
    sendAskCancel = vi.fn(() => true);
    sendSessionMessage = vi.fn();
    repoDetect = vi.fn();
    resumeConnection = vi.fn();
    reconnectNow = vi.fn();

    constructor(_baseUrl?: string, _serverId?: string, options?: { shareTarget?: unknown }) {
      this.options = options;
      wsInstances.push(this);
    }

    // The real client always exposes the daemon capability snapshot; anything
    // rendered from `daemon.hello` (remote control, for one) reads it on mount.
    daemonCapabilitySnapshot: { capabilities: string[] } | null = null;
    daemonCapabilityHandlers: Array<(snapshot: unknown) => void> = [];
    getDaemonCapabilitySnapshot(): { capabilities: string[] } | null {
      return this.daemonCapabilitySnapshot;
    }

    onDaemonCapabilitySnapshot(handler: (snapshot: unknown) => void): () => void {
      this.daemonCapabilityHandlers.push(handler);
      return () => {
        this.daemonCapabilityHandlers = this.daemonCapabilityHandlers.filter((h) => h !== handler);
      };
    }

    /** Announce a `daemon.hello` capability set, as the real client does. */
    emitDaemonCapabilities(capabilities: string[]): void {
      this.daemonCapabilitySnapshot = { capabilities };
      for (const handler of [...this.daemonCapabilityHandlers]) handler(this.daemonCapabilitySnapshot);
    }

    onMessage(handler: (message: any) => void): () => void {
      this.messageHandlers.push(handler);
      return () => {
        this.messageHandlers = this.messageHandlers.filter((item) => item !== handler);
      };
    }

    onSessionMessage = vi.fn((sessionName: string, handler: (message: any) => void): (() => void) => {
      let set = this.sessionHandlers.get(sessionName);
      if (!set) {
        set = new Set();
        this.sessionHandlers.set(sessionName, set);
      }
      set.add(handler);
      return () => {
        const current = this.sessionHandlers.get(sessionName);
        current?.delete(handler);
        if (current && current.size === 0) {
          this.sessionHandlers.delete(sessionName);
        }
      };
    });

    onLatency(handler: ((ms: number) => void) | null): void {
      this.latencyHandler = handler;
    }

    providerAuthStartHandlers = new Set<(agentId: string, trigger: 'auto' | 'manual') => void>();
    onProviderAuthStart(handler: (agentId: string, trigger: 'auto' | 'manual') => void): () => void {
      this.providerAuthStartHandlers.add(handler);
      return () => { this.providerAuthStartHandlers.delete(handler); };
    }
    startProviderAuth = vi.fn((agentId: string, _sessionName?: string, trigger: 'auto' | 'manual' = 'manual') => {
      for (const h of this.providerAuthStartHandlers) h(agentId, trigger);
      return true;
    });
    cancelProviderAuth = vi.fn(() => true);
    submitProviderAuthCode = vi.fn(() => true);

    onPongLiveness(handler: (() => void) | null): void {
      this.pongLivenessHandler = handler;
    }

    emit(message: any): void {
      for (const handler of [...this.messageHandlers]) handler(message);
      const sessionName = message?.session || message?.sessionName || message?.event?.sessionId || undefined;
      const targeted = sessionName ? this.sessionHandlers.get(sessionName) : undefined;
      const wildcard = this.sessionHandlers.get('*');
      const handlers = sessionName
        ? [...(targeted ?? []), ...(wildcard ?? [])]
        : [...(wildcard ?? [])];
      for (const handler of handlers) handler(message);
    }

    emitLatency(ms: number): void {
      this.latencyHandler?.(ms);
    }

    emitPongLiveness(): void {
      this.pongLivenessHandler?.();
    }
  },
});
export const mockFactory_10 = () => ({
  useSubSessions: (...args: any[]) => {
    useSubSessionsState.onCreateError = args[5] as ((message: string) => void) | undefined;
    const [hydrated, setHydrated] = useState<{ serverId: string; list: any[] } | null>(null);
    const hydrateShared = useCallback((serverIdForShare: string, list: any[]) => {
      if (!useSubSessionsState.enableReactiveHydrateShared) return;
      const mapped = list.map((item) => ({
        id: item.subSessionId,
        serverId: serverIdForShare,
        sessionName: item.sessionName ?? `deck_sub_${item.subSessionId}`,
        type: item.type ?? 'shell',
        runtimeType: 'process',
        label: item.title ?? item.type ?? null,
        parentSession: item.parentSessionName ?? null,
        state: item.state ?? 'idle',
        closedAt: null,
        createdAt: 1,
        updatedAt: 1,
      }));
      setHydrated({ serverId: serverIdForShare, list: mapped });
    }, []);
    if (useSubSessionsState.enableReactiveHydrateShared && hydrated) {
      return {
        subSessions: hydrated.list,
        visibleSubSessions: hydrated.list,
        loadedServerId: hydrated.serverId,
        create: vi.fn(async () => null),
        close: vi.fn(),
        hydrateShared,
        restart: vi.fn(),
        rename: vi.fn(),
        seedServerSnapshot: vi.fn(),
        updateLocal: updateSubLocalMock,
      };
    }
    return {
      ...useSubSessionsState,
      create: (...args: any[]) => (
        useSubSessionsState.createMock ? useSubSessionsState.createMock(...args) : Promise.resolve(null)
      ),
      close: vi.fn(),
      hydrateShared,
      restart: vi.fn(),
      rename: (...args: any[]) => (
        useSubSessionsState.renameMock ? useSubSessionsState.renameMock(...(args as [string, string])) : undefined
      ),
      seedServerSnapshot: vi.fn(),
      updateLocal: updateSubLocalMock,
    };
  },
});
export const mockFactory_11 = () => ({
  useProviderStatus: () => ({
    isProviderConnected: () => true,
    getRemoteSessions: vi.fn(async () => []),
    refreshSessions: vi.fn(async () => undefined),
  }),
});
export const mockFactory_12 = () => ({
  useUnreadCounts: () => new Map(),
});
export const mockFactory_13 = async () => {
  const { useState, useEffect } = await vi.importActual<typeof import('preact/hooks')>('preact/hooks');
  return {
    parseString: (value: unknown) => (typeof value === 'string' && value ? value : null),
    parseBooleanish: (value: unknown) => value === true,
    usePref: (key?: string) => {
      const [nonDevVal, setNonDevVal] = useState(nonDevMockState.value);
      useEffect(() => {
        if (key !== 'non_developer_mode') return undefined;
        setNonDevVal(nonDevMockState.value);
        nonDevMockState.listeners.add(setNonDevVal);
        return () => { nonDevMockState.listeners.delete(setNonDevVal); };
      }, [key]);
      if (key === 'non_developer_mode') {
        return {
          loaded: true,
          value: nonDevVal,
          save: async (next: string) => {
            nonDevMockState.set(next);
            if (nonDevMockState.onSave) await nonDevMockState.onSave(next);
          },
        };
      }
      return { loaded: true, value: '/bin/bash' };
    },
  };
};
export const mockFactory_14 = async () => {
  const { useState } = await vi.importActual<typeof import('preact/hooks')>('preact/hooks');
  const actual = await vi.importActual<typeof import('../../src/hooks/useSyncedPreference.js')>('../../src/hooks/useSyncedPreference.js');
  const { WORKSPACE_AGGREGATE_PREF_KEY: aggKey } = await vi.importActual<typeof import('@shared/workspace-aggregate.js')>('@shared/workspace-aggregate.js');
  return {
    useSyncedPreference: (_key: string, initial: unknown, debounce?: number, scope?: string, options?: { enabled?: boolean }) => {
      if (syncedPrefs.enabled && (_key.startsWith('server_') || _key === 'keyboard_shortcuts_v1' || _key === aggKey)) {
        return actual.useSyncedPreference(_key, initial, debounce, scope, options);
      }
      const [value, setValue] = useState(initial);
      return [value, setValue, true];
    },
  };
};
export const mockFactory_15 = () => ({
  requestSharedChanges: vi.fn(),
  requestSharedChangesCount: vi.fn(),
  useSharedGitChanges: () => [],
  useSharedGitChangesCount: () => 0,
  subscribeSharedChangesMeta: vi.fn(() => () => {}),
  clearSharedChangesCache: vi.fn(),
});
export const mockFactory_16 = () => ({
  onWatchCommand: vi.fn(async () => vi.fn()),
  resolveWatchApiKey: vi.fn(async () => null),
  syncSnapshotToWatch: vi.fn(async () => undefined),
});
export const mockFactory_17 = () => ({
  watchProjectionStore: {
    addSubSession: vi.fn(),
    beginServerSwitch: vi.fn(),
    getLiveActivityMainSessionHint: vi.fn(() => null),
    getSessionSummaries: vi.fn(() => new Map()),
    getSnapshot: vi.fn(() => ({ sessions: [] })),
    handleTimelineEvent: vi.fn(),
    onSessionIdle: vi.fn(),
    pushDurableEvent: vi.fn(),
    removeSubSession: vi.fn(),
    resetAccountState: vi.fn(),
    setApiKey: vi.fn(),
    setCurrentServerId: vi.fn(),
    setGlobalTasks: vi.fn(),
    setProUnlocked: vi.fn(),
    setServers: vi.fn(),
    setSnapshotStatus: vi.fn(),
    subscribeLiveActivityHints: vi.fn(() => vi.fn()),
    subscribeSessionSummaries: vi.fn(() => vi.fn()),
    updateFromSessionListWithSubs: vi.fn(),
    updateSessionState: vi.fn(),
  },
});
export const mockFactory_18 = () => ({
  useTimeline: vi.fn(() => ({
    events: [],
    loading: false,
    refreshing: false,
    addOptimisticUserMessage: vi.fn(),
    removeOptimisticMessage: vi.fn(),
    markOptimisticFailed: vi.fn(),
    retryOptimisticMessage: vi.fn(),
    forceRefresh: vi.fn(),
  })),
  syncIncognitoTimelineSessions: vi.fn(),
  registerIncognitoTimelineSession: vi.fn(),
  registerNormalTimelineSession: vi.fn(),
  forgetIncognitoTimelineSessions: vi.fn(),
  isIncognitoTimelineSession: vi.fn(() => false),
  getCachedTimelineEvents: vi.fn(() => []),
  ingestTimelineEventForCache: vi.fn(),
  requestActiveTimelineRefresh: vi.fn(),
  dispatchActiveTimelineRefresh: vi.fn(),
  requestActiveTimelineRefreshAfterUserAction: vi.fn(),
  prewarmTimelineCacheFromDb: vi.fn(() => Promise.resolve(0)),
  prewarmTimelineSeedsFromHttp: vi.fn(() => Promise.resolve(0)),
  flushPendingTimelineSnapshotWrites: vi.fn(),
  hasSynchronousTimelineSeed: vi.fn(() => false),
  shouldPrehydrateBeforeServerSwitch: vi.fn(() => false),
  ensureTimelineSeededBeforeSwitch: vi.fn().mockResolvedValue(false),
});
export const mockFactory_19 = () => ({
  ErrorBoundary: ({ children }: { children?: unknown }) => children,
});
export const mockFactory_20 = () => ({ LanguageSwitcher: textComponent('language-switcher') });
export const mockFactory_21 = async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/pages/LoginPage.js')>();
  return {
    LoginPage: (props: {
      onLogin?: () => void;
      onLoginSuccess?: (userId: string, url: string) => void;
      beginAuthAttempt?: () => { isCurrent: () => boolean; finish: () => void };
      completionMode?: 'reload' | 'callback';
      onChangeServer?: () => void | Promise<void>;
      sessionNotStuck?: boolean;
    }) => {
      if (loginAttemptState.useRealLoginPage) {
        return <actual.LoginPage {...(props as Parameters<typeof actual.LoginPage>[0])} />;
      }
      const {
        onLogin,
        onLoginSuccess,
        beginAuthAttempt,
        completionMode,
        onChangeServer,
        sessionNotStuck,
        onMountedChange,
      } = props;
      useEffect(() => {
        onMountedChange?.(true);
        return () => { onMountedChange?.(false); };
      }, []);
      return (
        <div>
          {sessionNotStuck && <span>login.session_not_stuck</span>}
          <button
            type="button"
            onClick={async () => {
              const attempt = beginAuthAttempt?.();
              try {
                if (loginAttemptState.pending) await loginAttemptState.pending;
                if (attempt?.isCurrent() ?? true) {
                  if (loginAttemptState.mode === 'web') {
                    onLogin?.();
                    if (completionMode !== 'callback') {
                      // Model the real Web LoginPage path: it owns the cookie login
                      // and reloads directly; it does not call native onLoginSuccess.
                      loginAttemptState.webReloads += 1;
                    }
                  } else {
                    onLoginSuccess?.(loginState.userId, loginState.baseUrl);
                  }
                }
              } finally {
                attempt?.finish();
              }
            }}
          >login-page</button>
          {onChangeServer && (
            <button type="button" onClick={() => void onChangeServer()}>
              change-server
            </button>
          )}
        </div>
      );
    },
  };
};
export const mockFactory_22 = () => ({
  ServerSetupPage: ({ onConnect }: { onConnect: (url: string) => void | Promise<void> }) => (
    <button type="button" onClick={() => void onConnect('https://new-server.example')}>
      server-setup-page
    </button>
  ),
});
export const mockFactory_23 = () => ({ NativeAuthBridge: textComponent('native-auth-bridge') });
export const mockFactory_24 = () => ({
  DashboardPage: ({ sharedEntries = [], servers = [], onDeleteServer, requestedTab }: any) => (
    <div data-testid="dashboard-page-root" data-requested-tab={requestedTab ? `${requestedTab.tab}:${requestedTab.nonce}` : ''}>
      <span>dashboard-page</span>
      <span data-testid="dashboard-shared-count">{sharedEntries.length}</span>
      {servers.map((server: any) => <button key={server.id} onClick={() => onDeleteServer?.(server)}>dashboard-delete-{server.id}</button>)}
    </div>
  ),
});
export const mockFactory_25 = () => ({
  DiscussionsPage: ({ initialTab }: any) => (
    <div>
      discussions-page
      <span data-testid="discussions-initial-tab">{initialTab ?? 'team'}</span>
    </div>
  ),
});
export const mockFactory_26 = () => ({
  RepoPage: ({ onBack, onCiEvent, projectDir, sessionId }: any) => (
    <div data-testid="mock-repo-page" data-project-dir={projectDir ?? ''} data-session-id={sessionId ?? ''}>
      repo-page
      <button onClick={() => onCiEvent?.({ status: 'failure', name: 'CI', failedJobName: 'test', failedStepName: 'unit' })}>repo-ci</button>
      <button onClick={onBack}>repo-back</button>
    </div>
  ),
});
export const mockFactory_27 = () => ({
  SettingsPage: ({ onBack, onReplayNewUserGuide, onOpenSidebar, onDisplayNameChanged, onUserAuthUpdated, onChangeShortcutOverrides }: any) => (
    <div>
      settings-page
      {onReplayNewUserGuide && (
        <button type="button" data-testid="settings-replay-guide-btn" onClick={onReplayNewUserGuide}>
          settings-replay-guide
        </button>
      )}
      {onOpenSidebar && (
        <button type="button" data-testid="settings-sidebar-toggle" onClick={onOpenSidebar}>
          settings-sidebar
        </button>
      )}
      <button onClick={() => onDisplayNameChanged?.('Grace')}>settings-display</button>
      <button onClick={() => onUserAuthUpdated?.({ username: 'grace', hasPassword: false })}>settings-auth</button>
      <button onClick={() => onChangeShortcutOverrides?.({ tabNext: 'Alt+ArrowRight', serverNext: 'Alt+ArrowDown' })}>
        settings-custom-shortcuts
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ tabPrev: 'Meta+ArrowLeft', tabNext: 'Meta+ArrowRight' })}>
        settings-meta-tab-shortcuts
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ tabNext: 'Ctrl+Shift+Plus', serverNext: 'Shift+PageDown' })}>
        settings-plus-shortcuts
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ secondary: { tabPrev: null } })}>
        settings-clear-mac-ctrl-a
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ tabPrev: null, secondary: { tabPrev: 'Ctrl+ArrowLeft', tabNext: 'Ctrl+ArrowRight' } })}>
        settings-win-dual-slots
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ subSessionQuickModifiers: ['ctrl', 'alt'] })}>
        settings-subsession-ctrl-alt
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ subSessionQuickModifiers: ['ctrl', 'shift'] })}>
        settings-subsession-ctrl-shift
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ mainTabQuickModifiers: ['ctrl', 'alt'] })}>
        settings-maintab-ctrl-alt
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ serverQuickModifiers: ['ctrl', 'alt'] })}>
        settings-server-ctrl-alt
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ subSessionCloseAll: 'Alt+Shift+x' })}>
        settings-close-all-alt-shift-x
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ toggleTaskMode: 'Alt+t' })}>
        settings-toggle-task-mode-alt-t
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ toggleTaskMode: null, secondary: { toggleTaskMode: 'Ctrl+Alt+t' } })}>
        settings-toggle-task-mode-secondary-only
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ toggleTaskMode: null, secondary: { toggleTaskMode: null } })}>
        settings-toggle-task-mode-unbound
      </button>
      <button onClick={() => onChangeShortcutOverrides?.({ toggleRemoteDesktop: 'Alt+r' })}>
        settings-toggle-remote-desktop-alt-r
      </button>
      <button onClick={onBack}>settings-back</button>
    </div>
  ),
});
export const mockFactory_28 = () => ({
  AdminPage: ({ onBack }: any) => <button onClick={onBack}>admin-page</button>,
});
export const mockFactory_29 = () => ({
  CronManager: ({ onBack, onNavigateSession, onViewDiscussion, readOnly, sharedScope, sharedSessionName }: any) => (
    <div>
      cron-manager
      <span data-testid="cron-manager-access" data-read-only={String(!!readOnly)} data-shared-scope={String(!!sharedScope)} data-shared-session={sharedSessionName ?? ''} />
      <button onClick={() => onNavigateSession?.('deck_alpha_brain', 'quote')}>cron-navigate</button>
      <button onClick={() => onViewDiscussion?.('disc-1')}>cron-discussion</button>
      <button onClick={onBack}>cron-back</button>
    </div>
  ),
});
export const mockFactory_30 = () => ({
  ServerIconBar: ({ servers, returnHintServerId, pinnedServerIds, foldedServerIds, foldedOpen, onToggleFolded, onSelectServer, onOpenSharedEntry, onSettings, onAdmin, onHome, onAddServer, onToggleSidebar, onServerContextMenu, onSelectWorkspaceAggregate }: any) => (
    <div data-testid="server-icon-bar" data-return-hint-server-id={returnHintServerId ?? ''}>
      server-icon-bar
      <button onClick={onSettings}>server-settings</button>
      <button onClick={onAdmin}>server-admin</button>
      <button onClick={onHome}>server-home</button>
      {onAddServer && <button data-testid="server-icon-add-api-key" onClick={onAddServer}>+</button>}
      <button onClick={onToggleSidebar}>server-toggle-sidebar</button>
      <button onClick={() => onSelectServer?.(servers?.[0]?.id, servers?.[0]?.name)}>server-select</button>
      {onSelectWorkspaceAggregate && (
        <button data-testid="server-icon-workspace" onClick={onSelectWorkspaceAggregate}>workspace.title</button>
      )}
      {servers?.some((server: any) => foldedServerIds?.has(server.id)) && (
        <button data-testid="desktop-fold-toggle" onClick={onToggleFolded} />
      )}
      {servers?.filter((server: any) => foldedOpen || !foldedServerIds?.has(server.id)).map((server: any) => (
        <button
          key={server.id}
          data-testid={`server-icon-${server.id}`}
          data-pinned={pinnedServerIds?.has(server.id) ? 'true' : 'false'}
          data-status={server.status ?? ''}
          data-last-heartbeat-at={server.lastHeartbeatAt == null ? '' : String(server.lastHeartbeatAt)}
          onContextMenu={(e: MouseEvent) => {
            e.preventDefault();
            onServerContextMenu?.(server, 11, 22);
          }}
          onClick={() => {
            if (server.isSharedIn) {
              if (server.sharedEntry && onOpenSharedEntry) {
                onOpenSharedEntry(server.sharedEntry);
              }
              return;
            }
            onSelectServer?.(server.id, server.name);
          }}
        >
          server-select-{server.id}
          <span>{server.name}</span>
        </button>
      ))}
      <button onClick={() => onServerContextMenu?.(servers?.[0], 11, 22)}>server-menu</button>
    </div>
  ),
});
export const mockFactory_31 = () => ({
  Sidebar: ({ children, onDropPanel, collapsed }: any) => (
    <div data-testid="sidebar-panel" data-collapsed={String(Boolean(collapsed))}>
      sidebar
      <button onClick={() => onDropPanel?.('subsession', 'sub-1')}>sidebar-drop</button>
      <button onClick={() => onDropPanel?.('subsession', 'sub-2')}>sidebar-drop-sub-2</button>
      {children}
    </div>
  ),
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
});
export const mockFactory_32 = () => ({
  SessionTree: ({ sessions, subSessions, directSharedSubSessions, sharedSubSessionStates, onSelectSession, onSelectSubSession, onNewSession, onNewSubSession }: any) => (
    <div>
      session-tree
      <button onClick={() => onSelectSession?.(sessions?.[0]?.name)}>tree-select-session</button>
      {sessions?.map((session: any) => (
        <button key={session.name} onClick={() => onSelectSession?.(session.name)}>
          tree-select-session-{session.name}
        </button>
      ))}
      <button onClick={() => onSelectSubSession?.(subSessions?.[0])}>tree-select-sub</button>
      {subSessions?.map((sub: any) => (
        <button
          key={`tree-sub-${sub.id}`}
          data-share-role={sharedSubSessionStates?.get(sub.id)?.effectiveRole ?? ''}
          onClick={() => onSelectSubSession?.(sub)}
        >
          tree-select-sub-{sub.id}
        </button>
      ))}
      {directSharedSubSessions?.length > 0 && (
        <div data-testid="session-tree-direct-shared">
          {directSharedSubSessions.map((sub: any) => (
            <button
              key={`tree-direct-sub-${sub.id}`}
              data-share-role={sharedSubSessionStates?.get(sub.id)?.effectiveRole ?? ''}
              onClick={() => onSelectSubSession?.(sub)}
            >
              tree-direct-sub-{sub.id}
            </button>
          ))}
        </div>
      )}
      <button onClick={onNewSession}>tree-new-session</button>
      <button onClick={onNewSubSession}>tree-new-sub</button>
    </div>
  ),
});
export const mockFactory_33 = () => ({
  SessionTabs: ({ sessions, latencyMs, idleAlerts, onSelect, onAlertDismiss, onNewSession, onStopProject, canStopProject, onRestartProject, onOpenSessionSettings, onCloneSession, onRenameHandled, onRenameSession }: any) => (
    <div
      data-testid="app-shell-session-tabs"
      data-latency-ms={latencyMs == null ? '' : String(latencyMs)}
      data-idle-alerts={Array.from((idleAlerts as Set<string> | undefined) ?? []).sort().join(',')}
      data-can-new-session={String(Boolean(onNewSession))}
      data-can-stop-project={String(canStopProject !== false)}
    >
      session-tabs
      <button onClick={() => onSelect?.(sessions?.[0]?.name)}>tabs-select</button>
      {sessions?.map((session: any) => (
        <button
          key={session.name}
          data-share-role={session.sharedState?.effectiveRole ?? ''}
          onClick={() => onSelect?.(session.name)}
        >
          tabs-select-{session.name}
        </button>
      ))}
      <button onClick={() => onAlertDismiss?.(sessions?.[0]?.name)}>tabs-dismiss</button>
      <button onClick={onNewSession}>tabs-new-session</button>
      <button onClick={() => onStopProject?.()}>tabs-stop</button>
      <button onClick={() => onRestartProject?.()}>tabs-restart</button>
      <button onClick={() => onOpenSessionSettings?.(sessions?.[0])}>tabs-settings</button>
      <button onClick={() => onCloneSession?.(sessions?.[0])}>tabs-clone</button>
      <button onClick={onRenameHandled}>tabs-rename-handled</button>
      <button onClick={() => onRenameSession?.(sessions?.[0]?.name, 'Renamed')}>tabs-rename</button>
    </div>
  ),
});
export const mockFactory_34 = () => ({
  SessionPane: ({
    isActive,
    serverId,
    session,
    mobileFileBrowserOpen,
    onAfterAction,
    onChatScrollFn,
    onDiff,
    onFitFn,
    onFocusFn,
    onHistory,
    onInputRef,
    onMobileFileBrowserClose,
    onOpenNodeGroups,
    pendingPrefillText,
    onPendingPrefillApplied,
    pendingTaskQuote,
    onPendingTaskQuoteConsumed,
    onPreviewFile,
    onOpenLocalWebPreview,
    onCollabJump,
    onRenameSession,
    onScrollBottomFn,
    onSettings,
    onShareSession,
    onStopProject,
    onTransportConfigSaved,
    onPendingQuestion,
    onReconcilePendingQuestions,
    onAskAnswer,
    pendingCollapseOverlay,
    pendingVoiceOpenNonce,
    onPendingVoiceOpenConsumed,
    pendingSharedUpload,
    onPendingSharedUploadConsumed,
  }: any) => {
    const composerRef = useRef<HTMLDivElement>(null);
    const onInputRefLatest = useRef(onInputRef);
    onInputRefLatest.current = onInputRef;
    useEffect(() => {
      if (isActive) onInputRefLatest.current?.(composerRef.current);
      else {
        onInputRefLatest.current?.(null);
        if (composerRef.current && document.activeElement === composerRef.current) {
          composerRef.current.blur();
        }
      }
      return () => onInputRefLatest.current?.(null);
    }, [isActive]);
    const onChatScrollFnLatest = useRef(onChatScrollFn);
    onChatScrollFnLatest.current = onChatScrollFn;
    useEffect(() => {
      if (!autoRegisterChatScrollState.enabled) return;
      onChatScrollFnLatest.current?.((opts?: { passive?: boolean }) => {
        autoRegisterChatScrollState.mainCalls.push(session.name);
        autoRegisterChatScrollState.mainCallDetails.push({ target: session.name, passive: opts?.passive === true });
      });
    }, [session.name]);
    useEffect(() => {
      if (!autoRegisterChatScrollState.enabled || !isActive) return undefined;
      if (!autoRegisterChatScrollState.staleMainOnce.has(session.name)) return undefined;
      autoRegisterChatScrollState.staleMainOnce.delete(session.name);
      onChatScrollFnLatest.current?.(() => false);
      const timer = window.setTimeout(() => {
        onChatScrollFnLatest.current?.((opts?: { passive?: boolean }) => {
          autoRegisterChatScrollState.mainCalls.push(session.name);
          autoRegisterChatScrollState.mainCallDetails.push({ target: session.name, passive: opts?.passive === true });
          return true;
        });
      }, autoRegisterChatScrollState.staleDelayMs);
      return () => window.clearTimeout(timer);
    }, [isActive, session.name]);
    const receivedTaskQuotesRef = useRef<string[]>([]);
    const consumedQuoteNonceRef = useRef<number | null>(null);
    useEffect(() => {
      if (!isActive || !pendingTaskQuote) return;
      if (consumedQuoteNonceRef.current === pendingTaskQuote.nonce) return;
      consumedQuoteNonceRef.current = pendingTaskQuote.nonce;
      receivedTaskQuotesRef.current = [...receivedTaskQuotesRef.current, pendingTaskQuote.quote];
      onPendingTaskQuoteConsumed?.(pendingTaskQuote.nonce);
    }, [isActive, pendingTaskQuote, onPendingTaskQuoteConsumed]);
    const [voiceOpenCount, setVoiceOpenCount] = useState(0);
    const consumedVoiceNonceRef = useRef<number | null>(null);
    useEffect(() => {
      if (!isActive || typeof pendingVoiceOpenNonce !== 'number') return;
      if (consumedVoiceNonceRef.current === pendingVoiceOpenNonce) return;
      consumedVoiceNonceRef.current = pendingVoiceOpenNonce;
      setVoiceOpenCount((n) => n + 1);
      onPendingVoiceOpenConsumed?.(pendingVoiceOpenNonce);
    }, [isActive, pendingVoiceOpenNonce, onPendingVoiceOpenConsumed]);
    return (
    <div
      data-testid={`session-pane-${session.name}`}
      data-is-active={String(Boolean(isActive))}
      data-task-quotes={JSON.stringify(receivedTaskQuotesRef.current)}
      data-voice-open-count={String(voiceOpenCount)}
      data-mobile-fb-open={String(Boolean(mobileFileBrowserOpen))}
      data-active-dispatch-id={session.sharedState?.activeDispatchId ?? ''}
      data-session-state={session.state ?? ''}
      data-supervision-mode={session.supervisionMode ?? ''}
      data-share-target-kind={session.sharedState?.targetKind ?? ''}
      data-share-role={session.sharedState?.effectiveRole ?? ''}
      data-can-share={String(Boolean(onShareSession))}
      data-requested-model={session.requestedModel ?? ''}
      data-active-model={session.activeModel ?? ''}
      data-model-display={session.modelDisplay ?? ''}
      data-pending-collapse={String(Boolean(pendingCollapseOverlay))}
      data-pending-prefill={pendingPrefillText ?? ''}
      data-pending-capture-request={pendingSharedUpload?.requestId ?? ''}
    >
      {pendingSharedUpload && (
        <button
          type="button"
          data-testid={`session-pane-consume-capture-${session.name}`}
          onClick={() => {
            onPendingSharedUploadConsumed?.(pendingSharedUpload.id);
            pendingSharedUpload.onDeliveryResult?.({ ok: true });
          }}
        >
          consume-main-capture-{session.name}
        </button>
      )}
      session-pane:{session.name}
      <div
        ref={composerRef}
        class="controls-input"
        contentEditable="true"
        tabIndex={-1}
        data-testid={`pane-composer-${session.name}`}
      />
      <button onClick={() => onFitFn?.(vi.fn())}>pane-fit-ref</button>
      <button onClick={() => onScrollBottomFn?.(vi.fn())}>pane-scroll-ref</button>
      <button onClick={() => onFocusFn?.(vi.fn())}>pane-focus-ref</button>
      <button onClick={() => onChatScrollFn?.(chatScrollMock)}>pane-chat-ref</button>
      <button onClick={() => onInputRef?.(document.createElement('div'))}>pane-input-ref</button>
      <button onClick={() => onDiff?.(vi.fn())}>pane-diff-ref</button>
      <button onClick={() => onHistory?.(vi.fn())}>pane-history-ref</button>
      <button onClick={onStopProject}>pane-stop</button>
      <button onClick={onRenameSession}>pane-rename</button>
      {onAskAnswer && (
        <>
          <InlineAskFixture serverId={serverId} sessionId={session.name} eventId="evt-alpha-inline-a" onAskAnswer={onAskAnswer} onCollabJump={onCollabJump} />
          <button onClick={() => onAskAnswer('toolu_inline', 'inline answer')}>
            pane-ask-inline-{session.name}
          </button>
          <button onClick={() => onAskAnswer('', 'inline empty answer A', 'evt-alpha-inline-a')}>
            pane-ask-inline-empty-a-{session.name}
          </button>
        </>
      )}
      {onPendingQuestion && (
        <>
          <button onClick={() => onPendingQuestion(session.name, {
            toolUseId: '',
            eventId: 'evt-alpha-inline-a',
            questions: [{ question: 'Alpha inline A?', options: [{ label: 'Yes' }] }],
          })}>
            pane-history-ask-empty-a-{session.name}
          </button>
          <button onClick={() => onPendingQuestion(session.name, {
            toolUseId: '',
            eventId: 'evt-alpha-inline-b',
            questions: [{ question: 'Alpha inline B?', options: [{ label: 'Yes' }] }],
          })}>
            pane-history-ask-empty-b-{session.name}
          </button>
          <button onClick={() => onPendingQuestion(session.name, findTrailingAskQuestion(mutableState.mockReconcileHistoryEvents, { excludePushSuppressed: true }))}>
            pane-pending-events-{session.name}
          </button>
        </>
      )}
      {onReconcilePendingQuestions && (
        <button onClick={() => onReconcilePendingQuestions(session.name, collectHistoryAskQuestionSnapshot(mutableState.mockReconcileHistoryEvents, { nowMs: Date.now() }))}>
          pane-reconcile-events-{session.name}
        </button>
      )}
      <button onClick={onSettings}>pane-settings</button>
      <button onClick={() => onTransportConfigSaved?.({ supervision: { mode: 'supervised' } })}>pane-config</button>
      <button onClick={onAfterAction}>pane-after-action</button>
      <button onClick={onMobileFileBrowserClose}>pane-close-mobile-files</button>
      {mobileFileBrowserOpen && onOpenNodeGroups && (
        <button onClick={onOpenNodeGroups}>pane-mobile-open-node-groups</button>
      )}
      <button onClick={onPendingPrefillApplied}>pane-prefill-applied</button>
      <button onClick={() => onPreviewFile?.({
        path: '/home/ai/.imcodes/uploads/392836a75fc67a4ff38c2dcedc9afe32.png',
        sessionName: session.name,
      })}>pane-preview-upload</button>
      <button onClick={() => onPreviewFile?.({
        path: '/repo/docs/alpha.html',
        sessionName: session.name,
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'loading', path: '/repo/docs/alpha.html' },
      })}>pane-preview-doc-a</button>
      <button onClick={() => onPreviewFile?.({
        path: '/repo/docs/beta.md',
        sessionName: session.name,
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'loading', path: '/repo/docs/beta.md' },
      })}>pane-preview-doc-b</button>
      <button onClick={() => onOpenLocalWebPreview?.({ port: 8787, path: '/docs?q=1#intro' })}>pane-preview-loopback</button>
    </div>
    );
  },
});
export const mockFactory_35 = () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: ({
    onCollapsedChange,
    onNew,
    onOpen,
    onCloseAllOpen,
    onRestoreQuickClosed,
    onOpenMaximized,
    onVisualOrderChange,
    onViewCron,
    onViewDiscussions,
    onViewDiscussion,
    onViewRepo,
    onStopDiscussion,
    subSessions,
    discussions = [],
    totalRunningDiscussions = 0,
    desktopLayoutCapable,
    collapsed,
    desktopLayout,
    onDesktopLayoutChange,
    desktopDockSide,
    onDesktopDockSideChange,
    verticalRailHost,
    teamDiscussionLayout,
    onTeamDiscussionLayoutChange,
    teamDiscussionRailHost,
    daemonBadgeState,
    nonDevActiveDiscussions = [],
    nonDevStoppingDiscussionIds,
    nonDevFailedStopDiscussionIds,
  }: any) => (
    <div
      data-testid="app-shell-subsession-bar"
      data-running-discussions={String(totalRunningDiscussions)}
      data-nondev-discussions={JSON.stringify(nonDevActiveDiscussions.map((d: any) => d.id))}
      data-collapsed={String(collapsed)}
      data-desktop-layout={desktopLayout}
      data-desktop-dock-side={desktopDockSide}
      data-team-discussion-layout={teamDiscussionLayout}
      data-daemon-badge-state={daemonBadgeState ?? ''}
    >
      {verticalRailHost && desktopLayout === SUBSESSION_DESKTOP_LAYOUT.VERTICAL && subSessions.length > 0 && createPortal(
        <div data-testid="app-shell-subsession-vertical-rail">mock vertical rail</div>,
        verticalRailHost,
      )}
      {teamDiscussionRailHost
        && teamDiscussionLayout === TEAM_DISCUSSION_LAYOUT.RIGHT
        && discussions.length > 0
        && createPortal(
          <div data-testid="app-shell-team-discussion-rail">mock Team discussion rail</div>,
          teamDiscussionRailHost,
        )}
      sub-session-bar
      {desktopLayoutCapable && onDesktopLayoutChange && (
        <button
          data-testid="app-shell-subsession-layout-toggle"
          aria-label={desktopLayout === SUBSESSION_DESKTOP_LAYOUT.VERTICAL ? 'switch horizontal' : 'switch vertical'}
          onClick={() => onDesktopLayoutChange(
            desktopLayout === SUBSESSION_DESKTOP_LAYOUT.VERTICAL
              ? SUBSESSION_DESKTOP_LAYOUT.HORIZONTAL
              : SUBSESSION_DESKTOP_LAYOUT.VERTICAL,
          )}
        >layout-toggle</button>
      )}
      {desktopLayoutCapable
        && desktopLayout === SUBSESSION_DESKTOP_LAYOUT.VERTICAL
        && onDesktopDockSideChange && (
        <>
          <button
            data-testid="app-shell-subsession-dock-left"
            onClick={() => onDesktopDockSideChange(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT)}
          >dock-left</button>
          <button
            data-testid="app-shell-subsession-dock-right"
            onClick={() => onDesktopDockSideChange(SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT)}
          >dock-right</button>
        </>
      )}
      {desktopLayoutCapable && onTeamDiscussionLayoutChange && (
        <>
          <button
            data-testid="app-shell-team-discussion-right"
            onClick={() => onTeamDiscussionLayoutChange(TEAM_DISCUSSION_LAYOUT.RIGHT)}
          >team-right</button>
          <button
            data-testid="app-shell-team-discussion-bottom"
            onClick={() => onTeamDiscussionLayoutChange(TEAM_DISCUSSION_LAYOUT.BOTTOM)}
          >team-bottom</button>
        </>
      )}
      {discussions.map((discussion: any) => (
        <div
          key={discussion.id}
          data-testid={`app-shell-p2p-discussion-${discussion.id}`}
          data-state={discussion.state}
        >
          {discussion.topic}
          {(discussion.nodes ?? []).map((node: any) => (
            <span key={`${discussion.id}-${node.label}`} data-testid={`app-shell-p2p-node-${discussion.id}-${node.label}`}>
              {node.label}:{node.status}
            </span>
          ))}
        </div>
      ))}
      <button onClick={() => onCollapsedChange?.(true)}>subbar-collapse</button>
      <button onClick={onNew}>subbar-new</button>
      <button onClick={() => onOpen?.(subSessions?.[0]?.id)}>subbar-open</button>
      {subSessions?.map((sub: any) => (
        <button key={sub.id} onClick={() => onOpen?.(sub.id)}>subbar-open-{sub.id}</button>
      ))}
      <button onClick={onCloseAllOpen}>subbar-quick-close</button>
      <button onClick={() => onRestoreQuickClosed?.(subSessions?.map((sub: any) => sub.id) ?? [])}>subbar-quick-restore</button>
      <button onClick={() => onVisualOrderChange?.([...(subSessions ?? [])].reverse().map((sub: any) => sub.id))}>subbar-reverse-order</button>
      <button onClick={() => onOpenMaximized?.(subSessions?.[0]?.id)}>subbar-open-max</button>
      {subSessions?.map((sub: any) => (
        <button key={`max-${sub.id}`} onClick={() => onOpenMaximized?.(sub.id)}>subbar-open-max-{sub.id}</button>
      ))}
      <button onClick={onViewCron}>subbar-cron</button>
      <button onClick={onViewDiscussions}>subbar-discussions</button>
      <button onClick={() => onViewDiscussion?.('disc-1')}>subbar-discussion</button>
      <button onClick={onViewRepo}>subbar-repo</button>
      <button onClick={() => onStopDiscussion?.('p2p_run-1')}>subbar-stop-p2p</button>
      <button onClick={() => onStopDiscussion?.('discussion-1')}>subbar-stop-discussion</button>
      {nonDevActiveDiscussions?.map((d: any) => (
        <button
          key={`nd-d-${d.id}`}
          data-testid={`mock-nd-stop-disc-${d.id}`}
          data-stop-failed={nonDevFailedStopDiscussionIds?.has(d.id) ? 'true' : undefined}
          disabled={nonDevStoppingDiscussionIds?.has(d.id) === true}
          onClick={() => onStopDiscussion?.(d.id)}
        >
          stop-{d.id}
        </button>
      ))}
    </div>
  ),
});
export const mockFactory_36 = () => ({
  SubSessionWindow: ({ sub, serverId, ws, active, visible, zIndex, maximized, onToggleMaximized, onFocus, onInputRef, onChatScrollFn, onViewRepo, onShareSession, onSettings, onRename, sharedState, taskPairPanelVisitKey, onClosePairSplit, onPendingQuestion, onReconcilePendingQuestions, onViewModeChange, onAskAnswer, pendingVoiceOpenNonce, onPendingVoiceOpenConsumed, pendingSharedUpload, onPendingSharedUploadConsumed }: any) => {
    const incomingViewer = !!sharedState
      && sharedState.outgoing !== true
      && sharedState.effectiveRole !== 'participant';
    const subComposerRef = useRef<HTMLDivElement>(null);
    const onInputRefLatest = useRef(onInputRef);
    onInputRefLatest.current = onInputRef;
    useEffect(() => {
      if (visible) onInputRefLatest.current?.(subComposerRef.current);
      else onInputRefLatest.current?.(null);
      return () => onInputRefLatest.current?.(null);
    }, [visible, active, sub?.viewMode]);
    const onChatScrollFnLatest = useRef(onChatScrollFn);
    onChatScrollFnLatest.current = onChatScrollFn;
    useEffect(() => {
      if (!autoRegisterChatScrollState.enabled || !sub?.id) return;
      onChatScrollFnLatest.current?.((opts?: { passive?: boolean }) => {
        autoRegisterChatScrollState.subCalls.push(sub.id);
        autoRegisterChatScrollState.subCallDetails.push({ target: sub.id, passive: opts?.passive === true });
      });
    }, [sub?.id]);
    useEffect(() => {
      if (!autoRegisterChatScrollState.enabled || !visible || !sub?.id) return undefined;
      if (!autoRegisterChatScrollState.staleSubOnce.has(sub.id)) return undefined;
      autoRegisterChatScrollState.staleSubOnce.delete(sub.id);
      onChatScrollFnLatest.current?.(() => false);
      const timer = window.setTimeout(() => {
        onChatScrollFnLatest.current?.((opts?: { passive?: boolean }) => {
          autoRegisterChatScrollState.subCalls.push(sub.id);
          autoRegisterChatScrollState.subCallDetails.push({ target: sub.id, passive: opts?.passive === true });
          return true;
        });
      }, autoRegisterChatScrollState.staleDelayMs);
      return () => window.clearTimeout(timer);
    }, [visible, sub?.id]);
    const [subVoiceOpenCount, setSubVoiceOpenCount] = useState(0);
    const consumedSubVoiceNonceRef = useRef<number | null>(null);
    useEffect(() => {
      if (!visible || !active || typeof pendingVoiceOpenNonce !== 'number') return;
      if (consumedSubVoiceNonceRef.current === pendingVoiceOpenNonce) return;
      consumedSubVoiceNonceRef.current = pendingVoiceOpenNonce;
      setSubVoiceOpenCount((n) => n + 1);
      onPendingVoiceOpenConsumed?.(pendingVoiceOpenNonce);
    }, [visible, active, pendingVoiceOpenNonce, onPendingVoiceOpenConsumed]);
    return (
    <div
      class="subsession-window"
      data-testid={`sub-session-window-${sub?.id}`}
      data-subsession-id={sub?.id}
      data-voice-open-count={String(subVoiceOpenCount)}
      data-view-mode={sub?.type === 'shell' ? 'terminal' : (sub?.viewMode ?? 'chat')}
      data-active={String(active)}
      data-visible={String(visible)}
      data-maximized={String(Boolean(maximized))}
      data-task-pair-visit={taskPairPanelVisitKey ?? ''}
      data-shared-outgoing={String(sharedState?.outgoing === true)}
      data-share-role={sharedState?.effectiveRole ?? ''}
      style={{ zIndex }}
      onMouseDown={onFocus}
    >
      sub-session-window
      <button type="button" class="subsession-mode-btn">sub-window-mode-btn-{sub?.id}</button>
      <div
        ref={subComposerRef}
        class="controls-input"
        contentEditable="true"
        tabIndex={-1}
        data-testid={`sub-window-controls-input-${sub?.id}`}
      />
      {onClosePairSplit && <button onClick={onClosePairSplit}>sub-window-close-split-{sub?.id}</button>}
      <button onClick={onToggleMaximized}>sub-window-toggle-max-{sub?.id}</button>
      <button onClick={onViewRepo}>sub-window-repo-{sub?.id}</button>
      <button onClick={() => onSettings?.({ surface: 'session' })}>sub-window-settings-{sub?.id}</button>
      {onRename && <button onClick={onRename}>sub-window-rename-{sub?.id}</button>}
      {onAskAnswer && (
        <>
          <InlineAskFixture serverId={serverId} sessionId={sub.sessionName} eventId="evt-sub-inline-a" onAskAnswer={onAskAnswer} />
          <button onClick={() => onAskAnswer('', 'sub inline empty A', 'evt-sub-inline-a')}>
            sub-ask-inline-empty-a-{sub?.id}
          </button>
        </>
      )}
      {onPendingQuestion && (
        <>
          <button onClick={() => onPendingQuestion(sub.sessionName, {
            toolUseId: '',
            eventId: 'evt-sub-inline-a',
            questions: [{ question: 'Sub inline A?', options: [{ label: 'Yes' }] }],
          })}>
            sub-history-ask-empty-a-{sub?.id}
          </button>
          <button onClick={() => onPendingQuestion(sub.sessionName, {
            toolUseId: '',
            eventId: 'evt-sub-inline-b',
            questions: [{ question: 'Sub inline B?', options: [{ label: 'Yes' }] }],
          })}>
            sub-history-ask-empty-b-{sub?.id}
          </button>
          <button onClick={() => onPendingQuestion(sub.sessionName, null)}>
            sub-history-ask-null-{sub?.id}
          </button>
        </>
      )}
      {onReconcilePendingQuestions && (
        <>
          <button onClick={() => onReconcilePendingQuestions(sub.sessionName, {
            trailing: {
              toolUseId: 'toolu_stale_sub',
              eventId: 'evt-stale-sub',
              questions: [{ question: 'Stale history question?', options: [{ label: 'Yes' }] }],
            },
            asyncQuestions: [],
            seenIdentities: new Set(['tool:toolu_stale_sub', 'event:evt-stale-sub']),
            answeredToolIds: new Set(),
            completedToolIds: new Set(),
            latestHumanTerminalTs: null,
            latestAssistantTerminalTs: null,
          })}>
            sub-reconcile-stale-{sub?.id}
          </button>
          <button onClick={() => onReconcilePendingQuestions(sub.sessionName, {
            trailing: null,
            asyncQuestions: [],
            seenIdentities: new Set(['tool:toolu_stale_sub', 'event:evt-stale-sub']),
            answeredToolIds: new Set(),
            completedToolIds: new Set(),
            latestHumanTerminalTs: null,
            latestAssistantTerminalTs: null,
          })}>
            sub-reconcile-fresh-{sub?.id}
          </button>
          <button onClick={() => onReconcilePendingQuestions(sub.sessionName, {
            trailing: {
              toolUseId: 'toolu_old_dismiss',
              eventId: 'evt-old-dismiss',
              questions: [{ question: 'Dismissed Q1?', options: [{ label: 'A' }] }],
            },
            asyncQuestions: [
              {
                toolUseId: 'toolu_old_answer',
                eventId: 'evt-old-answer',
                nonBlocking: true,
                questions: [{ question: 'Answered Q2?', options: [{ label: 'B' }] }],
              },
            ],
            seenIdentities: new Set(['tool:toolu_old_dismiss', 'event:evt-old-dismiss', 'tool:toolu_old_answer', 'event:evt-old-answer']),
            answeredToolIds: new Set(),
            completedToolIds: new Set(),
            latestHumanTerminalTs: null,
            latestAssistantTerminalTs: null,
          })}>
            sub-reconcile-old-pair-{sub?.id}
          </button>
          <button onClick={() => onReconcilePendingQuestions(sub.sessionName, collectHistoryAskQuestionSnapshot(mutableState.mockReconcileHistoryEvents, { nowMs: Date.now() }))}>
            sub-reconcile-events-{sub?.id}
          </button>
        </>
      )}
      {onViewModeChange && (
        <>
          <button onClick={() => onViewModeChange(sub.sessionName, 'chat')}>
            sub-view-mode-chat-{sub?.id}
          </button>
          <button onClick={() => onViewModeChange(sub.sessionName, 'terminal')}>
            sub-view-mode-terminal-{sub?.id}
          </button>
        </>
      )}
      <input aria-label={`sub-window-composer-${sub?.id}`} disabled={incomingViewer} />
      <button
        disabled={incomingViewer}
        onClick={() => ws?.sendSessionCommand?.(sub.sessionName, `message-for-${sub.id}`, {})}
      >sub-window-send-{sub?.id}</button>
      <button
        onClick={() => onShareSession?.({
          name: sub.sessionName,
          project: sub.label ?? sub.sessionName,
          role: 'w1',
          agentType: sub.type,
          state: sub.state,
        }, sub.id)}
      >sub-window-share-{sub?.id}</button>
      {pendingSharedUpload && (
        <div
          data-testid={`sub-window-pending-capture-${sub?.id}`}
          data-request-id={pendingSharedUpload.requestId ?? ''}
          data-server-id={pendingSharedUpload.serverId ?? ''}
          data-session-name={pendingSharedUpload.sessionName ?? ''}
        >
          <button
            type="button"
            data-testid={`sub-window-consume-capture-${sub?.id}`}
            onClick={() => {
              onPendingSharedUploadConsumed?.(pendingSharedUpload.id);
              pendingSharedUpload.onDeliveryResult?.({ ok: true });
            }}
          >
            consume-sub-capture-{sub?.id}
          </button>
        </div>
      )}
    </div>
    );
  },
});
export const mockFactory_37 = () => ({
  ShareSessionDialog: ({ target, fixedTarget, onClose, onSharesChanged, existingServerShares, existingServerSharesLoaded }: any) => (
    <div
      data-testid="share-session-dialog"
      data-server-id={target.serverId}
      data-tab-label={target.tabLabel}
      data-fixed-target={JSON.stringify(fixedTarget)}
      data-shares-loaded={String(existingServerSharesLoaded)}
      data-shares-count={String(existingServerShares?.length ?? 0)}
    >
      share-session-dialog
      <button onClick={onSharesChanged}>share-session-refresh</button>
      <button onClick={onClose}>share-session-close</button>
    </div>
  ),
});
export const mockFactory_38 = () => ({
  DesktopWindowMaximizeButton: ({ onClick }: any) => <button onClick={onClick}>maximize-button</button>,
});
export const mockFactory_39 = () => ({
  NewSessionDialog: ({ onClose, onSessionStarted }: any) => (
    <div>
      new-session-dialog
      <button onClick={() => onSessionStarted?.('deck_beta_brain')}>new-session-start</button>
      <button onClick={onClose}>new-session-close</button>
    </div>
  ),
});
export const mockFactory_40 = () => ({
  StartSubSessionDialog: ({ onClose, onStart, allowedAgentTypes, overlayClassName }: any) => (
    <div data-allowed-agent-types={allowedAgentTypes?.join(',') ?? ''} data-overlay-class={overlayClassName ?? ''}>
      start-sub-session-dialog
      <button onClick={() => void onStart?.('codex-sdk', '/bin/bash', '/work/alpha', 'Helper', {})}>start-sub-start</button>
      <button onClick={onClose}>start-sub-close</button>
    </div>
  ),
});
export const mockFactory_41 = () => ({
  SessionSettingsDialog: ({ onClose, onSaved, onAddPoolSession, poolSessionDialogOpen, supervisionMode, canControlAutomaticSupervision, requestedModel, activeModel, modelDisplay }: any) => (
    <div
      data-testid="session-settings-dialog"
      data-child-dialog-open={String(Boolean(poolSessionDialogOpen))}
      data-supervision-mode={supervisionMode ?? ''}
      data-can-control-supervision={String(Boolean(canControlAutomaticSupervision))}
      data-requested-model={requestedModel ?? ''}
      data-active-model={activeModel ?? ''}
      data-model-display={modelDisplay ?? ''}
    >
      session-settings-dialog
      <button onClick={() => onAddPoolSession?.('economy')}>settings-pool-add</button>
      <button onClick={() => onSaved?.({ label: 'Saved', type: 'codex-sdk', cwd: '/work/saved', transportConfig: {} })}>settings-save</button>
      <button onClick={() => onSaved?.({ requestedModel: 'gpt-5.6', activeModel: 'gpt-5.6', modelDisplay: 'gpt-5.6' })}>settings-model-confirmed</button>
      <button onClick={() => onSaved?.({ type: 'agy-sdk', requestedModel: 'gemini-3.8-flash-high', activeModel: null, modelDisplay: null })}>settings-provider-switched</button>
      <button onClick={onClose}>settings-close</button>
    </div>
  ),
  SupervisionSettingsDialog: ({ onClose, onSaved, onAddPoolSession, poolSessionDialogOpen, supervisionMode, canControlAutomaticSupervision }: any) => (
    <div
      data-testid="session-settings-dialog"
      data-child-dialog-open={String(Boolean(poolSessionDialogOpen))}
      data-supervision-mode={supervisionMode ?? ''}
      data-can-control-supervision={String(Boolean(canControlAutomaticSupervision))}
    >
      session-settings-dialog
      <button onClick={() => onAddPoolSession?.('economy')}>settings-pool-add</button>
      <button onClick={() => onSaved?.({ transportConfig: {} })}>settings-save</button>
      <button onClick={onClose}>settings-close</button>
    </div>
  ),
});
export const mockFactory_42 = () => ({
  CloneSessionGroupDialog: ({ onClose }: any) => (
    <div>
      clone-session-group-dialog
      <button onClick={onClose}>clone-close</button>
    </div>
  ),
});
export const mockFactory_43 = () => ({ StartDiscussionDialog: textComponent('start-discussion-dialog') });
export const mockFactory_44 = async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/components/AskQuestionDialog.js')>(),
  resolveAskQuestionSource: (sessionName: string, sessions: any[], subSessions: any[], serverName?: string | null) => {
    const normalizedServerLabel = typeof serverName === 'string' ? serverName.trim() || undefined : undefined;
    const serverField = normalizedServerLabel ? { serverLabel: normalizedServerLabel } : {};
    if (sessionName.startsWith('deck_sub_')) {
      const sub = subSessions.find((s) => s.sessionName === sessionName);
      const parent = sub?.parentSession ? sessions.find((s) => s.name === sub.parentSession) : undefined;
      return {
        kind: 'subsession' as const,
        label: sub?.label || 'Worker',
        ...(parent ? { parentLabel: parent.label || parent.project || 'Brain' } : {}),
        ...serverField,
      };
    }
    const main = sessions.find((s) => s.name === sessionName);
    return {
      kind: 'tab' as const,
      label: main?.label || main?.project || 'Brain',
      ...serverField,
    };
  },
  AskQuestionDialog: ({ pending, pendingItems, sourceServerLabel, sourceLabel, sourceParentLabel, sourceKind, onJumpToSession, onDismiss, onExpire, onSubmit }: any) => {
    const items = Array.isArray(pendingItems) && pendingItems.length > 0
      ? pendingItems
      : [{ pending, sourceServerLabel, sourceLabel, sourceParentLabel, sourceKind, onJumpToSession, onDismiss, onExpire, onSubmit }];
    if (items.length === 1) {
      const item = items[0];
      return (
        <div
          data-testid="ask-question-dialog"
          data-tool-use-id={item.pending?.toolUseId ?? ''}
          data-source-server-label={item.sourceServerLabel ?? ''}
          data-source-label={item.sourceLabel ?? ''}
          data-source-parent-label={item.sourceParentLabel ?? ''}
          data-source-kind={item.sourceKind ?? ''}
        >
          ask-question-dialog
          {item.pending?.questions?.map((question: any, index: number) => (
            <div key={index}>
              <span>{question.header}</span>
              <span>{question.question}</span>
              {question.options?.map((option: any, optionIndex: number) => (
                <span key={optionIndex}>{option.label}</span>
              ))}
            </div>
          ))}
          {item.onJumpToSession && <button onClick={item.onJumpToSession}>ask-jump</button>}
          <button onClick={() => item.onSubmit?.('answer')}>ask-submit</button>
          <button onClick={item.onDismiss}>ask-dismiss</button>
          {item.onExpire && <button onClick={item.onExpire}>ask-expire</button>}
        </div>
      );
    }
    return (
      <div data-testid="ask-question-deck">
        {items.map((item: any) => (
          <div
            key={item.pending?.toolUseId ?? item.pending?.sessionName}
            data-testid="ask-question-dialog"
            data-tool-use-id={item.pending?.toolUseId ?? ''}
            data-source-server-label={item.sourceServerLabel ?? ''}
            data-source-label={item.sourceLabel ?? ''}
            data-source-parent-label={item.sourceParentLabel ?? ''}
            data-source-kind={item.sourceKind ?? ''}
          >
            ask-question-dialog
            {item.pending?.questions?.map((question: any, index: number) => (
              <div key={index}>
                <span>{question.header}</span>
                <span>{question.question}</span>
                {question.options?.map((option: any, optionIndex: number) => (
                  <span key={optionIndex}>{option.label}</span>
                ))}
              </div>
            ))}
            {item.onJumpToSession && <button onClick={item.onJumpToSession}>ask-jump</button>}
            <button onClick={() => item.onSubmit?.('answer')}>ask-submit</button>
            <button onClick={item.onDismiss}>ask-dismiss</button>
            {item.onExpire && <button onClick={item.onExpire}>ask-expire</button>}
          </div>
        ))}
      </div>
    );
  },
});
export const mockFactory_45 = async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/components/ServerContextMenu.js')>(),
  DeleteServerDialog: ({ onCancel, onConfirm }: any) => (
    <div>
      delete-server-dialog
      <button onClick={onConfirm}>delete-confirm</button>
      <button onClick={onCancel}>delete-cancel</button>
    </div>
  ),
  ServerContextMenu: ({ pinned, folded, onClose, onDelete, onRename, onShare, onUpgrade, onUpgradeAll, onTogglePin, onToggleFold, onTogglePushMute }: any) => (
    <div>
      server-context-menu
      <button data-pinned={String(Boolean(pinned))} onClick={onTogglePin}>server-menu-pin</button>
      {onToggleFold && <button onClick={() => { onClose(); onToggleFold(); }}>{folded ? 'server-menu-unfold' : 'server-menu-fold'}</button>}
      {onTogglePushMute && <button onClick={onTogglePushMute}>server-menu-push-mute</button>}
      {onRename && <button onClick={() => { onClose(); onRename(); }}>server-menu-rename</button>}
      {onShare && <button onClick={() => { onClose(); onShare(); }}>server-menu-share</button>}
      {onUpgrade && <button onClick={onUpgrade}>server-menu-upgrade</button>}
      {onUpgradeAll && <button onClick={onUpgradeAll}>server-menu-upgrade-all</button>}
      {onDelete && <button onClick={onDelete}>server-menu-delete</button>}
      <button onClick={onClose}>server-menu-close</button>
    </div>
  ),
});
export const mockFactory_46 = () => ({
  FloatingPanel: ({ children, id, className, zIndex, minimized, onMinimize, onClose, onFocus, onPin, onToggleMaximized }: any) => (
    <div
      className={['floating-panel', minimized ? 'is-minimized' : '', className].filter(Boolean).join(' ')}
      data-testid={`floating-panel-${id}`}
      data-minimized={minimized ? 'true' : 'false'}
      style={{ zIndex }}
    >
      floating-panel
      <button onClick={onFocus}>floating-focus</button>
      <button onClick={onPin}>floating-pin</button>
      <button onClick={onToggleMaximized}>floating-toggle-max</button>
      {onMinimize && <button data-testid={`floating-mock-min-${id}`} onClick={onMinimize}>floating-minimize</button>}
      <button onClick={onClose}>floating-close</button>
      {children}
    </div>
  ),
});
export const mockFactory_47 = () => ({
  SharedContextManagementPanel: ({ onEnterpriseChange }: any) => (
    <button onClick={() => onEnterpriseChange?.('ent-2')}>shared-context-management</button>
  ),
});
export const mockFactory_48 = () => ({
  ControlledNodesPanel: ({ onOpenRemoteDesktop, onOpenRemoteDesktopWall, onOpenTerminal, onConnectById, initialTab, initialTabNonce }: any) => (
    <div
      data-testid="controlled-nodes-mock"
      data-initial-tab={initialTab ?? 'machines'}
      data-initial-tab-nonce={initialTabNonce ?? 0}
    >
      <button onClick={() => onOpenRemoteDesktop?.({
        serverId: 'desktop-1',
        refName: 'desktop-ref',
        displayName: 'Desktop One',
        os: 'win',
        online: true,
        execEnabled: true,
        accessRole: 'owner',
        capabilities: [],
      })}>controlled-nodes-panel</button>
      <button onClick={() => onOpenTerminal?.({
        serverId: 'term-1',
        refName: 'term-ref',
        displayName: 'Terminal One',
        os: 'linux',
        online: true,
        execEnabled: true,
        accessRole: 'owner',
        capabilities: ['machine.terminal.v1', ...machineTerminalHarnessState.extraCapabilities],
      })}>controlled-nodes-terminal</button>
      <button onClick={onOpenRemoteDesktopWall}>controlled-nodes-wall</button>
      <button onClick={() => onConnectById?.('5123456789')}>controlled-nodes-connect-by-id</button>
    </div>
  ),
});
export const mockFactory_49 = () => ({
  ControlledNodeQuickMenu: ({ onOpenRemoteDesktop, onOpenRemoteDesktopWall, onConnectById }: any) => (
    <>
      <button
        data-testid="controlled-node-quick-trigger"
        onClick={() => onOpenRemoteDesktop?.({
          serverId: 'desktop-quick',
          refName: 'desktop-quick-ref',
          displayName: 'Desktop Quick',
          os: 'win',
          online: true,
          execEnabled: true,
          accessRole: 'owner',
          capabilities: [],
        })}
      >controlled-node-quick-trigger</button>
      <button
        data-testid="controlled-node-quick-wall"
        onClick={() => onOpenRemoteDesktopWall?.()}
      >controlled-node-quick-wall</button>
      <button
        data-testid="controlled-node-quick-connect-by-id"
        onClick={() => onConnectById?.()}
      >controlled-node-quick-connect-by-id</button>
    </>
  ),
});
export const mockFactory_50 = () => ({
  RemoteDesktopPanel: ({ onClose }: any) => (
    <div data-testid="remote-desktop-panel">
      remote-desktop-panel
      <button onClick={onClose}>remote-desktop-close</button>
    </div>
  ),
});
export const mockFactory_51 = () => ({
  RemoteDesktopWorkspace: ({ state, minimized, onCloseWorkspace, onMinimize, onRestore, zIndex, dockZIndex, onFocus }: any) => (
    <div
      class="remote-desktop-workspace-window"
      data-testid="remote-desktop-workspace"
      data-active-tab={state?.activeTabId ?? ''}
      style={{ zIndex }}
      onMouseDown={onFocus}
    >
      remote-desktop-workspace
      <span>remote-desktop-minimized:{String(Boolean(minimized))}</span>
      <button onClick={onMinimize}>remote-desktop-minimize</button>
      {minimized && (
        <button
          data-testid="remote-desktop-restore-dock"
          style={dockZIndex !== undefined ? { zIndex: dockZIndex } : undefined}
          onClick={() => { onRestore?.(); onFocus?.(); }}
        >remote-desktop-restore</button>
      )}
      <button onClick={onCloseWorkspace}>remote-desktop-close</button>
    </div>
  ),
});
export const mockFactory_52 = async () => {
  const hooks = await import('preact/hooks');
  return {
    TerminalView: (props: any) => {
      hooks.useEffect(() => {
        props.onFocusFn?.(vi.fn());
        props.onFitFn?.(vi.fn());
        props.transport?.onReady?.({ cols: 110, rows: 32 });
      }, [props.sessionName]);
      return <div data-testid={`app-mock-terminal-view-${props.sessionName}`} />;
    },
  };
};
export const mockFactory_53 = () => ({
  MachineTerminalPanel: (props: any) => {
    if (machineTerminalHarnessState.realComponent) {
      const RealPanel = machineTerminalHarnessState.realComponent;
      return <RealPanel {...props} />;
    }
    const { tabs, activeTabId, zIndex, dockZIndex, minimized, onMinimize, onRestore, onFocus, onCloseTab, onClosePanel } = props;
    return (
      <div class="machine-terminal-panel" data-testid="machine-terminal-panel" style={{ zIndex }} onMouseDown={onFocus}>
        machine-terminal:{activeTabId ?? ''}:{tabs?.length ?? 0}
        <span>machine-terminal-minimized:{String(Boolean(minimized))}</span>
        <button onClick={onMinimize}>machine-terminal-minimize</button>
        {minimized && (
          <button
            data-testid="machine-terminal-restore-dock"
            style={dockZIndex !== undefined ? { zIndex: dockZIndex } : undefined}
            onClick={() => { onRestore?.(); onFocus?.(); }}
          >machine-terminal-restore</button>
        )}
        <button onClick={() => activeTabId && onCloseTab?.(activeTabId)}>machine-terminal-close-tab</button>
        <button onClick={onClosePanel}>machine-terminal-close</button>
      </div>
    );
  },
});
export const mockFactory_54 = () => ({
  REMOTE_DESKTOP_WALL_WINDOW_ID: 'remote-desktop-wall',
  RemoteDesktopWall: ({ minimized, zIndex, dockZIndex, onFocus, onMinimize, onRestore, onClose, onConnectById, onHostKeysChange }: any) => (
    <div class="remote-desktop-wall-window" data-testid="remote-desktop-wall" style={{ zIndex }} onMouseDown={onFocus}>
      remote-desktop-wall
      <span>remote-desktop-wall-minimized:{String(Boolean(minimized))}</span>
      <button onClick={onMinimize}>remote-desktop-wall-minimize</button>
      {minimized && (
        <button
          data-testid="remote-desktop-wall-restore-dock"
          style={dockZIndex !== undefined ? { zIndex: dockZIndex } : undefined}
          onClick={() => { onRestore?.(); onFocus?.(); }}
        >remote-desktop-wall-restore</button>
      )}
      <button onClick={() => onHostKeysChange?.(['srv-1'])}>remote-desktop-wall-bind-srv1</button>
      <button onClick={() => onConnectById?.()}>remote-desktop-wall-connect-by-id</button>
      <button onClick={() => onClose?.([])}>remote-desktop-wall-close</button>
    </div>
  ),
});
export const mockFactory_55 = () => ({
  ContextDiagnosticsPanel: ({ onStateChange }: any) => (
    <button onClick={() => onStateChange?.({ enterpriseId: 'ent-1', language: 'ts' })}>context-diagnostics</button>
  ),
});
export const mockFactory_56 = () => ({
  NewUserGuide: ({ onClose, onComplete, open, mode }: any) => (
    <div data-testid="mock-new-user-guide" data-open={String(Boolean(open))} data-mode={mode ?? ''}>
      new-user-guide:{String(open)}
      <button onClick={onClose}>guide-close</button>
      <button onClick={onComplete}>guide-complete</button>
    </div>
  ),
});
export const mockFactory_57 = () => ({ P2pRingProgress: textComponent('p2p-ring-progress') });
export const mockFactory_58 = () => ({
  SidebarPinnedPanel: ({ panel, ctx, onResize, onUnpin }: any) => (
    <div
      data-testid={`sidebar-pinned-${panel?.id ?? 'unknown'}`}
      data-panel-type={panel?.type ?? ''}
      data-panel-server={panel?.props?.serverId ?? ''}
      data-panel-project-dir={panel?.props?.projectDir ?? ''}
      data-ctx-server={ctx?.serverId ?? ''}
      data-ctx-sessions-loading={String(Boolean(ctx?.sessionsLoading))}
      data-ctx-active-session={ctx?.activeSession ?? ''}
      data-ctx-active-project-dir={ctx?.sessions?.find((s: any) => s.name === ctx?.activeSession)?.projectDir ?? ''}
      data-ctx-sessions-count={String(ctx?.sessions?.length ?? 0)}
    >
      sidebar-pinned-panel
      <button onClick={() => onResize?.(333)}>pinned-resize</button>
      <button data-testid={`pinned-unpin-${panel?.id ?? 'unknown'}`} onClick={onUnpin}>pinned-unpin</button>
      <button data-testid={`pinned-quote-${panel?.id ?? 'unknown'}`} onClick={() => ctx?.onQuote?.('quoted from pinned')}>pinned-quote</button>
      {ctx?.onAskAnswer && panel?.props?.sessionName && (
        <>
          {panel.props.sessionName === 'deck_sub_alpha_helper' && (
            <InlineAskFixture serverId={ctx.serverId} sessionId={panel.props.sessionName} eventId="evt-pinned-inline-a"
              onAskAnswer={(toolUseId, answer, eventId) => ctx.onAskAnswer(panel.props.sessionName, toolUseId, answer, eventId)}
            />
          )}
          <button
            data-testid={`pinned-ask-inline-${String(panel.props.sessionName)}`}
            onClick={() => ctx.onAskAnswer(String(panel.props.sessionName), 'toolu_pinned_inline', 'pinned inline answer')}
          >
            pinned-ask-inline
          </button>
          <button
            data-testid={`pinned-ask-inline-empty-${String(panel.props.sessionName)}`}
            onClick={() => ctx.onAskAnswer(String(panel.props.sessionName), '', 'pinned empty answer A', 'evt-pinned-inline-a')}
          >
            pinned-ask-inline-empty
          </button>
        </>
      )}
    </div>
  ),
});
export const mockFactory_59 = () => ({
  LocalWebPreviewPanel: ({ port, path, onDraftChange }: any) => (
    <div data-testid="local-web-preview" data-port={port} data-path={path}>
      local-web-preview
      <button onClick={() => onDraftChange?.({ port: '5173', path: '/app' })}>preview-draft</button>
    </div>
  ),
});
export const mockFactory_60 = () => ({
  FileBrowser: ({ autoPreviewPath, initialPreviewViewMode, onClose, onConfirm, onOpenNodeGroups, onPreviewStateChange, scopeToSessionRoot, readOnly, canShare }: any) => (
    <div
      data-testid={autoPreviewPath ? 'file-browser-preview' : 'file-browser'}
      data-auto-preview-path={autoPreviewPath ?? ''}
      data-preview-mode={initialPreviewViewMode ?? ''}
      data-scope-to-session-root={String(!!scopeToSessionRoot)}
      data-read-only={String(!!readOnly)}
      data-can-share={String(canShare ?? true)}
    >
      file-browser
      <button onClick={() => onConfirm?.(['/work/alpha/src/index.ts'])}>file-confirm</button>
      <button onClick={() => onPreviewStateChange?.({ path: '/work/alpha/src/index.ts', preview: { status: 'loaded' } })}>file-preview-state</button>
      {autoPreviewPath && (
        <button
          data-testid={`file-preview-set-html-render-${autoPreviewPath.split('/').pop()}`}
          onClick={() => onPreviewStateChange?.({
            path: autoPreviewPath,
            preferDiff: false,
            previewViewMode: 'html-render',
            preview: { status: 'ok', path: autoPreviewPath, content: `<h1>${autoPreviewPath}</h1>` },
          })}
        >
          set-html-render
        </button>
      )}
      {onOpenNodeGroups && <button onClick={onOpenNodeGroups}>file-open-node-groups</button>}
      <button onClick={onClose}>file-close</button>
    </div>
  ),
});
export const mockFactory_61 = () => ({
  LOCAL_WEB_PREVIEW_PANEL_TYPE: 'local-web-preview',
  SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE: 'shared-context-diagnostics',
  SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE: 'shared-context-management',
});

export async function importApp() {
  return import('../../src/app.js');
}

export function serverList() {
  return {
    servers: [{
      id: 'srv-1',
      name: 'Alpha Server',
      status: 'online',
      lastHeartbeatAt: Date.now(),
      createdAt: Date.now(),
      daemonVersion: '2026.5.11',
    }],
  };
}

export function sessionList() {
  return {
    sessions: [{
      name: 'deck_alpha_brain',
      project_name: 'Alpha',
      role: 'brain',
      agent_type: 'codex-sdk',
      agent_version: '5.0',
      state: 'running',
      project_dir: '/work/alpha',
      runtime_type: 'process',
      label: 'Alpha Brain',
      description: 'Main session',
    }],
  };
}

export function sharedMainOpenResult(
  shareId: string,
  activeDispatchId: string,
  effectiveRole: 'viewer' | 'participant' = 'participant',
) {
  return {
    server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
    target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    coverage: {
      effectiveRole,
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: [shareId],
      primaryShareId: shareId,
      authorizedAt: Date.now(),
    },
    sessions: [{
      sessionName: 'deck_beta_brain',
      title: 'Shared Beta',
      state: 'running',
      agentType: 'codex-sdk',
      activeDispatchId,
    }],
    subSessions: [],
  };
}

export async function getActiveWsClient() {
  await waitFor(() => {
    expect(wsInstances.some((instance) => instance.messageHandlers.length > 0)).toBe(true);
  });
  return wsInstances.findLast((instance) => instance.messageHandlers.length > 0) ?? wsInstances[wsInstances.length - 1];
}


export function ensureMobileSidebarServerListExpanded(container: Element): void {
  const toggleBtn = container.querySelector('.mobile-sidebar-header .mobile-sidebar-hdr-btn[title="Server bar"]') as HTMLButtonElement | null;
  if (toggleBtn && !toggleBtn.classList.contains('active')) {
    fireEvent.click(toggleBtn);
  }
}


export function setupAppShellBeforeEach(): void {
  vi.resetModules();
  mutableState.inlineAskChatView = null;
  mutableState.inlineAskFixtureEvents = null;
  syncedPrefs.enabled = false;
  machineTerminalHarnessState.realComponent = null;
  machineTerminalHarnessState.emitConnectOnConnect = false;
  machineTerminalHarnessState.extraCapabilities = [];
  syncedPrefs.get.mockReset().mockResolvedValue(null);
  syncedPrefs.save.mockReset().mockResolvedValue(undefined);
  history.replaceState(null, '', '/');
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
  localStorage.clear();
  sessionStorage.clear();
  wsInstances.length = 0;
  useSubSessionsState.subSessions = [];
  useSubSessionsState.visibleSubSessions = [];
  useSubSessionsState.loadedServerId = 'srv-1';
  useSubSessionsState.authoritativeLoadedServerId = undefined;
  useSubSessionsState.createMock = null;
  useSubSessionsState.onCreateError = undefined;
  useSubSessionsState.enableReactiveHydrateShared = false;
  updateSubLocalMock.mockReset();
  authExpiredState.handler = null;
  loginAttemptState.pending = null;
  loginAttemptState.mode = 'native';
  loginAttemptState.webReloads = 0;
  loginState.userId = 'user-1';
  loginState.baseUrl = 'http://localhost';
  apiConfigState.baseUrl = 'http://localhost';
  apiConfigState.expectedUserId = null;
  nativeState.value = false;
  __resetExternalDeepLinkStateForTests();
  capacitorAppState.launchUrl = null;
  capacitorAppState.appUrlListeners.clear();
  autoRegisterChatScrollState.enabled = false;
  autoRegisterChatScrollState.mainCalls = [];
  autoRegisterChatScrollState.subCalls = [];
  autoRegisterChatScrollState.mainCallDetails = [];
  autoRegisterChatScrollState.subCallDetails = [];
  autoRegisterChatScrollState.staleMainOnce.clear();
  autoRegisterChatScrollState.staleSubOnce.clear();
  autoRegisterChatScrollState.staleDelayMs = 25;
  chatScrollMock.mockReset();
  clearApiKeyMock.mockReset();
  clearAuthKeyMock.mockReset();
  clearAuthKeyMock.mockResolvedValue(undefined);
  clearAuthKeyIdMock.mockReset();
  clearAuthKeyIdMock.mockResolvedValue(undefined);
  clearServerUrlMock.mockReset();
  clearServerUrlMock.mockResolvedValue(undefined);
  configureApiKeyMock.mockReset();
  getAuthKeyMock.mockReset();
  // Authenticated native fixtures must include a credential, just like a real saved account.
  getAuthKeyMock.mockImplementation(async (serverUrl?: string) => {
    const raw = localStorage.getItem('rcc_auth');
    const auth = raw ? JSON.parse(raw) as { baseUrl?: string; userId?: string } : null;
    return auth?.userId && auth.baseUrl === serverUrl ? 'native-cached-test-key' : null;
  });
  getAuthKeyIdMock.mockReset();
  getAuthKeyIdMock.mockResolvedValue(null);
  getServerUrlMock.mockReset();
  getServerUrlMock.mockImplementation(async () => {
    const raw = localStorage.getItem('rcc_auth');
    return raw ? (JSON.parse(raw) as { baseUrl?: string }).baseUrl ?? null : null;
  });
  initializeServerScopedAuthMock.mockReset();
  initializeServerScopedAuthMock.mockResolvedValue(undefined);
  listManagedSharesForServerMock.mockReset();
  listManagedSharesForServerMock.mockResolvedValue([]);
  fetchMeMock.mockResolvedValue({
    id: 'user-1',
    is_admin: true,
    display_name: 'Ada',
    username: 'ada',
    has_password: true,
  });
  listP2pRunsMock.mockResolvedValue([]);
  discoverSharedEntriesMock.mockReset();
  discoverSharedEntriesMock.mockResolvedValue([]);
  openSharedEntryMock.mockReset();
  openSharedEntryOptionsMock.mockReset();
  apiFetchMock.mockImplementation(async (path: string) => {
    if (path === '/api/auth/user/me') return { id: 'user-1' };
    if (path === '/api/server') return serverList();
    if (path === '/api/server/srv-1/sessions') return sessionList();
    if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
    return {};
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  enterpriseMockState.enabled = false;
  enterpriseMockState.panelLabel = undefined;
  enterpriseMockState.panelLabelKey = undefined;
  enterpriseMockState.canAccessPanel = vi.fn((_me: unknown) => true);
  enterpriseMockState.EnterpriseConsole = (() => null) as any;
  for (const k in auditI18nKeys) delete auditI18nKeys[k];
  pushTypeListeners.clear();
}

export function setupAppShellAfterEach(): void {
  machineTerminalHarnessState.realComponent = null;
  machineTerminalHarnessState.emitConnectOnConnect = false;
  machineTerminalHarnessState.extraCapabilities = [];
  cleanup();
  vi.restoreAllMocks();
}

export function setupKeyboardShortcutsBeforeEach(): void {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
            { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/beta', state: 'idle' },
            { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/gamma', state: 'idle' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      if (path === WORK_REPORTS_API_PATH || path.startsWith(`${WORK_REPORTS_API_PATH}?`)) {
        return {
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
          counts: {
            total: 0,
            unread: 0,
            needsDecision: 0,
            todayDone: 0,
            failedOrAttention: 0,
            starred: 0,
            byCategory: emptyWorkReportCategoryCounts(),
            byProject: [],
          },
          groups: [],
        };
      }
      return {};
    });
}
