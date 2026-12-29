/**
 * @vitest-environment jsdom
 */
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
import { clearAllSupervisionTaskConsoleCaches } from '../src/supervision-task-console-cache.js';
import { SUPERVISION_TASK_CONSOLE_PREFERENCES_STORAGE_KEY } from '../src/supervision-task-console-preferences.js';
import {
  SUBSESSION_DESKTOP_DOCK_SIDE,
  SUBSESSION_DESKTOP_DOCK_SIDE_STORAGE_KEY,
  SUBSESSION_DESKTOP_LAYOUT,
  SUBSESSION_DESKTOP_LAYOUT_STORAGE_KEY,
} from '../src/subsession-desktop-layout-preference.js';
import {
  TEAM_DISCUSSION_LAYOUT,
  TEAM_DISCUSSION_LAYOUT_STORAGE_KEY,
} from '../src/team-discussion-layout-preference.js';
import { serverSessionStorageKey } from '../src/server-tab-state.js';
import { MACHINE_TERMINAL_MSG } from '@shared/machine-terminal.js';
import {
  readPendingMachineTerminalCloses,
  recordPendingMachineTerminalClose,
  resolveMachineTerminalAccountScope,
} from '../src/controlled-node-terminal.js';
import { readCachedServerSessions, writeCachedServerSessions } from '../src/session-list-cache.js';

import { collectHistoryAskQuestionSnapshot, findTrailingAskQuestion } from '../src/find-pending-question.js';
import { __resetExternalDeepLinkStateForTests } from '../src/native-deep-link.js';

