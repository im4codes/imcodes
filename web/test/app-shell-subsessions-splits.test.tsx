/**
 * @vitest-environment jsdom
 */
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
import { readStylesheetWithImports } from './helpers/read-css.js';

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

describe('App shell keyboard shortcuts (touch nav, deep links, Pro & splash)', () => {
  beforeEach(() => setupKeyboardShortcutsBeforeEach());

  it('shows pinch onboarding hint while tasks are running on touch devices, toggles Task Mode on two-finger pinch, and hides hint permanently after use', async () => {
    const origUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone', configurable: true });
    (window as { ontouchstart?: unknown }).ontouchstart = null;
    auditI18nKeys['taskMode.pinch_hint'] = 'Pinch in for Task Mode';

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { PINCH_TASK_MODE_HINT_USED_KEY } = await import('../src/task-mode-pinch-gesture.js');
    const { App } = await importApp();
    const view = render(<App />);

    try {
    // Before any task is running, onboarding hint is not shown
    await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull();

    // Once a task/session is running, hint appears automatically on touch viewports
    const ws = await getActiveWsClient();
    await act(async () => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'deck_alpha_brain',
          project: 'Alpha',
          role: 'brain',
          agentType: 'codex-sdk',
          runtimeType: 'process',
          state: 'running',
        }],
      });
    });

    const hintEl = await screen.findByTestId('pinch-task-mode-hint');
    expect(hintEl).toBeTruthy();
    expect(hintEl.getAttribute('data-hint-mode')).toBe('pinch');
    expect(hintEl.querySelector('.pinch-task-mode-hint-finger')).toBeTruthy();
    expect(hintEl.textContent).toContain('Pinch in for Task Mode');

    // Helper dispatching realistic staged touch sequence (separating pinch move from final touchend so unmounts occur mid-touch)
    const dispatchPinchMove = async (target: Element) => {
      await act(async () => {
        const start1 = new Event('touchstart', { bubbles: true, cancelable: true });
        Object.defineProperty(start1, 'touches', {
          configurable: true,
          value: [{ identifier: 1, clientX: 60, clientY: 220, target }],
        });
        Object.defineProperty(start1, 'changedTouches', {
          configurable: true,
          value: [{ identifier: 1, clientX: 60, clientY: 220, target }],
        });
        target.dispatchEvent(start1);

        const start2 = new Event('touchstart', { bubbles: true, cancelable: true });
        Object.defineProperty(start2, 'touches', {
          configurable: true,
          value: [
            { identifier: 1, clientX: 60, clientY: 220, target },
            { identifier: 2, clientX: 260, clientY: 220, target },
          ],
        });
        Object.defineProperty(start2, 'changedTouches', {
          configurable: true,
          value: [{ identifier: 2, clientX: 260, clientY: 220, target }],
        });
        target.dispatchEvent(start2);

        const moveEv = new Event('touchmove', { bubbles: true, cancelable: true });
        Object.defineProperty(moveEv, 'touches', {
          configurable: true,
          value: [
            { identifier: 1, clientX: 130, clientY: 220, target },
            { identifier: 2, clientX: 190, clientY: 220, target },
          ],
        });
        target.dispatchEvent(moveEv);
      });
    };
    const dispatchRelease = async (target: Element) => {
      await act(async () => {
        const end1 = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(end1, 'touches', {
          configurable: true,
          value: [{ identifier: 2, clientX: 190, clientY: 220, target }],
        });
        target.dispatchEvent(end1);

        const end2 = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(end2, 'touches', { configurable: true, value: [] });
        target.dispatchEvent(end2);
      });
    };

    const workspaceTarget = view.container.firstElementChild ?? view.container;
    const layoutEl = view.container.querySelector('.layout') as HTMLElement;
    expect(layoutEl).toBeTruthy();

    // Partial inward pinch updates --pinch-task-progress, .is-pinching-task-mode, and unarmed Trigger Point HUD cleanly, then early lift resets without switching
    await act(async () => {
      const s1 = new Event('touchstart', { bubbles: true, cancelable: true });
      Object.defineProperty(s1, 'touches', { configurable: true, value: [{ identifier: 1, clientX: 60, clientY: 220, target: workspaceTarget }] });
      Object.defineProperty(s1, 'changedTouches', { configurable: true, value: [{ identifier: 1, clientX: 60, clientY: 220, target: workspaceTarget }] });
      workspaceTarget.dispatchEvent(s1);

      const s2 = new Event('touchstart', { bubbles: true, cancelable: true });
      Object.defineProperty(s2, 'touches', {
        configurable: true,
        value: [
          { identifier: 1, clientX: 60, clientY: 220, target: workspaceTarget },
          { identifier: 2, clientX: 260, clientY: 220, target: workspaceTarget },
        ],
      });
      Object.defineProperty(s2, 'changedTouches', { configurable: true, value: [{ identifier: 2, clientX: 260, clientY: 220, target: workspaceTarget }] });
      workspaceTarget.dispatchEvent(s2);

      const partialMove = new Event('touchmove', { bubbles: true, cancelable: true });
      Object.defineProperty(partialMove, 'touches', {
        configurable: true,
        value: [
          { identifier: 1, clientX: 80, clientY: 220, target: workspaceTarget },
          { identifier: 2, clientX: 240, clientY: 220, target: workspaceTarget },
        ],
      });
      workspaceTarget.dispatchEvent(partialMove);
    });
    expect(layoutEl.classList.contains('is-pinching-task-mode')).toBe(true);
    expect(Number(layoutEl.style.getPropertyValue('--pinch-task-progress'))).toBeGreaterThan(0);
    expect(layoutEl.style.getPropertyValue('--pinch-origin-x')).toMatch(/%$/);
    const unarmedIndicator = await screen.findByTestId('pinch-task-mode-indicator');
    expect(unarmedIndicator.getAttribute('data-armed')).toBe('false');
    expect(unarmedIndicator.classList.contains('is-armed')).toBe(false);
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
    await dispatchRelease(workspaceTarget);
    expect(layoutEl.classList.contains('is-pinching-task-mode')).toBe(false);
    expect(layoutEl.style.getPropertyValue('--pinch-task-progress')).toBe('');
    expect(screen.queryByTestId('pinch-task-mode-indicator')).toBeNull();
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

    // Full deliberate pinch arms HUD (does not toggle until finger release), then release opens Task Mode
    await dispatchPinchMove(workspaceTarget);
    const armedIndicator = await screen.findByTestId('pinch-task-mode-indicator');
    expect(armedIndicator.getAttribute('data-armed')).toBe('true');
    expect(armedIndicator.classList.contains('is-armed')).toBe(true);
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
    await dispatchRelease(workspaceTarget);
    const taskModeOverlay = await screen.findByTestId('global-task-mode-overlay');
    expect(taskModeOverlay).toBeTruthy();
    expect(layoutEl.classList.contains('is-pinching-task-mode')).toBe(false);
    expect(layoutEl.style.getPropertyValue('--pinch-task-progress')).toBe('');
    expect(layoutEl.style.getPropertyValue('--task-mode-pinch-origin-x')).toMatch(/%$/);
    expect(screen.queryByTestId('pinch-task-mode-indicator')).toBeNull();
    expect(localStorage.getItem(PINCH_TASK_MODE_HINT_USED_KEY)).toBe('1');
    await waitFor(() => expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull());

    // Open real Add/Dispatch modal inside Task Mode: pinching its backdrop or header must NOT exit Task Mode
    fireEvent.click(await screen.findByTestId('task-mode-add-brain-btn'));
    const addBackdrop = await screen.findByTestId('task-mode-add-backdrop');
    const addModal = await screen.findByTestId('task-mode-add-modal');
    const addHeader = addModal.querySelector('.global-task-composer-header') ?? addModal;
    await dispatchPinchMove(addBackdrop);
    expect(screen.queryByTestId('pinch-task-mode-indicator')).toBeNull();
    await dispatchRelease(addBackdrop);
    await dispatchPinchMove(addHeader);
    expect(screen.queryByTestId('pinch-task-mode-indicator')).toBeNull();
    await dispatchRelease(addHeader);
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeTruthy();

    // Close modal, then pinch-in inside Task Mode: HUD arms, then lifting 1st finger unmounts overlay before 2nd touchend fires on detached overlay
    const closeBtn = addModal.querySelector('.global-task-modal-close') as HTMLButtonElement;
    fireEvent.click(closeBtn);
    await waitFor(() => expect(screen.queryByTestId('task-mode-add-modal')).toBeNull());

    await dispatchPinchMove(taskModeOverlay);
    const exitArmedIndicator = await screen.findByTestId('pinch-task-mode-indicator');
    expect(exitArmedIndicator.getAttribute('data-armed')).toBe('true');
    await act(async () => {
      const end1 = new Event('touchend', { bubbles: true, cancelable: true });
      Object.defineProperty(end1, 'touches', {
        configurable: true,
        value: [{ identifier: 2, clientX: 190, clientY: 220, target: taskModeOverlay }],
      });
      taskModeOverlay.dispatchEvent(end1);
    });
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    expect(taskModeOverlay.isConnected).toBe(false);
    expect(screen.queryByTestId('pinch-task-mode-indicator')).toBeNull();
    expect(layoutEl.classList.contains('is-pinch-returning-task-mode')).toBe(true);
    await waitFor(() => expect(layoutEl.classList.contains('is-pinch-returning-task-mode')).toBe(false));
    // Browser delivers final touchend solely to the detached overlay target
    await act(async () => {
      const end2 = new Event('touchend', { bubbles: true, cancelable: true });
      Object.defineProperty(end2, 'touches', { configurable: true, value: [] });
      taskModeOverlay.dispatchEvent(end2);
    });
    expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull();

    // Immediately starting a fresh two-finger pinch + release on Workspace must re-open Task Mode (no stale latch!)
    await dispatchPinchMove(workspaceTarget);
    await dispatchRelease(workspaceTarget);
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    view.unmount();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUserAgent, configurable: true });
      globalTaskModeStore.clearSessionState();
      delete (window as { ontouchstart?: unknown }).ontouchstart;
      localStorage.removeItem(PINCH_TASK_MODE_HINT_USED_KEY);
    }
  }, 20000);

  it('shows PC shortcut onboarding hint instead of pinch hint on coarse touchscreen Windows PCs, respects custom and unbound overrides, and dismisses permanently on shortcut', async () => {
    const origUserAgent = navigator.userAgent;
    const origPlatformDescriptor = Object.getOwnPropertyDescriptor(navigator, 'platform');
    const origMaxTouchPointsDescriptor = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
      configurable: true,
    });
    Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 10, configurable: true });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
    (window as { ontouchstart?: unknown }).ontouchstart = null;
    auditI18nKeys['taskMode.shortcut_hint'] = 'Press {{shortcut}} for Task Mode';

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { PINCH_TASK_MODE_HINT_USED_KEY } = await import('../src/task-mode-pinch-gesture.js');
    const { App } = await importApp();
    const view = render(<App />);

    try {
      await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull();

      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: [{
            name: 'deck_alpha_brain',
            project: 'Alpha',
            role: 'brain',
            agentType: 'codex-sdk',
            runtimeType: 'process',
            state: 'running',
          }],
        });
      });

      const hintEl = await screen.findByTestId('pinch-task-mode-hint');
      expect(hintEl.getAttribute('data-hint-mode')).toBe('shortcut');
      expect(hintEl.querySelector('.pinch-task-mode-hint-finger')).toBeNull();
      expect(hintEl.textContent).not.toContain('Pinch');
      expect(hintEl.textContent).toContain('Press');
      expect(hintEl.textContent).toContain('for Task Mode');
      const getCaps = () => Array.from(screen.getByTestId('pinch-task-mode-hint-keys').querySelectorAll('kbd')).map((el) => el.textContent);
      expect(getCaps()).toEqual(['Ctrl', 'Shift', 'T']);
      expect(hintEl.getAttribute('aria-label')).toBe('Press Ctrl+Shift+T for Task Mode');

      // Custom primary override updates displayed keycaps
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-toggle-task-mode-alt-t'));
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(getCaps()).toEqual(['Alt', 'T']));

      // Secondary-only binding falls back to secondary slot
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-toggle-task-mode-secondary-only'));
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(getCaps()).toEqual(['Ctrl', 'Alt', 'T']));

      // Both primary and secondary explicitly unbound -> hides PC hint cleanly
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-toggle-task-mode-unbound'));
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull());

      // Restore Alt+t binding -> hint reappears, then pressing Alt+t toggles Task Mode and dismisses permanently
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-toggle-task-mode-alt-t'));
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(getCaps()).toEqual(['Alt', 'T']));

      const toggleShortcutEvt = new KeyboardEvent('keydown', {
        key: 't',
        code: 'KeyT',
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(toggleShortcutEvt);
      expect(toggleShortcutEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy());
      expect(localStorage.getItem(PINCH_TASK_MODE_HINT_USED_KEY)).toBe('1');
      await waitFor(() => expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull());

      // Closing Task Mode keeps the shortcut hint permanently dismissed
      const exitShortcutEvt = new KeyboardEvent('keydown', {
        key: 't',
        code: 'KeyT',
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(exitShortcutEvt);
      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
      expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUserAgent, configurable: true });
      if (origPlatformDescriptor) {
        Object.defineProperty(navigator, 'platform', origPlatformDescriptor);
      } else {
        delete (navigator as { platform?: string }).platform;
      }
      if (origMaxTouchPointsDescriptor) {
        Object.defineProperty(navigator, 'maxTouchPoints', origMaxTouchPointsDescriptor);
      } else {
        delete (navigator as { maxTouchPoints?: number }).maxTouchPoints;
      }
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });
      delete (window as { ontouchstart?: unknown }).ontouchstart;
      globalTaskModeStore.clearSessionState();
      localStorage.removeItem(PINCH_TASK_MODE_HINT_USED_KEY);
      view.unmount();
    }
  }, 20000);

  it('shows PC shortcut onboarding hint and keeps Ctrl+Shift+T active in coarse-pointer Electron PC App, and dismisses permanently when clicked', async () => {
    const origMaxTouchPointsDescriptor = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    const origMatchMedia = window.matchMedia;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { isElectron: true };
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 10, configurable: true });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
    auditI18nKeys['taskMode.shortcut_hint'] = 'Press {{shortcut}} for Task Mode';
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { PINCH_TASK_MODE_HINT_USED_KEY } = await import('../src/task-mode-pinch-gesture.js');
    const { App } = await importApp();
    const view = render(<App />);

    try {
      await screen.findByTestId('session-pane-deck_alpha_brain');
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: [{
            name: 'deck_alpha_brain',
            project: 'Alpha',
            role: 'brain',
            agentType: 'codex-sdk',
            runtimeType: 'process',
            state: 'running',
          }],
        });
      });
      const hint = await screen.findByTestId('pinch-task-mode-hint');
      expect(hint.getAttribute('data-hint-mode')).toBe('shortcut');
      expect(hint.querySelector('.pinch-task-mode-hint-finger')).toBeNull();
      fireEvent.click(hint);
      await waitFor(() => expect(screen.queryByTestId('pinch-task-mode-hint')).toBeNull());
      expect(localStorage.getItem(PINCH_TASK_MODE_HINT_USED_KEY)).toBe('1');

      // Ctrl+Shift+T still works in coarse-pointer Electron PC App
      const shortcutEvt = new KeyboardEvent('keydown', {
        key: 'T',
        code: 'KeyT',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(shortcutEvt);
      expect(shortcutEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy());
    } finally {
      delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      if (origMaxTouchPointsDescriptor) {
        Object.defineProperty(navigator, 'maxTouchPoints', origMaxTouchPointsDescriptor);
      } else {
        delete (navigator as { maxTouchPoints?: number }).maxTouchPoints;
      }
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });
      globalTaskModeStore.clearSessionState();
      localStorage.removeItem(PINCH_TASK_MODE_HINT_USED_KEY);
      view.unmount();
    }
  }, 20000);

  it('toggles Task Mode via single-finger left-edge swipe in .chat-view without triggering mobile tab swipe, keeps non-edge swipe active, and exits smoothly', async () => {
    const origInnerWidth = window.innerWidth;
    const origUserAgent = navigator.userAgent;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true });
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone', configurable: true });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_beta_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { isMobileNavigationGestureActive } = await import('../src/mobile-navigation-gestures.js');
    const { App } = await importApp();
    const view = render(<App />);

    try {
      const betaPane = await screen.findByTestId('session-pane-deck_beta_brain');
      expect(betaPane.getAttribute('data-is-active')).toBe('true');

      // Attach a realistic .chat-view descendant inside the mocked SessionPane so both
      // direct horizontal chat swipe (tabPrev/tabNext) and Task Mode swipe see .chat-view.
      const chatView = document.createElement('div');
      chatView.className = 'chat-view';
      betaPane.appendChild(chatView);
      const layoutEl = view.container.querySelector('.layout') as HTMLElement;
      expect(layoutEl).toBeTruthy();

      const dispatchSingleSwipe = async (
        target: Element,
        points: Array<{ x: number; y: number }>,
        release: boolean,
      ) => {
        await act(async () => {
          const first = points[0];
          const s = new Event('touchstart', { bubbles: true, cancelable: true });
          Object.defineProperty(s, 'touches', { configurable: true, value: [{ identifier: 1, clientX: first.x, clientY: first.y, target }] });
          Object.defineProperty(s, 'changedTouches', { configurable: true, value: [{ identifier: 1, clientX: first.x, clientY: first.y, target }] });
          target.dispatchEvent(s);

          for (let i = 1; i < points.length; i += 1) {
            const pt = points[i];
            const m = new Event('touchmove', { bubbles: true, cancelable: true });
            Object.defineProperty(m, 'touches', { configurable: true, value: [{ identifier: 1, clientX: pt.x, clientY: pt.y, target }] });
            target.dispatchEvent(m);
          }

          if (release) {
            const end = new Event('touchend', { bubbles: true, cancelable: true });
            Object.defineProperty(end, 'touches', { configurable: true, value: [] });
            target.dispatchEvent(end);
          }
        });
      };

      // Partial left-edge drag inside .chat-view renders swipe scrim, preview, enter classes, and unarmed swipe HUD without mobile-nav takeover
      await dispatchSingleSwipe(chatView, [{ x: 14, y: 200 }, { x: 60, y: 202 }], false);
      expect(layoutEl.classList.contains('is-swiping-task-mode')).toBe(true);
      expect(layoutEl.classList.contains('is-swiping-task-mode-enter')).toBe(true);
      expect(isMobileNavigationGestureActive(document)).toBe(false);
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
      expect(Number(layoutEl.style.getPropertyValue('--swipe-task-progress'))).toBeGreaterThan(0);
      expect(screen.getByTestId('task-mode-swipe-scrim').classList.contains('is-enter')).toBe(true);
      expect(screen.getByTestId('task-mode-swipe-preview')).toBeTruthy();
      const swipeHud = screen.getByTestId('pinch-task-mode-indicator');
      expect(swipeHud.getAttribute('data-gesture')).toBe('swipe');
      expect(swipeHud.getAttribute('data-armed')).toBe('false');
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

      await act(async () => {
        const end = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(end, 'touches', { configurable: true, value: [] });
        chatView.dispatchEvent(end);
      });
      expect(layoutEl.classList.contains('is-swiping-task-mode')).toBe(false);
      expect(screen.queryByTestId('task-mode-swipe-scrim')).toBeNull();
      expect(screen.queryByTestId('task-mode-swipe-preview')).toBeNull();

      // Deliberate extended 44pt left-edge swipe (x = 38 <= 44px) from .chat-view (with adjacent tabs!) MUST open ONLY Task Mode and preserve active tab deck_beta_brain
      await dispatchSingleSwipe(chatView, [{ x: 38, y: 200 }, { x: 180, y: 202 }], true);
      const overlay = await screen.findByTestId('global-task-mode-overlay');
      expect(overlay.classList.contains('is-swipe-enter')).toBe(true);
      expect(isMobileNavigationGestureActive(document)).toBe(false);
      expect(localStorage.getItem('rcc_session')).toBe('deck_beta_brain');
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
      expect(screen.queryByTestId('task-mode-swipe-scrim')).toBeNull();

      // Leftward swipe inside Task Mode overlay shows exit scrim, then release runs smooth .is-swipe-exiting before unmount
      await dispatchSingleSwipe(overlay, [{ x: 360, y: 200 }, { x: 260, y: 202 }], false);
      expect(layoutEl.classList.contains('is-swiping-task-mode-exit')).toBe(true);
      expect(overlay.classList.contains('is-transition-settled')).toBe(true);
      expect(screen.getByTestId('task-mode-swipe-scrim').classList.contains('is-exit')).toBe(true);

      await act(async () => {
        const moveOut = new Event('touchmove', { bubbles: true, cancelable: true });
        Object.defineProperty(moveOut, 'touches', { configurable: true, value: [{ identifier: 1, clientX: 160, clientY: 202, target: overlay }] });
        overlay.dispatchEvent(moveOut);
        const end = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(end, 'touches', { configurable: true, value: [] });
        overlay.dispatchEvent(end);
      });
      // Immediately transitions to .is-swipe-exiting (aria-hidden=true) to finish sliding offscreen, then unmounts cleanly
      expect(overlay.classList.contains('is-swipe-exiting')).toBe(true);
      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
      await waitFor(() => expect(layoutEl.classList.contains('is-swipe-returning-task-mode')).toBe(false));
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');

      // Left-edge swipe starting over a terminal (.xterm) view (x = 20 <= 44px) also enters Task Mode cleanly
      const xtermNode = document.createElement('div');
      xtermNode.className = 'xterm';
      betaPane.appendChild(xtermNode);
      await dispatchSingleSwipe(xtermNode, [{ x: 20, y: 220 }, { x: 165, y: 222 }], true);
      const xtermOverlay = await screen.findByTestId('global-task-mode-overlay');
      expect(xtermOverlay.classList.contains('is-swipe-enter')).toBe(true);
      await dispatchSingleSwipe(xtermOverlay, [{ x: 360, y: 220 }, { x: 160, y: 222 }], true);
      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
      xtermNode.remove();

      // Non-edge direct swipe inside .chat-view still switches tabs normally after returning to workspace
      await dispatchSingleSwipe(chatView, [{ x: 240, y: 200 }, { x: 80, y: 202 }], true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

      // Right-edge leftward swipe (x = 375 >= 390 - 44) enters Work Reports with right-edge preview, and rightward swipe exits circularly
      await dispatchSingleSwipe(chatView, [{ x: 375, y: 200 }, { x: 310, y: 202 }], false);
      expect(layoutEl.classList.contains('is-swiping-task-mode-enter')).toBe(true);
      expect(layoutEl.style.getPropertyValue('--swipe-task-sign')).toBe('-1');
      const rightPreview = screen.getByTestId('task-mode-swipe-preview');
      expect(rightPreview.classList.contains('is-from-right')).toBe(true);
      expect(rightPreview.getAttribute('data-target-surface')).toBe('work_reports');
      await act(async () => {
        const moveIn = new Event('touchmove', { bubbles: true, cancelable: true });
        Object.defineProperty(moveIn, 'touches', { configurable: true, value: [{ identifier: 1, clientX: 200, clientY: 202, target: chatView }] });
        chatView.dispatchEvent(moveIn);
        const end = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(end, 'touches', { configurable: true, value: [] });
        chatView.dispatchEvent(end);
      });
      const rightOverlay = await screen.findByTestId('work-reports-overlay');
      expect(rightOverlay.classList.contains('is-swipe-enter')).toBe(true);
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
      expect(layoutEl.style.getPropertyValue('--task-mode-swipe-enter-sign')).toBe('-1');

      await dispatchSingleSwipe(rightOverlay, [{ x: 60, y: 200 }, { x: 240, y: 202 }], true);
      expect(rightOverlay.classList.contains('is-swipe-exiting')).toBe(true);
      expect(layoutEl.style.getPropertyValue('--task-mode-swipe-exit-sign')).toBe('1');
      await waitFor(() => expect(screen.queryByTestId('work-reports-overlay')).toBeNull());
    } finally {
      view.unmount();
      globalTaskModeStore.clearSessionState();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true });
      Object.defineProperty(navigator, 'userAgent', { value: origUserAgent, configurable: true });
    }
  }, 20000);

  it('causes zero root App re-renders during touchmove on rapid unsettled enter->exit swipe/pinch and during the 220ms swipe-exit closing window', async () => {
    const origInnerWidth = window.innerWidth;
    const origUserAgent = navigator.userAgent;
    const win = window as unknown as {
      __imcodesRenderDebug?: { enabled?: boolean; renders?: Record<string, Record<string, number>> };
      ontouchstart?: unknown;
    };
    win.ontouchstart = null;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true });
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone', configurable: true });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_beta_brain');
    win.__imcodesRenderDebug = { enabled: true };

    const getAppRenders = () => win.__imcodesRenderDebug?.renders?.App?.other ?? 0;

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await importApp();
    const view = render(<App />);

    try {
      const betaPane = await screen.findByTestId('session-pane-deck_beta_brain');
      const chatView = document.createElement('div');
      chatView.className = 'chat-view';
      betaPane.appendChild(chatView);
      const layoutEl = view.container.querySelector('.layout') as HTMLElement;

      const sendTouch = async (
        target: Element,
        type: 'touchstart' | 'touchmove' | 'touchend',
        points: Array<{ identifier?: number; x: number; y: number }>,
      ) => {
        await act(async () => {
          const ev = new Event(type, { bubbles: true, cancelable: true });
          const touchList = points.map((p, i) => ({
            identifier: p.identifier ?? i + 1,
            clientX: p.x,
            clientY: p.y,
            target,
          }));
          Object.defineProperty(ev, 'touches', { configurable: true, value: touchList });
          Object.defineProperty(ev, 'changedTouches', { configurable: true, value: touchList });
          target.dispatchEvent(ev);
        });
      };

      // 1) Left-edge swipe enter into Task Mode, do NOT fire animationend (remains unsettled!)
      await sendTouch(chatView, 'touchstart', [{ x: 18, y: 200 }]);
      await sendTouch(chatView, 'touchmove', [{ x: 165, y: 200 }]);
      await sendTouch(chatView, 'touchend', []);
      const overlay1 = await screen.findByTestId('global-task-mode-overlay');
      expect(overlay1.classList.contains('is-transition-settled')).toBe(false);

      // Isolate touchstart -> multi-frame touchmove -> touchend during unsettled state: ZERO App renders on touchmove!
      await sendTouch(overlay1, 'touchstart', [{ x: 320, y: 200 }]);
      const rendersBeforeExitMoves = getAppRenders();
      await sendTouch(overlay1, 'touchmove', [{ x: 260, y: 200 }]);
      expect(getAppRenders()).toBe(rendersBeforeExitMoves);
      expect(overlay1.classList.contains('is-transition-settled')).toBe(true);
      await sendTouch(overlay1, 'touchmove', [{ x: 200, y: 200 }]);
      expect(getAppRenders()).toBe(rendersBeforeExitMoves);
      await sendTouch(overlay1, 'touchmove', [{ x: 140, y: 200 }]);
      expect(getAppRenders()).toBe(rendersBeforeExitMoves);
      expect(screen.getByTestId('task-mode-swipe-scrim').classList.contains('is-exit')).toBe(true);

      // Release -> overlay stays mounted in 220ms .is-swipe-exiting closing window
      await sendTouch(overlay1, 'touchend', []);
      expect(overlay1.classList.contains('is-swipe-exiting')).toBe(true);

      // 2) Immediately start a new right-edge swipe enter into Work Reports inside the 220ms swipeExitClosing window!
      await sendTouch(chatView, 'touchstart', [{ x: 375, y: 200 }]);
      const rendersBeforeClosingWindowMoves = getAppRenders();
      await sendTouch(chatView, 'touchmove', [{ x: 315, y: 200 }]);
      expect(getAppRenders()).toBe(rendersBeforeClosingWindowMoves);
      expect(overlay1.style.display).toBe('none');
      const closingPreview = screen.getByTestId('task-mode-swipe-preview');
      expect(closingPreview.classList.contains('is-from-right')).toBe(true);
      expect(closingPreview.getAttribute('data-target-surface')).toBe('work_reports');
      await sendTouch(chatView, 'touchmove', [{ x: 245, y: 200 }]);
      expect(getAppRenders()).toBe(rendersBeforeClosingWindowMoves);
      await sendTouch(chatView, 'touchmove', [{ x: 195, y: 200 }]);
      expect(getAppRenders()).toBe(rendersBeforeClosingWindowMoves);

      // Release -> Work Reports opens cleanly, exiting Task Mode unmounts, and overlay visibility is clean
      await sendTouch(chatView, 'touchend', []);
      const overlay2 = await screen.findByTestId('work-reports-overlay');
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
      expect(overlay2.classList.contains('is-transition-settled')).toBe(false);
      expect(overlay2.style.display).toBe('');

      // 3) Immediately start two-finger pinch exit inside Work Reports BEFORE entry animation settles -> ZERO App renders on pinch touchmove!
      await sendTouch(overlay2, 'touchstart', [{ identifier: 1, x: 40, y: 220 }]);
      await sendTouch(overlay2, 'touchstart', [
        { identifier: 1, x: 40, y: 220 },
        { identifier: 2, x: 280, y: 220 },
      ]);
      const rendersBeforePinchMoves = getAppRenders();
      await sendTouch(overlay2, 'touchmove', [
        { identifier: 1, x: 80, y: 220 },
        { identifier: 2, x: 240, y: 220 },
      ]);
      expect(getAppRenders()).toBe(rendersBeforePinchMoves);
      expect(layoutEl.classList.contains('is-pinching-task-mode')).toBe(true);
      expect(overlay2.classList.contains('is-transition-settled')).toBe(true);
      await sendTouch(overlay2, 'touchmove', [
        { identifier: 1, x: 125, y: 220 },
        { identifier: 2, x: 195, y: 220 },
      ]);
      expect(getAppRenders()).toBe(rendersBeforePinchMoves);
      await sendTouch(overlay2, 'touchend', [{ identifier: 2, x: 195, y: 220 }]);
      await sendTouch(overlay2, 'touchend', []);
      await waitFor(() => expect(screen.queryByTestId('work-reports-overlay')).toBeNull());
    } finally {
      view.unmount();
      globalTaskModeStore.clearSessionState();
      delete win.__imcodesRenderDebug;
      delete win.ontouchstart;
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true });
      Object.defineProperty(navigator, 'userAgent', { value: origUserAgent, configurable: true });
    }
  }, 20000);

  it('buffers cold-launch App.getLaunchUrl until authenticated & ready, applies raw prefill with citations + mounts Remote Desktop without auto-send, and handles warm appUrlOpen', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    getServerUrlMock.mockResolvedValue('http://localhost');
    getAuthKeyMock.mockResolvedValue('secret-api-key');

    capacitorAppState.launchUrl =
      'imcodes://open?action=session&serverId=srv-1&session=deck_srv1_b&quoteNode=1234567890&quoteAlias=prod&quoteDoc=cdoc_123&prefill=check%20logs&mountRemoteDesktop=srv-1';

    let resolveServers!: (val: unknown) => void;
    const deferredServers = new Promise((resolve) => {
      resolveServers = resolve;
    });

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return deferredServers;
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
            { name: 'deck_srv1_b', project: 'Beta', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      }
      if (path.startsWith('/api/cloud-docs')) return Promise.resolve({ docs: [], folders: [] });
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    const { App } = await importApp();
    const view = render(<App />);

    // Wait for getLaunchUrl listener to subscribe while /api/server is still pending
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    expect(screen.queryByTestId('session-pane-deck_srv1_b')).toBeNull();

    // Now resolve servers and emit WS session_list
    await act(async () => {
      resolveServers({
        servers: [
          { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
        ],
      });
    });

    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
    const ws1 = wsInstances[wsInstances.length - 1]!;
    await act(async () => {
      ws1.emitDaemonCapabilities(['remote_desktop']);
      ws1.emit({ type: 'session.event', event: 'connected' });
      ws1.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
          { name: 'deck_srv1_b', project: 'Beta', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
        ],
      });
    });

    const paneB = await screen.findByTestId('session-pane-deck_srv1_b');
    await waitFor(() => {
      expect(paneB.getAttribute('data-is-active')).toBe('true');
      expect(paneB.getAttribute('data-pending-prefill')).toBe(
        '^^(1234567890) ;;(prod) [CloudDoc: cdoc_123 | id=cdoc_123] check logs',
      );
    });
    // NEVER auto-submit external prefill
    expect(ws1.sendSessionMessage).not.toHaveBeenCalled();
    expect(ws1.sendInput).not.toHaveBeenCalled();
    // Remote Desktop was also mounted by mountRemoteDesktop=srv-1
    await waitFor(() => expect(screen.getByTestId('remote-desktop-workspace')).toBeTruthy());

    // Warm resume via appUrlOpen -> opens Task Mode
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://app.im.codes/open?action=task-mode' });
      }
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    // Warm resume -> opens Cloud Docs for explicit docId
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://app.im.codes/open?action=cloud-doc&docId=cdoc_warm' });
      }
    });
    await waitFor(() => {
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
      expect(view.container.querySelector('.floating-panel')).toBeTruthy();
    });

    view.unmount();
    nativeState.value = false;
  }, 20000);

  it('preserves pre-login web /open?... link across login reload for one-shot post-login dispatch', async () => {
    nativeState.value = false;
    sessionStorage.clear();
    history.replaceState(null, '', '/open?action=cloud-doc&docId=cdoc_prelogin');

    // Unauthenticated boot: /me rejects -> LoginPage mounts while link stays queued in same-tab sessionStorage
    fetchMeMock.mockRejectedValueOnce(new Error('unauthorized'));
    const { App: PreLoginApp } = await importApp();
    const firstView = render(<PreLoginApp />);
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(window.location.pathname).toBe('/');
    expect(firstView.container.querySelector('.floating-panel')).toBeNull();
    firstView.unmount();

    // Simulated LoginPage reload at / with authenticated session -> opens cdoc_prelogin ONCE and clears handoff
    vi.resetModules();
    fetchMeMock.mockResolvedValue({
      id: 'user-1',
      is_admin: true,
      display_name: 'Ada',
      username: 'ada',
      has_password: true,
    });
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      if (path.startsWith('/api/cloud-docs')) return Promise.resolve({ docs: [], folders: [] });
      return Promise.resolve({});
    });

    const { App: PostLoginApp } = await importApp();
    const secondView = render(<PostLoginApp />);
    await waitFor(() => {
      expect(secondView.container.querySelector('.floating-panel')).toBeTruthy();
    });
    secondView.unmount();

    // Subsequent reload does NOT replay the already-consumed deep link
    vi.resetModules();
    const { App: ThirdApp } = await importApp();
    const thirdView = render(<ThirdApp />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/server'));
    await Promise.resolve();
    expect(thirdView.container.querySelector('.floating-panel')).toBeNull();
    thirdView.unmount();
    history.replaceState(null, '', '/');
  }, 20000);

  it('defers custom-server native launch URL until nativeReady + /me finish without replaying warm lastURL on remount', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://custom.selfhost.dev' }));
    const serverUrlResolvers: Array<(url: string) => void> = [];
    getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => {
      serverUrlResolvers.push(resolve);
    }));
    getAuthKeyMock.mockResolvedValue('secret-api-key');

    const nativeMeResolvers: Array<(val: unknown) => void> = [];
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => {
          nativeMeResolvers.push(resolve);
        });
      }
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    capacitorAppState.launchUrl = 'https://custom.selfhost.dev/open?action=task-mode';
    const { App } = await importApp();
    const firstView = render(<App />);

    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(serverUrlResolvers.length).toBeGreaterThanOrEqual(1));
    // Must stay closed before native Preferences + /me resolve (even though rcc_auth was cached!)
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

    await act(async () => {
      for (const resolve of serverUrlResolvers.splice(0)) resolve('https://custom.selfhost.dev');
    });
    await waitFor(() => expect(nativeMeResolvers.length).toBeGreaterThanOrEqual(1));
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

    await act(async () => {
      for (const resolve of nativeMeResolvers.splice(0)) resolve({ id: 'user-1' });
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    // Warm link updates iOS lastURL while running; closing Task Mode and remounting must NOT replay lastURL
    fireEvent.click(screen.getByTestId('desktop-task-mode-btn'));
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    capacitorAppState.launchUrl = 'https://custom.selfhost.dev/open?action=task-mode';
    firstView.unmount();

    const secondView = render(<App />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(serverUrlResolvers.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      for (const resolve of serverUrlResolvers.splice(0)) resolve('https://custom.selfhost.dev');
    });
    await waitFor(() => expect(nativeMeResolvers.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      for (const resolve of nativeMeResolvers.splice(0)) resolve({ id: 'user-1' });
    });
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/server'));
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

    secondView.unmount();
    nativeState.value = false;
  }, 20000);

  it('discards a waiting authenticated deep link on explicit logout so a subsequent user never inherits it', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));
    getServerUrlMock.mockResolvedValue('http://localhost');
    getAuthKeyMock.mockResolvedValue('key-a');
    getAuthKeyIdMock.mockResolvedValue('key-id-a');

    let resolveUserAServers!: (val: unknown) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-a' });
      if (path === '/api/server') {
        return new Promise((resolve) => {
          resolveUserAServers = resolve;
        });
      }
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    const { App } = await importApp();
    const view = render(<App />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(typeof resolveUserAServers).toBe('function'));

    // Trigger remote_desktop intent while User A's /api/server load is still pending
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://app.im.codes/open?action=remote-desktop-wall' });
      }
    });
    expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();

    // User A logs out explicitly before /api/server settles
    fireEvent.click(await screen.findByText('Log Out'));
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();

    // User B logs in cleanly inside the same App tree; User A's waiting wall intent MUST NOT open
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-b' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });
    fireEvent.click(screen.getByRole('button', { name: 'login-page' }));

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/server'));
    await Promise.resolve();
    expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();

    view.unmount();
    nativeState.value = false;
  }, 20000);

  it('binds an unauthenticated launch link to User A before servers settle, so auth expiry clears it before User B logs in', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'http://localhost' }));
    getServerUrlMock.mockResolvedValue('http://localhost');
    getAuthKeyMock.mockResolvedValue('key-a');
    getAuthKeyIdMock.mockResolvedValue('key-id-a');

    let resolveUserAMe!: (val: unknown) => void;
    let resolveUserAServers!: (val: unknown) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => {
          resolveUserAMe = resolve;
        });
      }
      if (path === '/api/server') {
        return new Promise((resolve) => {
          resolveUserAServers = resolve;
        });
      }
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    // Captured BEFORE /api/auth/user/me settles (boundUserId initially null)
    capacitorAppState.launchUrl = 'https://app.im.codes/open?action=remote-desktop-wall';
    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(typeof resolveUserAMe).toBe('function'));
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));

    // User A finishes /me verification while /api/server is STILL pending; dispatch effect binds the intent to User A
    await act(async () => {
      resolveUserAMe({ id: 'user-a' });
    });
    await waitFor(() => expect(typeof resolveUserAServers).toBe('function'));
    expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();

    // User A's session expires via 401 before /api/server settles -> clearAuthState MUST discard the bound link
    await act(async () => {
      authExpiredState.handler?.('401');
    });
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();

    // User B logs in; User A's un-dispatched launch link MUST NOT leak to User B
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-b' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });
    fireEvent.click(screen.getByRole('button', { name: 'login-page' }));

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/server'));
    await Promise.resolve();
    expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();

    view.unmount();
    nativeState.value = false;
  }, 20000);

  it('does not clobber a valid waiting deep link with reserved/untrusted events and leaves invalid web /open hrefs untouched', async () => {
    // 1. Web invalid /open href must not clear window.location or write sessionStorage
    history.replaceState(null, '', '/open?action=unknown');
    vi.resetModules();
    fetchMeMock.mockResolvedValue(null);
    const { App: WebInvalidApp } = await importApp();
    const webView = render(<WebInvalidApp />);
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
    expect(window.location.pathname).toBe('/open');
    expect(window.location.search).toBe('?action=unknown');
    expect(sessionStorage.getItem('rcc_pending_external_deep_link')).toBeNull();
    webView.unmount();
    history.replaceState(null, '', '/');

    // 2. Native valid waiting launch link must survive subsequent reserved/untrusted appUrlOpen events
    vi.resetModules();
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    getServerUrlMock.mockResolvedValue('http://localhost');
    getAuthKeyMock.mockResolvedValue('key-1');
    getAuthKeyIdMock.mockResolvedValue('key-id-1');

    let resolveNativeMe!: (val: unknown) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => {
          resolveNativeMe = resolve;
        });
      }
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    capacitorAppState.launchUrl = 'https://app.im.codes/open?action=task-mode';
    const { App: NativeApp } = await importApp();
    const nativeView = render(<NativeApp />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(typeof resolveNativeMe).toBe('function'));

    // Fire reserved + untrusted events while valid task-mode launch is buffered waiting on /me
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'imcodes://auth?key=secret' });
        listener({ url: 'imcodes://pro-voice?serverId=s1' });
        listener({ url: 'https://app.im.codes/doc-share/doc123' });
        listener({ url: 'https://evil.example/open?action=remote-desktop-wall' });
      }
    });

    await act(async () => {
      resolveNativeMe({ id: 'user-1' });
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    nativeView.unmount();
    nativeState.value = false;
  }, 20000);

  it('preserves valid cold launch when native trust config and getLaunchUrl are both in flight behind an untrusted candidate, while letting a verified custom-host warm click win', async () => {
    const capAppMod = await import('@capacitor/app');
    const getLaunchUrlSpy = vi.mocked(capAppMod.App.getLaunchUrl);

    // 1. Untrusted warm candidate arrives while BOTH getServerUrl and getLaunchUrl are still in flight:
    //    valid cold launch MUST NOT be suppressed and MUST still dispatch once trust settles.
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://custom.selfhost.dev' }));
    const serverUrlResolvers1: Array<(url: string) => void> = [];
    getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => {
      serverUrlResolvers1.push(resolve);
    }));
    getAuthKeyMock.mockResolvedValue('secret-key-1');
    getAuthKeyIdMock.mockResolvedValue('secret-key-id-1');
    let resolveLaunch1!: (val: { url: string }) => void;
    getLaunchUrlSpy.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLaunch1 = resolve;
    }));
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    const { App: App1 } = await importApp();
    const view1 = render(<App1 />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(typeof resolveLaunch1).toBe('function'));
    await waitFor(() => expect(serverUrlResolvers1.length).toBeGreaterThanOrEqual(1));

    // Both getLaunchUrl and getServerUrl are STILL unresolved -> untrusted candidate is deferred
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://evil.example/open?action=remote-desktop-wall' });
      }
    });
    // Now getLaunchUrl resolves AFTER evil.example fired, still before getServerUrl settles
    await act(async () => {
      resolveLaunch1({ url: 'https://app.im.codes/open?action=task-mode' });
    });
    // Now native config resolves to custom.selfhost.dev (so evil.example fails trust check!)
    await act(async () => {
      for (const resolve of serverUrlResolvers1.splice(0)) resolve('https://custom.selfhost.dev');
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();
    view1.unmount();

    // 2. Custom-host warm click arrives while BOTH getServerUrl and an older getLaunchUrl are in flight:
    //    older getLaunchUrl resolving AFTER the warm tap must NOT overwrite the verified warm click.
    vi.resetModules();
    capacitorAppState.appUrlListeners.clear();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://custom.selfhost.dev' }));
    const serverUrlResolvers2: Array<(url: string) => void> = [];
    getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => {
      serverUrlResolvers2.push(resolve);
    }));
    let resolveLaunch2!: (val: { url: string }) => void;
    getLaunchUrlSpy.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLaunch2 = resolve;
    }));
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    const { App: App2 } = await importApp();
    const view2 = render(<App2 />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(typeof resolveLaunch2).toBe('function'));
    await waitFor(() => expect(serverUrlResolvers2.length).toBeGreaterThanOrEqual(1));

    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://custom.selfhost.dev/open?action=remote-desktop-wall' });
      }
    });
    await act(async () => {
      resolveLaunch2({ url: 'https://app.im.codes/open?action=task-mode' });
    });
    await act(async () => {
      for (const resolve of serverUrlResolvers2.splice(0)) resolve('https://custom.selfhost.dev');
    });
    expect(await screen.findByTestId('remote-desktop-wall')).toBeTruthy();
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
    view2.unmount();
    nativeState.value = false;
  }, 20000);

  it('defers custom-host warm deep links past the 4500ms startup failsafe (missing or stale deck_server_url + reconcile bypass) until authoritative getServerUrl settles', async () => {
    const capAppMod = await import('@capacitor/app');
    const getLaunchUrlSpy = vi.mocked(capAppMod.App.getLaunchUrl);

    const runScenario = async (opts: {
      deckServerUrl: string | null;
      cachedAuthBaseUrl: string;
      warmUrl?: string;
      midInitWarmUrl?: string;
      staleWarmUrl?: string;
      holdInitAuth?: boolean;
      launchUrl: string;
      resolvedServerUrl: string;
      expectWall: boolean;
      expectTaskMode: boolean;
    }) => {
      vi.resetModules();
      capacitorAppState.appUrlListeners.clear();
      localStorage.clear();
      nativeState.value = true;
      if (opts.deckServerUrl !== null) {
        localStorage.setItem('deck_server_url', opts.deckServerUrl);
      }
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: opts.cachedAuthBaseUrl }));
      getAuthKeyMock.mockClear();
      getAuthKeyMock.mockResolvedValue('secret-key-1');
      getAuthKeyIdMock.mockResolvedValue('secret-key-id-1');
      initializeServerScopedAuthMock.mockReset();
      let resolveInitAuth: (() => void) | null = null;
      if (opts.holdInitAuth) {
        initializeServerScopedAuthMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
          resolveInitAuth = resolve;
        }));
      } else {
        initializeServerScopedAuthMock.mockResolvedValue(undefined);
      }

      const serverUrlResolvers: Array<(url: string) => void> = [];
      getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => {
        serverUrlResolvers.push(resolve);
      }));
      let resolveLaunch!: (val: { url: string }) => void;
      getLaunchUrlSpy.mockImplementationOnce(() => new Promise((resolve) => {
        resolveLaunch = resolve;
      }));
      apiFetchMock.mockImplementation((path: string) => {
        if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
        if (path === '/api/server') return Promise.resolve({ servers: [] });
        if (path === '/api/machines') return Promise.resolve({ machines: [] });
        return Promise.resolve({});
      });

      vi.useFakeTimers();
      let view: ReturnType<typeof render> | undefined;
      try {
        const { App } = await importApp();
        view = render(<App />);
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1);
        expect(typeof resolveLaunch).toBe('function');
        expect(serverUrlResolvers.length).toBeGreaterThanOrEqual(1);

        // Advance past NATIVE_STARTUP_HARD_TIMEOUT_MS (4500ms) while getServerUrl() is STILL pending.
        // For stale matching cached auth + valid key, the reconcile effect also flips nativeReady=true here!
        await act(async () => { await vi.advanceTimersByTimeAsync(4600); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });

        if (opts.staleWarmUrl) {
          await act(async () => {
            for (const listener of capacitorAppState.appUrlListeners) {
              listener({ url: opts.staleWarmUrl! });
            }
          });
          await act(async () => { await vi.advanceTimersByTimeAsync(50); });
          // Stale host must NEVER open wall before authoritative getServerUrl() resolves!
          expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();
        }

        // Optional warm link arriving AFTER 4500ms while getServerUrl() is still pending.
        if (opts.warmUrl) {
          await act(async () => {
            for (const listener of capacitorAppState.appUrlListeners) {
              listener({ url: opts.warmUrl! });
            }
          });
        }
        // Older cold-launch URL resolves before getServerUrl() settles.
        await act(async () => {
          resolveLaunch({ url: opts.launchUrl });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });

        // Authoritative getServerUrl() finally resolves (switch mock to resolved value for any later call).
        getServerUrlMock.mockResolvedValue(opts.resolvedServerUrl);
        await act(async () => {
          for (const resolve of serverUrlResolvers.splice(0)) resolve(opts.resolvedServerUrl);
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(200); });

        // While new server's initializeServerScopedAuth is STILL pending, old auth/nativeReady MUST NOT
        // bind, consume, or open either the wall or task mode against the stale baseUrl!
        if (opts.holdInitAuth) {
          expect(resolveInitAuth).not.toBeNull();
          expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();
          expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
          expect(JSON.parse(localStorage.getItem('rcc_auth') || '{}').baseUrl).toBe(opts.cachedAuthBaseUrl);
          expect(getAuthKeyMock).not.toHaveBeenCalledWith(opts.resolvedServerUrl);

          if (opts.midInitWarmUrl) {
            await act(async () => {
              for (const listener of capacitorAppState.appUrlListeners) {
                listener({ url: opts.midInitWarmUrl! });
              }
            });
            await act(async () => { await vi.advanceTimersByTimeAsync(100); });
            expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();
            expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
            expect(JSON.parse(localStorage.getItem('rcc_auth') || '{}').baseUrl).toBe(opts.cachedAuthBaseUrl);
          }

          await act(async () => {
            resolveInitAuth!();
          });
        }

        // Switch back to real timers so dynamic imports / waitFor settle naturally.
        vi.useRealTimers();
        if (opts.holdInitAuth) {
          await waitFor(() => {
            expect(getAuthKeyMock).toHaveBeenCalledWith(opts.resolvedServerUrl);
            expect(JSON.parse(localStorage.getItem('rcc_auth') || '{}').baseUrl).toBe(opts.resolvedServerUrl);
          }, { timeout: 3000 });
        }
        if (opts.expectWall) {
          await waitFor(() => expect(screen.queryByTestId('remote-desktop-wall')).not.toBeNull(), { timeout: 3000 });
        } else {
          await waitFor(() => expect(screen.queryByTestId('remote-desktop-wall')).toBeNull(), { timeout: 500 });
        }
        if (opts.expectTaskMode) {
          await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).not.toBeNull(), { timeout: 3000 });
        } else {
          expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
        }
      } finally {
        resolveInitAuth?.();
        view?.unmount();
        vi.useRealTimers();
        nativeState.value = false;
      }
    };

    // A. Missing deck_server_url past 4500ms: custom-host warm click must stay deferred and beat cold launch.
    await runScenario({
      deckServerUrl: null,
      cachedAuthBaseUrl: 'https://custom.selfhost.dev',
      warmUrl: 'https://custom.selfhost.dev/open?action=remote-desktop-wall',
      launchUrl: 'https://app.im.codes/open?action=task-mode',
      resolvedServerUrl: 'https://custom.selfhost.dev',
      expectWall: true,
      expectTaskMode: false,
    });

    // B1. Stale deck_server_url + matching cached auth + valid key (triggers reconcile nativeReady=true at 4500ms!):
    //     while new server's initializeServerScopedAuth is in flight, neither stale nor new link may dispatch
    //     under the old account context; once new baseUrl auth commits, the real warm click wins.
    await runScenario({
      deckServerUrl: 'https://stale.old.example',
      cachedAuthBaseUrl: 'https://stale.old.example',
      staleWarmUrl: 'https://stale.old.example/open?action=remote-desktop-wall',
      warmUrl: 'https://custom.selfhost.dev/open?action=remote-desktop-wall',
      holdInitAuth: true,
      launchUrl: 'https://app.im.codes/open?action=task-mode',
      resolvedServerUrl: 'https://custom.selfhost.dev',
      expectWall: true,
      expectTaskMode: false,
    });

    // B2. Warm click arriving INSIDE the mismatch window (after getServerUrl resolved custom.selfhost.dev,
    //     while initializeServerScopedAuth is still pending and auth.baseUrl is still stale.old.example):
    //     must NOT be bound to stale.old.example, and must replay & win once custom.selfhost.dev auth commits.
    await runScenario({
      deckServerUrl: 'https://stale.old.example',
      cachedAuthBaseUrl: 'https://stale.old.example',
      midInitWarmUrl: 'https://custom.selfhost.dev/open?action=remote-desktop-wall',
      holdInitAuth: true,
      launchUrl: 'https://app.im.codes/open?action=task-mode',
      resolvedServerUrl: 'https://custom.selfhost.dev',
      expectWall: true,
      expectTaskMode: false,
    });

    // C. Stale deck_server_url + matching cached auth + valid key, only stale warm link vs built-in cold launch:
    //    stale host must be rejected once real server URL resolves differently, and built-in cold launch wins.
    await runScenario({
      deckServerUrl: 'https://stale.old.example',
      cachedAuthBaseUrl: 'https://stale.old.example',
      warmUrl: 'https://stale.old.example/open?action=remote-desktop-wall',
      holdInitAuth: true,
      launchUrl: 'https://app.im.codes/open?action=task-mode',
      resolvedServerUrl: 'https://real.selfhost.dev',
      expectWall: false,
      expectTaskMode: true,
    });
  }, 30000);

  it('prevents a late getLaunchUrl from re-navigating after a deferred warm click already dispatched, and ignores stale cached auth baseUrl before real server URL resolves', async () => {
    const capAppMod = await import('@capacitor/app');
    const getLaunchUrlSpy = vi.mocked(capAppMod.App.getLaunchUrl);

    // 1. Reverse settlement order: subscribe -> deferred warm custom-host tap -> config/auth settle AND warm tap executes ->
    //    late getLaunchUrl settles AFTER warm tap was already consumed -> NO second navigation.
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://custom.selfhost.dev' }));
    const serverUrlResolvers1: Array<(url: string) => void> = [];
    getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => {
      serverUrlResolvers1.push(resolve);
    }));
    getAuthKeyMock.mockResolvedValue('secret-key-1');
    getAuthKeyIdMock.mockResolvedValue('secret-key-id-1');
    let resolveLaunch1!: (val: { url: string }) => void;
    getLaunchUrlSpy.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLaunch1 = resolve;
    }));
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    const { App: App1 } = await importApp();
    const view1 = render(<App1 />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(typeof resolveLaunch1).toBe('function'));
    await waitFor(() => expect(serverUrlResolvers1.length).toBeGreaterThanOrEqual(1));

    // Fire warm custom-host link BEFORE getServerUrl and BEFORE getLaunchUrl resolve
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://custom.selfhost.dev/open?action=remote-desktop-wall' });
      }
    });

    // Config + /me + /api/server settle FIRST -> warm intent dispatches and clears buffer while launch is STILL pending
    await act(async () => {
      for (const resolve of serverUrlResolvers1.splice(0)) resolve('https://custom.selfhost.dev');
    });
    expect(await screen.findByTestId('remote-desktop-wall')).toBeTruthy();

    // Now the stale cold launch resolves AFTER warm intent was already executed & consumed -> MUST NOT navigate again!
    await act(async () => {
      resolveLaunch1({ url: 'https://app.im.codes/open?action=task-mode' });
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
    view1.unmount();

    // 2. Stale cached localStorage baseUrl mismatch with real getServerUrl():
    //    warm event matching ONLY stale cache must stay deferred; once real server URL resolves differently,
    //    the stale-host warm candidate is rejected and valid cold launch still dispatches.
    vi.resetModules();
    capacitorAppState.appUrlListeners.clear();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://stale-cached.example' }));
    const serverUrlResolvers2: Array<(url: string) => void> = [];
    getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => {
      serverUrlResolvers2.push(resolve);
    }));
    let resolveLaunch2!: (val: { url: string }) => void;
    getLaunchUrlSpy.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLaunch2 = resolve;
    }));
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path === '/api/machines') return Promise.resolve({ machines: [] });
      return Promise.resolve({});
    });

    const { App: App2 } = await importApp();
    const view2 = render(<App2 />);
    await waitFor(() => expect(capacitorAppState.appUrlListeners.size).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(typeof resolveLaunch2).toBe('function'));
    await waitFor(() => expect(serverUrlResolvers2.length).toBeGreaterThanOrEqual(1));

    // Matches stale rcc_auth.baseUrl only, while getServerUrl() hasn't resolved yet
    await act(async () => {
      for (const listener of capacitorAppState.appUrlListeners) {
        listener({ url: 'https://stale-cached.example/open?action=remote-desktop-wall' });
      }
    });
    // Real server URL differs from stale cache -> stale-cached.example rejected, cold launch wins
    await act(async () => {
      for (const resolve of serverUrlResolvers2.splice(0)) resolve('https://real-server.example');
    });
    await act(async () => {
      resolveLaunch2({ url: 'https://app.im.codes/open?action=task-mode' });
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    expect(screen.queryByTestId('remote-desktop-wall')).toBeNull();
    view2.unmount();
    nativeState.value = false;
  }, 20000);

  it('handles proOpenTask, proOpenSession label/empty fallback, and proOpenVoice while Task Mode is open', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const proListeners = new Map<string, (payload: Record<string, unknown>) => void>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: string, fn: (payload: Record<string, unknown>) => void) => {
            proListeners.set(eventName, fn);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
          ],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'Alpha Project', label: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_srv1_b', project_name: 'Beta Project', label: 'Beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(proListeners.has('proOpenTask')).toBe(true));
    expect(proListeners.has('proOpenSession')).toBe(true);
    expect(proListeners.has('proOpenVoice')).toBe(true);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_srv1_a').getAttribute('data-is-active')).toBe('true'));

    // 1. proOpenTask opens Global Task Mode cleanly
    await act(async () => {
      proListeners.get('proOpenTask')?.({ taskId: 'tsk_42', serverId: 'srv-1', sessionName: 'deck_srv1_b' });
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    // 2. proOpenSession with fallback label dismisses Task Mode and selects matching session
    await act(async () => {
      proListeners.get('proOpenSession')?.({ label: 'Beta' });
    });
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-is-active')).toBe('true');
    });

    // 3. Re-open Task Mode, then unknown label or empty {} dismisses Task Mode safely without crashing
    await act(async () => {
      proListeners.get('proOpenTask')?.({});
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    await act(async () => {
      proListeners.get('proOpenSession')?.({ label: 'nonexistent-label' });
    });
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-is-active')).toBe('true');

    await act(async () => {
      proListeners.get('proOpenTask')?.({});
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    await act(async () => {
      proListeners.get('proOpenSession')?.({});
    });
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());

    // 4. proOpenVoice while Task Mode is open dismisses Task Mode and fires voice on active session
    await act(async () => {
      proListeners.get('proOpenTask')?.({});
    });
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    await act(async () => {
      proListeners.get('proOpenVoice')?.({});
    });
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-voice-open-count')).toBe('1');
    });

    view.unmount();
    globalTaskModeStore.clearSessionState();
    nativeState.value = false;
    vi.unstubAllGlobals();
  }, 20000);

  it('defers cold-start proOpenSession label routing and preserves 8-20s delayed cross-server proOpenVoice across stale server recovery and logout', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const proListeners = new Map<string, (payload: Record<string, unknown>) => void>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: string, fn: (payload: Record<string, unknown>) => void) => {
            proListeners.set(eventName, fn);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });

    let resolveServers!: (data: { servers: unknown[] }) => void;
    let resolveSrv1Sessions!: (data: { sessions: unknown[] }) => void;
    let resolveSrv2Sessions!: (data: { sessions: unknown[] }) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return new Promise((resolve) => {
          resolveServers = resolve as (data: { servers: unknown[] }) => void;
        });
      }
      if (path === '/api/server/srv-stale/sessions') {
        return Promise.resolve({ sessions: [] });
      }
      if (path === '/api/server/srv-1/sessions') {
        return new Promise((resolve) => {
          resolveSrv1Sessions = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path === '/api/server/srv-2/sessions') {
        return new Promise((resolve) => {
          resolveSrv2Sessions = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-stale');

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(proListeners.has('proOpenSession')).toBe(true));

      // 1. Retained cold-start proOpenSession({ label: 'Beta' }) fires BEFORE servers or sessions hydrate (while rcc_server='srv-stale')
      await act(async () => {
        proListeners.get('proOpenSession')?.({ label: 'Beta' });
      });

      await act(async () => {
        resolveServers({
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
          ],
        });
      });

      await waitFor(() => expect(typeof resolveSrv1Sessions).toBe('function'));
      await act(async () => {
        resolveSrv1Sessions({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'Alpha Project', label: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_srv1_b', project_name: 'Beta Project', label: 'Beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-is-active')).toBe('true');
      });

      // 2. Cross-server proOpenVoice waits past old 8s limit (12s, after 5s REST abort) while srv-2 WS hydrates, then activates deck_srv2_b & fires voice once
      await act(async () => {
        proListeners.get('proOpenVoice')?.({ serverId: 'srv-2', sessionName: 'deck_srv2_b' });
      });
      await waitFor(() => expect(typeof resolveSrv2Sessions).toBe('function'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      const ws2 = await getActiveWsClient();
      await act(async () => {
        ws2.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv2_a', project: 'Two A', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
            { name: 'deck_srv2_b', project: 'Two B', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_srv2_b').getAttribute('data-is-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_srv2_b').getAttribute('data-voice-open-count')).toBe('1');
      });
      expect(screen.getByTestId('session-pane-deck_srv2_a').getAttribute('data-voice-open-count')).toBe('0');

      // 3. Account/session logout clears any unconsumed proOpenVoice intent cleanly
      await act(async () => {
        proListeners.get('proOpenVoice')?.({ serverId: 'srv-2', sessionName: 'deck_srv2_a' });
        authExpiredState.handler?.('expired');
      });
      await waitFor(() => expect(screen.getByText('login-page')).toBeTruthy());
    } finally {
      view.unmount();
      nativeState.value = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('minimizes active mobile remote desktop surface on proOpenSession/proOpenVoice and defers voice during blocking Ask dialogs', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const proListeners = new Map<string, (payload: Record<string, unknown>) => void>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: string, fn: (payload: Record<string, unknown>) => void) => {
            proListeners.set(eventName, fn);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });

    useSubSessionsState.subSessions = [
      {
        id: 'sub-1',
        sessionName: 'deck_sub_1',
        parentSession: 'deck_alpha_brain',
        label: 'Helper',
        description: 'Helper session',
        cwd: '/work/alpha',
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

    const { App } = await importApp();
    const view = render(<App />);
    const layout = () => view.container.querySelector('.layout') as HTMLElement;

    try {
      await waitFor(() => expect(proListeners.has('proOpenSession')).toBe(true));
      await screen.findByTestId('session-pane-deck_alpha_brain');

      // Open mobile floating sub-session window and full-screen Remote Desktop workspace
      fireEvent.click(screen.getByText('subbar-open-sub-1'));
      const subWindow = await screen.findByTestId('sub-session-window-sub-1');
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      fireEvent.click(screen.getByText('controlled-nodes-panel'));
      await screen.findByTestId('remote-desktop-workspace');
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(true);
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('none');
      });

      // 1. proOpenSession({}) minimizes remote desktop (preserving connection) and reveals workspace/sub-window
      await act(async () => {
        proListeners.get('proOpenSession')?.({});
      });
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('contents');
      });
      expect(screen.getByTestId('remote-desktop-workspace')).toBeTruthy();

      // 2. Restore mobile remote desktop, then proOpenVoice minimizes it and triggers voice once on visible target
      fireEvent.click(screen.getByText('remote-desktop-restore'));
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(true);
      });
      await act(async () => {
        proListeners.get('proOpenVoice')?.({ serverId: 'srv-1', sessionName: 'deck_sub_1' });
      });
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect((subWindow.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('contents');
        expect(subWindow.getAttribute('data-voice-open-count')).toBe('1');
      });

      // 3. When a mandatory Ask dialog is open, generic proOpenVoice must NOT trigger behind the dialog
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-ask-block',
            ts: Date.now(),
            sessionId: 'deck_beta_brain',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_block_1', waitMs: 60_000, questions: [{ question: 'Confirm release?' }] },
          },
        });
      });
      await waitFor(() => expect(screen.getByText('Confirm release?')).toBeTruthy());
      const mainPane = screen.getByTestId('session-pane-deck_alpha_brain');
      const countBeforeAsk = mainPane.getAttribute('data-voice-open-count');
      await act(async () => {
        proListeners.get('proOpenVoice')?.({ serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
      });
      expect(mainPane.getAttribute('data-voice-open-count')).toBe(countBeforeAsk);
    } finally {
      view.unmount();
      nativeState.value = false;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('waits past 5s WS connected UI fallback until 12s main and sub catalogs arrive before routing native intents or generic voice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const proListeners = new Map<string, (payload: Record<string, unknown>) => void>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: string, fn: (payload: Record<string, unknown>) => void) => {
            proListeners.set(eventName, fn);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });

    // Seed stale cached main session so cached pane mounts immediately before real authority arrives
    writeCachedServerSessions('srv-1', [
      {
        name: 'deck_srv1_cached',
        project: 'Cached Project',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        label: 'Cached',
      } as any,
    ]);
    useSubSessionsState.loadedServerId = 'srv-1';
    useSubSessionsState.authoritativeLoadedServerId = null;

    let resolveSubAuth = false;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({ sessions: [] });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_cached');

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(proListeners.has('proOpenSession')).toBe(true));
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({ type: 'session.event', event: 'connected', session: '' });
      });

      // Fire native proOpenSession({ sessionName }) and generic proOpenVoice({}) BEFORE catalog arrives;
      // actually test proOpenVoice first against cached pane, then test proOpenSession after 5s fallback.
      await act(async () => {
        proListeners.get('proOpenVoice')?.({});
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_500);
      });
      // 5s WS fallback must NOT trigger generic voice on cached pane before real catalog arrives
      expect(screen.getByTestId('session-pane-deck_srv1_cached').getAttribute('data-voice-open-count')).toBe('0');

      // Also test native session_target surviving 5s UI fallback until 12s WS session_list
      await act(async () => {
        proListeners.get('proOpenSession')?.({ sessionName: 'deck_srv1_real' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_500); // total 12s elapsed
      });
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_default', project: 'Default', label: 'Default', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
            { name: 'deck_srv1_real', project: 'Real', label: 'Real', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_srv1_real').getAttribute('data-is-active')).toBe('true');
      });

      // Now main catalog is ready, but sub-sessions are NOT authoritatively loaded yet (authoritativeLoadedServerId === null):
      // proOpenSession({ label: 'Late Sub' }) must stay pending past REST/UI ready until sub-sessions load.
      await act(async () => {
        proListeners.get('proOpenSession')?.({ label: 'Late Sub' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(screen.queryByTestId('sub-session-window-sub-late')).toBeNull();

      useSubSessionsState.subSessions = [
        {
          id: 'sub-late',
          sessionName: 'deck_sub_late',
          parentSession: 'deck_srv1_real',
          label: 'Late Sub',
          description: 'Late helper',
          cwd: '/work/late',
          type: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
          serverId: 'srv-1',
        },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
      useSubSessionsState.authoritativeLoadedServerId = 'srv-1';
      resolveSubAuth = true;
      expect(resolveSubAuth).toBe(true);
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_default', project: 'Default', label: 'Default', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
            { name: 'deck_srv1_real', project: 'Real', label: 'Real', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-late').getAttribute('data-visible')).toBe('true');
      });
    } finally {
      view.unmount();
      nativeState.value = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('cancels prior native pendingNav on empty/task/unknown-label taps without disrupting non-native navigation', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const proListeners = new Map<string, (payload: Record<string, unknown>) => void>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: string, fn: (payload: Record<string, unknown>) => void) => {
            proListeners.set(eventName, fn);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });

    let resolveSrv2Sessions!: (data: { sessions: unknown[] }) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
          ],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'One A', label: 'One A', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path === '/api/server/srv-2/sessions') {
        return new Promise((resolve) => {
          resolveSrv2Sessions = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(proListeners.has('proOpenSession')).toBe(true));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_srv1_a').getAttribute('data-is-active')).toBe('true'));

      // 1. Old native tap queues cross-server pendingNav for srv-2/deck_srv2_b
      await act(async () => {
        proListeners.get('proOpenSession')?.({ serverId: 'srv-2', sessionName: 'deck_srv2_b' });
      });
      await waitFor(() => expect(typeof resolveSrv2Sessions).toBe('function'));

      // 2. Newer proOpenTask({}) arrives BEFORE srv-2 finishes loading; must invalidate old native pendingNav
      await act(async () => {
        proListeners.get('proOpenTask')?.({});
      });
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

      await act(async () => {
        resolveSrv2Sessions({
          sessions: [
            { name: 'deck_srv2_a', project_name: 'Two A', label: 'Two A', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_srv2_b', project_name: 'Two B', label: 'Two B', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });

      // Task Mode must stay open and stale deck_srv2_b must NOT steal active session
      expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy();
      expect(screen.getByTestId('session-pane-deck_srv2_b').getAttribute('data-is-active')).toBe('false');

      // 3. New generic non-native deck:navigate to srv-1/deck_srv1_a stays intact across an empty proOpenSession({}) tap
      let resolveSlowSrv1Again!: (data: { sessions: unknown[] }) => void;
      apiFetchMock.mockImplementation((path: string) => {
        if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
        if (path === '/api/server') {
          return Promise.resolve({
            servers: [
              { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
              { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
            ],
          });
        }
        if (path === '/api/server/srv-1/sessions') {
          return new Promise((resolve) => {
            resolveSlowSrv1Again = resolve as (data: { sessions: unknown[] }) => void;
          });
        }
        if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
        return Promise.resolve({});
      });

      await act(async () => {
        window.dispatchEvent(new CustomEvent('deck:navigate', { detail: { serverId: 'srv-1', session: 'deck_srv1_a' } }));
      });
      await waitFor(() => expect(typeof resolveSlowSrv1Again).toBe('function'));
      await act(async () => {
        proListeners.get('proOpenSession')?.({});
      });
      await act(async () => {
        resolveSlowSrv1Again({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'One A', label: 'One A', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_srv1_other', project_name: 'One Other', label: 'One Other', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_srv1_a').getAttribute('data-is-active')).toBe('true');
      });
    } finally {
      view.unmount();
      globalTaskModeStore.clearSessionState();
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('does not treat unconfirmed preservedCached rows from partial REST as authoritative for native voice or label routes', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const proListeners = new Map<string, (payload: Record<string, unknown>) => void>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: string, fn: (payload: Record<string, unknown>) => void) => {
            proListeners.set(eventName, fn);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });

    // Cached session A stays displayed after partial REST returns only B
    writeCachedServerSessions('srv-1', [
      {
        name: 'deck_srv1_cached_a',
        project: 'Cached Alpha',
        label: 'Cached Alpha',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
      } as any,
    ]);
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_b', project_name: 'Beta Project', label: 'Beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_cached_a');

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(proListeners.has('proOpenVoice')).toBe(true));
      // Both B (from REST) and preservedCached A are mounted, with A still active to prevent flicker
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_srv1_cached_a').getAttribute('data-is-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_srv1_b')).toBeTruthy();
      });

      // 1. Generic proOpenVoice({}) while unconfirmed cached A is active must NOT consume voice on A
      await act(async () => {
        proListeners.get('proOpenVoice')?.({});
      });
      expect(screen.getByTestId('session-pane-deck_srv1_cached_a').getAttribute('data-voice-open-count')).toBe('0');

      // 2. Authoritative WS session_list arrives with only B (A is confirmed absent):
      // A is removed per existing policy and voice was NEVER consumed on unconfirmed A.
      const ws = await getActiveWsClient();
      await act(async () => {
        ws.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_b', project: 'Beta Project', label: 'Beta', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });
      await waitFor(() => {
        expect(screen.queryByTestId('session-pane-deck_srv1_cached_a')).toBeNull();
      });
      expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-voice-open-count')).toBe('0');

      // 3. Partial REST with cached C (active from cache) + REST D:
      // - proOpenVoice({}) must stay at 0 while C is unconfirmed, then fire on C when WS confirms C.
      // - proOpenSession({ label: 'Cached C' }) while D is active must wait until WS confirms C.
      writeCachedServerSessions('srv-1', [
        {
          name: 'deck_srv1_cached_c',
          project: 'Cached C',
          label: 'Cached C',
          role: 'brain',
          agentType: 'claude-code-sdk',
          state: 'idle',
        } as any,
      ]);
      view.unmount();
      proListeners.clear();
      apiFetchMock.mockImplementation((path: string) => {
        if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
        if (path === '/api/server') {
          return Promise.resolve({
            servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
          });
        }
        if (path === '/api/server/srv-1/sessions') {
          return Promise.resolve({
            sessions: [
              { name: 'deck_srv1_d', project_name: 'Delta', label: 'Delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
            ],
          });
        }
        if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
        return Promise.resolve({});
      });
      localStorage.setItem('rcc_session', 'deck_srv1_d');
      window.history.replaceState(null, '', '#srv-1/deck_srv1_d');
      const view2 = render(<App />);
      try {
        await waitFor(() => expect(proListeners.has('proOpenSession')).toBe(true));
        await waitFor(() => {
          expect(screen.getByTestId('session-pane-deck_srv1_d').getAttribute('data-is-active')).toBe('true');
          expect(screen.getByTestId('session-pane-deck_srv1_cached_c')).toBeTruthy();
        });
        await act(async () => {
          proListeners.get('proOpenSession')?.({ label: 'Cached C' });
        });
        // Cached C is NOT REST-confirmed yet, so Delta must stay active while C stays pending
        expect(screen.getByTestId('session-pane-deck_srv1_d').getAttribute('data-is-active')).toBe('true');

        const ws2 = await getActiveWsClient();
        await act(async () => {
          ws2.emit({
            type: 'session_list',
            sessions: [
              { name: 'deck_srv1_d', project: 'Delta', label: 'Delta', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
              { name: 'deck_srv1_cached_c', project: 'Cached C', label: 'Cached C', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
            ],
          });
        });
        await waitFor(() => {
          expect(screen.getByTestId('session-pane-deck_srv1_cached_c').getAttribute('data-is-active')).toBe('true');
        });
      } finally {
        view2.unmount();
      }
    } finally {
      view.unmount();
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('hides sidebar Pro settings button in plain non-native browsers', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const view = render(<App />);
    try {
      await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(screen.queryByTestId('desktop-pro-settings-btn')).toBeNull();
      expect(screen.queryByTestId('sidebar-pro-settings-btn')).toBeNull();
      expect(screen.queryByTestId('mobile-pro-settings-btn')).toBeNull();
      expect(screen.queryByTestId('mobile-topbar-pro-btn')).toBeNull();
      expect(view.container.querySelector('.sidebar-brand-group')?.textContent).toBe('IM.codes');
    } finally {
      syncedPrefs.enabled = false;
      view.unmount();
    }
  }, 20000);

  it('surfaces Pro settings button at the top of mobile, fallback, and native-desktop sidebars when native plugin exists', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const openSettingsMock = vi.fn(async () => ({ opened: true }));
    const openPaywallMock = vi.fn(async () => ({ unlocked: false }));
    const prevHost = (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
    const prevUA = navigator.userAgent;
    const prevMaxTouch = navigator.maxTouchPoints;

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          openSettings: openSettingsMock,
          openPaywall: openPaywallMock,
          getProStatus: vi.fn(async () => ({ unlocked: false, active: false })),
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
    delete (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    try {
      const { App } = await importApp();
      const view = render(<App />);
      try {
        await screen.findByTestId('session-pane-deck_alpha_brain', {}, { timeout: 5000 });

        // 1. Mobile / fallback sidebar top headers show Crown + Pro buttons first, and mobile topbar shows Crown trigger.
        const sidebarProBtn = await screen.findByTestId('sidebar-pro-settings-btn');
        expect(sidebarProBtn.textContent?.trim()).toBe('Pro');
        expect(sidebarProBtn.querySelector('.pro-crown-glyph')).not.toBeNull();
        const sidebarBrandGroup = sidebarProBtn.closest('.sidebar-brand-group');
        expect(sidebarBrandGroup).not.toBeNull();
        expect(sidebarBrandGroup?.parentElement?.classList.contains('sidebar-header')).toBe(true);
        expect(sidebarProBtn.previousElementSibling?.textContent?.trim()).toBe('IM.codes');
        expect(sidebarBrandGroup?.nextElementSibling?.classList.contains('sidebar-header-actions')).toBe(true);
        fireEvent.click(sidebarProBtn);
        await waitFor(() => expect(openSettingsMock).toHaveBeenCalledTimes(1));

        const mobileTopbarProBtn = await screen.findByTestId('mobile-topbar-pro-btn');
        expect(mobileTopbarProBtn.closest('.mobile-server-bar')).not.toBeNull();
        expect(mobileTopbarProBtn.querySelector('.pro-crown-glyph')).not.toBeNull();
        expect(mobileTopbarProBtn.className).toContain('is-pro-locked');
        fireEvent.click(mobileTopbarProBtn);
        await waitFor(() => expect(openPaywallMock).toHaveBeenCalledWith({ reason: 'mobile_topbar' }));

        await act(async () => {
          window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: true, active: true } }));
        });
        await waitFor(() => expect(mobileTopbarProBtn.className).toContain('is-pro-unlocked'));
        fireEvent.click(mobileTopbarProBtn);
        await waitFor(() => expect(openSettingsMock).toHaveBeenCalledTimes(2));

        const mobileProBtn = await screen.findByTestId('mobile-pro-settings-btn');
        expect(mobileProBtn.textContent?.trim()).toBe('Pro');
        expect(mobileProBtn.querySelector('.pro-crown-glyph')).not.toBeNull();
        const header = mobileProBtn.closest('.mobile-sidebar-header');
        expect(header).not.toBeNull();
        expect(header?.querySelectorAll('button')[0]).toBe(mobileProBtn);
        const mobileBrandGroup = mobileProBtn.closest('.mobile-sidebar-brand-group');
        expect(mobileBrandGroup).not.toBeNull();
        const mobileTopRow = mobileBrandGroup?.parentElement;
        expect(mobileTopRow?.classList.contains('mobile-sidebar-top-row')).toBe(true);
        expect(mobileTopRow?.parentElement).toBe(header);
        expect(mobileProBtn.previousElementSibling?.textContent?.trim()).toBe('IM.codes');
        expect(mobileBrandGroup?.nextElementSibling?.classList.contains('mobile-sidebar-top-right')).toBe(true);
        expect(mobileTopRow?.nextElementSibling?.classList.contains('mobile-sidebar-actions')).toBe(true);
        const css = readStylesheetWithImports(process.cwd().split(/[\\/]/).pop() === 'web' ? 'src/styles.css' : 'web/src/styles.css');
        expect(css).toContain('.mobile-sidebar-brand-group,\n.sidebar-brand-group { display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex-shrink: 0; white-space: nowrap; }');

        const overlay = mobileProBtn.closest('.mobile-sidebar-overlay');
        const toggleBtn = view.container.querySelector('.mobile-sidebar-toggle') as HTMLButtonElement | null;
        expect(toggleBtn).toBeTruthy();
        fireEvent.click(toggleBtn!);
        await waitFor(() => expect(overlay?.classList.contains('open')).toBe(true));

        fireEvent.click(mobileProBtn);
        await waitFor(() => expect(openSettingsMock).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(overlay?.classList.contains('open')).toBe(false));

        // 2. Native desktop (iOS-on-Mac) <Sidebar> top row shows desktop-pro-settings-btn.
        (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__ = {
          isMacDesktop: true,
          pageZoomApplied: true,
        };
        await act(async () => {
          window.dispatchEvent(new CustomEvent('imcodes:native-host'));
        });

        const desktopProBtn = await screen.findByTestId('desktop-pro-settings-btn', {}, { timeout: 5000 });
        expect(desktopProBtn.textContent?.trim()).toBe('Pro');
        expect(desktopProBtn.querySelector('.pro-crown-glyph')).not.toBeNull();
        fireEvent.click(desktopProBtn);
        await waitFor(() => expect(openSettingsMock).toHaveBeenCalledTimes(4));
      } finally {
        view.unmount();
      }
    } finally {
      if (prevHost === undefined) delete (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
      else (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__ = prevHost;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prevUA });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: prevMaxTouch });
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('synchronizes imcodes_pro_theme_unlocked in localStorage and html.pro-unlocked across Pro transitions and preserves localStorage on unmount', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: false, active: false, verified: true })),
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: vi.fn(async () => undefined),
        },
      },
    });
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('imcodes_pro_theme_unlocked', '1');

    try {
      const { App } = await importApp();
      const view = render(<App />);
      try {
        await screen.findByTestId('session-pane-deck_alpha_brain', {}, { timeout: 5000 });

        await waitFor(() => {
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(false);
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('0');
        });

        await act(async () => {
          window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: true, active: true, verified: true } }));
        });
        await waitFor(() => {
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(true);
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('1');
        });

        await act(async () => {
          window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: false, active: false, verified: true } }));
        });
        await waitFor(() => {
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(false);
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('0');
        });

        await act(async () => {
          window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: true, active: true, verified: true } }));
        });
        await waitFor(() => {
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(true);
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('1');
        });
      } finally {
        view.unmount();
      }
      expect(document.documentElement.classList.contains('pro-unlocked')).toBe(false);
      expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('1');
    } finally {
      localStorage.removeItem('imcodes_pro_theme_unlocked');
      document.documentElement.classList.remove('pro-unlocked');
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('syncs native Pro crown + theme-color + localStorage on LoginPage without rcc_auth, and clears stale cached 1 only after native probe settles', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    loginAttemptState.useRealLoginPage = true;
    localStorage.removeItem('rcc_auth');

    const themeMeta = document.createElement('meta');
    themeMeta.setAttribute('name', 'theme-color');
    themeMeta.setAttribute('content', '#0a0e1a');
    document.head.appendChild(themeMeta);

    try {
      // Pin dark mode when testing dark Obsidian-Gold Pro theme-color transitions
      localStorage.setItem(APP_THEME_STORAGE_KEY, APP_THEME_MODE.DARK);
      // 1. Fresh unauthenticated native launch (no cache) with StoreKit unlocked -> shows Pro crown on LoginPage
      localStorage.removeItem('imcodes_pro_theme_unlocked');
      document.documentElement.classList.remove('pro-unlocked');
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getProStatus: vi.fn(async () => ({ unlocked: true, active: true, verified: true })),
            addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
            syncCustomServers: vi.fn(async () => undefined),
            updateLiveActivity: vi.fn(async () => undefined),
          },
        },
      });

      const { App } = await importApp();
      const unlockedView = render(<App />);
      try {
        await waitFor(() => {
          expect(unlockedView.container.querySelector('.login-brand-logo-wrap svg.login-brand-pro-crown')).not.toBeNull();
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(true);
          expect(themeMeta.getAttribute('content')).toBe('#080b10');
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('1');
        });

        // Live revoke while still on LoginPage clears theme + hint + theme-color immediately
        await act(async () => {
          window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: false, active: false, verified: true } }));
        });
        await waitFor(() => {
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(false);
          expect(themeMeta.getAttribute('content')).toBe('#0a0e1a');
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('0');
        });
      } finally {
        unlockedView.unmount();
      }

      // 2. Stale '1' cache on unauthenticated launch: must NOT clobber pro-unlocked/#080b10/'1' while initial native probe is pending,
      // then clears everything + restores #0a0e1a once native probe explicitly resolves revoked ({ unlocked: false }).
      let resolvePendingStatus!: (res: { unlocked: boolean; active: boolean; verified: boolean }) => void;
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getProStatus: vi.fn(() => new Promise((resolve) => { resolvePendingStatus = resolve; })),
            addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
            syncCustomServers: vi.fn(async () => undefined),
            updateLiveActivity: vi.fn(async () => undefined),
          },
        },
      });
      localStorage.setItem('imcodes_pro_theme_unlocked', '1');
      document.documentElement.classList.add('pro-unlocked');
      themeMeta.setAttribute('content', '#080b10');

      const revokedView = render(<App />);
      try {
        await waitFor(() => {
          expect(revokedView.container.querySelector('.login-brand-logo-wrap svg.login-brand-pro-crown')).not.toBeNull();
        });
        // Initial probe still pending -> pre-paint Pro theme must remain intact
        expect(document.documentElement.classList.contains('pro-unlocked')).toBe(true);
        expect(themeMeta.getAttribute('content')).toBe('#080b10');
        expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('1');

        await act(async () => {
          resolvePendingStatus({ unlocked: false, active: false, verified: true });
          await Promise.resolve();
        });
        await waitFor(() => {
          expect(document.documentElement.classList.contains('pro-unlocked')).toBe(false);
          expect(themeMeta.getAttribute('content')).toBe('#0a0e1a');
          expect(localStorage.getItem('imcodes_pro_theme_unlocked')).toBe('0');
        });
      } finally {
        revokedView.unmount();
      }
    } finally {
      loginAttemptState.useRealLoginPage = false;
      themeMeta.remove();
      localStorage.removeItem(APP_THEME_STORAGE_KEY);
      localStorage.removeItem('imcodes_pro_theme_unlocked');
      document.documentElement.classList.remove('pro-unlocked');
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('forwards real-time latestBrainTexts detail onto running main sessions (excluding incognito) and prioritizes imcodes_lang', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: updateLiveActivityMock,
        },
      },
    });

    const taskWsInstances: Array<{
      open: () => void;
      emitMessage: (data: unknown) => void;
    }> = [];
    class MockTaskWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      private listeners = new Map<string, Set<(ev: any) => void>>();
      constructor(_url: string) {
        const self = this;
        taskWsInstances.push({
          open: () => {
            self.readyState = 1;
            for (const fn of self.listeners.get('open') ?? []) fn({});
          },
          emitMessage: (payload: unknown) => {
            const ev = { data: JSON.stringify(payload) };
            for (const fn of self.listeners.get('message') ?? []) fn(ev);
          },
        });
      }
      addEventListener(type: string, fn: (ev: any) => void) {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(fn);
      }
      removeEventListener(type: string, fn: (ev: any) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      send(_data: string) {}
      close() { this.readyState = 3; }
    }
    vi.stubGlobal('WebSocket', MockTaskWebSocket as any);

    const { clearGlobalTaskModeSessionState, globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    clearGlobalTaskModeSessionState();
    globalTaskModeStore.setAuthScope({ userId: 'user-1', baseUrl: 'http://localhost' });

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'running' },
            { name: 'deck_srv1_incog', project_name: 'Secret', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'running', incognito: true },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path.startsWith('/api/global-tasks/ws-ticket')) return Promise.resolve({ ticket: 'gt-ticket-2' });
      return Promise.resolve({});
    });

    localStorage.setItem('imcodes_lang', 'zh-CN');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(taskWsInstances.length).toBeGreaterThanOrEqual(1));
      const ws1 = wsInstances[wsInstances.length - 1]!;
      const taskWs = taskWsInstances[taskWsInstances.length - 1]!;
      ws1.connected = true;
      await act(async () => {
        taskWs.open();
        taskWs.emitMessage({
          type: 'global_tasks.snapshot',
          tasks: [],
          brains: [
            {
              serverId: 'srv-1',
              serverName: 'Server One',
              serverOnline: true,
              sessionName: 'deck_srv1_a',
              projectName: 'Alpha',
              label: 'Alpha',
              state: 'running',
              agentType: 'claude-code-sdk',
            },
          ],
          servers: [{ id: 'srv-1', name: 'Server One', online: true }],
          ts: Date.now(),
        });
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
            { name: 'deck_srv1_incog', project: 'Secret', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'running', incognito: true },
          ],
        });
      });

      await act(async () => {
        taskWs.emitMessage({
          type: 'global_tasks.brain_text',
          event: {
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
            projectName: 'Alpha',
            eventId: 'evt-brain-1',
            text: 'Running migration unit tests now',
            ts: Date.now(),
          },
        });
        taskWs.emitMessage({
          type: 'global_tasks.brain_text',
          event: {
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_incog',
            projectName: 'Secret',
            eventId: 'evt-brain-incog',
            text: 'Top secret incognito message',
            ts: Date.now(),
          },
        });
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.locale).toBe('zh-CN');
        expect(lastCall?.activeItems).toEqual([
          {
            label: 'Alpha',
            badge: 'cc',
            colorHex: '#7c3aed',
            state: 'running',
            detail: 'Running migration unit tests now',
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
          },
        ]);
      }, { timeout: 2500 });

      // Second live brain_text replaces detail cleanly on Lock Screen updates.
      await act(async () => {
        taskWs.emitMessage({
          type: 'global_tasks.brain_text',
          event: {
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
            projectName: 'Alpha',
            eventId: 'evt-brain-2',
            text: 'All 18 tests passed, committing locally',
            ts: Date.now() + 10,
          },
        });
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.activeItems).toEqual([
          {
            label: 'Alpha',
            badge: 'cc',
            colorHex: '#7c3aed',
            state: 'running',
            detail: 'All 18 tests passed, committing locally',
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
          },
        ]);
      }, { timeout: 2500 });
    } finally {
      clearGlobalTaskModeSessionState();
      view.unmount();
      localStorage.removeItem('imcodes_lang');
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('prefers newer watchProjectionStore user_prompt/streaming hints over older latestBrainTexts and clears cleanly on unmount', async () => {
    nativeState.value = true;
    localStorage.setItem('imcodes_lang', 'zh-CN');
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    const nativeListeners = new Map<string, (payload: Record<string, unknown>) => void>();

    const { watchProjectionStore } = await import('../src/watch-projection.js');
    let activeHint: { detail?: string; detailKind?: 'user_prompt' | 'reply' | 'tool'; startedAt?: number; updatedAt?: number } | undefined;
    let notifyHint: (() => void) | null = null;
    vi.mocked(watchProjectionStore.subscribeLiveActivityHints!).mockImplementation((cb) => {
      notifyHint = cb;
      return () => {
        if (notifyHint === cb) notifyHint = null;
      };
    });
    vi.mocked(watchProjectionStore.getLiveActivityMainSessionHint!).mockImplementation((sessionName, expectedServerId) => {
      if (sessionName === 'deck_srv1_a' && (!expectedServerId || expectedServerId === 'srv-1')) {
        return activeHint;
      }
      return undefined;
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (evt: string, cb: (payload: Record<string, unknown>) => void) => {
            nativeListeners.set(evt, cb);
            return { remove: vi.fn(async () => undefined) };
          }),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: updateLiveActivityMock,
          getLiveActivityPreferences: vi.fn(async () => ({ mainSessionsOnly: true })),
          setLiveActivityPreferences: vi.fn(async () => undefined),
        },
      },
    });

    const taskWsInstances: Array<{
      open: () => void;
      emitMessage: (data: unknown) => void;
    }> = [];
    class MockTaskWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      private listeners = new Map<string, Set<(ev: any) => void>>();
      constructor(_url: string) {
        const self = this;
        taskWsInstances.push({
          open: () => {
            self.readyState = 1;
            for (const fn of self.listeners.get('open') ?? []) fn({});
          },
          emitMessage: (payload: unknown) => {
            const ev = { data: JSON.stringify(payload) };
            for (const fn of self.listeners.get('message') ?? []) fn(ev);
          },
        });
      }
      addEventListener(type: string, fn: (ev: any) => void) {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(fn);
      }
      removeEventListener(type: string, fn: (ev: any) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      send(_data: string) {}
      close() { this.readyState = 3; }
    }
    vi.stubGlobal('WebSocket', MockTaskWebSocket as any);

    const { clearGlobalTaskModeSessionState, globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    clearGlobalTaskModeSessionState();
    globalTaskModeStore.setAuthScope({ userId: 'user-1', baseUrl: 'http://localhost' });

    useSubSessionsState.subSessions = [];
    useSubSessionsState.visibleSubSessions = [];
    useSubSessionsState.loadedServerId = 'srv-1';

    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'running' },
            { name: 'deck_srv1_incog', project_name: 'Secret', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'running', incognito: true },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path.startsWith('/api/global-tasks/ws-ticket')) return Promise.resolve({ ticket: 'gt-ticket-hint' });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(taskWsInstances.length).toBeGreaterThanOrEqual(1));
      const ws1 = wsInstances[wsInstances.length - 1]!;
      const taskWs = taskWsInstances[taskWsInstances.length - 1]!;
      ws1.connected = true;
      const baseTs = Date.now();
      await act(async () => {
        taskWs.open();
        taskWs.emitMessage({
          type: 'global_tasks.snapshot',
          tasks: [],
          brains: [
            {
              serverId: 'srv-1',
              serverName: 'Server One',
              serverOnline: true,
              sessionName: 'deck_srv1_a',
              projectName: 'Alpha',
              label: 'Alpha',
              state: 'running',
              agentType: 'claude-code-sdk',
            },
          ],
          servers: [{ id: 'srv-1', name: 'Server One', online: true }],
          ts: baseTs,
        });
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
            { name: 'deck_srv1_incog', project: 'Secret', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'running', incognito: true },
          ],
        });
        taskWs.emitMessage({
          type: 'global_tasks.brain_text',
          event: {
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
            projectName: 'Alpha',
            eventId: 'evt-stale-brain',
            text: 'Previous turn finished answer',
            ts: baseTs,
          },
        });
      });

      // Active turn starts with a newer user_prompt hint -> must override stale latestBrainTexts and format 正在处理「...」
      await act(async () => {
        activeHint = {
          detail: '检查灵动岛同步',
          detailKind: 'user_prompt',
          startedAt: baseTs + 1000,
          updatedAt: baseTs + 1000,
        };
        notifyHint?.();
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.activeItems).toEqual([
          {
            label: 'Alpha',
            badge: 'cc',
            colorHex: '#7c3aed',
            state: 'running',
            startedAt: baseTs + 1000,
            detail: '正在处理「检查灵动岛同步」',
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
          },
        ]);
      }, { timeout: 2500 });

      // Streaming reply chunk arrives -> hint switches immediately to reply detail
      await act(async () => {
        activeHint = {
          detail: '正在核对 bridge 状态推送逻辑',
          detailKind: 'reply',
          startedAt: baseTs + 1000,
          updatedAt: baseTs + 2000,
        };
        notifyHint?.();
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.activeItems).toEqual([
          {
            label: 'Alpha',
            badge: 'cc',
            colorHex: '#7c3aed',
            state: 'running',
            startedAt: baseTs + 1000,
            detail: '正在核对 bridge 状态推送逻辑',
            serverId: 'srv-1',
            serverName: 'Server One',
            sessionName: 'deck_srv1_a',
          },
        ]);
      }, { timeout: 2500 });

      await act(async () => {
        ws1.emit({
          type: 'timeline.event',
          event: {
            eventId: 'evt-auto-state-check',
            sessionId: 'deck_srv1_a',
            ts: baseTs + 2500,
            type: 'session.state',
            payload: { state: 'running', automation: true },
          },
        });
      });
      expect(vi.mocked(watchProjectionStore.handleTimelineEvent)).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'evt-auto-state-check' }),
        'srv-1',
        { externalRelayOrigin: null, accountUserId: 'user-1' },
      );
      expect(vi.mocked(watchProjectionStore.updateSessionState)).toHaveBeenCalledWith(
        'deck_srv1_a',
        'running',
        false,
        undefined,
        'srv-1',
        { externalRelayOrigin: null, accountUserId: 'user-1' },
      );
    } finally {
      clearGlobalTaskModeSessionState();
      vi.mocked(watchProjectionStore.subscribeLiveActivityHints!).mockImplementation(() => vi.fn());
      vi.mocked(watchProjectionStore.getLiveActivityMainSessionHint!).mockImplementation(() => null as unknown as undefined);
      view.unmount();
      localStorage.removeItem('imcodes_lang');
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('sets data-non-developer-mode="true" on .layout only when nonDeveloperMode is enabled and keeps Cloud Docs buttons mounted and clickable', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    nonDevMockState.value = 'developer';

    const { App } = await importApp();
    const view = render(<App />);

    try {
      const desktopCloudBtn = await screen.findByTestId('desktop-cloud-docs-btn');
      const mobileCloudBtn = await screen.findByTestId('mobile-cloud-docs-btn');
      const layout = () => view.container.querySelector('.layout') as HTMLElement;

      expect(layout()).toBeTruthy();
      expect(layout().getAttribute('data-non-developer-mode')).toBeNull();

      await act(async () => {
        nonDevMockState.set('non_developer');
      });
      await waitFor(() => {
        expect(layout().getAttribute('data-non-developer-mode')).toBe('true');
      });

      expect(screen.getByTestId('desktop-cloud-docs-btn')).toBe(desktopCloudBtn);
      expect(screen.getByTestId('mobile-cloud-docs-btn')).toBe(mobileCloudBtn);
      expect(mobileCloudBtn.getAttribute('aria-pressed')).toBe('false');

      fireEvent.click(mobileCloudBtn);
      await waitFor(() => {
        expect(mobileCloudBtn.getAttribute('aria-pressed')).toBe('true');
        expect(desktopCloudBtn.getAttribute('aria-pressed')).toBe('true');
      });

      await act(async () => {
        nonDevMockState.set('developer');
      });
      await waitFor(() => {
        expect(layout().getAttribute('data-non-developer-mode')).toBeNull();
      });
    } finally {
      nonDevMockState.value = 'developer';
      view.unmount();
    }
  }, 15000);

  it('opens in-app SubSessionRenameDialog from SubSessionWindow without window.prompt and clears whitespace-only submissions', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    const subWin = {
      id: 'sub-win-rename',
      sessionName: 'deck_sub_win_rename',
      type: 'claude-code-sdk',
      runtimeType: 'transport',
      label: 'win-initial',
      state: 'idle',
      parentSession: 'deck_alpha_brain',
      cwd: '/tmp/proj',
    };
    const renameSpy = vi.fn();
    const promptSpy = vi.fn();
    vi.stubGlobal('prompt', promptSpy);
    useSubSessionsState.subSessions = [subWin];
    useSubSessionsState.visibleSubSessions = [subWin];
    useSubSessionsState.renameMock = renameSpy;

    const { App } = await importApp();
    const view = render(<App />);

    try {
      fireEvent.click(await screen.findByText('subbar-open-sub-win-rename'));
      const renameBtn = await screen.findByText('sub-window-rename-sub-win-rename');
      fireEvent.click(renameBtn);

      expect(promptSpy).not.toHaveBeenCalled();
      const overlay = document.body.querySelector('[data-testid="subsession-rename-overlay"]') as HTMLDivElement | null;
      const dialog = document.body.querySelector('[data-testid="subsession-rename-dialog"]') as HTMLFormElement | null;
      const input = document.body.querySelector('[data-testid="subsession-rename-input"]') as HTMLInputElement | null;
      expect(overlay).not.toBeNull();
      expect(dialog).not.toBeNull();
      expect(Number(overlay!.style.zIndex)).toBeGreaterThanOrEqual(20010);
      expect(input?.value).toBe('win-initial');

      fireEvent.input(input!, { target: { value: '  updated-win  ' } });
      fireEvent.click(document.body.querySelector('[data-testid="subsession-rename-submit"]') as HTMLButtonElement);
      expect(renameSpy).toHaveBeenCalledWith('sub-win-rename', 'updated-win');
      expect(document.body.querySelector('[data-testid="subsession-rename-dialog"]')).toBeNull();

      // Whitespace-only submit clears label to empty string ('') for renameSubSession
      fireEvent.click(renameBtn);
      const secondInput = document.body.querySelector('[data-testid="subsession-rename-input"]') as HTMLInputElement;
      fireEvent.input(secondInput, { target: { value: '   ' } });
      fireEvent.click(document.body.querySelector('[data-testid="subsession-rename-submit"]') as HTMLButtonElement);
      expect(renameSpy).toHaveBeenCalledWith('sub-win-rename', '');
      expect(promptSpy).not.toHaveBeenCalled();
    } finally {
      useSubSessionsState.renameMock = null;
      useSubSessionsState.subSessions = [];
      useSubSessionsState.visibleSubSessions = [];
      vi.unstubAllGlobals();
      view.unmount();
    }
  }, 15000);

  it('calls watchProjectionStore.resetAccountState before configuring next native account key and remounting root', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://native.example');
    getAuthKeyMock.mockResolvedValue('key-user-a');
    getAuthKeyIdMock.mockResolvedValue('kid-a');

    const { storeAccountCredentials } = await import('../src/biometric-auth-v3.js');
    await storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-a',
      username: 'alice',
      displayName: 'Alice',
      apiKey: 'key-user-a',
      keyId: 'kid-a',
      makeActive: true,
    });
    await storeAccountCredentials({
      serverUrl: 'https://native.example',
      userId: 'user-b',
      username: 'bob',
      displayName: 'Bob',
      apiKey: 'key-user-b',
      keyId: 'kid-b',
      makeActive: false,
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-a', baseUrl: 'https://native.example' }));
    let activeUser = 'user-a';
    fetchMeMock.mockImplementation(async () => ({
      id: activeUser,
      username: activeUser === 'user-b' ? 'bob' : 'alice',
      display_name: activeUser === 'user-b' ? 'Bob' : 'Alice',
      is_admin: false,
      has_password: true,
    }));
    apiFetchMock.mockImplementation(async (path: string, opts?: { bearerToken?: string }) => {
      if (path === '/api/auth/user/me') {
        return opts?.bearerToken === 'key-user-b'
          ? { id: 'user-b', username: 'bob', display_name: 'Bob', is_admin: false }
          : { id: 'user-a', username: 'alice', display_name: 'Alice', is_admin: false };
      }
      if (path === '/api/server') return { servers: [] };
      return {};
    });

    const { watchProjectionStore } = await import('../src/watch-projection.js');
    const resetMock = vi.mocked(watchProjectionStore.resetAccountState);
    resetMock.mockClear();
    configureApiKeyMock.mockClear();

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await screen.findAllByText('account.switch_count_hint');
      const triggers = await screen.findAllByTestId('account-switcher-trigger');
      fireEvent.click(triggers[0]!);
      const switchUserB = (await screen.findAllByTestId('switch-account-user-b'))[0]!;

      resetMock.mockClear();
      configureApiKeyMock.mockClear();
      activeUser = 'user-b';
      fireEvent.click(switchUserB);

      await waitFor(() => {
        expect(JSON.parse(localStorage.getItem('rcc_auth') ?? '{}').userId).toBe('user-b');
      });

      expect(resetMock).toHaveBeenCalledTimes(1);
      expect(configureApiKeyMock).toHaveBeenCalledWith('key-user-b');
      const resetOrder = resetMock.mock.invocationCallOrder[0]!;
      const keyUserBCallIndex = configureApiKeyMock.mock.calls.findIndex((args) => args[0] === 'key-user-b');
      expect(keyUserBCallIndex).toBeGreaterThanOrEqual(0);
      const configureOrder = configureApiKeyMock.mock.invocationCallOrder[keyUserBCallIndex]!;
      expect(resetOrder).toBeLessThan(configureOrder);
    } finally {
      syncedPrefs.enabled = false;
      view.unmount();
    }
  }, 20_000);

  it('clears OTA Ready banner and required blocker state on null invalidation without dropping real blockers, and keys dismissal by origin+version', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://srv-a.example' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://srv-a.example');
    getAuthKeyMock.mockResolvedValue('secret-key');

    const { App } = await importApp();
    const view = render(<App />);

    try {
      await screen.findByTestId('session-pane-deck_alpha_brain');

      // 1. Dispatch OTA_UPDATE_READY_EVENT for (v10, srv-a) -> banner shows Restart & Update
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 10, origin: 'https://srv-a.example' },
        }));
      });
      expect(await screen.findByText('pc_app_update.restart_and_update')).toBeTruthy();

      // Dismiss (v10, srv-a); same (v10, srv-a) stays dismissed
      fireEvent.click(screen.getByText('appUpdate.later'));
      await waitFor(() => expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull());
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 10, origin: 'https://srv-a.example' },
        }));
      });
      expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull();

      // Same version 10 on DIFFERENT origin srv-b MUST reset dismissal and display banner again
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 10, origin: 'https://srv-b.example' },
        }));
      });
      expect(await screen.findByText('pc_app_update.restart_and_update')).toBeTruthy();

      // While OTA ready is active, clicking Files button triggers blocking dialog (from OTA advisory)
      fireEvent.click(screen.getByTitle('picker.files'));
      expect(await screen.findByRole('alertdialog')).toBeTruthy();

      // 2. Dispatch null invalidation (e.g. origin switch cancel) -> banner AND OTA-only blocker clear cleanly!
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', { detail: null }));
      });
      await waitFor(() => expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull());
      expect(screen.queryByRole('alertdialog')).toBeNull();

      // Clicking Files now proceeds without being blocked by stale appUpdateRequiredRef!
      fireEvent.click(screen.getByTitle('picker.files'));
      expect(screen.queryByRole('alertdialog')).toBeNull();

      // 3. Independent real chunk_load_failed + OTA ready -> null invalidation strips otaReady while preserving real blocker!
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:app-update-required', {
          detail: { reason: 'chunk_load_failed', loadedBuildId: 'b1', blocking: true },
        }));
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', {
          detail: { version: 11, origin: 'https://srv-b.example' },
        }));
      });
      expect(await screen.findByText('pc_app_update.restart_and_update')).toBeTruthy();
      expect(screen.getByText('appUpdate.chunk_title')).toBeTruthy();

      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:ota-update-ready', { detail: null }));
      });
      expect(screen.getByText('appUpdate.chunk_title')).toBeTruthy();
      expect(screen.queryByText('pc_app_update.restart_and_update')).toBeNull();
      expect(screen.getByText('appUpdate.refresh_continue')).toBeTruthy();
    } finally {
      syncedPrefs.enabled = false;
      view.unmount();
    }
  }, 20_000);

  it('skips cross-server startup prewarm on native iOS, caps server-switch prewarm to 2, keeps recent hidden sub on routine iOS hide within budget, and prunes hidden retainedOpenSubIds on memory-warning', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb(Date.now()), 16));
    const { prewarmTimelineCacheFromDb } = await import('../src/hooks/useTimeline.js');
    const prewarmSpy = prewarmTimelineCacheFromDb as unknown as ReturnType<typeof vi.fn>;
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

    nativeState.value = true;
    document.documentElement.setAttribute('data-native-platform', 'ios');
    apiConfigState.baseUrl = 'https://srv-a.example';
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://srv-a.example' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://srv-a.example');
    getAuthKeyMock.mockResolvedValue('secret-key');
    writeCachedServerSessions('srv-2', [
      { name: 'deck_beta_brain', project: 'beta', role: 'brain', state: 'idle', agentType: 'claude-code' } as any,
      { name: 'deck_gamma_brain', project: 'gamma', role: 'brain', state: 'idle', agentType: 'codex' } as any,
      { name: 'deck_delta_brain', project: 'delta', role: 'brain', state: 'idle', agentType: 'gemini' } as any,
    ]);
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        const base = serverList().servers[0];
        return {
          servers: [
            { ...base, id: 'srv-1', name: 'Alpha', status: 'online', isOwner: true },
            { ...base, id: 'srv-2', name: 'Beta', status: 'online', isOwner: true },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        const base = sessionList().sessions[0]!;
        return {
          sessions: [
            base,
            { ...base, name: 'deck_beta_brain', project_name: 'Beta', label: 'Beta Brain', project_dir: '/work/beta' },
            { ...base, name: 'deck_gamma_brain', project_name: 'Gamma', label: 'Gamma Brain', project_dir: '/work/gamma' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return { sessions: [] };
      }
      if (path === '/api/server/srv-1/team/list' || path === '/api/server/srv-2/team/list') return { team: [] };
      if (path === '/api/server/srv-1/cron/jobs' || path === '/api/server/srv-2/cron/jobs') return { jobs: [] };
      return {};
    });
    useSubSessionsState.subSessions = [
      {
        id: 'sub-a',
        sessionName: 'deck_sub_alpha',
        parentSession: 'deck_alpha_brain',
        label: 'Alpha Sub',
        description: 'Alpha sub',
        cwd: '/work/alpha',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-b',
        sessionName: 'deck_sub_beta',
        parentSession: 'deck_beta_brain',
        label: 'Beta Sub',
        description: 'Beta sub',
        cwd: '/work/beta',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
      {
        id: 'sub-c',
        sessionName: 'deck_sub_gamma',
        parentSession: 'deck_gamma_brain',
        label: 'Gamma Sub',
        description: 'Gamma sub',
        cwd: '/work/gamma',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    const view = render(<App />);
    try {
      await screen.findByTestId('session-pane-deck_alpha_brain');
      await new Promise((resolve) => setTimeout(resolve, 250));
      // 1. Startup multi-server prewarm loop skipped on native iOS
      expect(prewarmSpy).not.toHaveBeenCalled();

      // 2. Open sub-a on tab deck_alpha_brain
      fireEvent.click(await screen.findByText('subbar-open-sub-a'));
      const winA = await screen.findByTestId('sub-session-window-sub-a');
      expect((winA.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('contents');

      // Switch to tab deck_beta_brain -> sub-a remains retained (display: none), open sub-b (display: contents)
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      fireEvent.click(await screen.findByText('subbar-open-sub-b'));
      const winB = await screen.findByTestId('sub-session-window-sub-b', undefined, { timeout: 5000 });
      await waitFor(() => {
        expect((screen.getByTestId('sub-session-window-sub-a').closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('none');
        expect((winB.closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('contents');
      });

      // imcodes:memory-warning unmounts hidden sub-a while keeping active visible sub-b mounted
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      await waitFor(() => {
        expect(screen.queryByTestId('sub-session-window-sub-a')).toBeNull();
        expect(screen.getByTestId('sub-session-window-sub-b')).toBeTruthy();
      });

      // Switch back to deck_alpha_brain (restoring open sub-a and making sub-b hidden),
      // then routine iOS visibilitychange=hidden keeps recent hidden sub-b mounted within the 1-hidden budget alongside open sub-a
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await screen.findByTestId('session-pane-deck_alpha_brain', undefined, { timeout: 5000 });
      await screen.findByTestId('sub-session-window-sub-a', undefined, { timeout: 5000 });
      await waitFor(() => {
        expect((screen.getByTestId('sub-session-window-sub-b').closest('[data-subsession-retained]') as HTMLElement)?.style.display).toBe('none');
      });

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-b')).toBeTruthy();
        expect(screen.getByTestId('sub-session-window-sub-a')).toBeTruthy();
      });

      // Real imcodes:memory-warning drops hidden sub-b aggressively while keeping open sub-a mounted
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      await waitFor(() => {
        expect(screen.queryByTestId('sub-session-window-sub-b')).toBeNull();
        expect(screen.getByTestId('sub-session-window-sub-a')).toBeTruthy();
      });

      // Verify 3-tab LRU recency: open sub-b, open sub-c, revisit tab A (sub-a moves to MRU!),
      // then switch to tab B (sub-b active; sub-a is more recent than sub-c) -> routine hide keeps sub-a & sub-b, prunes stale sub-c!
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      await screen.findByTestId('sub-session-window-sub-b', undefined, { timeout: 5000 });

      fireEvent.click(screen.getByText('tabs-select-deck_gamma_brain'));
      await screen.findByTestId('session-pane-deck_gamma_brain', undefined, { timeout: 5000 });
      fireEvent.click(await screen.findByText('subbar-open-sub-c'));
      await screen.findByTestId('sub-session-window-sub-c', undefined, { timeout: 5000 });

      // Re-activate already-retained tab alpha -> moves sub-a to MRU tail ahead of sub-c
      fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
      await screen.findByTestId('session-pane-deck_alpha_brain', undefined, { timeout: 5000 });
      await screen.findByTestId('sub-session-window-sub-a', undefined, { timeout: 5000 });

      // Switch to beta -> active: sub-b; hidden: sub-c (older) then sub-a (MRU)
      fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
      await screen.findByTestId('session-pane-deck_beta_brain', undefined, { timeout: 5000 });
      await screen.findByTestId('sub-session-window-sub-b', undefined, { timeout: 5000 });

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(screen.queryByTestId('sub-session-window-sub-c')).toBeNull();
        expect(screen.getByTestId('sub-session-window-sub-a')).toBeTruthy();
        expect(screen.getByTestId('sub-session-window-sub-b')).toBeTruthy();
      });

      // 3. Explicit server selection triggers prewarm capped at limit: 2
      fireEvent.click(screen.getByTestId('server-icon-srv-2'));
      await waitFor(() => expect(prewarmSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          { serverId: 'srv-2', sessionId: 'deck_beta_brain' },
          { serverId: 'srv-2', sessionId: 'deck_gamma_brain' },
          { serverId: 'srv-2', sessionId: 'deck_delta_brain' },
        ]),
        { limit: 2 },
      ));
    } finally {
      view.unmount();
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  }, 20_000);

  it('wires showErrorToast to useSubSessions and renders dismissible role="alert" error toast', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const alertSpy = vi.spyOn(globalThis, 'alert').mockImplementation(() => {});
    const { App } = await importApp();
    const view = render(<App />);

    try {
      await waitFor(() => expect(typeof useSubSessionsState.onCreateError).toBe('function'));
      await act(async () => {
        useSubSessionsState.onCreateError?.('Failed to create session: boom');
      });

      const alertToast = await screen.findByRole('alert');
      expect(alertToast.classList.contains('toast-error')).toBe(true);
      expect(alertToast.textContent).toContain('Failed to create session: boom');
      expect(alertSpy).not.toHaveBeenCalled();

      fireEvent.click(alertToast.querySelector('.toast-close') as HTMLButtonElement);
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    } finally {
      alertSpy.mockRestore();
      view.unmount();
    }
  }, 15000);

  it('commits cached native UI before removing a warm logo while Preferences is still pending', async () => {
    nativeState.value = true;
    apiConfigState.baseUrl = 'https://native.example.com';
    localStorage.setItem('deck_server_url', 'https://native.example.com');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    writeCachedServerSessions('srv-1', [{ name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', agentType: 'codex-sdk', state: 'idle' } as any]);
    let resolveUrl!: (url: string) => void;
    getServerUrlMock.mockImplementation(() => new Promise<string>((resolve) => { resolveUrl = resolve; }));
    (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore = true;
    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);
    const container = document.createElement('div');
    document.body.appendChild(container);
    let childrenAtRemoval = 0;
    const originalRemove = splash.remove.bind(splash);
    splash.remove = () => { childrenAtRemoval = container.childElementCount; originalRemove(); };
    vi.useFakeTimers();
    const { App } = await importApp();
    const view = render(<App />, { container });
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(container.childElementCount).toBeGreaterThan(0);
      expect(document.getElementById('splash')).toBeNull();
      expect(childrenAtRemoval).toBeGreaterThan(0);
      expect(getAuthKeyMock).not.toHaveBeenCalled();
      expect(configureApiKeyMock).not.toHaveBeenCalled();
      expect(apiFetchMock.mock.calls.filter(([path]) => path === '/api/server')).toHaveLength(0);
      expect(wsInstances).toHaveLength(0);
      view.unmount();
      await act(async () => { resolveUrl('https://native.example.com'); await Promise.resolve(); });
      expect(getAuthKeyMock).not.toHaveBeenCalled();
    } finally {
      view.unmount(); container.remove(); splash.remove();
      delete (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore;
      vi.useRealTimers();
    }
  }, 15000);

  it('removes the HTML splash immediately (0ms) on desktop Web when nativeReady is already true', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    vi.useFakeTimers();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      // Desktop Web takes the 0ms immediate path: no 120ms floor and no 80ms exit timer
      expect(document.getElementById('splash')).toBeNull();
    } finally {
      vi.useRealTimers();
      view.unmount();
      splash.remove();
    }
  }, 15000);

  it('keeps HTML splash for 2000ms from first paint on mobile cold launch without cachedAuth even after nativeReady flips true', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('native-key-1');
    let resolveMe!: (val: { id: string }) => void;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        return new Promise((resolve) => { resolveMe = resolve; });
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    vi.useFakeTimers();
    const { SplashScreen } = await import('@capacitor/splash-screen');
    vi.mocked(SplashScreen.hide).mockClear();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      // Advance 200ms while /me is still pending: splash must stay up
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(document.getElementById('splash')).toBe(splash);

      // Resolve /me at 200ms: SplashScreen.hide fires and Effect reruns with nativeReady=true,
      // but cold launch decision stays locked at 2000ms (not downgraded to 0ms by sessionStorage).
      await act(async () => {
        resolveMe({ id: 'user-1' });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(SplashScreen.hide).toHaveBeenCalledWith({ fadeOutDuration: 0 });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(document.getElementById('splash')).toBe(splash);

      // At 1000ms (and 1999ms), splash is still visible
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(document.getElementById('splash')).toBe(splash);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(999);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);

      // At 2000ms from first paint, exit fade begins
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(splash.classList.contains('splash-exit')).toBe(true);
      expect(document.getElementById('splash')).toBe(splash);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(document.getElementById('splash')).toBeNull();
    } finally {
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('clears cached identity when the native credential is missing without opening a socket', async () => {
    nativeState.value = true;
    localStorage.setItem('deck_server_url', 'https://native.example.com');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue(null);
    const { App } = await importApp();
    const view = render(<App />);
    try {
      expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
      expect(localStorage.getItem('rcc_auth')).toBeNull();
      expect(configureApiKeyMock).not.toHaveBeenCalled();
      expect(clearApiKeyMock).toHaveBeenCalled();
      expect(wsInstances).toHaveLength(0);
    } finally { view.unmount(); }
  }, 15000);

  it('clears stale native auth and lands on LoginPage when startup /me returns 401', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'stale-user', baseUrl: 'https://native.example.com' }));
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('expired-key');
    const { ApiError } = await import('../src/api.js');
    apiFetchMock.mockImplementation(async (path: string, init?: { skipAuthExpired?: boolean; bearerToken?: string }) => {
      if (path === '/api/auth/user/me') {
        expect(init?.skipAuthExpired).toBe(true);
        expect(init?.bearerToken).toBe('expired-key');
        if (!init?.skipAuthExpired) authExpiredState.handler?.('expired');
        throw new ApiError(401, 'unauthorized');
      }
      return {};
    });

    const { App } = await importApp();
    const view = render(<App />);
    try {
      expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();
      expect(clearAuthKeyMock).toHaveBeenCalledWith('https://native.example.com');
      expect(clearAuthKeyIdMock).toHaveBeenCalledWith('https://native.example.com');
      expect(clearApiKeyMock).toHaveBeenCalled();
      expect(localStorage.getItem('rcc_auth')).toBeNull();
    } finally {
      view.unmount();
      nativeState.value = false;
    }
  }, 15000);

  it('continues to stored auth state offline and preserves apiKey when startup /me fails with network error', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('offline-valid-key');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        throw new TypeError('Network request failed');
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const { App } = await importApp();
    const view = render(<App />);
    try {
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
      expect(configureApiKeyMock).toHaveBeenCalledWith('offline-valid-key');
      expect(clearApiKeyMock).not.toHaveBeenCalled();
      expect(clearAuthKeyMock).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      nativeState.value = false;
    }
  }, 15000);

  it('runs cachedAuth /me verification in parallel (aborting at 1500ms) while keeping mobile cold-launch splash up for 2000ms', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('slow-net-key');
    let capturedSignal: AbortSignal | undefined;
    apiFetchMock.mockImplementation(async (path: string, init?: { signal?: AbortSignal }) => {
      if (path === '/api/auth/user/me') {
        capturedSignal = init?.signal;
        return new Promise(() => {});
      }
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    vi.useFakeTimers();
    const { SplashScreen } = await import('@capacitor/splash-screen');
    vi.mocked(SplashScreen.hide).mockClear();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      // Native init completes immediately with cachedAuth and starts background /me without blocking
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(SplashScreen.hide).toHaveBeenCalledWith({ fadeOutDuration: 0 });
      expect(configureApiKeyMock).toHaveBeenCalledWith('slow-net-key');
      expect(capturedSignal?.aborted).toBe(false);
      // Cold launch HTML splash remains visible at 1000ms
      await act(async () => {
        await vi.advanceTimersByTimeAsync(900);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(document.getElementById('splash')).toBe(splash);

      // Background /me aborts cleanly at 1500ms while cold splash stays up until 2000ms
      await act(async () => {
        await vi.advanceTimersByTimeAsync(550);
      });
      expect(capturedSignal?.aborted).toBe(true);
      expect(splash.classList.contains('splash-exit')).toBe(false);

      // At 2000ms, splash begins exit fade
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
      });
      expect(splash.classList.contains('splash-exit')).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(document.getElementById('splash')).toBeNull();
      expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(clearApiKeyMock).not.toHaveBeenCalled();
      expect(clearAuthKeyMock).not.toHaveBeenCalled();
      expect(localStorage.getItem('rcc_auth')).toBe(JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
      expect(screen.queryByRole('button', { name: 'login-page' })).toBeNull();
    } finally {
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('bounds hanging cold-boot startup /me without cachedAuth to 1500ms while completing 2000ms cold-launch splash', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('cold-slow-key');
    let capturedSignal: AbortSignal | undefined;
    apiFetchMock.mockImplementation(async (path: string, init?: { signal?: AbortSignal }) => {
      if (path === '/api/auth/user/me') {
        capturedSignal = init?.signal;
        return new Promise(() => {});
      }
      return {};
    });

    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    vi.useFakeTimers();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1400);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(capturedSignal?.aborted).toBe(false);

      // Hanging /me aborts at 1500ms, nativeReady flips true, and splash finishes the 2000ms floor
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(capturedSignal?.aborted).toBe(true);
      expect(clearApiKeyMock).toHaveBeenCalled();
      expect(splash.classList.contains('splash-exit')).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
      });
      expect(splash.classList.contains('splash-exit')).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(document.getElementById('splash')).toBeNull();
    } finally {
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('starts splash exit immediately without another 2000ms wait when nativeReady resolves after 2500ms on cold launch', async () => {
    nativeState.value = true;
    getServerUrlMock.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve('https://native.example.com'), 2500);
    }));
    getAuthKeyMock.mockResolvedValue(null);

    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    vi.useFakeTimers();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2400);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);

      // At 2500ms, getServerUrl resolves and nativeReady becomes true -> elapsed >= 2000ms so exit starts immediately
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(splash.classList.contains('splash-exit')).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(document.getElementById('splash')).toBeNull();
    } finally {
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('removes splash in 0ms on mobile intra-session reload (sessionStorage marker present)', async () => {
    nativeState.value = true;
    sessionStorage.setItem('imcodes_splash_cold_booted', '1');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('warm-key');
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
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('removes splash in 0ms on mobile iOS WebContent termination reload (__imcodesSplashWarmRestore = true)', async () => {
    nativeState.value = true;
    (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('warm-key');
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
    const view = render(<App />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(splash.classList.contains('splash-exit')).toBe(false);
      expect(document.getElementById('splash')).toBeNull();
      expect((window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore).toBeUndefined();
      vi.useRealTimers();
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    } finally {
      vi.useRealTimers();
      delete (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore;
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('removes splash in 0ms on mobile navigation.type === reload even with empty sessionStorage', async () => {
    nativeState.value = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('reload-key');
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
    const getEntriesSpy = vi.spyOn(performance, 'getEntriesByType').mockImplementation((type: string) => (
      type === 'navigation' ? ([{ type: 'reload' }] as unknown as PerformanceEntryList) : []
    ));
    const { App } = await importApp();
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
      getEntriesSpy.mockRestore();
      vi.useRealTimers();
      view.unmount();
      splash.remove();
      nativeState.value = false;
    }
  }, 15000);

  it('consumes __imcodesSplashWarmRestore and marks sessionStorage when pre-paint script already removed #splash (imcodesSplashSkip=1)', async () => {
    nativeState.value = true;
    document.documentElement.dataset.imcodesSplashSkip = '1';
    (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('warm-key');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    vi.useFakeTimers();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(document.getElementById('splash')).toBeNull();
      expect((window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore).toBeUndefined();
      expect(sessionStorage.getItem('imcodes_splash_cold_booted')).toBe('1');
      vi.useRealTimers();
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    } finally {
      delete document.documentElement.dataset.imcodesSplashSkip;
      delete (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore;
      vi.useRealTimers();
      view.unmount();
      nativeState.value = false;
    }
  }, 15000);

  it('consumes __imcodesSplashWarmRestore when only splash-skip class is present (via hasPrePaintSplashSkip)', async () => {
    nativeState.value = true;
    document.documentElement.classList.add('splash-skip');
    (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'https://native.example.com' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    getServerUrlMock.mockResolvedValue('https://native.example.com');
    getAuthKeyMock.mockResolvedValue('warm-key');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      return {};
    });

    vi.useFakeTimers();
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(document.getElementById('splash')).toBeNull();
      expect((window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore).toBeUndefined();
      expect(sessionStorage.getItem('imcodes_splash_cold_booted')).toBe('1');
      vi.useRealTimers();
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
    } finally {
      document.documentElement.classList.remove('splash-skip');
      delete (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore;
      vi.useRealTimers();
      view.unmount();
      nativeState.value = false;
    }
  }, 15000);


});