vi.mock('@enterprise', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_0());
vi.mock('react-i18next', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_1());
vi.mock('../src/api.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_2());
vi.mock('../src/native.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_3());
vi.mock('@capacitor/status-bar', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_4());
vi.mock('@capacitor/splash-screen', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_5());
vi.mock('@capacitor/app', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_6());
vi.mock('../src/biometric-auth.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_7());
vi.mock('../src/push-notifications.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_8());
vi.mock('../src/ws-client.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_9());
vi.mock('../src/hooks/useSubSessions.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_10());
vi.mock('../src/hooks/useProviderStatus.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_11());
vi.mock('../src/hooks/useUnreadCounts.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_12());
vi.mock('../src/hooks/usePref.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_13());
vi.mock('../src/hooks/useSyncedPreference.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_14());
vi.mock('../src/git-status-store.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_15());
vi.mock('../src/watch-bridge.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_16());
vi.mock('../src/watch-projection.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_17());
vi.mock('../src/hooks/useTimeline.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_18());
vi.mock('../src/components/ErrorBoundary.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_19());
vi.mock('../src/components/LanguageSwitcher.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_20());
vi.mock('../src/pages/LoginPage.js', async (importOriginal) => (await import('./helpers/app-shell-harness.js')).mockFactory_21(importOriginal as never));
vi.mock('../src/pages/ServerSetupPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_22());
vi.mock('../src/pages/NativeAuthBridge.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_23());
vi.mock('../src/pages/DashboardPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_24());
vi.mock('../src/pages/DiscussionsPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_25());
vi.mock('../src/pages/RepoPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_26());
vi.mock('../src/pages/SettingsPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_27());
vi.mock('../src/pages/AdminPage.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_28());
vi.mock('../src/pages/CronManager.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_29());
vi.mock('../src/components/ServerIconBar.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_30());
vi.mock('../src/components/Sidebar.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_31());
vi.mock('../src/components/SessionTree.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_32());
vi.mock('../src/components/SessionTabs.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_33());
vi.mock('../src/components/SessionPane.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_34());
vi.mock('../src/components/SubSessionBar.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_35());
vi.mock('../src/components/SubSessionWindow.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_36());
vi.mock('../src/components/ShareSessionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_37());
vi.mock('../src/components/DesktopWindowMaximizeButton.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_38());
vi.mock('../src/components/NewSessionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_39());
vi.mock('../src/components/StartSubSessionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_40());
vi.mock('../src/components/SessionSettingsDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_41());
vi.mock('../src/components/CloneSessionGroupDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_42());
vi.mock('../src/components/StartDiscussionDialog.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_43());
vi.mock('../src/components/AskQuestionDialog.js', async (importOriginal) => (await import('./helpers/app-shell-harness.js')).mockFactory_44(importOriginal as never));
vi.mock('../src/components/ServerContextMenu.js', async (importOriginal) => (await import('./helpers/app-shell-harness.js')).mockFactory_45(importOriginal as never));
vi.mock('../src/components/FloatingPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_46());
vi.mock('../src/components/SharedContextManagementPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_47());
vi.mock('../src/components/ControlledNodesPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_48());
vi.mock('../src/components/ControlledNodeQuickMenu.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_49());
vi.mock('../src/components/RemoteDesktopPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_50());
vi.mock('../src/components/RemoteDesktopWorkspace.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_51());
vi.mock('../src/components/TerminalView.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_52());
vi.mock('../src/components/MachineTerminalPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_53());
vi.mock('../src/components/RemoteDesktopWall.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_54());
vi.mock('../src/components/ContextDiagnosticsPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_55());
vi.mock('../src/components/NewUserGuide.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_56());
vi.mock('../src/components/P2pRingProgress.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_57());
vi.mock('../src/components/SidebarPinnedPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_58());
vi.mock('../src/components/LocalWebPreviewPanel.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_59());
vi.mock('../src/components/file-browser-lazy.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_60());
vi.mock('../src/components/pinnedPanelTypes.js', async () => (await import('./helpers/app-shell-harness.js')).mockFactory_61());

import {
  appShellMocks,
  mutableState,
  pushTypeListeners,
  nonDevMockState,
  auditStableT,
  getPersistedOpenSubs,
  getPersistedMaximizedSubs,
  importApp,
  serverList,
  sessionList,
  sharedMainOpenResult,
  getActiveWsClient,
  ensureMobileSidebarServerListExpanded,
  setupAppShellBeforeEach,
  setupAppShellAfterEach,
  setupKeyboardShortcutsBeforeEach,
} from './helpers/app-shell-harness.js';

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

beforeEach(() => setupAppShellBeforeEach());
afterEach(() => setupAppShellAfterEach());

describe('App shell keyboard shortcuts (background auth, QR, desktop shrink & panels)', () => {
  beforeEach(() => setupKeyboardShortcutsBeforeEach());

  it('removes splash in 0ms on Mac Catalyst / Designed-for-iPad Mac desktop native shell', async () => {
    nativeState.value = true;
    const runtime = globalThis as typeof globalThis & {
      Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
      __IMCODES_NATIVE_HOST__?: { isMacDesktop?: boolean; pageZoomApplied?: boolean; scaleMode?: string };
    };
    const prevCapacitor = runtime.Capacitor;
    const prevHost = runtime.__IMCODES_NATIVE_HOST__;
    runtime.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    runtime.__IMCODES_NATIVE_HOST__ = { isMacDesktop: true, pageZoomApplied: false, scaleMode: 'native-1x' };

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('mac-key');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    vi.useFakeTimers();
    const { App } = await importApp();
    // Re-apply after first-time @capacitor/core init in case this test runs first in an isolated worker.
    runtime.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    runtime.__IMCODES_NATIVE_HOST__ = { isMacDesktop: true, pageZoomApplied: false, scaleMode: 'native-1x' };
    const view = render(<App />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(document.getElementById('splash')).toBeNull();
      vi.useRealTimers();
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    } finally {
      if (prevCapacitor === undefined) delete runtime.Capacitor;
      else runtime.Capacitor = prevCapacitor;
      if (prevHost === undefined) delete runtime.__IMCODES_NATIVE_HOST__;
      else runtime.__IMCODES_NATIVE_HOST__ = prevHost;
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('ignores stale background startup /me 401 when auth generation advanced during server/account switch', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'old-user', baseUrl: 'https://old-server.example' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://old-server.example');
    getAuthKeyMock.mockImplementation(async (serverUrl?: string) => (
      serverUrl === 'https://new-server.example' ? 'new-server-key' : 'old-server-key'
    ));
    let rejectOldMe!: (err: unknown) => void;
    apiFetchMock.mockImplementation(async (path: string, init?: { skipAuthExpired?: boolean; bearerToken?: string }) => {
      if (path === '/api/auth/user/me') {
        const activeKey = init?.bearerToken ?? configureApiKeyMock.mock.calls.at(-1)?.[0];
        if (activeKey === 'new-server-key') return { id: 'new-user', r2RelayEnabled: true };
        return new Promise((_resolve, reject) => {
          rejectOldMe = (err: unknown) => {
            if (!init?.skipAuthExpired) authExpiredState.handler?.('expired');
            reject(err);
          };
        });
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const { ApiError } = await import('../src/api.js');
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await waitFor(() => expect(document.querySelector('.mobile-server-btn')).toBeTruthy());
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('⇄ Switch Cloud Server'));
      const setup = await screen.findByRole('button', { name: 'server-setup-page' });
      fireEvent.click(setup);

      await waitFor(() => {
        expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toEqual({
          userId: 'new-user',
          baseUrl: 'https://new-server.example',
        });
      });

      // Now reject the old server's in-flight background /me with 401: must be ignored
      await act(async () => {
        rejectOldMe(new ApiError(401, 'old_token_expired'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(clearAuthKeyMock).not.toHaveBeenCalledWith('https://old-server.example');
      expect(clearAuthKeyMock).not.toHaveBeenCalledWith('https://new-server.example');
      expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toEqual({
        userId: 'new-user',
        baseUrl: 'https://new-server.example',
      });
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    } finally {
      view.unmount();
      nativeState.value = false;
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalUserAgent,
      });
    }
  }, 15000);

  it('refreshes delayed background startup /me 200 after immediate cached entry without bouncing to login', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('valid-cached-key');
    let resolveMe!: (val: { id: string; r2RelayEnabled: boolean }) => void;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => { resolveMe = resolve; });
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const { App } = await importApp();
    const view = render(<App />);
    try {
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(resolveMe).toBeTypeOf('function');

      await act(async () => {
        resolveMe({ id: 'user-1', r2RelayEnabled: true });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
      expect(clearApiKeyMock).not.toHaveBeenCalled();
      expect(clearAuthKeyMock).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}')).toEqual({
        userId: 'user-1',
        baseUrl: 'https://native.example.com',
      });
    } finally {
      view.unmount();
      nativeState.value = false;
    }
  }, 15000);

  it('clears active-session idleAlerts on tab switch and after active pulse while preserving background alerts until viewed', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const view = render(<App />);
    try {
      await waitFor(() => {
        expect(screen.getByTestId('app-shell-session-tabs')).toBeTruthy();
        expect(screen.getByText('tabs-select-deck_beta_brain')).toBeTruthy();
        expect(wsInstances.length).toBeGreaterThan(0);
      });
      vi.useFakeTimers();
      const ws = wsInstances[wsInstances.length - 1];
      const tabsEl = screen.getByTestId('app-shell-session-tabs');

      // Active session (deck_alpha_brain) finishes -> enters idleAlerts briefly, auto-clears after 3100ms.
      await act(async () => {
        ws.emit({ type: 'session.idle', session: 'deck_alpha_brain', project: 'Alpha', agentType: 'codex-sdk' });
      });
      expect(tabsEl.getAttribute('data-idle-alerts')).toContain('deck_alpha_brain');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3200);
      });
      expect(tabsEl.getAttribute('data-idle-alerts')).toBe('');

      // Active session finishes again and user immediately switches away to deck_beta_brain ->
      // leaving deck_alpha_brain clears its alert immediately so tab-alert cannot replay.
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-run-a',
            ts: Date.now(),
            sessionId: 'deck_alpha_brain',
            type: 'session.state',
            payload: { state: 'running' },
          },
        });
      });
      await act(async () => {
        ws.emit({ type: 'session.idle', session: 'deck_alpha_brain', project: 'Alpha', agentType: 'codex-sdk' });
      });
      expect(tabsEl.getAttribute('data-idle-alerts')).toContain('deck_alpha_brain');

      await act(async () => {
        fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      });
      expect(tabsEl.getAttribute('data-idle-alerts')).toBe('');

      // Background session (deck_alpha_brain while deck_beta_brain is active) completes -> stays in
      // idleAlerts past 3100ms until user switches to it.
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-run-a-bg',
            ts: Date.now(),
            sessionId: 'deck_alpha_brain',
            type: 'session.state',
            payload: { state: 'running' },
          },
        });
      });
      await act(async () => {
        ws.emit({ type: 'session.idle', session: 'deck_alpha_brain', project: 'Alpha', agentType: 'codex-sdk' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(tabsEl.getAttribute('data-idle-alerts')).toBe('deck_alpha_brain');

      await act(async () => {
        fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      });
      expect(tabsEl.getAttribute('data-idle-alerts')).toBe('');
    } finally {
      vi.useRealTimers();
      view.unmount();
    }
  }, 15000);

  it('surfaces p2p.conflict_alert via non-blocking error toast without window.alert', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { App } = await importApp();
    const view = render(<App />);

    try {
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({ type: 'p2p.conflict' });
      });

      const toast = await screen.findByRole('alert');
      expect(toast.textContent).toContain('p2p.conflict_alert');
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
      view.unmount();
    }
  }, 15000);

  it('gates mobile-sidebar-watch-sync to native iOS and syncs with non-blocking toast instead of alert', async () => {
    const prevUa = navigator.userAgent;
    const prevInnerWidth = window.innerWidth;
    const prevMaxTouch = navigator.maxTouchPoints;
    const prevHost = (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
    const prevNative = nativeState.value;
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const { App } = await importApp();
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    delete (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
    vi.stubGlobal('Capacitor', {
      ...((globalThis as { Capacitor?: Record<string, unknown> }).Capacitor ?? {}),
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const view = render(<App />);
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        ws.emit({
          type: 'daemon.stats',
          daemonVersion: '2026.9.4508-dev',
          cpu: 28, memUsed: 1, memTotal: 2, load1: 2.78, load5: 0, load15: 0, uptime: 10,
        });
      });

      const toggleBtn = await waitFor(() => {
        const el = view.container.querySelector('.mobile-sidebar-toggle');
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      fireEvent.click(toggleBtn);
      const syncBtn = await waitFor(() => {
        const el = view.container.querySelector('.mobile-sidebar-overlay.open .mobile-sidebar-watch-sync');
        expect(el).toBeTruthy();
        return el as HTMLButtonElement;
      });
      fireEvent.click(syncBtn);
      await waitFor(() => {
        expect(view.container.querySelector('.toast-container')).toBeTruthy();
      });
      expect(alertSpy).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      alertSpy.mockRestore();
      nativeState.value = prevNative;
      vi.unstubAllGlobals();
      if (prevHost === undefined) delete (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
      else (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__ = prevHost;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prevUa });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: prevMaxTouch });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
    }
  }, 15000);

  it('registers onSessionMessage once on init, unsubscribes cleanly on unmount/switch, and flushes pending machine closes once across reconnect without duplicate delivery', async () => {
    const scope = resolveMachineTerminalAccountScope(null, 'user-1');
    recordPendingMachineTerminalClose({
      terminalId: 'trm_app_shell_offline',
      reason: 'panel_closed',
      serverId: 'srv-1',
      accountScope: scope,
      accountUserId: null,
    });
    const { App } = await importApp();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const view = render(<App />);
    let ws: (typeof wsInstances)[number] | undefined;
    try {
      ws = await getActiveWsClient();
      expect(ws.onSessionMessage).toHaveBeenCalledTimes(1);
      expect(ws.onSessionMessage.mock.calls[0]?.[0]).toBe('*');
      expect(ws.sessionHandlers.get('*')?.size).toBe(1);
      expect(ws.closeMachineTerminal).not.toHaveBeenCalled();

      // Simulate socket open + reconnect: pending close flushes once, second reconnect does not duplicate
      await act(async () => {
        ws!.connect();
        ws!.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected', reason: 'socket_open' });
      });
      expect(ws.closeMachineTerminal).toHaveBeenCalledTimes(1);
      expect(ws.closeMachineTerminal).toHaveBeenCalledWith('trm_app_shell_offline', 'panel_closed');
      expect(readPendingMachineTerminalCloses({ serverId: 'srv-1', accountScope: scope })).toEqual([]);

      await act(async () => {
        ws!.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected', reason: 'socket_open' });
      });
      expect(ws.closeMachineTerminal).toHaveBeenCalledTimes(1);
      expect(ws.onSessionMessage).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      window.sessionStorage.clear();
      if (ws) {
        expect(ws.sessionHandlers.size).toBe(0);
      }
    }
  }, 15000);

  it('preserves /qr-auth?s=...&t=... across web login, opens QrAuthConfirmModal, confirms claim, and refreshes servers + machines', async () => {
    const sid = '0123456789abcdef0123456789abcdef';
    const sec = 'AbCdEfGhIjKlMnOpQrStUvWx';
    let serverFetches = 0;
    let machineFetches = 0;

    history.replaceState(null, '', `/qr-auth?s=${sid}&t=${sec}`);
    vi.resetModules();
    fetchMeMock.mockResolvedValue(null);
    apiFetchMock.mockImplementation((path: string, opts?: { method?: string; body?: string }) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        serverFetches += 1;
        return Promise.resolve({ servers: [] });
      }
      if (path === '/api/machines') {
        machineFetches += 1;
        return Promise.resolve({ machines: [] });
      }
      if (path === `/api/qr-auth/inspect?s=${sid}&t=${sec}`) {
        return Promise.resolve({
          ok: true,
          sessionId: sid,
          mode: 'login_and_claim',
          status: 'pending',
          expiresAt: Date.now() + 300_000,
          device: {
            serverId: 'srv-qr-1',
            nodeId: '1234567890',
            nodeRole: 'full',
            os: 'linux',
            arch: 'x64',
            name: 'QR Box',
            claimState: 'unclaimed',
          },
          teams: [{ id: 'team-qr', name: 'QR Desk', role: 'owner' }],
        });
      }
      if (path === '/api/qr-auth/confirm' && opts?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          claimed: true,
          serverId: 'srv-qr-1',
          nodeId: '1234567890',
          teamId: 'team-qr',
          mode: 'login_and_claim',
        });
      }
      return Promise.resolve({});
    });

    // 1. Logged-out visit captures /qr-auth in sessionStorage and strips URL query
    const { App: LoggedOutApp } = await importApp();
    const loggedOutView = render(<LoggedOutApp />);
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(window.location.pathname).toBe('/');
    expect(screen.queryByTestId('qr-auth-confirm-modal')).toBeNull();
    loggedOutView.unmount();

    // 2. Next load after browser cookie login resumes /qr-auth immediately and confirms claim
    vi.resetModules();
    fetchMeMock.mockResolvedValue({ id: 'user-1' });
    const { App: LoggedInApp } = await importApp();
    const loggedInView = render(<LoggedInApp />);
    try {
      await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-modal')).toBeTruthy());
      await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-node-id').textContent).toBe('123 456 7890'));
      const serversBeforeConfirm = serverFetches;
      const machinesBeforeConfirm = machineFetches;

      fireEvent.change(screen.getByTestId('qr-auth-team-select'), { target: { value: 'team-qr' } });
      fireEvent.click(screen.getByTestId('qr-auth-confirm-btn'));

      await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-success')).toBeTruthy());
      await waitFor(() => {
        expect(serverFetches).toBeGreaterThan(serversBeforeConfirm);
        expect(machineFetches).toBeGreaterThan(machinesBeforeConfirm);
      });
    } finally {
      loggedInView.unmount();
      history.replaceState(null, '', '/');
      window.sessionStorage.clear();
    }
  }, 20000);

  it('enforces exact configured API origin for native /qr-auth deep links (accepts configured HTTP origin and rejects mismatched default app.im.codes)', async () => {
    const sid = 'fedcba9876543210fedcba9876543210';
    const sec = 'ZyXwVuTsRqPoNmLkJiHgFeDc';
    let inspectCalls = 0;

    vi.resetModules();
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://192.168.1.50:3000' }));
    getServerUrlMock.mockResolvedValue('http://192.168.1.50:3000');
    getAuthKeyMock.mockResolvedValue('key-lan-1');
    getAuthKeyIdMock.mockResolvedValue('key-lan-id-1');
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      if (path.startsWith('/api/qr-auth/inspect')) {
        inspectCalls += 1;
        return Promise.resolve({
          ok: true,
          sessionId: sid,
          mode: 'login_and_claim',
          status: 'pending',
          expiresAt: Date.now() + 300_000,
          device: {
            serverId: 'srv-lan-qr',
            nodeId: '9876543210',
            nodeRole: 'full',
            os: 'linux',
            arch: 'x64',
            name: 'LAN Box',
            claimState: 'unclaimed',
          },
          teams: [],
        });
      }
      return Promise.resolve({});
    });

    const { App: NativeQrApp } = await importApp();
    const view = render(<NativeQrApp />);
    try {
      await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(inspectCalls).toBe(0));

      // 1. Default app.im.codes QR link must NOT dispatch when native server is http://192.168.1.50:3000
      await act(async () => {
        for (const listener of capacitorAppState.appUrlListeners) {
          listener({ url: `https://app.im.codes/qr-auth?s=${sid}&t=${sec}` });
        }
      });
      await Promise.resolve();
      expect(inspectCalls).toBe(0);
      expect(screen.queryByTestId('qr-auth-confirm-modal')).toBeNull();

      // 2. Configured HTTP origin link MUST be accepted and open QrAuthConfirmModal
      await act(async () => {
        for (const listener of capacitorAppState.appUrlListeners) {
          listener({ url: `http://192.168.1.50:3000/qr-auth?s=${sid}&t=${sec}` });
        }
      });
      await waitFor(() => expect(screen.getByTestId('qr-auth-confirm-modal')).toBeTruthy());
      await waitFor(() => expect(inspectCalls).toBe(1));
    } finally {
      view.unmount();
      nativeState.value = false;
    }
  }, 20000);

  it('switches desktop servers via Cmd/Win+1..9 with ServerSwitchWatermark, exits Task Mode, handles shared servers, and respects custom modifiers and guards', async () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });

    const sharedBetaEntry = {
      id: 'share-srv-3',
      serverId: 'srv-shared',
      serverName: 'Shared Gamma',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Gamma',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedBetaEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Gamma', status: 'active', lastHeartbeatAt: Date.now() },
      target: sharedBetaEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-srv-3'],
        primaryShareId: 'share-srv-3',
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_shared_gamma', title: 'Gamma', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
      ],
      subSessions: [],
    });

    try {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return {
            servers: [
              serverList().servers[0],
              { id: 'srv-2', name: 'Beta Server', status: 'online', lastHeartbeatAt: Date.now(), createdAt: Date.now() },
            ],
          };
        }
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
            ],
          };
        }
        if (path === '/api/server/srv-2/sessions') {
          return {
            sessions: [
              { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/beta', state: 'idle' },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));
      await screen.findByText('server-select-srv-shared');

      // IME composing must NOT steal Meta+2
      const imeEvt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', metaKey: true, isComposing: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(imeEvt);
      expect(imeEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // Out-of-range Meta+9 is consumed safely without throwing or switching
      const oobEvt = new KeyboardEvent('keydown', { key: '9', code: 'Digit9', metaKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(oobEvt);
      expect(oobEvt.defaultPrevented).toBe(true);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // Default Meta+3 switches to owned Beta Server (srv-2, slot #3 after Workspace & Alpha) with watermark [⌘, 3]
      const meta3Evt = new KeyboardEvent('keydown', { key: '3', code: 'Digit3', metaKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(meta3Evt);
      expect(meta3Evt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      });
      const wm3 = await screen.findByTestId('server-switch-watermark');
      expect(wm3.getAttribute('data-switch-kind')).toBe('server');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Beta Server');
      expect([...wm3.querySelectorAll('.server-switch-watermark-kbd')].map((k) => k.textContent)).toEqual(['⌘', '3']);

      // Open Task Mode, then Meta+4 switches directly to shared server slot #4 (srv-shared) and closes Task Mode
      fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
      const meta4Evt = new KeyboardEvent('keydown', { key: '4', code: 'Digit4', metaKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(meta4Evt);
      expect(meta4Evt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
        expect(openSharedEntryMock).toHaveBeenCalledWith(sharedBetaEntry.target);
        expect(screen.getByTestId('session-pane-deck_shared_gamma').getAttribute('data-is-active')).toBe('true');
      });
      const wm4 = await screen.findByTestId('server-switch-watermark');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Shared Gamma');
      expect([...wm4.querySelectorAll('.server-switch-watermark-kbd')].map((k) => k.textContent)).toEqual(['⌘', '4']);

      // Meta+1 switches directly from shared server into empty Workspace Aggregate, keeps watermark without stale session name,
      // and closes Dashboard/Task Mode when triggered from those views
      const meta1WorkspaceEvt = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', metaKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(meta1WorkspaceEvt);
      expect(meta1WorkspaceEvt.defaultPrevented).toBe(true);
      const wmWs = await screen.findByTestId('server-switch-watermark');
      expect(wmWs.getAttribute('data-switch-kind')).toBe('server');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title');
      expect(screen.queryByTestId('server-switch-watermark-session')).toBeNull();
      expect([...wmWs.querySelectorAll('.server-switch-watermark-kbd')].map((k) => k.textContent)).toEqual(['⌘', '1']);
      // Stay mounted past one render tick without prematurely clearing the empty Workspace watermark
      await new Promise((r) => setTimeout(r, 80));
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title');

      // Customize serverQuickModifiers to ['ctrl', 'alt']: plain Meta+2 stops switching, Ctrl+Alt+2 switches back to srv-1,
      // and Ctrl+Alt+1 enters Workspace from Dashboard or Task Mode
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-server-ctrl-alt'));
      fireEvent.click(screen.getByText('settings-back'));

      const ignoredMeta2 = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', metaKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ignoredMeta2);
      expect(ignoredMeta2.defaultPrevented).toBe(false);

      const customCtrlAlt2 = new KeyboardEvent('keydown', { key: '™', code: 'Digit2', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(customCtrlAlt2);
      expect(customCtrlAlt2.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      });

      // Enter Dashboard (manualDashboard), then Ctrl+Alt+1 exits Dashboard straight into Workspace Aggregate
      fireEvent.click(screen.getByText('server-home'));
      expect(await screen.findByText('dashboard-page')).toBeTruthy();
      const ctrlAlt1FromDash = new KeyboardEvent('keydown', { key: '¡', code: 'Digit1', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrlAlt1FromDash);
      expect(ctrlAlt1FromDash.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.queryByText('dashboard-page')).toBeNull();
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title');
      });

      // Exit Workspace via Ctrl+Alt+2 to owned srv-1, open Task Mode, then Ctrl+Alt+1 closes Task Mode & enters Workspace
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '™', code: 'Digit2', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      });
      fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '¡', code: 'Digit1', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => {
        expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title');
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 20_000);

  it('syncs active visible main/sub session inline AskQuestion waiting status to PC App bridge, throttles bursts, and acks sendToActive', async () => {
    const setActiveTargetMock = vi.fn();
    const ackSendToActiveMock = vi.fn();
    let sendToActiveListener: ((req: { requestId: string; text: string; target: any }) => void) | null = null;
    const prevBridge = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      voice: {
        setActiveTarget: setActiveTargetMock,
        subscribeSendToActive: (fn: (req: { requestId: string; text: string; target: any }) => void) => {
          sendToActiveListener = fn;
          return () => {
            if (sendToActiveListener === fn) sendToActiveListener = null;
          };
        },
        ackSendToActive: ackSendToActiveMock,
      },
    };

    try {
      const subItem = {
        id: 'w1',
        serverId: 'srv-1',
        sessionName: 'deck_sub_w1',
        type: 'codex-sdk',
        runtimeType: 'transport',
        label: 'Sub Worker 1',
        parentSession: 'deck_alpha_brain',
        state: 'idle',
        createdAt: 1,
        updatedAt: 1,
      };
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [subItem];
      useSubSessionsState.visibleSubSessions = [subItem];

      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'running' },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const { getTimelineStore } = await import('../src/stores/timeline-store.js');
      render(<App />);

      // 1. Initially main session is focused -> live inline ask.question flips main session to waiting while pendingQuestions stays empty
      let initialMainState = 'idle';
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_alpha_brain');
        expect(last?.isSub).toBe(false);
        initialMainState = last.state;
      });

      const mainStore = getTimelineStore('srv-1:deck_alpha_brain');
      act(() => {
        mainStore.ingest({
          eventId: 'ev-main-ask',
          sessionId: 'deck_alpha_brain',
          ts: 9_000,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'ask.question',
          payload: {
            toolUseId: 'tu-main-1',
            questions: [{ question: 'Main?', header: 'Main', options: [{ label: 'Go' }] }],
          },
        } as any);
      });
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_alpha_brain');
        expect(last?.state).toBe('waiting');
      });
      act(() => {
        mainStore.ingest({
          eventId: 'ev-main-ans',
          sessionId: 'deck_alpha_brain',
          ts: 9_100,
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'Go', origin: CHAT_MESSAGE_ORIGINS.USER },
        } as any);
      });
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_alpha_brain');
        expect(last?.state).toBe(initialMainState);
      });

      // 2. Open sub-session pill -> active target focuses deck_sub_w1; inline ask.question flips sub-session to waiting
      fireEvent.click(await screen.findByText('subbar-open-w1'));
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_sub_w1');
        expect(last?.isSub).toBe(true);
        expect(last?.state).toBe('idle');
      });

      // Live inline ask.question arrives on currently visible sub-session (pendingQuestions modal stays empty!) -> state flips to waiting
      const subStore = getTimelineStore('srv-1:deck_sub_w1');
      act(() => {
        subStore.ingest({
          eventId: 'ev-live-ask',
          sessionId: 'deck_sub_w1',
          ts: 10_000,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'ask.question',
          payload: {
            toolUseId: 'tu-live-1',
            questions: [{ question: 'Choose?', header: 'Step', options: [{ label: 'A' }] }],
          },
        } as any);
      });
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_sub_w1');
        expect(last?.state).toBe('waiting');
      });

      // User answers -> waiting clears back to idle
      act(() => {
        subStore.ingest({
          eventId: 'ev-live-ans',
          sessionId: 'deck_sub_w1',
          ts: 10_100,
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'A', origin: CHAT_MESSAGE_ORIGINS.USER },
        } as any);
      });
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.state).toBe('idle');
      });

      // 10 rapid streaming updates coalesce via 250ms throttle instead of firing 10 IPC calls
      const callsBeforeBurst = setActiveTargetMock.mock.calls.length;
      act(() => {
        for (let i = 1; i <= 10; i += 1) {
          subStore.ingest({
            eventId: 'ev-stream-1',
            sessionId: 'deck_sub_w1',
            ts: 10_200,
            seq: 2 + i,
            epoch: 1,
            source: 'daemon',
            confidence: 'high',
            type: 'assistant.text',
            payload: { text: `chunk ${i}`, streaming: i < 10 },
          } as any);
        }
      });
      expect(setActiveTargetMock.mock.calls.length - callsBeforeBurst).toBeLessThanOrEqual(1);
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.recentMessages?.at(-1)?.text).toBe('chunk 10');
      });

      // Double-Tab sendToActive dispatches over WS and resolves via command.ack
      expect(sendToActiveListener).not.toBeNull();
      const targetSnapshot = setActiveTargetMock.mock.calls.at(-1)![0];
      sendToActiveListener!({
        requestId: 'req-app-send-1',
        text: 'hello from global voice',
        target: targetSnapshot,
      });
      const ws = wsInstances[0]!;
      await waitFor(() => {
        expect(ws.sendSessionCommand).toHaveBeenCalledWith(
          'send',
          expect.objectContaining({ sessionName: 'deck_sub_w1', text: 'hello from global voice' }),
        );
      });
      const cmdId = ws.sendSessionCommand.mock.calls.at(-1)![1].commandId;
      ws.emit({ type: 'command.ack', commandId: cmdId, status: 'accepted' });
      await waitFor(() => {
        expect(ackSendToActiveMock).toHaveBeenCalledWith('req-app-send-1', {
          ok: true,
          sessionLabel: 'Sub Worker 1',
        });
      });
    } finally {
      if (prevBridge === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevBridge;
      }
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      useSubSessionsState.loadedServerId = null;
      useSubSessionsState.authoritativeLoadedServerId = undefined;
    }
  }, 20_000);

  it('keeps statusTarget pinned to main session and pushes live main updates while sub-session stays focused for PC voice', async () => {
    const setActiveTargetMock = vi.fn();
    const prevBridge = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'darwin',
      statusTickerSupported: true,
      voice: {
        setActiveTarget: setActiveTargetMock,
      },
    };

    try {
      const subItem = {
        id: 'w1',
        serverId: 'srv-1',
        sessionName: 'deck_sub_w1',
        type: 'codex-sdk',
        runtimeType: 'transport',
        label: 'Sub Worker 1',
        parentSession: 'deck_alpha_brain',
        state: 'idle',
        createdAt: 1,
        updatedAt: 1,
      };
      useSubSessionsState.loadedServerId = 'srv-1';
      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      useSubSessionsState.subSessions = [subItem];
      useSubSessionsState.visibleSubSessions = [subItem];

      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'running' },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const { getTimelineStore } = await import('../src/stores/timeline-store.js');
      render(<App />);

      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_alpha_brain');
        expect(last?.statusTarget?.sessionName).toBe('deck_alpha_brain');
      });

      // Focus sub-session -> voice target becomes deck_sub_w1, statusTarget stays deck_alpha_brain
      fireEvent.click(await screen.findByText('subbar-open-w1'));
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_sub_w1');
        expect(last?.isSub).toBe(true);
        expect(last?.statusTarget?.sessionName).toBe('deck_alpha_brain');
        expect(last?.statusTarget?.isSub).toBe(false);
      });

      // Sub-session message updates voice target's recentMessages, never leaks into statusTarget
      const subStore = getTimelineStore('srv-1:deck_sub_w1');
      act(() => {
        subStore.ingest({
          eventId: 'ev-sub-only-msg',
          sessionId: 'deck_sub_w1',
          ts: 10_200,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'Sub-only reply' },
        } as any);
      });
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.recentMessages?.at(-1)?.text).toBe('Sub-only reply');
        expect(last?.statusTarget?.recentMessages ?? []).toEqual([]);
      });

      // Live message in main session pushes update to statusTarget while sub-session stays focused
      const mainStore = getTimelineStore('srv-1:deck_alpha_brain');
      act(() => {
        mainStore.ingest({
          eventId: 'ev-main-live-msg',
          sessionId: 'deck_alpha_brain',
          ts: 10_500,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'Live main update while sub is focused' },
        } as any);
      });
      await waitFor(() => {
        const last = setActiveTargetMock.mock.calls.at(-1)?.[0];
        expect(last?.sessionName).toBe('deck_sub_w1');
        expect(last?.isSub).toBe(true);
        expect(last?.statusTarget?.sessionName).toBe('deck_alpha_brain');
        expect(last?.statusTarget?.isSub).toBe(false);
        expect(last?.statusTarget?.recentMessages?.at(-1)?.text).toBe('Live main update while sub is focused');
      });
    } finally {
      if (prevBridge === undefined) {
        delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevBridge;
      }
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      useSubSessionsState.loadedServerId = null;
      useSubSessionsState.authoritativeLoadedServerId = undefined;
    }
  }, 20_000);

  it('clears stale native OTA ready notice without looping window.location.reload when applyPendingOtaUpdate returns false or throws, while preserving non-OTA reloads', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://srv-a.example' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://srv-a.example');
    getAuthKeyMock.mockResolvedValue('secret-key');

    const applyPendingOtaUpdateMock = vi.fn();
    vi.doMock('../src/update-manager.js', () => ({
      OTA_UPDATE_READY_EVENT: 'imcodes:ota-update-ready',
      initUpdateManager: vi.fn(async () => undefined),
      checkForUpdate: vi.fn(async () => undefined),
      checkForOtaUpdate: vi.fn(async () => undefined),
      setPreLoginAutoApplyOtaPredicate: vi.fn(),
      applyPendingOtaUpdate: applyPendingOtaUpdateMock,
      getPendingOtaUpdateReady: vi.fn(() => null),
    }));

    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');

      // 1. applyPendingOtaUpdate() returns false -> banner clears and window.location.reload() is NOT called
      applyPendingOtaUpdateMock.mockResolvedValueOnce(false);
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 20, origin: 'https://srv-a.example' },
        }));
      });
      const restartBtn1 = await screen.findByText('pc_app_update.restart_and_update');
      await act(async () => {
        fireEvent.click(restartBtn1);
      });
      await waitFor(() => expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull());
      expect(applyPendingOtaUpdateMock).toHaveBeenCalledTimes(1);
      expect(reloadSpy).not.toHaveBeenCalled();

      // 2. applyPendingOtaUpdate() rejects/throws -> banner clears and window.location.reload() is NOT called
      applyPendingOtaUpdateMock.mockRejectedValueOnce(new Error('set failed'));
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 21, origin: 'https://srv-a.example' },
        }));
      });
      const restartBtn2 = await screen.findByText('pc_app_update.restart_and_update');
      await act(async () => {
        fireEvent.click(restartBtn2);
      });
      await waitFor(() => expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull());
      expect(applyPendingOtaUpdateMock).toHaveBeenCalledTimes(2);
      expect(reloadSpy).not.toHaveBeenCalled();

      // 3. Independent chunk_load_failed + otaReady -> applyPendingOtaUpdate() returning false strips OTA and still reloads
      applyPendingOtaUpdateMock.mockResolvedValueOnce(false);
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:app-update-required', {
          detail: { reason: 'chunk_load_failed', loadedBuildId: 'b1', blocking: true },
        }));
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 22, origin: 'https://srv-a.example' },
        }));
      });
      const restartBtn3 = await screen.findByText('pc_app_update.restart_and_update');
      await act(async () => {
        fireEvent.click(restartBtn3);
      });
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
      expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull();
      expect(screen.getByText('appUpdate.chunk_title')).toBeTruthy();
    } finally {
      view?.unmount();
      vi.doUnmock('../src/update-manager.js');
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  }, 20_000);

  it('resets sharedHashRestorePending on Back from connecting gate error and recovers cleanly on 400 invalid_body without wedging showInitialConnectingGate', async () => {
    const { ApiError } = await import('../src/api.js');

    // 1. Explicit shared hash hitting non-definitive 503 stays on showInitialConnectingGate with Back/Retry;
    // clicking Back clears sharedHashRestorePending, sharedEntriesError, initialHashStateRef, and exits to Dashboard.
    history.replaceState(null, '', '/#/srv-shared/deck_x?shared=share-temp');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-shared');
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockRejectedValueOnce(
      new ApiError(503, JSON.stringify({ error: 'service_unavailable' })),
    );

    const { App } = await importApp();
    let view = render(<App />);

    expect(await screen.findByText('← Back')).toBeTruthy();
    expect(screen.getByText('Retry')).toBeTruthy();
    fireEvent.click(screen.getByText('← Back'));
    await waitFor(() => {
      expect(screen.queryByText('← Back')).toBeNull();
      expect(screen.getByText('dashboard-page')).toBeTruthy();
    });
    expect(window.location.hash).toBe('');
    view.unmount();
    cleanup();

    // 2. Startup shared hash hitting 400 invalid_body without fallback clears sharedHashRestorePending and exits to Dashboard
    const { rememberSharedTab, readSharedTabRestoreMarker } = await import('../src/shared-tab-restore.js');
    history.replaceState(null, '', '/#/srv-shared/deck_x?shared=share-bad');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-shared');
    rememberSharedTab({
      id: 'share-bad',
      serverId: 'srv-shared',
      serverName: '100管理机',
      role: 'participant',
      status: 'active',
      targetLabel: 'X',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_x' },
    });
    expect(readSharedTabRestoreMarker()).not.toBeNull();
    discoverSharedEntriesMock.mockResolvedValue([]);
    openSharedEntryMock.mockRejectedValueOnce(
      new ApiError(400, JSON.stringify({ error: 'invalid_body' })),
    );

    const { App: App2 } = await importApp();
    view = render(<App2 />);
    await waitFor(() => {
      expect(screen.queryByText('← Back')).toBeNull();
      expect(screen.getByText('dashboard-page')).toBeTruthy();
    });
    expect(readSharedTabRestoreMarker()).toBeNull();
    view.unmount();
    cleanup();

    // 3. Startup shared hash hitting 400 invalid_body WITH valid whole-server fallback recovers directly into srv-shared
    const serverFallback = {
      id: 'share-server-ok',
      serverId: 'srv-shared',
      serverName: '100管理机',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: '100管理机',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const badMainShare = {
      id: 'share-bad-main',
      serverId: 'srv-shared',
      serverName: '100管理机',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Bad Main',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_x' },
    };
    history.replaceState(null, '', '/#/srv-shared/deck_x?shared=share-bad-main');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    discoverSharedEntriesMock.mockResolvedValue([badMainShare, serverFallback]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => {
      if (target.kind === 'main') {
        throw new ApiError(400, JSON.stringify({ error: 'invalid_body' }));
      }
      return {
        server: { id: 'srv-shared', name: '100管理机', status: 'online', lastHeartbeatAt: Date.now() },
        target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [serverFallback.id],
          primaryShareId: serverFallback.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_x', title: 'X Main', state: 'running', agentType: 'claude-code' },
        ],
        subSessions: [],
      };
    });

    const { App: App3 } = await importApp();
    view = render(<App3 />);
    expect(await screen.findByTestId('session-pane-deck_x')).toBeTruthy();
    view.unmount();
  }, 20_000);

  it('syncs setServerR2RelayEnabled from fetchMe after native cached startup /me 1500ms timeout, recovers on WS reconnect / visibility, and stays generation-isolated & fail-closed', async () => {
    nativeState.value = true;

    // 1. Native cached startup: verifyStartupMe (apiFetch /me) times out at 1500ms, then fetchMe completes with r2RelayEnabled: true -> enables R2 relay
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('valid-cached-key');

    const { ApiError } = await import('../src/api.js');
    let resolveDelayedFetchMe!: (val: { id: string; is_admin: boolean; display_name: string | null; username: string | null; has_password: boolean; r2RelayEnabled?: boolean }) => void;
    let startupMeSignal: AbortSignal | undefined;
    apiFetchMock.mockImplementation(async (path: string, opts?: { signal?: AbortSignal }) => {
      if (path === '/api/auth/user/me') {
        startupMeSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          if (opts?.signal?.aborted) {
            reject(opts.signal.reason ?? new ApiError(504, 'startup_me_timeout'));
            return;
          }
          opts?.signal?.addEventListener('abort', () => {
            reject(opts.signal?.reason ?? new ApiError(504, 'startup_me_timeout'));
          }, { once: true });
        });
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });
    fetchMeMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveDelayedFetchMe = resolve;
    }));

    vi.useFakeTimers();
    const { App } = await importApp();
    const {
      isServerHttpFileRelayEnabled,
      isServerR2RelayEnabled,
      setServerHttpFileRelayEnabled,
      setServerR2RelayEnabled,
    } = await import('../src/r2-relay-preference.js');
    setServerR2RelayEnabled(false);
    setServerHttpFileRelayEnabled(false);
    let view = render(<App />);
    try {
      for (let i = 0; i < 10 && !screen.queryByTestId('session-pane-deck_alpha_brain'); i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
        });
      }
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(startupMeSignal?.aborted).toBe(false);
      expect(resolveDelayedFetchMe).toBeTypeOf('function');
      expect(isServerR2RelayEnabled()).toBe(false);
      expect(isServerHttpFileRelayEnabled()).toBe(false);

      // Advance past the 1500ms NATIVE_STARTUP_ME_TIMEOUT_MS so startup /me actually aborts first
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1550);
      });
      expect(startupMeSignal?.aborted).toBe(true);
      expect(isServerR2RelayEnabled()).toBe(false);

      await act(async () => {
        resolveDelayedFetchMe({
          id: 'user-1',
          is_admin: false,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: true,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(isServerR2RelayEnabled()).toBe(true);
      // Omitted httpFileRelayEnabled from older server must resolve true
      expect(isServerHttpFileRelayEnabled()).toBe(true);
      vi.useRealTimers();

      // Unmount and reset for scenario 2: transient offline startup where BOTH startup /me and initial fetchMe fail -> WS connected recovers
      view.unmount();
      cleanup();
      setServerR2RelayEnabled(false);
      setServerHttpFileRelayEnabled(true);

      let offlinePhase = true;
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me' && offlinePhase) {
          throw new Error('network_offline');
        }
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return { id: 'user-1', r2RelayEnabled: true };
      });
      fetchMeMock.mockReset();
      fetchMeMock.mockImplementation(async () => {
        if (offlinePhase) {
          throw new Error('network_offline');
        }
        return {
          id: 'user-1',
          is_admin: false,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: true,
        };
      });

      const addDocSpy = vi.spyOn(document, 'addEventListener');
      const removeDocSpy = vi.spyOn(document, 'removeEventListener');
      try {
        view = render(<App />);
        expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
        await waitFor(() => expect(fetchMeMock).toHaveBeenCalledTimes(1));
        expect(isServerR2RelayEnabled()).toBe(false);

        // Cooldown (< 1500ms) keeps rapid visibilitychange from tight-looping while offline
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(fetchMeMock).toHaveBeenCalledTimes(1);

        // Network recovers and WS connects -> retry fetchMe runs and enables R2 relay
        offlinePhase = false;
        const wsClient = await getActiveWsClient();
        await act(async () => {
          wsClient.emit({ type: 'session.event', event: 'connected' });
          await Promise.resolve();
          await Promise.resolve();
        });
        await waitFor(() => expect(isServerR2RelayEnabled()).toBe(true));
        expect(fetchMeMock).toHaveBeenCalledTimes(2);

        // Logout resets serverR2RelayEnabled fail-closed to false
        fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
        await waitFor(() => expect(localStorage.getItem('rcc_auth')).toBeNull());
        expect(isServerR2RelayEnabled()).toBe(false);
      } finally {
        view.unmount();
        const visAdded = addDocSpy.mock.calls.filter(([evt]) => evt === 'visibilitychange').length;
        const visRemoved = removeDocSpy.mock.calls.filter(([evt]) => evt === 'visibilitychange').length;
        expect(visRemoved).toBeGreaterThanOrEqual(visAdded);
        addDocSpy.mockRestore();
        removeDocSpy.mockRestore();
      }

      // 3. Stale-generation response (r2RelayEnabled: true) after Logout is ignored, and r2RelayEnabled: false / omitted stays fail-closed
      cleanup();
      setServerR2RelayEnabled(false);
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return new Promise(() => {});
        if (path === '/api/server') return serverList();
        if (path === '/api/server/srv-1/sessions') return sessionList();
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      let resolveStaleMe!: (val: { id: string; is_admin: boolean; display_name: string | null; username: string | null; has_password: boolean; r2RelayEnabled?: boolean }) => void;
      fetchMeMock.mockReset();
      fetchMeMock.mockImplementationOnce(() => new Promise((resolve) => {
        resolveStaleMe = resolve;
      }));

      view = render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(resolveStaleMe).toBeTypeOf('function');

      fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
      await waitFor(() => expect(localStorage.getItem('rcc_auth')).toBeNull());
      await act(async () => {
        resolveStaleMe({
          id: 'user-1',
          is_admin: true,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: true,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(isServerR2RelayEnabled()).toBe(false);
      view.unmount();

      // 4. Visibility resume recovery when initial fetchMe failed transiently, plus fail-closed when r2RelayEnabled is omitted/false
      cleanup();
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const nowSpy = vi.spyOn(Date, 'now');
      let fakeNow = 100_000;
      nowSpy.mockImplementation(() => fakeNow);
      let visPhaseFail = true;
      fetchMeMock.mockReset();
      fetchMeMock.mockImplementation(async () => {
        if (visPhaseFail) throw new Error('offline_boot');
        return {
          id: 'user-1',
          is_admin: false,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: false,
          httpFileRelayEnabled: false,
        };
      });
      try {
        view = render(<App />);
        expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
        await waitFor(() => expect(fetchMeMock).toHaveBeenCalledTimes(1));
        expect(isServerR2RelayEnabled()).toBe(false);
        expect(isServerHttpFileRelayEnabled()).toBe(true);

        visPhaseFail = false;
        fakeNow += 2_000;
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
          await Promise.resolve();
          await Promise.resolve();
        });
        await waitFor(() => expect(fetchMeMock).toHaveBeenCalledTimes(2));
        expect(isServerR2RelayEnabled()).toBe(false);
        expect(isServerHttpFileRelayEnabled()).toBe(false);
      } finally {
        nowSpy.mockRestore();
        view.unmount();
        setServerHttpFileRelayEnabled(true);
      }
    } finally {
      vi.useRealTimers();
      setServerR2RelayEnabled(false);
      nativeState.value = false;
    }
  }, 20_000);

  it('coalesces a single recovery event during cooldown or while fetchMe is in flight without cancelling or tight-looping', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('valid-cached-key');

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') throw new Error('network_offline');
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    // Part A: single visibilitychange during 1500ms cooldown schedules one retry after cooldown ends
    let failInitial = true;
    fetchMeMock.mockReset();
    fetchMeMock.mockImplementation(async () => {
      if (failInitial) throw new Error('offline_initial');
      return {
        id: 'user-1',
        is_admin: false,
        display_name: 'Ada',
        username: 'ada',
        has_password: true,
        r2RelayEnabled: true,
      };
    });

    vi.useFakeTimers();
    const { App } = await importApp();
    const { isServerR2RelayEnabled, setServerR2RelayEnabled } = await import('../src/r2-relay-preference.js');
    setServerR2RelayEnabled(false);
    let view = render(<App />);
    try {
      for (let i = 0; i < 10 && !screen.queryByTestId('session-pane-deck_alpha_brain'); i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
        });
      }
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(fetchMeMock).toHaveBeenCalledTimes(1);
      expect(isServerR2RelayEnabled()).toBe(false);

      // Single visible event inside the 1500ms cooldown — no second event and no WS connect
      failInitial = false;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(fetchMeMock).toHaveBeenCalledTimes(1);
      expect(isServerR2RelayEnabled()).toBe(false);

      // Once remaining cooldown elapses, the coalesced single timer triggers fetchMe #2 automatically
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100);
      });
      expect(fetchMeMock).toHaveBeenCalledTimes(2);
      expect(isServerR2RelayEnabled()).toBe(true);

      // Part B: dense recovery events while a fetchMe is in flight must not cancel it and must retry after it rejects
      view.unmount();
      cleanup();
      setServerR2RelayEnabled(false);
      let rejectInFlight!: (err: Error) => void;
      let firstCall = true;
      fetchMeMock.mockReset();
      fetchMeMock.mockImplementation(async () => {
        if (firstCall) {
          firstCall = false;
          return new Promise((_resolve, reject) => {
            rejectInFlight = reject;
          });
        }
        return {
          id: 'user-1',
          is_admin: false,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: true,
        };
      });

      view = render(<App />);
      for (let i = 0; i < 10 && !screen.queryByTestId('session-pane-deck_alpha_brain'); i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
        });
      }
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(fetchMeMock).toHaveBeenCalledTimes(1);
      expect(rejectInFlight).toBeTypeOf('function');

      // Rapid duplicate events during in-flight fetchMe
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(fetchMeMock).toHaveBeenCalledTimes(1);

      // Reject in-flight attempt -> coalesced pending recovery retries once after cooldown
      await act(async () => {
        rejectInFlight(new Error('transient_failure'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(isServerR2RelayEnabled()).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(fetchMeMock).toHaveBeenCalledTimes(2);
      expect(isServerR2RelayEnabled()).toBe(true);
    } finally {
      vi.useRealTimers();
      view.unmount();
      setServerR2RelayEnabled(false);
      nativeState.value = false;
    }
  }, 20_000);

  it('does not loop fetchMe or fetchAuthAccounts on web when companion accounts exist and selected server is offline, while still verifying on server switch', async () => {
    nativeState.value = false;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_server_name', 'Alpha Server');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    let accountsCalls = 0;
    const offlineServersPayload = () => ({
      servers: [
        {
          id: 'srv-1',
          name: 'Alpha Server',
          status: 'offline',
          lastHeartbeatAt: null,
          createdAt: Date.now(),
          daemonVersion: '2026.5.11',
        },
        {
          id: 'srv-2',
          name: 'Beta Server',
          status: 'offline',
          lastHeartbeatAt: null,
          createdAt: Date.now(),
          daemonVersion: '2026.5.11',
        },
      ],
    });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return { id: 'user-1', is_admin: false, r2RelayEnabled: true };
      }
      if (path === '/api/auth/accounts') {
        accountsCalls += 1;
        return {
          accounts: [{ userId: 'user-1', username: 'ada', displayName: 'Ada', isActive: true }],
          companionAccounts: [{ userId: 'comp-1', username: 'comp', displayName: 'Comp', source: 'slot' }],
          maxAccounts: 5,
        };
      }
      if (path === '/api/auth/companion-tokens') {
        return { tokens: {} };
      }
      if (path === '/api/server') return offlineServersPayload();
      if (path === '/api/server/srv-1/sessions' || path === '/api/server/srv-2/sessions') {
        return { sessions: [] };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    fetchMeMock.mockReset();
    fetchMeMock.mockImplementation(async () => ({
      id: 'user-1',
      is_admin: false,
      display_name: 'Ada',
      username: 'ada',
      has_password: true,
      r2RelayEnabled: true,
    }));

    vi.useFakeTimers();
    const { App } = await importApp();
    const { isServerR2RelayEnabled, setServerR2RelayEnabled } = await import('../src/r2-relay-preference.js');
    setServerR2RelayEnabled(false);
    const view = render(<App />);
    try {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60);
        });
      }
      expect(isServerR2RelayEnabled()).toBe(true);
      expect(accountsCalls).toBe(1);
      const settledFetchMeCalls = fetchMeMock.mock.calls.length;
      expect(settledFetchMeCalls).toBeGreaterThanOrEqual(1);
      expect(settledFetchMeCalls).toBeLessThanOrEqual(5);

      // Advancing further must stay strictly flat (zero loop)
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60);
        });
      }
      expect(fetchMeMock.mock.calls.length).toBe(settledFetchMeCalls);
      expect(accountsCalls).toBe(1);

      // Switching to another offline server still performs a single /me verification without looping
      fireEvent.click(screen.getByText('server-select-srv-2'));
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60);
        });
      }
      expect(fetchMeMock.mock.calls.length).toBe(settledFetchMeCalls + 1);
      expect(accountsCalls).toBe(1);
    } finally {
      vi.useRealTimers();
      view.unmount();
      setServerR2RelayEnabled(false);
    }
  }, 20_000);

  it('preserves in-flight /me recovery and pending cooldown timers for the same identity across WS disconnects', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('valid-cached-key');

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') throw new Error('network_offline');
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    // Part A: WS connected -> delayed fetchMe #2 -> WS disconnected -> same-identity 200 still enables R2
    let resolveWsRetryMe!: (val: { id: string; is_admin: boolean; display_name: string | null; username: string | null; has_password: boolean; r2RelayEnabled?: boolean }) => void;
    let callIdx = 0;
    fetchMeMock.mockReset();
    fetchMeMock.mockImplementation(async () => {
      callIdx += 1;
      if (callIdx === 1) throw new Error('offline_initial');
      return new Promise((resolve) => {
        resolveWsRetryMe = resolve;
      });
    });

    const { App } = await importApp();
    const { isServerR2RelayEnabled, setServerR2RelayEnabled } = await import('../src/r2-relay-preference.js');
    setServerR2RelayEnabled(false);
    let view = render(<App />);
    try {
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      await waitFor(() => expect(fetchMeMock).toHaveBeenCalledTimes(1));
      expect(isServerR2RelayEnabled()).toBe(false);

      const wsClient = await getActiveWsClient();
      await act(async () => {
        wsClient.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        await Promise.resolve();
      });
      await waitFor(() => expect(fetchMeMock).toHaveBeenCalledTimes(2));
      expect(resolveWsRetryMe).toBeTypeOf('function');

      // WS disconnects before the in-flight HTTP /me resolves for the same identity
      await act(async () => {
        wsClient.emit({ type: 'session.event', event: 'disconnected', session: '', state: 'disconnected' });
        await Promise.resolve();
      });

      await act(async () => {
        resolveWsRetryMe({
          id: 'user-1',
          is_admin: false,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: true,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(isServerR2RelayEnabled()).toBe(true));
      expect(fetchMeMock).toHaveBeenCalledTimes(2);

      // Part B: pending cooldown retry timer survives WS disconnect -> still fires after cooldown
      view.unmount();
      cleanup();
      setServerR2RelayEnabled(false);

      let failStage = true;
      fetchMeMock.mockReset();
      fetchMeMock.mockImplementation(async () => {
        if (failStage) throw new Error('offline_still');
        return {
          id: 'user-1',
          is_admin: false,
          display_name: 'Ada',
          username: 'ada',
          has_password: true,
          r2RelayEnabled: true,
        };
      });

      vi.useFakeTimers();
      view = render(<App />);
      for (let i = 0; i < 10 && !screen.queryByTestId('session-pane-deck_alpha_brain'); i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
        });
      }
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(fetchMeMock).toHaveBeenCalledTimes(1);

      // WS connects (attempt #2 fails while connected becomes true)
      const ws2 = wsInstances.findLast((instance) => instance.messageHandlers.length > 0)!;
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMeMock).toHaveBeenCalledTimes(2);

      // Single visibilitychange inside cooldown schedules retry timer, then WS disconnects before timer fires
      failStage = false;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'disconnected', session: '', state: 'disconnected' });
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(fetchMeMock).toHaveBeenCalledTimes(3);
      expect(isServerR2RelayEnabled()).toBe(true);
    } finally {
      vi.useRealTimers();
      view.unmount();
      setServerR2RelayEnabled(false);
      nativeState.value = false;
    }
  }, 20_000);

  it('reopens a dismissed ProviderAuthModal on manual startProviderAuth for the same active flowId without clobbering on unrelated stale terminal frames', async () => {
    const { App } = await importApp();
    const view = render(<App />);
    try {
      const ws = await getActiveWsClient();

      // Auto-triggered login flow opens modal
      await act(async () => {
        ws.emit({
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_cb_same',
          agentId: 'codebuddy-cn',
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          authUrl: 'https://copilot.tencent.com/login?code=1',
          sessionName: 'deck_alpha_brain',
          updatedAt: 1_700_000_000_000,
        });
      });
      expect(screen.getByTestId('provider-auth-modal')).toBeTruthy();

      // Dismiss modal -> suppressed for passive auto updates of same flowId
      fireEvent.click(screen.getByTestId('provider-auth-close-btn'));
      expect(screen.queryByTestId('provider-auth-modal')).toBeNull();

      await act(async () => {
        ws.emit({
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_cb_same',
          agentId: 'codebuddy-cn',
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          authUrl: 'https://copilot.tencent.com/login?code=1',
          sessionName: 'deck_alpha_brain',
          updatedAt: 1_700_000_000_100,
        });
      });
      expect(screen.queryByTestId('provider-auth-modal')).toBeNull();

      // Explicit manual trigger immediately & via daemon snapshot re-opens the dismissed flow
      await act(async () => {
        ws.startProviderAuth('codebuddy-cn', 'deck_alpha_brain', 'manual');
        ws.emit({
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_cb_same',
          agentId: 'codebuddy-cn',
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          authUrl: 'https://copilot.tencent.com/login?code=1',
          sessionName: 'deck_alpha_brain',
          updatedAt: 1_700_000_000_200,
        });
      });
      expect(screen.getByTestId('provider-auth-modal')).toBeTruthy();

      // Stale terminal frame from a different older flow must not close/overwrite active flow
      await act(async () => {
        ws.emit({
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'flow_older_stale',
          agentId: 'trae-cli',
          status: PROVIDER_AUTH_STATUS.CANCELLED,
          updatedAt: 1_700_000_000_250,
        });
      });
      expect(screen.getByTestId('provider-auth-modal')).toBeTruthy();
      expect(screen.getByTestId('provider-auth-open-link')).toBeTruthy();
    } finally {
      syncedPrefs.enabled = false;
      view.unmount();
    }
  });

  it('enforces tiered desktop <=1200px sidebar auto-collapse and <=1300px sub-session auto-open suppression without erasing storage', async () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb(Date.now()), 16));
    const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const vvListeners = new Set<() => void>();
    const vvMock = {
      width: 1440,
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'resize') vvListeners.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type === 'resize') vvListeners.delete(fn);
      },
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: vvMock });

    const setWidth = (w: number, fireTarget: 'window' | 'visualViewport' = 'window') => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: w });
      vvMock.width = w;
      if (fireTarget === 'visualViewport') {
        for (const fn of vvListeners) fn();
      } else {
        window.dispatchEvent(new Event('resize'));
      }
    };

    const sidebarMod = await import('../src/components/Sidebar.js');
    const loadMock = vi.mocked(sidebarMod.loadSidebarCollapsed);
    const saveMock = vi.mocked(sidebarMod.saveSidebarCollapsed);
    loadMock.mockReturnValue(false);
    saveMock.mockClear();

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            ...sessionList().sessions,
            { ...sessionList().sessions[0], name: 'deck_beta_brain', project_name: 'Beta', label: 'Beta Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_helper',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_reviewer',
        parentSession: 'deck_alpha_brain',
        label: 'Reviewer',
        description: 'Reviewer session',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-b1',
        sessionName: 'deck_sub_beta_worker',
        parentSession: 'deck_beta_brain',
        label: 'Beta Worker',
        description: 'Beta sub',
        cwd: '/work/beta',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-b2',
        sessionName: 'deck_sub_beta_helper',
        parentSession: 'deck_beta_brain',
        label: 'Beta Helper',
        description: 'Beta helper sub',
        cwd: '/work/beta',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    // 1. Initial mount at <= 1300px (1280px): sidebar stays open (>1200), sub-session does NOT auto-open and rcc_open_subs_* is preserved
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
    localStorage.setItem('rcc_open_subs_deck_beta_brain', JSON.stringify(['sub-b1']));
    setWidth(1280);
    const { App } = await importApp();
    let view = render(<App />);
    try {
      await getActiveWsClient();
      const sidebar = () => screen.getByTestId('sidebar-panel');
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');
      expect(screen.queryByTestId('sub-session-window-sub-1')).toBeNull();
      expect(localStorage.getItem('rcc_open_subs_deck_alpha_brain')).toBe(JSON.stringify(['sub-1']));

      // Switching main session at <= 1300px also does not auto-open sub-b1 and preserves its storage
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain');
      expect(screen.queryByTestId('sub-session-window-sub-b1')).toBeNull();
      expect(localStorage.getItem('rcc_open_subs_deck_beta_brain')).toBe(JSON.stringify(['sub-b1']));

      // Manual click still opens sub-session even at <= 1300px
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await screen.findByTestId('session-pane-deck_alpha_brain');
      fireEvent.click(screen.getByText('subbar-open-sub-1'));
      expect(await screen.findByTestId('sub-session-window-sub-1')).toBeTruthy();

      // 2. Shrink desktop window to 1200 -> sidebar auto-collapses without persisting true; widen to 1201 via visualViewport -> reopens
      await act(async () => {
        setWidth(1200);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      expect(saveMock).not.toHaveBeenCalledWith(true);
      await act(async () => {
        setWidth(1201, 'visualViewport');
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');

      // 3. Narrow temporary manual open at 1024, widen >1200 (1250), then shrink <=1200 auto-collapses again
      await act(async () => {
        setWidth(1024);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      fireEvent.click(screen.getByText('server-toggle-sidebar'));
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');
      await act(async () => {
        setWidth(1250);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');
      await act(async () => {
        setWidth(980);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');

      // 4. Widen >1200, then manually close -> stays closed across narrow -> wide until manual open
      await act(async () => {
        setWidth(1350);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');
      fireEvent.click(screen.getByText('server-toggle-sidebar'));
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      expect(saveMock).toHaveBeenCalledWith(true);
      await act(async () => {
        setWidth(900);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      await act(async () => {
        setWidth(1350);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      fireEvent.click(screen.getByText('server-toggle-sidebar'));
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');
      expect(saveMock).toHaveBeenLastCalledWith(false);

      // 5. At >1300px (1301px), switching to beta restores sub-b1; shrinking <=1300px closes auto-restored sub-b1 (preserving storage) while keeping manually opened sub-b2
      await act(async () => {
        setWidth(1301);
      });
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      const b1Win = await screen.findByTestId('sub-session-window-sub-b1', undefined, { timeout: 5000 });
      expect(b1Win.getAttribute('data-visible')).toBe('true');
      fireEvent.click(screen.getByText('subbar-open-sub-b2'));
      const b2Win = await screen.findByTestId('sub-session-window-sub-b2', undefined, { timeout: 5000 });
      expect(b2Win.getAttribute('data-visible')).toBe('true');
      await act(async () => {
        setWidth(1300);
      });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-b1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('sub-session-window-sub-b2').getAttribute('data-visible')).toBe('true');
      });
      expect(getPersistedOpenSubs('deck_beta_brain')).toBe(JSON.stringify(['sub-b1', 'sub-b2']));

      // 6. Initial <=1200px (1024px) startup with manualCollapsed=false starts collapsed and opens >1200px
      view.unmount();
      loadMock.mockReturnValue(false);
      saveMock.mockClear();
      setWidth(1024);
      view = render(<App />);
      await getActiveWsClient();
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      expect(saveMock).not.toHaveBeenCalledWith(true);
      await act(async () => {
        setWidth(1201);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('false');

      // 7. Initial <=1200px startup with manualCollapsed=true stays closed even when widened >1200px
      view.unmount();
      loadMock.mockReturnValue(true);
      setWidth(950);
      view = render(<App />);
      await getActiveWsClient();
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
      await act(async () => {
        setWidth(1440);
      });
      expect(sidebar().getAttribute('data-collapsed')).toBe('true');
    } finally {
      view.unmount();
      rafSpy.mockRestore();
      loadMock.mockReturnValue(false);
      if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth);
      if (origVisualViewport) Object.defineProperty(window, 'visualViewport', origVisualViewport);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    }
  }, 20_000);

  it('preserves suppressed saved normal/incognito sub-sessions across unrelated removals and manual opens, removes genuinely deleted suppressed entries, and exempts pair-split/restored auto windows on shrink', async () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb(Date.now()), 16));
    const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const setWidth = (w: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: w });
      window.dispatchEvent(new Event('resize'));
    };

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            ...sessionList().sessions,
            { ...sessionList().sessions[0], name: 'deck_beta_brain', project_name: 'Beta', label: 'Beta Brain' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_alpha_1',
        parentSession: 'deck_alpha_brain',
        label: 'Alpha 1',
        description: 'Alpha 1',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-2',
        sessionName: 'deck_sub_alpha_2',
        parentSession: 'deck_alpha_brain',
        label: 'Alpha 2',
        description: 'Alpha 2',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'inc-a1',
        sessionName: 'deck_sub_inc_a1',
        parentSession: 'deck_alpha_brain',
        label: 'Alpha Incognito',
        description: 'Incognito sub',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
        incognito: true,
      },
      {
        id: 'sub-b1',
        sessionName: 'deck_sub_beta_1',
        parentSession: 'deck_beta_brain',
        label: 'Beta 1',
        description: 'Beta 1',
        cwd: '/work/beta',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-b2',
        sessionName: 'deck_sub_beta_2',
        parentSession: 'deck_beta_brain',
        label: 'Beta 2',
        description: 'Beta 2',
        cwd: '/work/beta',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-b3',
        sessionName: 'deck_sub_beta_3',
        parentSession: 'deck_beta_brain',
        label: 'Beta 3',
        description: 'Beta 3',
        cwd: '/work/beta',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_open_subs_deck_alpha_brain', JSON.stringify(['sub-1']));
    localStorage.setItem('rcc_open_subs_deck_beta_brain', JSON.stringify(['sub-b1', 'sub-b3']));
    localStorage.setItem('rcc_maximized_subs_srv-1_deck_beta_brain', JSON.stringify(['sub-b3']));
    setWidth(1440);
    const { App } = await importApp();
    const view = render(<App />);
    try {
      const ws = await getActiveWsClient();
      await screen.findByTestId('session-pane-deck_alpha_brain', undefined, { timeout: 5000 });
      expect((await screen.findByTestId('sub-session-window-sub-1', undefined, { timeout: 5000 })).getAttribute('data-visible')).toBe('true');

      // Open incognito sub-session at wide desktop (stored in memory, never in localStorage)
      fireEvent.click(screen.getByText('subbar-open-inc-a1'));
      expect((await screen.findByTestId('sub-session-window-inc-a1', undefined, { timeout: 5000 })).getAttribute('data-visible')).toBe('true');
      expect(JSON.parse(localStorage.getItem('rcc_open_subs_deck_alpha_brain') || '[]')).toEqual(['sub-1']);

      // Switch to beta at 1440 -> both sub-b1 and sub-b3 auto-restore; restore maximized sub-b3 via restoreSubSession
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      const b1 = await screen.findByTestId('sub-session-window-sub-b1', undefined, { timeout: 5000 });
      const b3 = await screen.findByTestId('sub-session-window-sub-b3', undefined, { timeout: 5000 });
      expect(b1.getAttribute('data-visible')).toBe('true');
      expect(b3.getAttribute('data-visible')).toBe('true');
      expect(b3.getAttribute('data-maximized')).toBe('true');

      // Trigger pair-split opening already-restored sub-b1 + unopen sub-b2; both must become exempt from narrow shrink
      await act(async () => {
        window.dispatchEvent(new CustomEvent('deck:pair-split', {
          detail: { taskId: 'demo', executor: 'sub-b1', auditor: 'sub-b2', action: 'open' },
        }));
      });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-b1').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('sub-session-window-sub-b2').getAttribute('data-visible')).toBe('true');
      });

      // Shrink to 1300px: pair-split sub-b1 + sub-b2 remain visible, untouched auto-restored sub-b3 hides while keeping storage
      await act(async () => {
        setWidth(1300);
      });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-b1').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('sub-session-window-sub-b2').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('sub-session-window-sub-b3').getAttribute('data-visible')).toBe('false');
      });
      expect(new Set(JSON.parse(getPersistedOpenSubs('deck_beta_brain') || '[]'))).toEqual(
        new Set(['sub-b1', 'sub-b2', 'sub-b3']),
      );

      // Unrelated subsession.removed at 1300px must not drop hidden sub-b3 from storage
      await act(async () => {
        ws.emit({ type: 'subsession.removed', id: 'sub-unrelated' });
      });
      expect(new Set(JSON.parse(getPersistedOpenSubs('deck_beta_brain') || '[]'))).toEqual(
        new Set(['sub-b1', 'sub-b2', 'sub-b3']),
      );

      // Switch back to Alpha at 1280px: both sub-1 and inc-a1 are suppressed without losing storage or leaking inc-a1 into localStorage
      await act(async () => {
        setWidth(1280);
      });
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await screen.findByTestId('session-pane-deck_alpha_brain', undefined, { timeout: 5000 });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('sub-session-window-inc-a1').getAttribute('data-visible')).toBe('false');
      });
      expect(JSON.parse(getPersistedOpenSubs('deck_alpha_brain') || '[]')).toEqual(['sub-1']);

      // Unrelated removal + manual open/close of sub-2 at 1280px preserves suppressed sub-1 and memory-only inc-a1
      await act(async () => {
        ws.emit({ type: 'subsession.removed', id: 'sub-unrelated' });
      });
      expect(JSON.parse(getPersistedOpenSubs('deck_alpha_brain') || '[]')).toEqual(['sub-1']);

      fireEvent.click(screen.getByText('subbar-open-sub-2'));
      expect((await screen.findByTestId('sub-session-window-sub-2', undefined, { timeout: 5000 })).getAttribute('data-visible')).toBe('true');
      expect(new Set(JSON.parse(getPersistedOpenSubs('deck_alpha_brain') || '[]'))).toEqual(new Set(['sub-1', 'sub-2']));
      expect(getPersistedOpenSubs('deck_alpha_brain')).not.toContain('inc-a1');

      // Closing manual sub-2 at 1280px keeps suppressed sub-1 intact
      fireEvent.click(screen.getByText('subbar-open-sub-2'));
      await waitFor(() => {
        expect(screen.queryByTestId('sub-session-window-sub-2')).toBeNull();
      });
      expect(JSON.parse(getPersistedOpenSubs('deck_alpha_brain') || '[]')).toEqual(['sub-1']);

      // Widen back to 1301px and switch Beta -> Alpha: sub-b3 restores on Beta, restoreSubSession exempts sub-b3 on re-shrink, and Alpha restores both sub-1 & inc-a1
      await act(async () => {
        setWidth(1301);
      });
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-b3').getAttribute('data-visible')).toBe('true');
      });
      fireEvent.click(screen.getByText('sub-window-toggle-max-sub-b3'));
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-b3').getAttribute('data-maximized')).toBe('false');
      });
      await act(async () => {
        setWidth(1300);
      });
      expect(screen.getByTestId('sub-session-window-sub-b3').getAttribute('data-visible')).toBe('true');

      await act(async () => {
        setWidth(1301);
      });
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await screen.findByTestId('session-pane-deck_alpha_brain', undefined, { timeout: 5000 });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('sub-session-window-inc-a1').getAttribute('data-visible')).toBe('true');
      });

      // Actual subsession.removed for suppressed sub-1 at 1280px removes only sub-1 while keeping sub-2
      fireEvent.click(screen.getByText('subbar-open-sub-2'));
      expect((await screen.findByTestId('sub-session-window-sub-2', undefined, { timeout: 5000 })).getAttribute('data-visible')).toBe('true');
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      await act(async () => {
        setWidth(1280);
      });
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await screen.findByTestId('session-pane-deck_alpha_brain', undefined, { timeout: 5000 });
      await act(async () => {
        ws.emit({ type: 'subsession.removed', id: 'sub-1' });
      });
      expect(JSON.parse(getPersistedOpenSubs('deck_alpha_brain') || '[]')).toEqual(['sub-2']);
      expect(getPersistedOpenSubs('deck_alpha_brain')).not.toContain('inc-a1');
    } finally {
      view.unmount();
      rafSpy.mockRestore();
      if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth);
    }
  }, 20_000);

  it('focuses destination composer across Aggregate Workspace cross-server/shared async switches, same-server terminal->chat shortcuts, and A->B->C races while respecting panels, Tab, shell, and terminal tabs', async () => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const now = Date.now();
    const sharedEntry = {
      id: 'share-agg-focus',
      serverId: 'srv-shared',
      serverName: 'Partner Box',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Focus Main',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_main' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);

    let resolveSrv2Sessions!: (val: unknown) => void;
    let deferSrv2 = true;
    let resolveSharedOpen!: (val: unknown) => void;
    let deferShared = true;
    const sharedOpenPayload = {
      server: { id: 'srv-shared', name: 'Partner Box', status: 'online', lastHeartbeatAt: now },
      target: sharedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-agg-focus'],
        primaryShareId: 'share-agg-focus',
        authorizedAt: now,
      },
      sessions: [{
        sessionName: 'deck_shared_main',
        title: 'Shared Focus Main',
        state: 'idle',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
      }],
      subSessions: [],
    };
    openSharedEntryMock.mockImplementation(() => {
      if (!deferShared) return Promise.resolve(sharedOpenPayload);
      return new Promise((resolve) => {
        resolveSharedOpen = resolve;
      });
    });

    const srv1Sessions = [
      { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
      { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
      { name: 'deck_shell_brain', project_name: 'shell', role: 'brain', agent_type: 'shell', state: 'idle' },
      { name: 'deck_term_brain', project_name: 'term', role: 'brain', agent_type: 'claude-code', state: 'idle' },
    ];
    const srv2Sessions = [
      { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
    ];

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        const base = serverList().servers[0];
        return {
          servers: [
            base,
            { ...base, id: 'srv-2', name: 'Server Two' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') return { sessions: srv1Sessions };
      if (path === '/api/server/srv-2/sessions') {
        if (deferSrv2) {
          return await new Promise((resolve) => {
            resolveSrv2Sessions = resolve;
          });
        }
        return { sessions: srv2Sessions };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const aggPrefPayload = JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha', project: 'alpha', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Server Two', label: 'Gamma', project: 'gamma', agentType: 'codex-sdk', addedAt: 2 },
          { serverId: 'srv-shared', sessionName: 'deck_shared_main', serverName: 'Partner Box', label: 'Shared', project: 'shared', agentType: 'codex-sdk', addedAt: 3 },
        ],
      },
      t: now,
    });
    syncedPrefs.get.mockImplementation(async (key: string) => (
      key === WORKSPACE_AGGREGATE_PREF_KEY ? { value: aggPrefPayload } : null
    ));
    localStorage.setItem(`rcc_sync_user-1:${WORKSPACE_AGGREGATE_PREF_KEY}`, aggPrefPayload);

    const { App } = await importApp();
    const view = render(<App />);
    try {
      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // 1. Same-server shortcut switching from button / terminal xterm onto chat tab focuses destination composer
      const sidebarBtn = screen.getByText('server-toggle-sidebar');
      sidebarBtn.focus();
      expect(document.activeElement).toBe(sidebarBtn);
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      const betaComposer = await screen.findByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(betaComposer));

      // Switching into a shell session tab (Ctrl+3) and terminal-view tab (Ctrl+4) MUST NOT steal focus into hidden/non-chat composer
      sidebarBtn.focus();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', code: 'Digit3', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_shell_brain').getAttribute('data-is-active')).toBe('true'));
      expect(document.activeElement).not.toBe(screen.getByTestId('pane-composer-deck_shell_brain'));

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '4', code: 'Digit4', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_term_brain').getAttribute('data-is-active')).toBe('true'));
      expect(document.activeElement).not.toBe(screen.getByTestId('pane-composer-deck_term_brain'));

      // Switching back from xterm textarea inside terminal tab to Alpha chat tab moves focus into Alpha composer
      const xtermWrap = document.createElement('div');
      xtermWrap.className = 'xterm';
      const xtermTa = document.createElement('textarea');
      xtermTa.className = 'xterm-helper-textarea';
      xtermWrap.appendChild(xtermTa);
      document.body.appendChild(xtermWrap);
      xtermTa.focus();
      act(() => {
        xtermTa.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));
      xtermWrap.remove();

      // 2. Safeguard: pressing Tab or clicking a .floating-panel right after a tab switch cancels focus guard
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(document.activeElement).toBe(betaComposer));
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
      });
      const floatingPanel = document.createElement('div');
      floatingPanel.className = 'floating-panel';
      const panelInput = document.createElement('input');
      floatingPanel.appendChild(panelInput);
      document.body.appendChild(floatingPanel);
      fireEvent.pointerDown(panelInput);
      panelInput.focus();
      act(() => {
        wsInstances[wsInstances.length - 1]?.emit({ type: 'session_list', sessions: srv1Sessions });
        window.dispatchEvent(new CustomEvent('supervision:task-pairs'));
      });
      expect(document.activeElement).toBe(panelInput);
      floatingPanel.remove();

      // 3. Aggregate Workspace: enter Workspace via Alt+I (serverPrev from srv-1), then cross-server async load drops focus when outgoing pane unmounts and recovers to Gamma composer
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
      const workspaceAlpha = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(workspaceAlpha));

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      // Outgoing srv-1 pane unmounted -> activeElement drops while srv-2 loads
      expect(document.activeElement).toBe(document.body);

      await act(async () => {
        resolveSrv2Sessions({ sessions: srv2Sessions });
      });
      const gammaComposer = await screen.findByTestId('pane-composer-deck_gamma_brain');
      await waitFor(() => expect(document.activeElement).toBe(gammaComposer));

      // Simulate transient async drop to body during WS session_list + supervision render -> guard reasserts to Gamma
      act(() => {
        gammaComposer.blur();
        (document.body as HTMLElement).focus();
        wsInstances[wsInstances.length - 1]?.emit({ type: 'session_list', sessions: srv2Sessions });
        window.dispatchEvent(new CustomEvent('supervision:task-pairs'));
      });
      await waitFor(() => expect(document.activeElement).toBe(gammaComposer));

      // 4. Aggregate Workspace -> Shared server async openSharedEntry focuses shared composer
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSharedOpen).toBeTypeOf('function'));
      await act(async () => {
        resolveSharedOpen(sharedOpenPayload);
      });
      const sharedComposer = await screen.findByTestId('pane-composer-deck_shared_main');
      await waitFor(() => expect(document.activeElement).toBe(sharedComposer));

      // 5. Quick A -> B -> C switch race: switch to srv-2 (deferred) then immediately Ctrl+1 back to srv-1; late B never steals from C
      deferSrv2 = true;
      deferShared = false;
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const backToAlpha = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(backToAlpha));
      await act(async () => {
        resolveSrv2Sessions({ sessions: srv2Sessions });
      });
      expect(document.activeElement).toBe(backToAlpha);
      // In Aggregate Workspace, previously visited srv-2/gamma stays mounted as an inactive resident pane
      // and late B resolution must never activate it or steal focus from C.
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      const gammaPaneAfterRace = screen.queryByTestId('session-pane-deck_gamma_brain');
      if (gammaPaneAfterRace) {
        expect(gammaPaneAfterRace.getAttribute('data-is-active')).toBe('false');
      }
    } finally {
      syncedPrefs.enabled = false;
      view.unmount();
    }
  }, 20_000);

  it('cancels deferred async navigation focus on pre-mount Tab, plain button click, or opening FileBrowser/Settings, while preserving pre-existing overlay recovery and re-enabling focus on next explicit switch', async () => {
    syncedPrefs.enabled = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const now = Date.now();
    let resolveSrv2Sessions: ((val: unknown) => void) | null = null;
    const srv1Sessions = [
      { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
      { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
    ];
    const srv2Sessions = [
      { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
    ];

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        const base = serverList().servers[0];
        return {
          servers: [
            base,
            { ...base, id: 'srv-2', name: 'Server Two' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') return { sessions: srv1Sessions };
      if (path === '/api/server/srv-2/sessions') {
        return await new Promise((resolve) => {
          resolveSrv2Sessions = resolve;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const aggPrefPayload = JSON.stringify({
      v: {
        version: 1,
        items: [
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'Alpha Server', label: 'Alpha', project: 'alpha', agentType: 'codex-sdk', addedAt: 1 },
          { serverId: 'srv-2', sessionName: 'deck_gamma_brain', serverName: 'Server Two', label: 'Gamma', project: 'gamma', agentType: 'codex-sdk', addedAt: 2 },
        ],
      },
      t: now,
    });
    syncedPrefs.get.mockImplementation(async (key: string) => (
      key === WORKSPACE_AGGREGATE_PREF_KEY ? { value: aggPrefPayload } : null
    ));
    localStorage.setItem(`rcc_sync_user-1:${WORKSPACE_AGGREGATE_PREF_KEY}`, aggPrefPayload);

    const { App } = await importApp();
    const view = render(<App />);
    try {
      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Enter Aggregate Workspace via Alt+i
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      const workspaceAlpha = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(workspaceAlpha));

      // 1. Pre-mount Tab + focusing plain sidebar button cancels deferred navigation focus across ref register, effect, and WS session_list
      resolveSrv2Sessions = null;
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      const sidebarBtn = screen.getByText('server-toggle-sidebar');
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
        sidebarBtn.focus();
      });
      expect(document.activeElement).toBe(sidebarBtn);

      await act(async () => {
        resolveSrv2Sessions!({ sessions: srv2Sessions });
      });
      await screen.findByTestId('pane-composer-deck_gamma_brain');
      act(() => {
        wsInstances[wsInstances.length - 1]?.emit({ type: 'session_list', sessions: srv2Sessions });
      });
      await new Promise((r) => setTimeout(r, 180));
      expect(document.activeElement).toBe(sidebarBtn);

      // Next explicit shortcut switch back to srv-1/alpha focuses normally
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const backToAlpha1 = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(backToAlpha1));

      // 2. Clicking a plain button before async mount cancels deferred focus; next switch still works
      resolveSrv2Sessions = null;
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      fireEvent.click(screen.getByText('server-toggle-sidebar'));
      const toggleAfterClick = screen.getByText('server-toggle-sidebar');
      toggleAfterClick.focus();
      expect(document.activeElement).toBe(toggleAfterClick);

      await act(async () => {
        resolveSrv2Sessions!({ sessions: srv2Sessions });
      });
      await screen.findByTestId('pane-composer-deck_gamma_brain');
      await new Promise((r) => setTimeout(r, 180));
      expect(document.activeElement).toBe(toggleAfterClick);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const backToAlpha2 = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(backToAlpha2));

      // 3. Opening FileBrowser after starting a tab switch cancels pending auto-focus even after FileBrowser closes
      fireEvent.click(screen.getByText('server-select-srv-1'));
      const alphaBeforeFb = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaBeforeFb));

      act(() => {
        fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
        fireEvent.click(screen.getByTitle('picker.files'));
      });
      expect(await screen.findByTestId('file-browser')).toBeTruthy();
      expect(document.activeElement).not.toBe(screen.getByTestId('pane-composer-deck_beta_brain'));

      const fbCloseBtn = screen.getByText('file-close');
      fbCloseBtn.focus();
      fireEvent.click(fbCloseBtn);
      await waitFor(() => expect(screen.queryByTestId('file-browser')).toBeNull());
      await new Promise((r) => setTimeout(r, 120));
      expect(document.activeElement).not.toBe(screen.getByTestId('pane-composer-deck_beta_brain'));

      // Re-enter Aggregate Workspace; next explicit switch focuses cleanly
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      const backToAlpha3 = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(backToAlpha3));

      // 4. Opening Settings after starting navigation cancels recovery even after Settings closes
      resolveSrv2Sessions = null;
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      act(() => {
        window.dispatchEvent(new CustomEvent('imcodes:open-settings'));
      });
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

      await act(async () => {
        resolveSrv2Sessions!({ sessions: srv2Sessions });
      });
      const gammaAfterSettings = await screen.findByTestId('pane-composer-deck_gamma_brain');
      const settingsBackBtn = screen.getByText('settings-back');
      settingsBackBtn.focus();
      fireEvent.click(settingsBackBtn);
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());
      await new Promise((r) => setTimeout(r, 120));
      expect(document.activeElement).not.toBe(gammaAfterSettings);

      // Next explicit switch out of Aggregate Workspace to same-server beta tab while FileBrowser was ALREADY open
      // recovers focus once when that pre-existing FileBrowser closes
      fireEvent.click(screen.getByText('server-select-srv-1'));
      fireEvent.click(await screen.findByText('tabs-select-deck_alpha_brain'));
      const alphaBeforePreFb = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaBeforePreFb));
      fireEvent.click(screen.getByTitle('picker.files'));
      expect(await screen.findByTestId('file-browser')).toBeTruthy();
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      fireEvent.click(screen.getByText('file-close'));
      await waitFor(() => expect(screen.queryByTestId('file-browser')).toBeNull());
      const betaAfterPreExistingFb = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(betaAfterPreExistingFb));

      // 5. Slow cross-server load (>2500ms reassert window):
      // (a) Without user cancellation, slow >2.5s hydration STILL focuses destination composer cleanly
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const alphaBeforeSlow = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaBeforeSlow));
      resolveSrv2Sessions = null;
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      expect(screen.queryByTestId('pane-composer-deck_gamma_brain')).toBeNull();
      await new Promise((r) => setTimeout(r, 2750));
      await act(async () => {
        resolveSrv2Sessions!({ sessions: srv2Sessions });
      });
      const slowGamma = await screen.findByTestId('pane-composer-deck_gamma_brain');
      await waitFor(() => expect(document.activeElement).toBe(slowGamma));

      // (b) Pressing Tab after >2500ms while a cold (unmounted) target is still pending mount cancels deferred focus,
      //     and subsequent explicit switch still focuses normally
      fireEvent.click(screen.getByText('server-select-srv-1'));
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true }));
      });
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const alphaBeforeSlowCancel = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaBeforeSlowCancel));

      resolveSrv2Sessions = null;
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      });
      await waitFor(() => expect(resolveSrv2Sessions).toBeTypeOf('function'));
      expect(screen.queryByTestId('pane-composer-deck_gamma_brain')).toBeNull();
      await new Promise((r) => setTimeout(r, 2750));

      const lateSidebarBtn = screen.getByText('server-toggle-sidebar');
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
        lateSidebarBtn.focus();
      });
      expect(document.activeElement).toBe(lateSidebarBtn);

      await act(async () => {
        resolveSrv2Sessions!({ sessions: srv2Sessions });
      });
      await screen.findByTestId('pane-composer-deck_gamma_brain');
      act(() => {
        wsInstances[wsInstances.length - 1]?.emit({ type: 'session_list', sessions: srv2Sessions });
      });
      await new Promise((r) => setTimeout(r, 180));
      expect(document.activeElement).toBe(lateSidebarBtn);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const alphaAfterSlowCancel = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaAfterSlowCancel));
    } finally {
      syncedPrefs.enabled = false;
      view.unmount();
    }
  }, 35_000);

  it('replays role onboarding from Settings and applies scoped supervisor defaults safely (device override, account scope, read-only, mode save rejection, and stale switch)', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const now = Date.now();
    const srv1Sessions = [
      { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
    ];
    const srv2Sessions = [
      { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
    ];
    const devicePool = {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5',
          agentType: 'codex-sdk',
          providerFamily: 'openai',
          runtimeType: 'transport',
          model: 'gpt-5',
          role: 'executor',
        }],
        controls: { maxConcurrency: 2, maxSpawned: 4, leaseMs: 60_000, changeBudget: 2, auditHeadroomPerProviderFamily: 1 },
      },
      economyTaskPool: {
        configs: [],
        controls: { maxConcurrency: 1, maxSpawned: 2, leaseMs: 60_000, changeBudget: 1, auditHeadroomPerProviderFamily: 0 },
      },
    };
    const accountDefaults = {
      backend: 'codex-sdk',
      model: 'gpt-5',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
      maxAutoContinueStreak: 2,
      maxAutoContinueTotal: 0,
      pairEngine: 'pairs',
      mode: 'supervised_audit',
      executionPools: devicePool,
    };
    const deviceDefaults = {
      ...accountDefaults,
      mode: undefined,
    };

    const getCalls: string[] = [];
    const putCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let currentDefaultsResponse: Record<string, unknown> = {
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    };
    let delayedResolve: ((value: Record<string, unknown>) => void) | null = null;
    let delayNextGet = false;

    apiFetchMock.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === '/api/auth/user/me') return { id: 'user-1', userId: 'user-1', username: 'alice', displayName: 'Alice', hasPassword: true };
      if (path === '/api/server') {
        const base = serverList().servers[0];
        return {
          servers: [
            { ...base, id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: now },
            { ...base, id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: now },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') return { sessions: srv1Sessions };
      if (path === '/api/server/srv-2/sessions') return { sessions: srv2Sessions };
      if (path === '/api/server/srv-1/sessions/deck_alpha_brain/supervision/defaults') {
        if (init?.method === 'PUT') {
          putCalls.push({ path, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
          return { ok: true };
        }
        getCalls.push(path);
        if (delayNextGet) {
          delayNextGet = false;
          return await new Promise((resolve) => { delayedResolve = resolve; });
        }
        return currentDefaultsResponse;
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    nonDevMockState.set('developer');

    const { App } = await importApp();
    const view = render(<App />);
    try {
      await screen.findByTestId('pane-composer-deck_alpha_brain');

      // 1. Device override active + Coding role -> updates device scope only, preserves pools.
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByTestId('settings-replay-guide-btn'));
      expect(await screen.findByTestId('onboarding-role-prompt')).toBeTruthy();

      fireEvent.click(screen.getByTestId('onboarding-role-developer'));
      await waitFor(() => {
        const guide = screen.getByTestId('mock-new-user-guide');
        expect(guide.getAttribute('data-open')).toBe('true');
        expect(guide.getAttribute('data-mode')).toBe('developer');
      });
      await waitFor(() => expect(putCalls).toHaveLength(1));
      expect(putCalls[0]!.path).toBe('/api/server/srv-1/sessions/deck_alpha_brain/supervision/defaults');
      expect(putCalls[0]!.body).toMatchObject({
        scope: 'device',
        deviceOverrideEnabled: true,
        defaults: {
          mode: 'supervised_audit',
          pairEngine: 'pairs',
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: { configs: devicePool.primaryDevelopmentPool.configs },
          },
        },
      });
      fireEvent.click(screen.getByText('guide-close'));

      // 2. Account scope writable + Daily Office + rejected non_developer_mode save ->
      //    still switches local mode & opens guide, zero unhandled rejections, account PUT omits deviceOverrideEnabled.
      putCalls.length = 0;
      currentDefaultsResponse = {
        defaults: accountDefaults,
        accountDefaults,
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        canEditAccountDefaults: true,
      };
      nonDevMockState.onSave = async () => { throw new Error('offline_pref_save'); };

      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByTestId('settings-replay-guide-btn'));
      fireEvent.click(await screen.findByTestId('onboarding-role-non-developer'));

      await waitFor(() => {
        const guide = screen.getByTestId('mock-new-user-guide');
        expect(guide.getAttribute('data-open')).toBe('true');
        expect(guide.getAttribute('data-mode')).toBe('non_developer');
      });
      await waitFor(() => expect(putCalls).toHaveLength(1));
      expect(putCalls[0]!.body.scope).toBe('account');
      expect(putCalls[0]!.body.deviceOverrideEnabled).toBeUndefined();
      expect((putCalls[0]!.body.defaults as Record<string, unknown>).mode).toBe('supervised');
      expect((putCalls[0]!.body.defaults as Record<string, unknown>).pairEngine).toBe('pairs');
      expect(unhandled).toHaveLength(0);
      nonDevMockState.onSave = null;
      fireEvent.click(screen.getByText('guide-close'));

      // 2b. Daily Office on already non-audit `supervised` account scope -> no-op (0 PUTs).
      putCalls.length = 0;
      currentDefaultsResponse = {
        defaults: { ...accountDefaults, mode: 'supervised' },
        accountDefaults: { ...accountDefaults, mode: 'supervised' },
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        canEditAccountDefaults: true,
      };
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByTestId('settings-replay-guide-btn'));
      fireEvent.click(await screen.findByTestId('onboarding-role-non-developer'));
      await new Promise((r) => setTimeout(r, 80));
      expect(putCalls).toHaveLength(0);
      fireEvent.click(screen.getByText('guide-close'));

      // 2c. Coding on already-audited `pairEngine: 'legacy'` account scope -> no-op (0 PUTs).
      currentDefaultsResponse = {
        defaults: { ...accountDefaults, pairEngine: 'legacy', mode: 'supervised_audit' },
        accountDefaults: { ...accountDefaults, pairEngine: 'legacy', mode: 'supervised_audit' },
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        canEditAccountDefaults: true,
      };
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByTestId('settings-replay-guide-btn'));
      fireEvent.click(await screen.findByTestId('onboarding-role-developer'));
      await new Promise((r) => setTimeout(r, 80));
      expect(putCalls).toHaveLength(0);
      fireEvent.click(screen.getByText('guide-close'));

      // 3. Read-only account scope -> skips PUT cleanly.
      putCalls.length = 0;
      currentDefaultsResponse = {
        defaults: accountDefaults,
        accountDefaults,
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        canEditAccountDefaults: false,
      };
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByTestId('settings-replay-guide-btn'));
      fireEvent.click(await screen.findByTestId('onboarding-role-developer'));
      await new Promise((r) => setTimeout(r, 80));
      expect(putCalls).toHaveLength(0);
      fireEvent.click(screen.getByText('guide-close'));

      // 4. Slow GET resolves after switching server A -> B -> A -> still stale, skips PUT cleanly.
      currentDefaultsResponse = {
        defaults: deviceDefaults,
        accountDefaults,
        deviceDefaults,
        deviceOverrideEnabled: true,
        effectiveScope: 'device',
        canEditAccountDefaults: true,
      };
      delayNextGet = true;
      delayedResolve = null;
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByTestId('settings-replay-guide-btn'));
      fireEvent.click(await screen.findByTestId('onboarding-role-developer'));
      await waitFor(() => expect(delayedResolve).toBeTypeOf('function'));
      // Switch A -> B -> A without re-selecting role while the delayed GET is still in flight.
      fireEvent.click(screen.getByTestId('server-icon-srv-2'));
      await screen.findByTestId('pane-composer-deck_gamma_brain');
      fireEvent.click(screen.getByTestId('server-icon-srv-1'));
      await screen.findByTestId('pane-composer-deck_alpha_brain');
      await act(async () => {
        delayedResolve!(currentDefaultsResponse);
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(putCalls).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      nonDevMockState.onSave = null;
      nonDevMockState.set('developer');
      view.unmount();
    }
  }, 20_000);

  it('minimizes CloudDocs and multiple file previews to the right-edge dock, preserves mode on reopen dedupe, closes single entry, and clears all on account switch', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const view = render(<App />);
    try {
      const desktopCloudBtn = await screen.findByTestId('desktop-cloud-docs-btn');

      // Open CloudDocs and minimize it to the right-edge dock
      fireEvent.click(desktopCloudBtn);
      const cloudPanel = await screen.findByTestId('floating-panel-cloud-docs');
      expect(cloudPanel.getAttribute('data-minimized')).toBe('false');
      expect(screen.queryByTestId('minimized-doc-dock')).toBeNull();

      fireEvent.click(screen.getByTestId('floating-mock-min-cloud-docs'));
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-cloud-docs').getAttribute('data-minimized')).toBe('true');
      });
      expect(screen.getByTestId('floating-panel-cloud-docs')).toBe(cloudPanel);
      expect(desktopCloudBtn.getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByTestId('minimized-doc-dock')).toBeTruthy();
      expect(screen.getByTestId('minimized-doc-dock-item-cloud-docs')).toBeTruthy();

      // Open doc A, switch it to html-render mode, and minimize it
      fireEvent.click(screen.getAllByText('pane-preview-doc-a')[0]);
      const filePanelA = await screen.findByTestId('floating-panel-file-preview');
      expect(filePanelA.getAttribute('data-minimized')).toBe('false');
      fireEvent.click(screen.getByTestId('file-preview-set-html-render-alpha.html'));
      await waitFor(() => {
        expect(filePanelA.querySelector('[data-testid="file-browser-preview"]')?.getAttribute('data-preview-mode')).toBe('html-render');
      });
      fireEvent.click(screen.getByTestId('floating-mock-min-file-preview'));
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-file-preview').getAttribute('data-minimized')).toBe('true');
      });

      // Open doc B while CloudDocs and doc A stay minimized, then minimize doc B
      fireEvent.click(screen.getAllByText('pane-preview-doc-b')[0]);
      const filePanelB = await screen.findByTestId('floating-panel-file-preview-2');
      expect(filePanelB.getAttribute('data-minimized')).toBe('false');
      expect(screen.getByTestId('minimized-doc-dock').querySelectorAll('.minimized-doc-dock-item')).toHaveLength(2);

      fireEvent.click(screen.getByTestId('floating-mock-min-file-preview-2'));
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-file-preview-2').getAttribute('data-minimized')).toBe('true');
      });
      expect(screen.getByTestId('minimized-doc-dock').querySelectorAll('.minimized-doc-dock-item')).toHaveLength(3);

      // Reopen doc A from chat-style default source/loading link -> deduplicates and preserves html-render mode + exact instance
      fireEvent.click(screen.getAllByText('pane-preview-doc-a')[0]);
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-file-preview').getAttribute('data-minimized')).toBe('false');
      });
      expect(screen.getByTestId('floating-panel-file-preview')).toBe(filePanelA);
      expect(filePanelA.querySelector('[data-testid="file-browser-preview"]')?.getAttribute('data-preview-mode')).toBe('html-render');
      expect(screen.getByTestId('minimized-doc-dock').querySelectorAll('.minimized-doc-dock-item')).toHaveLength(2);

      // Close ONLY doc B from the dock -> doc A and CloudDocs stay intact
      const betaClose = screen.getAllByRole('button').find((btn) =>
        (btn.getAttribute('data-testid') ?? '').includes('/repo/docs/beta.md')
        && (btn.getAttribute('data-testid') ?? '').startsWith('minimized-doc-dock-close-'),
      );
      expect(betaClose).toBeTruthy();
      fireEvent.click(betaClose!);
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-file-preview-2')).toBeNull();
      });
      expect(screen.getByTestId('floating-panel-file-preview')).toBe(filePanelA);
      expect(screen.getByTestId('minimized-doc-dock').querySelectorAll('.minimized-doc-dock-item')).toHaveLength(1);

      // Restore CloudDocs from the dock -> preserves the exact same mounted panel instance
      fireEvent.click(screen.getByTestId('minimized-doc-dock-restore-cloud-docs'));
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-cloud-docs').getAttribute('data-minimized')).toBe('false');
      });
      expect(screen.getByTestId('floating-panel-cloud-docs')).toBe(cloudPanel);
      expect(desktopCloudBtn.getAttribute('aria-pressed')).toBe('true');

      // Minimize both again, then switch accounts -> ALL minimized previews cleared cleanly
      fireEvent.click(screen.getByTestId('floating-mock-min-cloud-docs'));
      fireEvent.click(screen.getByTestId('floating-mock-min-file-preview'));
      await waitFor(() => {
        expect(screen.getByTestId('minimized-doc-dock').querySelectorAll('.minimized-doc-dock-item')).toHaveLength(2);
      });

      await act(async () => {
        window.dispatchEvent(new Event('imcodes:account-changed'));
      });
      await waitFor(() => {
        expect(screen.queryByTestId('minimized-doc-dock')).toBeNull();
        expect(screen.queryByTestId('floating-panel-cloud-docs')).toBeNull();
        expect(screen.queryByTestId('floating-panel-file-preview')).toBeNull();
      });
    } finally {
      view.unmount();
    }
  }, 20_000);

  it('keeps minimized CloudDocs mounted and restores it visibly on mobile even when a MachineTerminal tab exists', async () => {
    const prevUa = navigator.userAgent;
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const view = render(<App />);
    try {
      // Open CloudDocs and minimize it
      const mobileCloudBtn = await screen.findByTestId('mobile-cloud-docs-btn');
      fireEvent.click(mobileCloudBtn);
      const cloudPanel = await screen.findByTestId('floating-panel-cloud-docs');
      fireEvent.click(screen.getByTestId('floating-mock-min-cloud-docs'));
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-cloud-docs').getAttribute('data-minimized')).toBe('true');
      });

      // Open ControlledNodes on mobile via file-open-node-groups, then open MachineTerminal
      fireEvent.click(screen.getAllByText('pane-preview-upload')[0]);
      const openNodeGroupsBtn = await screen.findByText('file-open-node-groups');
      fireEvent.click(openNodeGroupsBtn);
      fireEvent.click(screen.getByText('file-close'));
      const openTermBtn = await screen.findByText('controlled-nodes-terminal');
      fireEvent.click(openTermBtn);
      await screen.findByTestId('machine-terminal-panel');
      expect(screen.getByText('machine-terminal-minimized:false')).toBeTruthy();

      // Restore CloudDocs -> original panel instance stays mounted and becomes visible immediately, and MachineTerminal minimizes
      fireEvent.click(screen.getByTestId('minimized-doc-dock-restore-cloud-docs'));
      await waitFor(() => {
        expect(screen.getByTestId('floating-panel-cloud-docs').getAttribute('data-minimized')).toBe('false');
      });
      expect(screen.getByTestId('floating-panel-cloud-docs')).toBe(cloudPanel);
      expect(screen.getByText('machine-terminal-minimized:true')).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prevUa });
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth });
      view.unmount();
    }
  }, 20_000);

  it('triggers checkForOtaUpdate() after selecting a server and renders OTA ready banner on native LoginPage (!auth)', async () => {
    nativeState.value = true;
    localStorage.clear();
    getServerUrlMock.mockResolvedValue(null);
    getAuthKeyMock.mockResolvedValue(null);

    const checkForOtaUpdateMock = vi.fn(async () => undefined);
    const setPredicateMock = vi.fn();
    vi.doMock('../src/update-manager.js', () => ({
      OTA_UPDATE_READY_EVENT: 'imcodes:ota-update-ready',
      initUpdateManager: vi.fn(async () => undefined),
      checkForUpdate: vi.fn(async () => undefined),
      checkForOtaUpdate: checkForOtaUpdateMock,
      setPreLoginAutoApplyOtaPredicate: setPredicateMock,
      applyPendingOtaUpdate: vi.fn(async () => false),
      getPendingOtaUpdateReady: vi.fn(() => null),
    }));

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);

      // Initially on ServerSetupPage (no server URL)
      const setupBtn = await screen.findByText('server-setup-page');
      fireEvent.click(setupBtn);

      // Transitions to LoginPage (!auth) and triggers checkForOtaUpdate() after connect settles
      await waitFor(() => expect(checkForOtaUpdateMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(setPredicateMock).toHaveBeenCalled());
      expect(screen.getByText('login-page')).toBeTruthy();

      // OTA_UPDATE_READY_EVENT renders the update banner right on LoginPage
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 33, origin: 'https://new-server.example' },
        }));
      });
      expect(await screen.findByText('pc_app_update.restart_and_update')).toBeTruthy();

      // Null invalidation removes the banner cleanly
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', { detail: null }));
      });
      await waitFor(() => expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull());
    } finally {
      view?.unmount();
      vi.doUnmock('../src/update-manager.js');
    }
  }, 20_000);

  it('keeps preLoginAutoApplyOtaPredicate false during cold-start credential /me verification even after serverUrl is set', async () => {
    nativeState.value = true;
    localStorage.clear();
    getServerUrlMock.mockResolvedValue('https://srv-startup.example');
    getAuthKeyMock.mockResolvedValue('stored-startup-key');

    let capturedPredicate: (() => boolean) | null = null;
    let resolveMe!: (value: unknown) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => { resolveMe = resolve; });
      }
      return Promise.resolve({});
    });

    vi.doMock('../src/update-manager.js', () => ({
      OTA_UPDATE_READY_EVENT: 'imcodes:ota-update-ready',
      initUpdateManager: vi.fn(async () => undefined),
      checkForUpdate: vi.fn(async () => undefined),
      checkForOtaUpdate: vi.fn(async () => undefined),
      setPreLoginAutoApplyOtaPredicate: vi.fn((fn: (() => boolean) | null) => {
        capturedPredicate = fn;
      }),
      applyPendingOtaUpdate: vi.fn(async () => false),
      getPendingOtaUpdateReady: vi.fn(() => null),
    }));

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);

      await waitFor(() => expect(capturedPredicate).toBeTypeOf('function'));
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me', expect.anything()));
      // serverUrl is already published and /me is in flight; LoginPage is NOT mounted -> MUST be false!
      expect(capturedPredicate!()).toBe(false);

      // Even if /me resolves to 401 and lands on LoginPage, predicate turns true ONLY once idle LoginPage mounts.
      resolveMe({ id: 'user-startup' });
      await waitFor(() => expect(capturedPredicate!()).toBe(false));
    } finally {
      view?.unmount();
      vi.doUnmock('../src/update-manager.js');
    }
  }, 20_000);

  it('auto-applies an already-downloaded cold-start OTA update once the idle LoginPage first becomes ready without re-downloading', async () => {
    nativeState.value = true;
    localStorage.clear();
    let resolveServerUrl!: (url: string | null) => void;
    getServerUrlMock.mockImplementation(() => new Promise((resolve) => { resolveServerUrl = resolve; }));
    getAuthKeyMock.mockResolvedValue(null);

    const checkForOtaUpdateMock = vi.fn(async () => undefined);
    const applyPendingOtaUpdateMock = vi.fn(async () => true);
    const pendingReady = { version: 99, origin: 'https://srv-cold-pending.example' };
    let capturedPredicate: (() => boolean) | null = null;

    vi.doMock('../src/update-manager.js', () => ({
      OTA_UPDATE_READY_EVENT: 'imcodes:ota-update-ready',
      initUpdateManager: vi.fn(async () => undefined),
      checkForUpdate: vi.fn(async () => undefined),
      checkForOtaUpdate: checkForOtaUpdateMock,
      normalizeServerOrigin: (url: string) => new URL(url).origin,
      setPreLoginAutoApplyOtaPredicate: vi.fn((fn: (() => boolean) | null) => {
        capturedPredicate = fn;
      }),
      applyPendingOtaUpdate: applyPendingOtaUpdateMock,
      getPendingOtaUpdateReady: vi.fn(() => pendingReady),
    }));

    let view: ReturnType<typeof render> | null = null;
    try {
      const { App } = await importApp();
      view = render(<App />);

      await waitFor(() => expect(capturedPredicate).toBeTypeOf('function'));
      // While cold-start probe is still pending (LoginPage not mounted), MUST NOT auto-apply
      expect(capturedPredicate!()).toBe(false);
      expect(applyPendingOtaUpdateMock).not.toHaveBeenCalled();

      // Probe finishes with saved serverUrl and no stored credentials -> idle LoginPage mounts in foreground
      resolveServerUrl('https://srv-cold-pending.example');
      await screen.findByText('login-page');
      await waitFor(() => {
        expect(applyPendingOtaUpdateMock).toHaveBeenCalledTimes(1);
      });
      expect(applyPendingOtaUpdateMock).toHaveBeenCalledWith({ requirePreLoginAutoApply: true });
      expect(capturedPredicate!()).toBe(true);
      // Must reuse the already-downloaded bundle without triggering a fresh check/download
      expect(checkForOtaUpdateMock).not.toHaveBeenCalled();
    } finally {
      view?.unmount();
      vi.doUnmock('../src/update-manager.js');
    }
  }, 20_000);

  it('quick-collab capsule clicks inside real App open same-server sub-window, switch cross-server main & sub-session, and toast on known-offline server', async () => {
    const { ChatView } = await import('../src/components/ChatView.js');
    mutableState.inlineAskChatView = ChatView;
    const now = Date.now();
    mutableState.inlineAskFixtureEvents = [
      {
        eventId: 'evt-qc-nav',
        sessionId: 'deck_alpha_brain',
        ts: now,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'quick_collab.outbound',
        payload: {
          correlationId: 'corr-nav',
          originServerId: 'srv-1',
          originSessionKey: 'deck_alpha_brain',
          displayText: 'check all targets',
          body: 'check all targets',
          targets: [
            { messageId: 'm1', serverId: 'srv-1', sessionKey: 'deck_sub_w1', kind: 'sub', alias: 'LocalSub', status: 'delivered' },
            { messageId: 'm2', serverId: 'srv-2', sessionKey: 'deck_ops_brain', kind: 'main', alias: 'RemoteMain', status: 'delivered' },
            { messageId: 'm3', serverId: 'srv-2', sessionKey: 'deck_sub_w2', kind: 'sub', alias: 'RemoteSub', status: 'delivered' },
            { messageId: 'm4', serverId: 'srv-off', sessionKey: 'deck_off_brain', kind: 'main', alias: 'OfflineSrv', status: 'queued' },
          ],
          createdAt: now,
        },
      },
    ];

    const subSrv1 = { id: 'w1', sessionName: 'deck_sub_w1', parentSession: 'deck_alpha_brain', label: 'LocalSub', agentType: 'codex', state: 'idle', runtimeType: 'process', closedAt: null };
    const subSrv2 = { id: 'w2', sessionName: 'deck_sub_w2', parentSession: 'deck_ops_brain', label: 'RemoteSub', agentType: 'codex', state: 'idle', runtimeType: 'process', closedAt: null };
    useSubSessionsState.subSessions = [subSrv1];
    useSubSessionsState.visibleSubSessions = [subSrv1];
    useSubSessionsState.loadedServerId = 'srv-1';

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        const base = serverList().servers[0];
        return {
          servers: [
            { ...base, id: 'srv-1', name: 'AlphaSrv', status: 'online', lastHeartbeatAt: now },
            { ...base, id: 'srv-2', name: 'BravoSrv', status: 'online', lastHeartbeatAt: now },
            { ...base, id: 'srv-off', name: 'OfflineSrvBox', status: 'offline', lastHeartbeatAt: 1000 },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return { sessions: sessionList().sessions.map((s) => ({ ...s, runtime_type: 'transport' })) };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [{ name: 'deck_ops_brain', project: 'ops', role: 'brain', agentType: 'claude-code', state: 'idle', runtime_type: 'transport' }],
        };
      }
      if (path === '/api/server/srv-1/sub-sessions') {
        return { subSessions: [subSrv1] };
      }
      if (path === '/api/server/srv-2/sub-sessions') {
        return { subSessions: [subSrv2] };
      }
      return {};
    });

    try {
      const { App } = await importApp();
      render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');

      const clickChip = async (serverId: string, sessionKey: string) => {
        const chip = await waitFor(() => {
          const el = document.querySelector(
            `[data-testid="chat-quick-collab-chip"][data-quick-collab-server-id="${serverId}"][data-quick-collab-session-key="${sessionKey}"]`,
          ) as HTMLButtonElement | null;
          expect(el).not.toBeNull();
          return el!;
        });
        fireEvent.click(chip);
      };

      // 1. Same-server sub-session capsule -> opens sub-session window w1
      await clickChip('srv-1', 'deck_sub_w1');
      expect(await screen.findByTestId('sub-session-window-w1')).toBeTruthy();

      // 2. Known-but-offline server capsule -> shows unavailable toast, stays on srv-1
      await clickChip('srv-off', 'deck_off_brain');
      await waitFor(() => {
        expect(document.body.textContent ?? '').toContain('collab.card.server_unavailable');
      });
      expect(localStorage.getItem('rcc_server')).toBe('srv-1');

      // 3. Cross-server main session capsule -> switches server to srv-2 and activates deck_ops_brain
      useSubSessionsState.subSessions = [subSrv2];
      useSubSessionsState.visibleSubSessions = [subSrv2];
      useSubSessionsState.loadedServerId = 'srv-2';
      await clickChip('srv-2', 'deck_ops_brain');
      await waitFor(() => {
        expect(localStorage.getItem('rcc_server')).toBe('srv-2');
        expect(screen.getByTestId('session-pane-deck_ops_brain').getAttribute('data-is-active')).toBe('true');
      });

      // 4. Cross-server sub-session capsule -> opens sub-session window w2 on srv-2
      await clickChip('srv-2', 'deck_sub_w2');
      expect(await screen.findByTestId('sub-session-window-w2')).toBeTruthy();
    } finally {
      mutableState.inlineAskChatView = null;
      mutableState.inlineAskFixtureEvents = null;
    }
  }, 20_000);

});
