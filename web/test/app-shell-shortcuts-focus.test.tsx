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

describe('App shell keyboard shortcuts, visual tab order, auto-focus & quote focus', () => {
  beforeEach(() => setupKeyboardShortcutsBeforeEach());

  it('navigates tabs in visual SessionTabs order (pinned + tab_order) and servers via non-Mac Alt+IKJL while .controls-input has focus, without intercepting Ctrl+W/S/A/D', async () => {
    // Visual order should be: deck_gamma_brain (pinned), deck_beta_brain (first in tab_order), deck_alpha_brain
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_gamma_brain');
    localStorage.setItem('rcc_tab_pinned', JSON.stringify(['deck_gamma_brain']));
    localStorage.setItem('rcc_tab_order', JSON.stringify(['deck_beta_brain', 'deck_alpha_brain', 'deck_gamma_brain']));

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const gammaComposer = await screen.findByTestId('pane-composer-deck_gamma_brain');
      await waitFor(() => expect(document.activeElement).toBe(gammaComposer));

      // Ctrl+w / Ctrl+d MUST NOT intercept on Windows/Linux (avoids closing/conflicting with browser tabs)
      const ctrlWEvt = new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true });
      gammaComposer.dispatchEvent(ctrlWEvt);
      expect(ctrlWEvt.defaultPrevented).toBe(false);
      const ctrlDEvt = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true });
      gammaComposer.dispatchEvent(ctrlDEvt);
      expect(ctrlDEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true');

      // Alt+l wins with highest priority inside .xterm / .xterm-helper-textarea on Windows/Linux, then Alt+j restores gamma;
      // .remote-desktop-canvas, <input>, [contenteditable], and [data-shortcut-recording] remain deferred.
      const xtermWrap = document.createElement('div');
      xtermWrap.className = 'xterm';
      const xtermInput = document.createElement('textarea');
      xtermInput.className = 'xterm-helper-textarea';
      xtermWrap.appendChild(xtermInput);
      document.body.appendChild(xtermWrap);
      xtermInput.focus();
      const xtermAltL = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      xtermInput.dispatchEvent(xtermAltL);
      expect(xtermAltL.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      const xtermAltJ = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      xtermInput.dispatchEvent(xtermAltJ);
      expect(xtermAltJ.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true'));
      act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 1, clientY: 1 })); });
      xtermWrap.remove();

      const rdCanvas = document.createElement('canvas');
      rdCanvas.className = 'remote-desktop-canvas';
      rdCanvas.tabIndex = 0;
      document.body.appendChild(rdCanvas);
      rdCanvas.focus();
      const rdAltK = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      rdCanvas.dispatchEvent(rdAltK);
      expect(rdAltK.defaultPrevented).toBe(false);
      rdCanvas.remove();

      const plainInput = document.createElement('input');
      document.body.appendChild(plainInput);
      plainInput.focus();
      const inputAltJ = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      plainInput.dispatchEvent(inputAltJ);
      expect(inputAltJ.defaultPrevented).toBe(false);
      plainInput.remove();

      const ceDiv = document.createElement('div');
      ceDiv.contentEditable = 'true';
      ceDiv.tabIndex = 0;
      document.body.appendChild(ceDiv);
      ceDiv.focus();
      const ceAltI = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      ceDiv.dispatchEvent(ceAltI);
      expect(ceAltI.defaultPrevented).toBe(false);
      ceDiv.remove();

      const recBtn = document.createElement('button');
      recBtn.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recBtn);
      recBtn.focus();
      const recAltL = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      recBtn.dispatchEvent(recAltL);
      expect(recAltL.defaultPrevented).toBe(false);
      recBtn.remove();

      gammaComposer.focus();

      // Alt+l from inside .controls-input switches to next visual tab (deck_beta_brain) & calls preventDefault()
      const { isHoverPreviewSuppressed } = await import('../src/hover-preview-gate.js');
      expect(isHoverPreviewSuppressed()).toBe(false);
      act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 400, clientY: 220 })); });

      const rightEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      gammaComposer.dispatchEvent(rightEvt);
      expect(rightEvt.defaultPrevented).toBe(true);
      expect(isHoverPreviewSuppressed()).toBe(true);

      // Same-coordinate synthetic move after tab switch keeps suppression active until pointer moves.
      act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 400, clientY: 220 })); });
      expect(isHoverPreviewSuppressed()).toBe(true);
      act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 402, clientY: 220 })); });
      expect(isHoverPreviewSuppressed()).toBe(false);

      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      const betaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(betaComposer));

      // Alt+j wraps/steps back to deck_gamma_brain
      const leftEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      betaComposer.dispatchEvent(leftEvt);
      expect(leftEvt.defaultPrevented).toBe(true);
      expect(isHoverPreviewSuppressed()).toBe(true);
      act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 403, clientY: 220 })); });
      expect(isHoverPreviewSuppressed()).toBe(false);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true'));
      await waitFor(() => expect(document.activeElement).toBe(gammaComposer));

      // Alt+k switches to next server (srv-2 -> deck_delta_brain), auto-focuses its composer, and suppresses hover previews
      const downEvt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      gammaComposer.dispatchEvent(downEvt);
      expect(downEvt.defaultPrevented).toBe(true);
      expect(isHoverPreviewSuppressed()).toBe(true);
      act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 404, clientY: 220 })); });
      expect(isHoverPreviewSuppressed()).toBe(false);

      const deltaComposer = await screen.findByTestId('pane-composer-deck_delta_brain');
      await waitFor(() => expect(document.activeElement).toBe(deltaComposer));

      // Alt+i switches back to srv-1
      const upEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      deltaComposer.dispatchEvent(upEvt);
      expect(upEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain')).toBeTruthy());
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('supports macOS Alt+IKJL primary and Ctrl+W/S/A/D secondary defaults, independent secondary clear, blocking guards, and custom overrides', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Secondary Ctrl+d / Ctrl+a defaults work on macOS and show pressed secondary keycaps in watermark
      const ctrlDEvt = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(ctrlDEvt);
      expect(ctrlDEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌃', 'D']);

      const betaComposerForCtrlA = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(betaComposerForCtrlA));
      const ctrlAEvt = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
      betaComposerForCtrlA.dispatchEvent(ctrlAEvt);
      expect(ctrlAEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌃', 'A']);

      // Legacy Ctrl+ArrowRight and Meta+Shift+ArrowRight should NOT trigger under unified Alt+IKJL + Ctrl+WSAD defaults
      const ctrlArrowEvt = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(ctrlArrowEvt);
      expect(ctrlArrowEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      const metaShiftRight = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(metaShiftRight);
      expect(metaShiftRight.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // macOS unified Option/Alt+l triggers tabNext inside composer
      const altL = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(altL);
      expect(altL.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));

      // Non-editable sidebar/button focus also responds to Option+j dead-key (tabPrev via window capture)
      const settingsBtn = screen.getByText('server-settings');
      settingsBtn.focus();
      const altJDead = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      settingsBtn.dispatchEvent(altJDead);
      expect(altJDead.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));

      // Switch to beta so subsequent guards verify non-switching
      const altLAgain = new KeyboardEvent('keydown', { key: '¬', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(altLAgain);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));

      // Inside .xterm, Option+j takes highest priority and switches beta -> alpha; Option+l restores beta for remaining blocking checks
      const xtermWrap = document.createElement('div');
      xtermWrap.className = 'xterm';
      const xtermInput = document.createElement('textarea');
      xtermInput.className = 'xterm-helper-textarea';
      xtermWrap.appendChild(xtermInput);
      document.body.appendChild(xtermWrap);
      xtermInput.focus();
      const termEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      xtermInput.dispatchEvent(termEvt);
      expect(termEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      const termBackEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      xtermInput.dispatchEvent(termBackEvt);
      expect(termBackEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      xtermWrap.remove();

      // Blocking guard: non-composer text input does NOT intercept
      const plainInput = document.createElement('input');
      plainInput.type = 'text';
      document.body.appendChild(plainInput);
      plainInput.focus();
      const inputEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      plainInput.dispatchEvent(inputEvt);
      expect(inputEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      plainInput.remove();

      // Blocking guard: shortcut recording button does NOT intercept
      const recBtn = document.createElement('button');
      recBtn.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recBtn);
      recBtn.focus();
      const recEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      recBtn.dispatchEvent(recEvt);
      expect(recEvt.defaultPrevented).toBe(false);
      recBtn.remove();

      // Open Settings -> Alt+j is blocked while Settings overlay is open -> customize explicit Meta+ArrowLeft/Right override
      fireEvent.click(screen.getByText('server-settings'));
      expect(screen.getByText('settings-page')).toBeTruthy();

      const whileSettingsEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(whileSettingsEvt);
      expect(whileSettingsEvt.defaultPrevented).toBe(false);

      fireEvent.click(screen.getByText('settings-meta-tab-shortcuts'));
      fireEvent.click(screen.getByText('settings-back'));

      // Explicit custom Meta+ArrowLeft/Right override still works immediately (while unmapped Alt+j does not)
      const betaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
      betaComposer.focus();
      const unmappedAltJ = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      betaComposer.dispatchEvent(unmappedAltJ);
      expect(unmappedAltJ.defaultPrevented).toBe(false);

      const customMetaLeft = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, bubbles: true, cancelable: true });
      betaComposer.dispatchEvent(customMetaLeft);
      expect(customMetaLeft.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));

      // Further customize to Alt+ArrowRight -> switches immediately from alpha -> beta
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(screen.getByText('settings-custom-shortcuts'));
      fireEvent.click(screen.getByText('settings-back'));

      const alphaComposerAgain = screen.getByTestId('pane-composer-deck_alpha_brain');
      alphaComposerAgain.focus();
      const customAltRight = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true, cancelable: true });
      alphaComposerAgain.dispatchEvent(customAltRight);
      expect(customAltRight.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));

      // Clearing ONLY macOS secondary Ctrl+a stops intercepting Ctrl+A while keeping Option+J working
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(screen.getByText('settings-clear-mac-ctrl-a'));
      fireEvent.click(screen.getByText('settings-back'));

      const betaComposerClearedCtrlA = screen.getByTestId('pane-composer-deck_beta_brain');
      betaComposerClearedCtrlA.focus();
      const clearedCtrlA = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
      betaComposerClearedCtrlA.dispatchEvent(clearedCtrlA);
      expect(clearedCtrlA.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');

      const keptAltJ = new KeyboardEvent('keydown', { key: '∆', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      betaComposerClearedCtrlA.dispatchEvent(keptAltJ);
      expect(keptAltJ.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌥', 'J']);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('auto-focuses SubSessionWindow composer on desktop, skips auto-focus on mobile, and focuses composer on pinned-panel quote', async () => {
    useSubSessionsState.subSessions = [
      {
        id: 'sub-focus-1',
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub-focus-1',
        parentSession: 'deck_alpha_brain',
        label: 'Focus Worker',
        type: 'codex',
        state: 'idle',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    localStorage.setItem('rcc_sync_sidebar_pinned_panels', JSON.stringify({
      t: 10,
      v: [{ id: 'pin-sub-1', type: 'subsession', serverId: 'srv-1', props: { sessionName: 'deck_sub_sub-focus-1', serverId: 'srv-1' } }],
    }));

    const { App } = await importApp();
    render(<App />);

    const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
    await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

    // Clicking pinned-quote from sidebar button appends quote and returns focus to active composer
    const pinnedQuoteBtn = await screen.findByTestId('pinned-quote-filebrowser:deck_alpha_brain');
    pinnedQuoteBtn.focus();
    fireEvent.click(pinnedQuoteBtn);
    expect(alphaComposer.textContent).toContain('> quoted from pinned');
    expect(document.activeElement).toBe(alphaComposer);

    // Opening sub-session window on desktop auto-focuses sub-window composer .controls-input
    fireEvent.click(screen.getByText('subbar-open'));
    const subComposer = await screen.findByTestId('sub-window-controls-input-sub-focus-1');
    await waitFor(() => expect(document.activeElement).toBe(subComposer));

    cleanup();

    // Mobile: auto-focus and desktop keyboard shortcuts MUST NOT trigger
    const originalUA = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    });
    try {
      const mobileMod = await importApp();
      render(<mobileMod.App />);
      const mobileComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(document.activeElement).not.toBe(mobileComposer);

      const mobileRight = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(mobileRight);
      expect(mobileRight.defaultPrevented).toBe(false);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUA });
    }
  }, 15000);

  it('refocuses main composer after visiting a terminal sub-session and returning, and recovers focus once after an overlay blocks target switch', async () => {
    useSubSessionsState.subSessions = [
      {
        id: 'sub-term-1',
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub-term-1',
        parentSession: 'deck_alpha_brain',
        label: 'Terminal Worker',
        type: 'codex',
        state: 'idle',
        viewMode: 'terminal',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
    await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

    // Open terminal-mode subwindow -> composer is NOT focused and terminal retains focus across polling renders
    fireEvent.click(screen.getByText('subbar-open'));
    const subRoot = await screen.findByTestId('sub-session-window-sub-term-1');
    expect(subRoot.getAttribute('data-view-mode')).toBe('terminal');
    const termInput = document.createElement('textarea');
    termInput.className = 'xterm-helper-textarea';
    subRoot.appendChild(termInput);
    termInput.focus();
    expect(document.activeElement).toBe(termInput);

    // Emit WS session_list polling update while terminal subwindow stays open -> terminal keeps focus
    act(() => {
      wsInstances[wsInstances.length - 1]?.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code', state: 'running' },
          { name: 'deck_beta_brain', project: 'beta', role: 'brain', agentType: 'codex-sdk', state: 'idle' },
        ],
      });
    });
    expect(document.activeElement).toBe(termInput);

    // Click main tab deck_alpha_brain -> closes subwindow and refocuses main composer
    fireEvent.click(screen.getByText('tabs-select-deck_alpha_brain'));
    await waitFor(() => expect(subRoot.getAttribute('data-visible')).toBe('false'));
    await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

    // While staying on deck_alpha_brain, if user focuses another control, polling must NOT steal focus back
    const tabBtn = screen.getByText('tabs-select-deck_beta_brain');
    const unrelatedBtn = screen.getByText('server-toggle-sidebar');
    unrelatedBtn.focus();
    expect(document.activeElement).toBe(unrelatedBtn);
    act(() => {
      wsInstances[wsInstances.length - 1]?.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code', state: 'idle' },
          { name: 'deck_beta_brain', project: 'beta', role: 'brain', agentType: 'codex-sdk', state: 'idle' },
        ],
      });
    });
    expect(document.activeElement).toBe(unrelatedBtn);

    // Blocked-target recovery: open a modal overlay -> switch to deck_beta_brain while blocked -> close modal -> beta composer focuses
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const modalInput = document.createElement('input');
    modal.appendChild(modalInput);
    document.body.appendChild(modal);
    modalInput.focus();

    fireEvent.click(tabBtn);
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
    expect(document.activeElement).toBe(modalInput);

    modal.remove();
    const betaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
    await waitFor(() => expect(document.activeElement).toBe(betaComposer));
  }, 15000);

  it('persists Ctrl+Shift++ and Shift+PageDown shortcut overrides across reload and uses them to navigate tabs and servers', async () => {
    syncedPrefs.enabled = true;
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      await screen.findByTestId('pane-composer-deck_alpha_brain');

      // Configure Ctrl+Shift+Plus for tabNext and Shift+PageDown for serverNext via SettingsPage
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(screen.getByText('settings-plus-shortcuts'));
      fireEvent.click(screen.getByText('settings-back'));

      // Simulate reload with persisted keyboard_shortcuts_v1 preference intact
      cleanup();
      const reloadedMod = await importApp();
      render(<reloadedMod.App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Press Ctrl+Shift++ (`key: '+'`, `code: 'Equal'`) inside composer -> navigates to deck_beta_brain
      const plusEvt = new KeyboardEvent('keydown', { key: '+', code: 'Equal', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(plusEvt);
      expect(plusEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      const sessionHud = screen.getByTestId('server-switch-watermark');
      expect(sessionHud.getAttribute('data-switch-kind')).toBe('session');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('beta');
      expect(
        Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent),
      ).toEqual(['Ctrl', 'Shift', '+']);

      // Press Shift+PageDown inside composer -> switches server to srv-2
      const betaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(betaComposer));
      const pageDownEvt = new KeyboardEvent('keydown', { key: 'PageDown', code: 'PageDown', shiftKey: true, bubbles: true, cancelable: true });
      betaComposer.dispatchEvent(pageDownEvt);
      expect(pageDownEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(localStorage.getItem('rcc_server')).toBe('srv-2'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
      const customKeycaps = Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent);
      expect(customKeycaps).toEqual(['Shift', 'PgDn']);
    } finally {
      syncedPrefs.enabled = false;
  machineTerminalHarnessState.realComponent = null;
  machineTerminalHarnessState.emitConnectOnConnect = false;
  machineTerminalHarnessState.extraCapabilities = [];
    }
  }, 15000);

  it('opens and focuses numbered sub-session composer via configurable modifiers + 1..9 and closes all via modifier + 0', async () => {
    useSubSessionsState.subSessions = [
      {
        id: 'sub-quick-1',
        serverId: 'srv-1',
        sessionName: 'deck_sub_quick_1',
        parentSession: 'deck_alpha_brain',
        type: 'claude-code-sdk',
        runtimeType: 'transport',
        label: 'First Sub',
        state: 'idle',
      },
      {
        id: 'sub-quick-2',
        serverId: 'srv-1',
        sessionName: 'deck_sub_quick_2',
        parentSession: 'deck_alpha_brain',
        type: 'codex-sdk',
        runtimeType: 'transport',
        label: 'Second Sub',
        state: 'idle',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const mainInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(mainInput));

      // Ctrl+0 when none open: prevents default and stays a clean no-op
      const emptyCloseEvt = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(emptyCloseEvt);
      expect(emptyCloseEvt.defaultPrevented).toBe(true);
      expect(screen.queryByTestId('sub-session-window-sub-quick-1')).toBeNull();

      // Alt+1 from main composer (including macOS Option glyph) -> opens sub-quick-1 and auto-focuses sub-quick-1 composer
      const open1Evt = new KeyboardEvent('keydown', { key: '¡', code: 'Digit1', altKey: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(open1Evt);
      expect(open1Evt.defaultPrevented).toBe(true);
      const sub1Input = await screen.findByTestId('sub-window-controls-input-sub-quick-1');
      await waitFor(() => expect(document.activeElement).toBe(sub1Input));

      // Out-of-bounds Alt+5 (macOS Option+5 = '∞') in active workspace MUST still be consumed without opening anything
      const oobSubEvt = new KeyboardEvent('keydown', { key: '∞', code: 'Digit5', altKey: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(oobSubEvt);
      expect(oobSubEvt.defaultPrevented).toBe(true);
      expect(screen.queryByTestId('sub-session-window-sub-quick-2')).toBeNull();

      // Alt+2 while sub-quick-1 composer is focused -> opens sub-quick-2 and auto-focuses sub-quick-2 composer
      const open2Evt = new KeyboardEvent('keydown', { key: '™', code: 'Digit2', altKey: true, bubbles: true, cancelable: true });
      sub1Input.dispatchEvent(open2Evt);
      expect(open2Evt.defaultPrevented).toBe(true);
      const sub2Input = await screen.findByTestId('sub-window-controls-input-sub-quick-2');
      await waitFor(() => expect(document.activeElement).toBe(sub2Input));

      // Re-pressing Alt+2 toggles sub-quick-2 closed (minimized) and returns focus to sub1Input
      const toggleClose2Evt = new KeyboardEvent('keydown', { key: '™', code: 'Digit2', altKey: true, bubbles: true, cancelable: true });
      sub2Input.dispatchEvent(toggleClose2Evt);
      expect(toggleClose2Evt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('sub-session-window-sub-quick-1').getAttribute('data-visible')).toBe('true');
        expect(document.activeElement).toBe(sub1Input);
      });

      // Re-pressing Alt+2 opens & auto-focuses sub-quick-2 again
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true }));
      const reopenedSub2Input = await screen.findByTestId('sub-window-controls-input-sub-quick-2');
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('true');
        expect(document.activeElement).toBe(reopenedSub2Input);
      });

      // Blocking guards: IME composing / active shortcut recording must NOT fire Ctrl+0
      const imeEvt = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
      window.dispatchEvent(imeEvt);
      expect(imeEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('sub-session-window-sub-quick-1')).toBeTruthy();

      const recorder = document.createElement('button');
      recorder.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recorder);
      const recEvt = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      recorder.dispatchEvent(recEvt);
      expect(recEvt.defaultPrevented).toBe(false);
      recorder.remove();

      // Ctrl+0 inside .xterm-helper-textarea DOES trigger return-to-main-window and minimizes open sub-sessions
      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      const xtermArea = document.createElement('textarea');
      xtermArea.className = 'xterm-helper-textarea';
      xterm.appendChild(xtermArea);
      document.body.appendChild(xterm);
      xtermArea.focus();
      const termEvt = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      xtermArea.dispatchEvent(termEvt);
      expect(termEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('false');
      });
      xterm.remove();

      // Re-open sub-quick-1 and sub-quick-2 before testing Ctrl+0 from sub-session composer
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-quick-1').getAttribute('data-visible')).toBe('true'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true }));
      const sub2Reopened = await screen.findByTestId('sub-window-controls-input-sub-quick-2');
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('true'));

      // Ctrl+0 closes all open sub-session windows and prevents default
      sub2Reopened.focus();
      const closeAllEvt = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      sub2Input.dispatchEvent(closeAllEvt);
      expect(closeAllEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('false');
      });

      // Reverse visual order -> Alt+1 now opens sub-quick-2 and focuses its input
      fireEvent.click(screen.getByText('subbar-reverse-order'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true }));
      const reorderedFirstInput = await screen.findByTestId('sub-window-controls-input-sub-quick-2');
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('true');
        expect(document.activeElement).toBe(reorderedFirstInput);
      });

      // Customize subSessionCloseAll to Alt+Shift+x -> plain Ctrl+0 stops triggering, Alt+Shift+x closes all
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-close-all-alt-shift-x'));
      fireEvent.click(screen.getByText('settings-back'));

      const plainCtrl0 = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(plainCtrl0);
      expect(plainCtrl0.defaultPrevented).toBe(false);
      expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('true');

      const customCloseAllEvt = new KeyboardEvent('keydown', { key: 'X', code: 'KeyX', altKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(customCloseAllEvt);
      expect(customCloseAllEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('false'));

      // Configure Ctrl+Shift -> Ctrl+Shift+Digit1 (key '!') toggles open and then toggles closed again
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-subsession-ctrl-shift'));
      fireEvent.click(screen.getByText('settings-back'));

      const ctrlShift1 = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrlShift1);
      expect(ctrlShift1.defaultPrevented).toBe(true);
      const reopenedInput = await screen.findByTestId('sub-window-controls-input-sub-quick-2');
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('true');
        expect(document.activeElement).toBe(reopenedInput);
      });

      const ctrlShift1Close = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrlShift1Close);
      expect(ctrlShift1Close.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-quick-2').getAttribute('data-visible')).toBe('false');
        expect(document.activeElement).toBe(mainInput);
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('gives all App shortcuts highest priority over focused shell .xterm windows and terminal viewMode without sending PTY keystrokes', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Server One', baseUrl: 'http://localhost:1' },
            { id: 'srv-2', name: 'Server Two', baseUrl: 'http://localhost:2' },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            sessionList().sessions[0],
            {
              name: 'deck_beta_brain',
              project_name: 'Beta',
              role: 'brain',
              agent_type: 'claude-code',
              agent_version: '2.0',
              state: 'idle',
              project_dir: '/work/beta',
              runtime_type: 'process',
              label: 'Beta Brain',
              description: 'Second session',
            },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        return {
          sessions: [{
            name: 'deck_srv2_brain',
            project_name: 'Srv2',
            role: 'brain',
            agent_type: 'claude-code',
            agent_version: '2.0',
            state: 'idle',
            project_dir: '/work/srv2',
          }],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });
    useSubSessionsState.subSessions = [
      {
        id: 'sub-shell-1',
        serverId: 'srv-1',
        sessionName: 'deck_sub_shell_1',
        parentSession: 'deck_alpha_brain',
        type: 'shell',
        runtimeType: 'process',
        label: 'Shell 1',
        state: 'idle',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      const ws = await getActiveWsClient();
      ws.sendInput.mockClear();

      // Open shell sub-session window & focus simulated .xterm-helper-textarea inside it
      fireEvent.click(screen.getByText('subbar-open-sub-shell-1'));
      const shellWin = await screen.findByTestId('sub-session-window-sub-shell-1');
      const xtermWrap = document.createElement('div');
      xtermWrap.className = 'xterm';
      const xtermTa = document.createElement('textarea');
      xtermTa.className = 'xterm-helper-textarea';
      xtermWrap.appendChild(xtermTa);
      shellWin.appendChild(xtermWrap);
      xtermTa.focus();

      // 1. tabNext (Alt+L) & tabPrev (Alt+J) win inside .xterm
      const tabNextEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(tabNextEvt);
      expect(tabNextEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));

      const tabPrevEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(tabPrevEvt);
      expect(tabPrevEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));

      // 2. Ctrl+1..9 main tab switch wins inside .xterm
      const ctrl2Evt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(ctrl2Evt);
      expect(ctrl2Evt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));

      // 3. Ctrl+B toggles sidebar cleanly inside .xterm-helper-textarea
      const sidebar = screen.getByTestId('sidebar-panel');
      expect(sidebar.getAttribute('data-collapsed')).toBe('false');
      const ctrlBEvt = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(ctrlBEvt);
      expect(ctrlBEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('sidebar-panel').getAttribute('data-collapsed')).toBe('true'));

      // 4. Alt+1 toggles shell sub-session closed and opens again
      const alt1CloseEvt = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(alt1CloseEvt);
      expect(alt1CloseEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-shell-1').getAttribute('data-visible')).toBe('false'));

      // Re-open sub-shell-1 with Alt+1, then test Ctrl+0 & serverNext (Alt+K) & Task Mode (Ctrl+Shift+T) & Settings (Ctrl+,)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-shell-1').getAttribute('data-visible')).toBe('true'));
      xtermTa.focus();

      const ctrl0Evt = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(ctrl0Evt);
      expect(ctrl0Evt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-shell-1').getAttribute('data-visible')).toBe('false'));

      // ServerNext (Alt+K) switches srv-1 -> srv-2 cleanly inside .xterm, then mount .xterm inside active srv-2 pane for remaining checks
      xtermTa.focus();
      const srvNextEvt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(srvNextEvt);
      expect(srvNextEvt.defaultPrevented).toBe(true);
      const srv2Pane = await screen.findByTestId('session-pane-deck_srv2_brain');
      expect(srv2Pane).toBeTruthy();

      const srv2XtermWrap = document.createElement('div');
      srv2XtermWrap.className = 'xterm';
      const srv2XtermTa = document.createElement('textarea');
      srv2XtermTa.className = 'xterm-helper-textarea';
      srv2XtermWrap.appendChild(srv2XtermTa);
      srv2Pane.appendChild(srv2XtermWrap);
      srv2XtermTa.focus();

      // Toggle Task Mode (Ctrl+Shift+T) inside .xterm
      const taskModeEvt = new KeyboardEvent('keydown', { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      srv2XtermTa.dispatchEvent(taskModeEvt);
      expect(taskModeEvt.defaultPrevented).toBe(true);
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());

      // Unbound shell keys (Ctrl+D on Win32) MUST NOT be prevented
      srv2XtermTa.focus();
      const shellCtrlD = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true });
      srv2XtermTa.dispatchEvent(shellCtrlD);
      expect(shellCtrlD.defaultPrevented).toBe(false);

      // Open Settings (Ctrl+,) wins inside .xterm
      const ctrlCommaEvt = new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: true, bubbles: true, cancelable: true });
      srv2XtermTa.dispatchEvent(ctrlCommaEvt);
      expect(ctrlCommaEvt.defaultPrevented).toBe(true);
      expect(await screen.findByText('settings-page')).toBeTruthy();

      expect(ws.sendInput).not.toHaveBeenCalled();
      srv2XtermWrap.remove();
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 20_000);

  it('keeps macOS Ctrl+B reaching .xterm shell while Cmd+B toggles sidebar, and lets configured Ctrl+B nav bindings take priority over fixed sidebar toggle', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    // 1. macOS: Ctrl+B must NOT toggle sidebar (stays free for shell backward-char), Cmd+B DOES toggle sidebar
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      const { App } = await importApp();
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();

      const xtermWrap = document.createElement('div');
      xtermWrap.className = 'xterm';
      const xtermTa = document.createElement('textarea');
      xtermTa.className = 'xterm-helper-textarea';
      xtermWrap.appendChild(xtermTa);
      document.body.appendChild(xtermWrap);
      xtermTa.focus();

      const macCtrlB = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(macCtrlB);
      expect(macCtrlB.defaultPrevented).toBe(false);
      expect(screen.getByTestId('sidebar-panel').getAttribute('data-collapsed')).toBe('false');

      const macCmdB = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: false, metaKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(macCmdB);
      expect(macCmdB.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('sidebar-panel').getAttribute('data-collapsed')).toBe('true'));

      xtermWrap.remove();
      cleanup();

      // 2. Win32 with custom tabNext='Ctrl+b': Ctrl+B executes tabNext (alpha -> beta) and does NOT toggle sidebar
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
      syncedPrefs.enabled = true;
      syncedPrefs.get.mockResolvedValue({ value: JSON.stringify({ v: { tabNext: 'Ctrl+b' }, t: Date.now() }) });
      syncedPrefs.save.mockResolvedValue(undefined);
      localStorage.setItem('rcc_sync_keyboard_shortcuts_v1', JSON.stringify({ v: { tabNext: 'Ctrl+b' }, t: Date.now() }));
      render(<App />);
      expect(await screen.findByTestId('session-pane-deck_alpha_brain')).toBeTruthy();
      expect(screen.getByTestId('sidebar-panel').getAttribute('data-collapsed')).toBe('false');

      const winXtermWrap = document.createElement('div');
      winXtermWrap.className = 'xterm';
      const winXtermTa = document.createElement('textarea');
      winXtermTa.className = 'xterm-helper-textarea';
      winXtermWrap.appendChild(winXtermTa);
      document.body.appendChild(winXtermWrap);
      winXtermTa.focus();

      const configuredCtrlB = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true });
      winXtermTa.dispatchEvent(configuredCtrlB);
      expect(configuredCtrlB.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('sidebar-panel').getAttribute('data-collapsed')).toBe('false');

      winXtermWrap.remove();
    } finally {
      syncedPrefs.enabled = false;
  machineTerminalHarnessState.realComponent = null;
  machineTerminalHarnessState.emitConnectOnConnect = false;
  machineTerminalHarnessState.extraCapabilities = [];
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 20_000);

  it('triggers subSessionCloseAll in Remote Desktop (windowed & fullscreen), Remote Desktop Wall, and floating panel inputs, minimizing supported windows and closing overlays while keeping nav shortcuts blocked', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [
      { id: 'sub-rd-1', sessionName: 'deck_sub_rd_1', parentSession: 'deck_alpha_brain', label: 'RD1', description: '', cwd: '/work/alpha', type: 'claude-code', runtimeType: 'transport', state: 'idle', serverId: 'srv-1' },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const originalPlatform = navigator.platform;
    const origFsEl = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const origExitFs = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });

    try {
      const { App } = await importApp();
      render(<App />);
      const mainInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(mainInput));

      // Open sub-session, ControlledNodes -> RemoteDesktopWorkspace + RemoteDesktopWall, and CloudDocs
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-rd-1').getAttribute('data-visible')).toBe('true'));

      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      fireEvent.click(screen.getByText('controlled-nodes-panel'));
      const rdWorkspace = await screen.findByTestId('remote-desktop-workspace');
      expect(screen.getByText('remote-desktop-minimized:false')).toBeTruthy();

      fireEvent.click(screen.getByText('controlled-nodes-wall'));
      expect(await screen.findByTestId('remote-desktop-wall')).toBeTruthy();
      expect(screen.getByText('remote-desktop-wall-minimized:false')).toBeTruthy();

      fireEvent.click(screen.getByTestId('desktop-cloud-docs-btn'));
      expect(await screen.findByTestId('floating-panel-cloud-docs')).toBeTruthy();

      // Inside Remote Desktop surface / fullscreen: Alt+k and Alt+1 remain blocked, while Ctrl+0 exits fullscreen, minimizes RD + Wall + sub-sessions, and closes CloudDocs + ControlledNodes
      const rdSurface = document.createElement('canvas');
      rdSurface.className = 'remote-desktop-canvas';
      rdSurface.setAttribute('data-remote-desktop-surface', 'true');
      rdSurface.tabIndex = 0;
      rdWorkspace.appendChild(rdSurface);
      rdSurface.focus();

      const exitFullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: rdWorkspace });
      Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });

      // Inside Remote Desktop surface / fullscreen (cc2f6f647): ALL shortcuts pass through to the remote host.
      const navInRdEvt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      rdSurface.dispatchEvent(navInRdEvt);
      expect(navInRdEvt.defaultPrevented).toBe(false);

      const quickSubInRdEvt = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true });
      rdSurface.dispatchEvent(quickSubInRdEvt);
      expect(quickSubInRdEvt.defaultPrevented).toBe(false);

      const ctrl0InFullscreenRd = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      rdSurface.dispatchEvent(ctrl0InFullscreenRd);
      expect(ctrl0InFullscreenRd.defaultPrevented).toBe(false);
      expect(exitFullscreen).not.toHaveBeenCalled();

      // From non-RD-surface chrome (e.g. RD workspace wrapper outside canvas): Ctrl+0 exits fullscreen, minimizes RD + Wall + sub-sessions, and closes CloudDocs + ControlledNodes.
      rdWorkspace.tabIndex = -1;
      rdWorkspace.focus();
      const ctrl0FromChrome = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      rdWorkspace.dispatchEvent(ctrl0FromChrome);
      expect(ctrl0FromChrome.defaultPrevented).toBe(true);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(screen.getByText('remote-desktop-minimized:true')).toBeTruthy();
        expect(screen.getByText('remote-desktop-wall-minimized:true')).toBeTruthy();
        expect(screen.getByTestId('sub-session-window-sub-rd-1').getAttribute('data-visible')).toBe('false');
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(screen.queryByTestId('floating-panel-cloud-docs')).toBeNull();
        expect(document.activeElement).toBe(mainInput);
      });

      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      rdSurface.remove();

      // Customize subSessionCloseAll to Alt+Shift+x -> works inside a panel <input> too, while plain Ctrl+0 is ignored
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-close-all-alt-shift-x'));
      fireEvent.click(screen.getByText('settings-back'));

      fireEvent.click(screen.getByTestId('desktop-cloud-docs-btn'));
      const cloudDocsReopened = await screen.findByTestId('floating-panel-cloud-docs');
      const panelInput = document.createElement('input');
      cloudDocsReopened.appendChild(panelInput);
      panelInput.focus();

      const plainCtrl0 = new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true });
      panelInput.dispatchEvent(plainCtrl0);
      expect(plainCtrl0.defaultPrevented).toBe(false);
      expect(screen.getByTestId('floating-panel-cloud-docs')).toBeTruthy();

      const customEvt = new KeyboardEvent('keydown', { key: 'X', code: 'KeyX', altKey: true, shiftKey: true, bubbles: true, cancelable: true });
      panelInput.dispatchEvent(customEvt);
      expect(customEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-cloud-docs')).toBeNull();
        expect(document.activeElement).toBe(mainInput);
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
      if (origFsEl) Object.defineProperty(document, 'fullscreenElement', origFsEl);
      else delete (document as { fullscreenElement?: Element | null }).fullscreenElement;
      if (origExitFs) Object.defineProperty(document, 'exitFullscreen', origExitFs);
      else delete (document as { exitFullscreen?: () => Promise<void> }).exitFullscreen;
    }
  }, 15000);

  it('toggles task-pair split view with Ctrl+Shift+1..9 by numbered task order, ignores non-splittable/recording/inputs, and keeps Ctrl+1 independent', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    useSubSessionsState.subSessions = [
      { id: 'sub-1', sessionName: 'deck_sub_alpha_a', parentSession: 'deck_alpha_brain', label: 'A', description: '', cwd: '/work/alpha', type: 'codex-sdk', runtimeType: 'transport', state: 'idle', serverId: 'srv-1' },
      { id: 'sub-2', sessionName: 'deck_sub_alpha_b', parentSession: 'deck_alpha_brain', label: 'B', description: '', cwd: '/work/alpha', type: 'codex-sdk', runtimeType: 'transport', state: 'idle', serverId: 'srv-1' },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    clearAllSupervisionTaskConsoleCaches();

    try {
      const { App } = await importApp();
      render(<App />);
      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Wait for SupervisionTaskPairSnapshotBridge to settle its initial disconnected/unavailable
      // publication before injecting the test's synthetic snapshot; under slow CI coverage load
      // that effect can otherwise run after line assignment and overwrite __imcodesTaskPairSnapshot.
      await waitFor(() => {
        expect((window as Window & { __imcodesTaskPairSnapshot?: { authorityUnavailable?: boolean } }).__imcodesTaskPairSnapshot?.authorityUnavailable).toBe(true);
      });

      const snapshot = {
        authoritative: true,
        serverId: 'srv-1',
        tasks: [
          { taskId: 'task-1', title: 'Primary Splittable', status: 'working', updatedAt: 10, pair: { status: 'working', executor: 'deck_sub_alpha_a', auditor: 'deck_sub_alpha_b' } },
          { taskId: 'task-2', title: 'No Auditor Task', status: 'working', updatedAt: 20, pair: { status: 'working', executor: 'deck_sub_alpha_a', auditor: 'none' } },
        ],
      };
      (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = snapshot;
      act(() => {
        window.dispatchEvent(new CustomEvent('supervision:task-pairs', { detail: snapshot }));
      });

      // Ctrl+Shift+Digit1 (key '!') inside active composer opens split view for #1 task
      const openEvt = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(openEvt);
      expect(openEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-task-pair-visit')).toBe('task-1');
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('sub-session-window-sub-2').getAttribute('data-visible')).toBe('true');
      });

      // Ctrl+Shift+2 on auditor='none' task safely no-ops without closing active split or preventing default
      const nonSplittableEvt = new KeyboardEvent('keydown', { key: '@', code: 'Digit2', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(nonSplittableEvt);
      expect(nonSplittableEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-task-pair-visit')).toBe('task-1');

      // Blocked when arbitrary non-composer input is focused
      const otherInput = document.createElement('input');
      document.body.appendChild(otherInput);
      otherInput.focus();
      const inInputEvt = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      otherInput.dispatchEvent(inInputEvt);
      expect(inInputEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-task-pair-visit')).toBe('task-1');
      otherInput.remove();

      // Blocked during active shortcut recording (data-shortcut-recording="true")
      alphaComposer.focus();
      const recorderEl = document.createElement('div');
      recorderEl.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recorderEl);
      const whileRecordingEvt = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(whileRecordingEvt);
      expect(whileRecordingEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-task-pair-visit')).toBe('task-1');
      recorderEl.remove();

      // Second Ctrl+Shift+Digit1 toggles split view closed
      const closeEvt = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(closeEvt);
      expect(closeEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-task-pair-visit')).toBe('');
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('sub-session-window-sub-2').getAttribute('data-visible')).toBe('false');
      });

      // Plain Alt+1 still opens sub-session 1 cleanly without triggering split view
      alphaComposer.focus();
      const plainSub1 = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, shiftKey: false, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(plainSub1);
      expect(plainSub1.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-visible')).toBe('true');
        expect(screen.getByTestId('sub-session-window-sub-1').getAttribute('data-task-pair-visit')).toBe('');
        expect(screen.getByTestId('sub-session-window-sub-2').getAttribute('data-visible')).toBe('false');
      });
    } finally {
      clearAllSupervisionTaskConsoleCaches();
      delete (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot;
    }
  }, 15000);

  it('toggles Task Mode and Workspace via Ctrl+Shift+T, respects custom overrides, and ignores IME/recording/modals', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);
    const mainInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
    await waitFor(() => expect(document.activeElement).toBe(mainInput));

    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

    // 1. Default Ctrl+Shift+T enters Task Mode even from workspace composer
    const enterEvt = new KeyboardEvent('keydown', {
      key: 'T',
      code: 'KeyT',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    mainInput.dispatchEvent(enterEvt);
    expect(enterEvt.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy());

    // 2. Open modal dialog (aria-modal="true") blocks toggle while open
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const modalInput = document.createElement('input');
    modal.appendChild(modalInput);
    document.body.appendChild(modal);
    modalInput.focus();

    const blockedInModal = new KeyboardEvent('keydown', {
      key: 'T',
      code: 'KeyT',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    modalInput.dispatchEvent(blockedInModal);
    expect(blockedInModal.defaultPrevented).toBe(false);
    expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy();
    modal.remove();

    // 3. IME composition is ignored
    const imeEvt = new KeyboardEvent('keydown', {
      key: 'T',
      code: 'KeyT',
      ctrlKey: true,
      shiftKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(imeEvt);
    expect(imeEvt.defaultPrevented).toBe(false);
    expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy();

    // 4. Second Ctrl+Shift+T exits Task Mode back to Workspace
    const exitEvt = new KeyboardEvent('keydown', {
      key: 't',
      code: 'KeyT',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(exitEvt);
    expect(exitEvt.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());

    // 5. Custom recorded shortcut Alt+t overrides Ctrl+Shift+T
    fireEvent.click(screen.getByText('server-settings'));
    fireEvent.click(await screen.findByText('settings-toggle-task-mode-alt-t'));
    fireEvent.click(screen.getByText('settings-back'));

    const oldCtrlShiftT = new KeyboardEvent('keydown', {
      key: 'T',
      code: 'KeyT',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(oldCtrlShiftT);
    expect(oldCtrlShiftT.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();

    const customAltT = new KeyboardEvent('keydown', {
      key: 't',
      code: 'KeyT',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(customAltT);
    expect(customAltT.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy());
  }, 25000);

  it('toggles current server Remote Desktop (linked node & daemon RD) with Ctrl+Shift+D, prevents keydown/keyup leaks, restores workbench focus, supports custom bindings, and toasts when unavailable', async () => {
    const { __resetMachinesForTests, reloadMachines } = await import('../src/hooks/useMachines.js');
    const { REMOTE_DESKTOP_CAPABILITY } = await import('@shared/remote-desktop.js');
    __resetMachinesForTests();

    const originalPlatform = navigator.platform;
    const origFsEl = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const origExitFs = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });

    try {
      let gammaNodeOnline = true;
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return {
            servers: [
              { id: 'srv-1', name: 'Alpha', status: 'online', lastHeartbeatAt: Date.now() },
              { id: 'srv-2', name: 'Beta', status: 'online', lastHeartbeatAt: Date.now() },
              { id: 'srv-off', name: 'Gamma Offline', status: 'offline', lastHeartbeatAt: Date.now() - 120_000 },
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
        if (path === '/api/server/srv-off/sessions') {
          return {
            sessions: [
              { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/gamma', state: 'idle' },
            ],
          };
        }
        if (path === '/api/machines') {
          return {
            machines: [
              {
                serverId: 'node-linked-1',
                nodeId: '1000000201',
                refName: 'alpha-node',
                displayName: 'Alpha Node',
                os: 'win',
                online: true,
                execEnabled: true,
                accessRole: 'owner',
                capabilities: [REMOTE_DESKTOP_CAPABILITY],
                hostServerId: 'srv-1',
              },
              {
                serverId: 'node-off-linked',
                nodeId: '1000000202',
                refName: 'gamma-node',
                displayName: 'Gamma Online Node',
                os: 'win',
                online: gammaNodeOnline,
                execEnabled: true,
                accessRole: 'owner',
                capabilities: [REMOTE_DESKTOP_CAPABILITY],
                hostServerId: 'srv-off',
              },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      const { App } = await importApp();
      const view = render(<App />);
      const mainInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(mainInput));
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await act(async () => {
        wsInstances[0]!.emitDaemonCapabilities([REMOTE_DESKTOP_CAPABILITY]);
        wsInstances[0]!.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      // Wait for shared machine list fetch so linked node resolution is ready
      await waitFor(() => {
        expect(apiFetchMock).toHaveBeenCalledWith('/api/machines');
      });

      // 1. First Ctrl+Shift+D opens linked controlled node for srv-1
      const openEvt = new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(openEvt);
      expect(openEvt.defaultPrevented).toBe(true);
      const rdWorkspace = await screen.findByTestId('remote-desktop-workspace');
      expect(rdWorkspace.getAttribute('data-active-tab')).toBe('node-linked-1');
      expect(screen.getByText('remote-desktop-minimized:false')).toBeTruthy();

      // 2. Inside RD canvas (+ fullscreen), keydown & keyup for Ctrl+Shift+D do NOT leak into canvas, exit fullscreen, minimize RD, and refocus workbench
      const rdSurface = document.createElement('canvas');
      rdSurface.className = 'remote-desktop-canvas';
      rdSurface.setAttribute('data-remote-desktop-surface', 'true');
      rdSurface.tabIndex = 0;
      rdWorkspace.appendChild(rdSurface);
      rdSurface.focus();

      const canvasKeyDowns: string[] = [];
      const canvasKeyUps: string[] = [];
      rdSurface.addEventListener('keydown', (ev) => canvasKeyDowns.push(ev.code));
      rdSurface.addEventListener('keyup', (ev) => canvasKeyUps.push(ev.code));

      const exitFullscreen = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: rdWorkspace });
      Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });

      // 2. Inside focused RD control surface (cc2f6f647), Ctrl+Shift+D passes through to the remote host.
      const passthroughKeyDown = new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      rdSurface.dispatchEvent(passthroughKeyDown);
      expect(passthroughKeyDown.defaultPrevented).toBe(false);
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(canvasKeyDowns).toEqual(['KeyD']);
      canvasKeyDowns.length = 0;

      // From non-RD-surface chrome (workspace wrapper outside canvas), Ctrl+Shift+D exits fullscreen, minimizes RD, blocks keyup leak, and refocuses workbench.
      rdWorkspace.tabIndex = -1;
      rdWorkspace.focus();
      const minKeyDown = new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      rdWorkspace.dispatchEvent(minKeyDown);
      expect(minKeyDown.defaultPrevented).toBe(true);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);

      const minKeyUp = new KeyboardEvent('keyup', { key: 'd', code: 'KeyD', ctrlKey: true, shiftKey: false, bubbles: true, cancelable: true });
      rdWorkspace.dispatchEvent(minKeyUp);
      expect(minKeyUp.defaultPrevented).toBe(true);
      expect(canvasKeyDowns).toEqual([]);
      expect(canvasKeyUps).toEqual([]);

      await waitFor(() => {
        expect(screen.getByText('remote-desktop-minimized:true')).toBeTruthy();
        expect(document.activeElement).toBe(mainInput);
      });
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      rdSurface.remove();

      // 3. Third Ctrl+Shift+D restores the minimized workspace
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByText('remote-desktop-minimized:false')).toBeTruthy());

      // Close workspace cleanly, switch to srv-2 (daemon RD only, no linked node)
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull());

      fireEvent.click(screen.getByTestId('server-icon-srv-2'));
      await screen.findByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      await act(async () => {
        wsInstances[wsInstances.length - 1]!.emitDaemonCapabilities([REMOTE_DESKTOP_CAPABILITY]);
        wsInstances[wsInstances.length - 1]!.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_beta_brain', project: 'beta', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      // Custom recorded shortcut Alt+r overrides default Ctrl+Shift+D
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-toggle-remote-desktop-alt-r'));
      fireEvent.click(screen.getByText('settings-back'));

      const oldCtrlShiftD = new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(oldCtrlShiftD);
      expect(oldCtrlShiftD.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true, bubbles: true, cancelable: true }));
      const betaWorkspace = await screen.findByTestId('remote-desktop-workspace');
      expect(betaWorkspace.getAttribute('data-active-tab')).toBe('srv-2');
      expect(screen.getByText('remote-desktop-minimized:false')).toBeTruthy();

      // The toolbar and custom shortcut still open Gamma's independent node.
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull());
      fireEvent.click(screen.getByTestId('server-icon-srv-off'));
      await screen.findByTestId('pane-composer-deck_gamma_brain');
      const gammaButton = view.container.querySelector('.desktop-view-toggle .daemon-remote-desktop-btn');
      expect(gammaButton?.getAttribute('title')).toBe('remote_desktop.daemon_control_linked');
      fireEvent.click(gammaButton!);
      expect((await screen.findByTestId('remote-desktop-workspace')).getAttribute('data-active-tab')).toBe('node-off-linked');
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull());

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true, bubbles: true, cancelable: true }));
      expect((await screen.findByTestId('remote-desktop-workspace')).getAttribute('data-active-tab')).toBe('node-off-linked');
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull());

      // Stale daemon capabilities and a now-offline machine cannot launch either target.
      gammaNodeOnline = false;
      await act(async () => {
        wsInstances.at(-1)?.emitDaemonCapabilities([REMOTE_DESKTOP_CAPABILITY]);
        await reloadMachines();
      });
      expect(view.container.querySelector('.desktop-view-toggle .daemon-remote-desktop-btn')).toBeNull();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => {
        const errToast = view.container.querySelector('.toast.toast-error');
        expect(errToast).toBeTruthy();
        expect(errToast?.textContent).toContain('remote_desktop.citation_offline');
      });
      expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull();
    } finally {
      __resetMachinesForTests();
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
      if (origFsEl) Object.defineProperty(document, 'fullscreenElement', origFsEl);
      else delete (document as { fullscreenElement?: Element | null }).fullscreenElement;
      if (origExitFs) Object.defineProperty(document, 'exitFullscreen', origExitFs);
      else delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    }
  }, 25000);

  it('toggles the same Remote Desktop Wall view when current server target resides only on the Wall', async () => {
    const { __resetMachinesForTests } = await import('../src/hooks/useMachines.js');
    const { REMOTE_DESKTOP_CAPABILITY } = await import('@shared/remote-desktop.js');
    __resetMachinesForTests();

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return {
            servers: [{ id: 'srv-1', name: 'Alpha', status: 'online', lastHeartbeatAt: Date.now() }],
          };
        }
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
            ],
          };
        }
        if (path === '/api/machines') return { machines: [] };
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });
      const { App } = await importApp();
      render(<App />);
      const mainInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(mainInput));
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await act(async () => {
        wsInstances[0]!.emitDaemonCapabilities([REMOTE_DESKTOP_CAPABILITY]);
        wsInstances[0]!.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      // Open Wall and bind srv-1 as hosted only inside Wall (not Workspace)
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      fireEvent.click(await screen.findByText('controlled-nodes-wall'));
      expect(await screen.findByTestId('remote-desktop-wall')).toBeTruthy();
      fireEvent.click(screen.getByText('remote-desktop-wall-bind-srv1'));

      // Minimize Wall first with Ctrl+0
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByText('remote-desktop-wall-minimized:true')).toBeTruthy());

      // Press 1 of Ctrl+Shift+D restores the Wall (and does not open Workspace)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByText('remote-desktop-wall-minimized:false')).toBeTruthy());
      expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull();

      // Press 2 of Ctrl+Shift+D minimizes the same Wall view
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByText('remote-desktop-wall-minimized:true')).toBeTruthy());
      expect(screen.queryByTestId('remote-desktop-workspace')).toBeNull();
    } finally {
      __resetMachinesForTests();
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 25000);

  it('blocks tab-switching shortcuts when terminal subwindow header chrome has focus, while preserving chat subwindow navigation', async () => {
    useSubSessionsState.subSessions = [
      {
        id: 'sub-guard-term',
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub-guard-term',
        parentSession: 'deck_alpha_brain',
        label: 'Terminal Sub',
        type: 'codex',
        state: 'idle',
        viewMode: 'terminal',
      },
      {
        id: 'sub-guard-chat',
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub-guard-chat',
        parentSession: 'deck_alpha_brain',
        label: 'Chat Sub',
        type: 'codex',
        state: 'idle',
        viewMode: 'chat',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Open terminal subwindow -> focus its header chrome mode button -> Alt+l must NOT switch main tab on Win32
      fireEvent.click(screen.getByText('subbar-open-sub-guard-term'));
      const termRoot = await screen.findByTestId('sub-session-window-sub-guard-term');
      expect(termRoot.getAttribute('data-view-mode')).toBe('terminal');
      const headerBtn = screen.getByText('sub-window-mode-btn-sub-guard-term');
      headerBtn.focus();
      expect(document.activeElement).toBe(headerBtn);

      const navFromHeader = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      headerBtn.dispatchEvent(navFromHeader);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // Also when focus moves to document.body while terminal subwindow stays active -> main tab stays unchanged
      headerBtn.blur();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // Open chat subwindow -> composer auto-focuses and Alt+l DOES navigate main tabs on Win32
      fireEvent.click(screen.getByText('subbar-open-sub-guard-chat'));
      const chatSubComposer = await screen.findByTestId('sub-window-controls-input-sub-guard-chat');
      await waitFor(() => expect(document.activeElement).toBe(chatSubComposer));
      const chatNavEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      chatSubComposer.dispatchEvent(chatNavEvt);
      expect(chatNavEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('allows Alt+IKJL tab/server navigation, Alt+1 quick sub-session, and Ctrl+Shift+1 pair split while non-modal desktop FloatingPanel windows are open without stealing focus, while keeping modals/recording/remote-desktop/text-inputs blocked', async () => {
    useSubSessionsState.subSessions = [
      {
        id: 'sub-shell-bg',
        serverId: 'srv-1',
        sessionName: 'deck_sub_shell_bg',
        parentSession: 'deck_alpha_brain',
        label: 'Shell BG',
        type: 'shell',
        state: 'idle',
        viewMode: 'terminal',
      },
      {
        id: 'sub-chat-fg',
        serverId: 'srv-1',
        sessionName: 'deck_sub_chat_fg',
        parentSession: 'deck_alpha_brain',
        label: 'Chat FG',
        type: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;
    clearAllSupervisionTaskConsoleCaches();

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Open background shell sub-session first, then open non-modal desktop file browser FloatingPanel
      fireEvent.click(screen.getByText('subbar-open-sub-shell-bg'));
      expect((await screen.findByTestId('sub-session-window-sub-shell-bg')).getAttribute('data-visible')).toBe('true');

      fireEvent.click(screen.getByTitle('picker.files'));
      const fbPanel = await screen.findByTestId('floating-panel-filebrowser');
      const fbButton = within(fbPanel).getByText('file-confirm');
      const fbCheckbox = document.createElement('input');
      fbCheckbox.type = 'checkbox';
      fbPanel.appendChild(fbCheckbox);

      // 1) Focus inside FloatingPanel button -> Alt+l switches tab without stealing focus back to underlying composer
      fbButton.focus();
      expect(document.activeElement).toBe(fbButton);
      const tabNextEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      fbButton.dispatchEvent(tabNextEvt);
      expect(tabNextEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(document.activeElement).toBe(fbButton);

      // 2) Focus on non-text checkbox inside FloatingPanel -> Alt+j switches tab back without stealing focus
      fbCheckbox.focus();
      const tabPrevEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      fbCheckbox.dispatchEvent(tabPrevEvt);
      expect(tabPrevEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(document.activeElement).toBe(fbCheckbox);

      // 3) Quick sub-session Alt+2 and pair split Ctrl+Shift+1 work while FloatingPanel is open
      const quickSub2 = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true });
      fbButton.focus();
      fbButton.dispatchEvent(quickSub2);
      expect(quickSub2.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-chat-fg').getAttribute('data-visible')).toBe('true'));

      await waitFor(() => {
        expect((window as Window & { __imcodesTaskPairSnapshot?: { authorityUnavailable?: boolean } }).__imcodesTaskPairSnapshot?.authorityUnavailable).toBe(true);
      });
      (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
        authoritative: true,
        serverId: 'srv-1',
        tasks: [
          { taskId: 'task-fg-1', title: 'FG Split', status: 'working', updatedAt: 10, pair: { status: 'working', executor: 'deck_sub_shell_bg', auditor: 'deck_sub_chat_fg' } },
        ],
      };

      fbButton.focus();
      const pairSplitEvt = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      fbButton.dispatchEvent(pairSplitEvt);
      expect(pairSplitEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-shell-bg').getAttribute('data-task-pair-visit')).toBe('task-fg-1');
        expect(screen.getByTestId('sub-session-window-sub-chat-fg').getAttribute('data-visible')).toBe('true');
      });

      // Focus inside .xterm STILL allows App shortcuts (Alt+l / Alt+j), whereas Remote Desktop surface blocks them while FloatingPanel is open
      const xtermWrap = document.createElement('div');
      xtermWrap.className = 'xterm';
      const xtermTa = document.createElement('textarea');
      xtermTa.className = 'xterm-helper-textarea';
      xtermWrap.appendChild(xtermTa);
      document.body.appendChild(xtermWrap);
      xtermTa.focus();
      const xtermAllowedEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(xtermAllowedEvt);
      expect(xtermAllowedEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      const xtermBackEvt = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      xtermTa.dispatchEvent(xtermBackEvt);
      expect(xtermBackEvt.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      xtermWrap.remove();

      const rdSurface = document.createElement('div');
      rdSurface.className = 'remote-desktop-canvas';
      rdSurface.tabIndex = 0;
      document.body.appendChild(rdSurface);
      rdSurface.focus();
      const rdBlockedEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      rdSurface.dispatchEvent(rdBlockedEvt);
      expect(rdBlockedEvt.defaultPrevented).toBe(false);
      rdSurface.remove();

      // Minimize open sub-sessions and close file browser, then test account-level FloatingPanel (ControlledNodes) across server switch:
      // Alt+k switches server while keeping focus inside the open FloatingPanel without stealing focus to underlying composer
      fbButton.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-shell-bg').getAttribute('data-visible')).toBe('false'));
      fireEvent.click(within(fbPanel).getByText('file-close'));
      await waitFor(() => expect(screen.queryByTestId('floating-panel-filebrowser')).toBeNull());

      fireEvent.click(screen.getByText('controlled_nodes.title'));
      const nodesPanel = await screen.findByTestId('floating-panel-controlled-nodes');
      const nodesActionBtn = within(nodesPanel).getByText('controlled-nodes-panel');
      nodesActionBtn.focus();
      expect(document.activeElement).toBe(nodesActionBtn);

      const srvNextEvt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      nodesActionBtn.dispatchEvent(srvNextEvt);
      expect(srvNextEvt.defaultPrevented).toBe(true);
      const deltaComposer = await screen.findByTestId('pane-composer-deck_delta_brain');
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(screen.getByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      expect(document.activeElement).not.toBe(deltaComposer);

      // 5) Real text input inside FloatingPanel, active shortcut recording, and real modal dialogs still block shortcuts
      const panelTextInput = document.createElement('input');
      panelTextInput.type = 'text';
      nodesPanel.appendChild(panelTextInput);
      panelTextInput.focus();
      const blockedTextEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      panelTextInput.dispatchEvent(blockedTextEvt);
      expect(blockedTextEvt.defaultPrevented).toBe(false);
      expect(localStorage.getItem('rcc_server')).toBe('srv-2');
      panelTextInput.remove();

      const recorderEl = document.createElement('button');
      recorderEl.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recorderEl);
      nodesActionBtn.focus();
      const blockedRecEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      nodesActionBtn.dispatchEvent(blockedRecEvt);
      expect(blockedRecEvt.defaultPrevented).toBe(false);
      recorderEl.remove();

      // Real modal (New Session dialog) still blocks shortcuts
      fireEvent.click(screen.getByText('tabs-new-session'));
      const modalEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(modalEvt);
      expect(modalEvt.defaultPrevented).toBe(false);
      expect(localStorage.getItem('rcc_server')).toBe('srv-2');
      fireEvent.click(screen.getByText('new-session-close'));

      // 6) Close FloatingPanel -> Alt+i switches back to srv-1 and focuses composer stably
      fireEvent.click(within(nodesPanel).getByText('floating-close'));
      await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
      const mainBtn = screen.getByText('server-toggle-sidebar');
      mainBtn.focus();
      const srvPrevEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      mainBtn.dispatchEvent(srvPrevEvt);
      expect(srvPrevEvt.defaultPrevented).toBe(true);
      const backToAlphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(backToAlphaComposer), { timeout: 1000 });
    } finally {
      clearAllSupervisionTaskConsoleCaches();
      delete (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot;
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('shows centered translucent server switch watermark on keyboard shortcut switch without stale session bleed, keeps focus, resets on rapid switch, and auto-dismisses', async () => {
    let resolveSrv2Sessions!: (value: { sessions: Array<Record<string, unknown>> }) => void;
    const srv2SessionsDeferred = new Promise<{ sessions: Array<Record<string, unknown>> }>((resolve) => {
      resolveSrv2Sessions = resolve;
    });
    let deferSrv2Once = true;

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
            { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/gamma', state: 'idle' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        if (deferSrv2Once) {
          deferSrv2Once = false;
          return srv2SessionsDeferred;
        }
        return {
          sessions: [
            { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_gamma_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const gammaComposer = await screen.findByTestId('pane-composer-deck_gamma_brain');
      await waitFor(() => expect(document.activeElement).toBe(gammaComposer));
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      // Switch to Server Two via Alt+k while srv-2 sessions are still loading
      const downEvt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      gammaComposer.dispatchEvent(downEvt);
      expect(downEvt.defaultPrevented).toBe(true);

      const hud = await screen.findByTestId('server-switch-watermark');
      expect(hud.getAttribute('aria-hidden')).toBe('true');
      expect(hud.getAttribute('data-switch-kind')).toBe('server');
      expect(hud.className).toContain('is-server');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server Two');
      expect(
        Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent),
      ).toEqual(['Alt', 'K']);
      // Never leaks previous server's active session ('gamma') while switching
      const loadingSessionText = screen.getByTestId('server-switch-watermark-session').textContent ?? '';
      expect(loadingSessionText).not.toMatch(/gamma|alpha/i);

      // Resolve srv-2 sessions -> HUD updates dynamically to target server's resolved session ('delta'), composer receives focus
      await act(async () => {
        resolveSrv2Sessions({
          sessions: [
            { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('delta');
      });
      const deltaComposer = await screen.findByTestId('pane-composer-deck_delta_brain');
      await waitFor(() => expect(document.activeElement).toBe(deltaComposer));

      // Rapid switch back to Server One via Alt+i updates the HUD & keycaps immediately and restarts the timer
      const upEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      deltaComposer.dispatchEvent(upEvt);
      expect(upEvt.defaultPrevented).toBe(true);

      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One');
      });
      expect(
        Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent),
      ).toEqual(['Alt', 'I']);
      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('gamma');
      });

      // Auto-dismisses after hold + exit (~1200ms)
      await waitFor(() => {
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
      }, { timeout: 3000 });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('does not show server switch watermark when switching servers via mouse click', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

    fireEvent.click(screen.getByText('tabs-select-deck_beta_brain'));
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
    expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

    fireEvent.click(screen.getByText('server-select-srv-2'));
    await screen.findByTestId('session-pane-deck_delta_brain');
    expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
  }, 15000);

  it('displays macOS primary (⌥) and secondary (⌃) keycaps on server switch and stops Ctrl+S after secondary clear', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Secondary Ctrl+S switches server on macOS with ['⌃', 'S'] watermark
      const ctrlS = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(ctrlS);
      expect(ctrlS.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server Two'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌃', 'S']);

      // Primary Alt+i switches back to Server One with ['⌥', 'I'] watermark
      const deltaComposer = await screen.findByTestId('pane-composer-deck_delta_brain');
      await waitFor(() => expect(document.activeElement).toBe(deltaComposer));
      const altI = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      deltaComposer.dispatchEvent(altI);
      expect(altI.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌥', 'I']);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('shows session switch watermark with platform keycaps on Win32 and macOS keyboard tab switches', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      const firstRender = render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      // Win32 Alt+L -> tabNext (deck_beta_brain) shows session watermark
      const altL = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(altL);
      expect(altL.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));

      const winHud = screen.getByTestId('server-switch-watermark');
      expect(winHud.getAttribute('aria-hidden')).toBe('true');
      expect(winHud.getAttribute('data-switch-kind')).toBe('session');
      expect(winHud.className).toContain('is-session');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('beta');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['Alt', 'L']);

      // Win32 Alt+J -> tabPrev (deck_alpha_brain) updates watermark and keeps composer focus
      const betaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(betaComposer));
      const altJ = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      betaComposer.dispatchEvent(altJ);
      expect(altJ.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('session');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('alpha');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['Alt', 'J']);
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));

      // Win32 cleared primary + custom secondary slot fires cleanly and renders secondary keycaps
      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(screen.getByText('settings-win-dual-slots'));
      fireEvent.click(screen.getByText('settings-back'));

      const winClearedAltJ = new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(winClearedAltJ);
      expect(winClearedAltJ.defaultPrevented).toBe(false);

      const winCtrlRight = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(winCtrlRight);
      expect(winCtrlRight.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['Ctrl', '→']);

      const winBetaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(winBetaComposer));
      const winCtrlLeft = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true, bubbles: true, cancelable: true });
      winBetaComposer.dispatchEvent(winCtrlLeft);
      expect(winCtrlLeft.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['Ctrl', '←']);

      firstRender.unmount();

      // macOS dual defaults: both Alt+L/J (['⌥', 'L'/'J']) and Ctrl+D/A (['⌃', 'D'/'A']) navigate tabs with pressed-slot keycaps
      window.location.hash = '';
      localStorage.clear();
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      render(<App />);

      const macAlphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(macAlphaComposer));
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      const ctrlD = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true });
      macAlphaComposer.dispatchEvent(ctrlD);
      expect(ctrlD.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌃', 'D']);

      const macBetaComposer = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(document.activeElement).toBe(macBetaComposer));
      const macAltJ = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true });
      macBetaComposer.dispatchEvent(macAltJ);
      expect(macAltJ.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('session');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('alpha');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⌥', 'J']);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('applies the colorful marquee border class to both desktop-cloud-docs-btn and mobile-cloud-docs-btn and keeps click/pressed toggle intact', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    const desktopBtn = await screen.findByTestId('desktop-cloud-docs-btn');
    const mobileBtn = await screen.findByTestId('mobile-cloud-docs-btn');

    expect(desktopBtn.classList.contains('btn')).toBe(true);
    expect(desktopBtn.classList.contains('desktop-cloud-docs-marquee-btn')).toBe(true);
    expect(desktopBtn.classList.contains('mobile-cloud-docs-marquee-btn')).toBe(false);
    expect(desktopBtn.getAttribute('style')).toBeNull();
    expect(desktopBtn.getAttribute('aria-pressed')).toBe('false');

    expect(mobileBtn.classList.contains('view-toggle')).toBe(true);
    expect(mobileBtn.classList.contains('mobile-cloud-docs-marquee-btn')).toBe(true);
    expect(mobileBtn.classList.contains('desktop-cloud-docs-marquee-btn')).toBe(false);
    expect(mobileBtn.getAttribute('style')).toBeNull();
    expect(mobileBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(mobileBtn);
    await waitFor(() => {
      expect(mobileBtn.getAttribute('aria-pressed')).toBe('true');
      expect(desktopBtn.getAttribute('aria-pressed')).toBe('true');
    });

    fireEvent.click(desktopBtn);
    await waitFor(() => {
      expect(desktopBtn.getAttribute('aria-pressed')).toBe('false');
      expect(mobileBtn.getAttribute('aria-pressed')).toBe('false');
    });
  }, 15000);

  it('renders desktop-task-mode-btn right of Cloud Docs and mobile-task-mode-btn left of Cloud Docs with breathing border, toggles pure task mode without WS when closed, and deactivates background SessionPane while open', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    const desktopTaskBtn = await screen.findByTestId('desktop-task-mode-btn');
    const mobileTaskBtn = await screen.findByTestId('mobile-task-mode-btn');
    const desktopCloudBtn = screen.getByTestId('desktop-cloud-docs-btn');
    const mobileCloudBtn = screen.getByTestId('mobile-cloud-docs-btn');

    expect(desktopTaskBtn.classList.contains('global-task-mode-entry-btn')).toBe(true);
    expect(desktopTaskBtn.classList.contains('desktop-cloud-docs-marquee-btn')).toBe(false);
    expect(desktopTaskBtn.classList.contains('mobile-cloud-docs-marquee-btn')).toBe(false);
    expect(mobileTaskBtn.classList.contains('global-task-mode-entry-btn')).toBe(true);
    expect(mobileTaskBtn.classList.contains('desktop-cloud-docs-marquee-btn')).toBe(false);
    expect(mobileTaskBtn.classList.contains('mobile-cloud-docs-marquee-btn')).toBe(false);

    // Relative DOM placement: desktop task mode immediately follows Cloud Docs; mobile task mode precedes Cloud Docs
    expect(desktopCloudBtn.nextElementSibling).toBe(desktopTaskBtn);
    expect(mobileTaskBtn.nextElementSibling).toBe(mobileCloudBtn);

    // Closed by default: GlobalTaskModeView overlay is not mounted and background SessionPane stays active,
    // while desktop useDesktopAndSecurityNotifications acquires /api/global-tasks/ws-ticket once for in-app security alerts.
    expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
    const pane = await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(pane.getAttribute('data-is-active')).toBe('true');
    await waitFor(() => {
      expect(apiFetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/global-tasks/ws-ticket'))).toHaveLength(1);
    });

    // Open Task Mode -> mounts overlay and marks background SessionPane inactive to prevent duplicate TTS
    fireEvent.click(desktopTaskBtn);
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    expect(screen.getByTestId('global-task-mode-view')).toBeTruthy();
    expect(pane.getAttribute('data-is-active')).toBe('false');
    await waitFor(() => {
      expect(apiFetchMock.mock.calls.some((c) => String(c[0]).includes('/api/global-tasks/ws-ticket'))).toBe(true);
    });

    // Exit Task Mode -> unmounts overlay and restores active SessionPane
    fireEvent.click(screen.getByTestId('task-mode-exit-btn'));
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    expect(pane.getAttribute('data-is-active')).toBe('true');
  }, 15000);

  it('localizes desktop enterprise console button label & title and mobile button title via App shell', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    enterpriseMockState.enabled = true;
    enterpriseMockState.EnterpriseConsole = (() => <div data-testid="enterprise-console-root">Console</div>) as any;
    enterpriseMockState.canAccessPanel = vi.fn(() => true);
    auditI18nKeys['enterprise.navLabel'] = '企业';
    auditI18nKeys['enterprise.title'] = '企业控制台';

    const { App } = await importApp();
    const desktopView = render(<App />);

    const desktopBtn = await screen.findByTestId('desktop-enterprise-console-btn');
    expect(desktopBtn.textContent).toBe('企业');
    expect(desktopBtn.getAttribute('title')).toBe('企业控制台');
    desktopView.unmount();
    cleanup();

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      render(<App />);
      const mobileBtn = await screen.findByTestId('mobile-enterprise-console-btn');
      expect(mobileBtn.textContent).toBe('ENT');
      expect(mobileBtn.getAttribute('title')).toBe('企业控制台');
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  });

  it('falls back through navLabel -> title -> panelLabel -> Enterprise in App shell when translations vary', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    enterpriseMockState.enabled = true;
    enterpriseMockState.EnterpriseConsole = (() => <div>Console</div>) as any;
    enterpriseMockState.canAccessPanel = vi.fn(() => true);

    // 1. Older plugin without navLabel: falls back to enterprise.title
    auditI18nKeys['enterprise.title'] = '企业控制台';
    const { App } = await importApp();
    const view1 = render(<App />);

    const desktopBtn = await screen.findByTestId('desktop-enterprise-console-btn');
    expect(desktopBtn.textContent).toBe('企业控制台');
    expect(desktopBtn.getAttribute('title')).toBe('企业控制台');
    view1.unmount();
    cleanup();

    // 2. Custom panelLabelKey translation
    delete auditI18nKeys['enterprise.title'];
    auditI18nKeys['custom.enterprise.nav'] = '组织中心';
    enterpriseMockState.panelLabelKey = 'custom.enterprise.nav';
    const view2 = render(<App />);

    const desktopBtnCustom = await screen.findByTestId('desktop-enterprise-console-btn');
    expect(desktopBtnCustom.textContent).toBe('组织中心');
    expect(desktopBtnCustom.getAttribute('title')).toBe('组织中心');
    view2.unmount();
    cleanup();

    // 3. Mobile sidebar respects fallback title
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      render(<App />);
      const mobileBtn = await screen.findByTestId('mobile-enterprise-console-btn');
      expect(mobileBtn.textContent).toBe('ENT');
      expect(mobileBtn.getAttribute('title')).toBe('组织中心');
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  });

  it('routes task context cleanly across a server switch from Task Mode Open session without attaching to the old server pane', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await importApp();
    render(<App />);

    const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(alphaPane.getAttribute('data-is-active')).toBe('true');

    fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    await act(async () => {
      (globalTaskModeStore as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
        loading: false,
        connected: true,
        connecting: false,
        servers: [
          { id: 'srv-1', name: 'Server One', online: true },
          { id: 'srv-2', name: 'Server Two', online: true },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-2',
            serverName: 'Server Two',
            serverOnline: true,
            projectName: 'delta',
            brainSession: 'deck_delta_brain',
            brainLabel: 'Delta',
            taskId: 'tsk_cross_srv',
            title: 'Cross-server task sync',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: 1000,
            updatedAt: 2000,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    fireEvent.click(await screen.findByTestId('task-mode-card-tsk_cross_srv'));
    fireEvent.click(await screen.findByTestId('task-mode-jump-tsk_cross_srv'));

    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    const deltaPane = await screen.findByTestId('session-pane-deck_delta_brain');
    await waitFor(() => expect(deltaPane.getAttribute('data-is-active')).toBe('true'));
    await waitFor(() => {
      expect(deltaPane.getAttribute('data-task-quotes')).toContain('Cross-server task sync');
    });
    expect(deltaPane.getAttribute('data-task-quotes')).not.toContain('tsk_cross_srv');
    expect(alphaPane.getAttribute('data-task-quotes')).toBe('[]');
  }, 15000);

  it('drops pending task quote when an unresolved cross-server jump is cancelled before destination hydration', async () => {
    let srv2FetchCount = 0;
    let resolveFirstSrv2!: (value: unknown) => void;
    const baseImpl = apiFetchMock.getMockImplementation();
    apiFetchMock.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (path === '/api/server/srv-2/sessions') {
        srv2FetchCount += 1;
        if (srv2FetchCount === 1) {
          return await new Promise((resolve) => {
            resolveFirstSrv2 = resolve;
          });
        }
        return {
          sessions: [
            { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
          ],
        };
      }
      return baseImpl ? await (baseImpl as (...a: unknown[]) => Promise<unknown>)(path, ...rest) : {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await importApp();
    render(<App />);

    const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
    expect(alphaPane.getAttribute('data-is-active')).toBe('true');

    fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

    await act(async () => {
      (globalTaskModeStore as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
        loading: false,
        connected: true,
        connecting: false,
        servers: [
          { id: 'srv-1', name: 'Server One', online: true },
          { id: 'srv-2', name: 'Server Two', online: true },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-2',
            serverName: 'Server Two',
            serverOnline: true,
            projectName: 'delta',
            brainSession: 'deck_delta_brain',
            brainLabel: 'Delta',
            taskId: 'tsk_cancelled_jump',
            title: 'Cancelled cross-server task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: 1000,
            updatedAt: 2000,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    fireEvent.click(await screen.findByTestId('task-mode-card-tsk_cancelled_jump'));
    fireEvent.click(await screen.findByTestId('task-mode-jump-tsk_cancelled_jump'));
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    await waitFor(() => expect(srv2FetchCount).toBe(1));

    // User cancels the pending cross-server jump by manually switching back to srv-1
    fireEvent.click(screen.getByText('server-select-srv-1'));
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
    expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-task-quotes')).toBe('[]');

    // Unblock stale response and manually open srv-2 -> deck_delta_brain without Task Mode
    await act(async () => {
      resolveFirstSrv2({
        sessions: [
          { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
        ],
      });
    });
    fireEvent.click(screen.getByText('server-select-srv-2'));

    const deltaPane = await screen.findByTestId('session-pane-deck_delta_brain');
    await waitFor(() => expect(deltaPane.getAttribute('data-is-active')).toBe('true'));
    expect(deltaPane.getAttribute('data-task-quotes')).toBe('[]');
  }, 15000);

  it('persists and restores Task Mode across app update reload, native cold restart, and clears on exit/shared routes', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const origLocation = window.location;
    const reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...origLocation,
        origin: origLocation.origin,
        pathname: origLocation.pathname,
        hash: origLocation.hash,
        href: origLocation.href,
        reload: reloadMock,
      },
    });

    try {
      const { App } = await importApp();
      const firstMount = render(<App />);
      const desktopTaskBtn = await screen.findByTestId('desktop-task-mode-btn');
      fireEvent.click(desktopTaskBtn);
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

      // Trigger app update notice and click Refresh while in Task Mode
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:app-update-required', {
          detail: { reason: 'build_mismatch', currentBuildId: 'b2', loadedBuildId: 'b1' },
        }));
      });
      const refreshBtn = await screen.findByText('appUpdate.refresh');
      fireEvent.click(refreshBtn);

      expect(reloadMock).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem('imcodes:task-mode-open')).toBe('1');
      expect(JSON.parse(sessionStorage.getItem('imcodes:reload-intent')!).showTaskMode).toBe(true);
      firstMount.unmount();

      // Simulated browser reload in the same tab restores directly into Task Mode
      vi.resetModules();
      const { App: ReloadedApp } = await importApp();
      const secondMount = render(<ReloadedApp />);
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();

      // Exiting Task Mode clears persisted state so subsequent reload opens Workspace
      fireEvent.click(screen.getByTestId('task-mode-exit-btn'));
      await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
      expect(sessionStorage.getItem('imcodes:task-mode-open')).toBeNull();
      expect(JSON.parse(sessionStorage.getItem('imcodes:reload-intent')!).showTaskMode).toBeUndefined();
      secondMount.unmount();

      vi.resetModules();
      const { App: WorkspaceApp } = await importApp();
      const thirdMount = render(<WorkspaceApp />);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
      thirdMount.unmount();

      // Native OTA cold-start (fresh sessionStorage, persisted localStorage) restores Task Mode,
      // unless opening an explicit ?shared= deep link
      sessionStorage.clear();
      nativeState.value = true;
      getServerUrlMock.mockResolvedValue('http://localhost');
      getAuthKeyMock.mockResolvedValue('secret-key');
      localStorage.setItem('imcodes:task-mode-open', '1');

      vi.resetModules();
      const { App: NativeOtaApp } = await importApp();
      const fourthMount = render(<NativeOtaApp />);
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
      fourthMount.unmount();

      // Explicit ?shared= route overrides Task Mode persistence
      sessionStorage.clear();
      nativeState.value = false;
      localStorage.setItem('imcodes:task-mode-open', '1');
      sessionStorage.setItem('imcodes:task-mode-open', '1');
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: {
          ...origLocation,
          origin: origLocation.origin,
          pathname: origLocation.pathname,
          hash: '#/srv-1/deck_alpha_brain?shared=share-entry-1',
          href: `${origLocation.origin}${origLocation.pathname}#/srv-1/deck_alpha_brain?shared=share-entry-1`,
          reload: reloadMock,
        },
      });
      vi.resetModules();
      const { App: SharedApp } = await importApp();
      render(<SharedApp />);
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
      expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
    }
  }, 20000);

  it('switches servers (up/down) and tabs (left/right, multi-step) via mobile 1-finger long-press swipes with watermark HUD', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mkTouchEvent = (
      type: string,
      touches: Array<{ identifier: number; clientX: number; clientY: number }>,
      changedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = [],
    ) => {
      const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        touches: typeof touches;
        changedTouches: typeof touches;
      };
      Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
      Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
      return evt;
    };
    const dispatchLongPressSwipe = async (
      target: EventTarget,
      start: { identifier: number; clientX: number; clientY: number },
      move: { identifier: number; clientX: number; clientY: number },
    ) => {
      await act(async () => {
        target.dispatchEvent(mkTouchEvent('touchstart', [start], [start]));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkTouchEvent('touchmove', [move], [move]));
        target.dispatchEvent(mkTouchEvent('touchend', [], [move]));
      });
    };

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(alphaPane.getAttribute('data-is-active')).toBe('true');

      // 1-finger long-press + swipe Right (step 1: 80px) -> tabNext (deck_beta_brain) + watermark ['→']
      await dispatchLongPressSwipe(
        alphaPane,
        { identifier: 1, clientX: 80, clientY: 200 },
        { identifier: 1, clientX: 160, clientY: 202 },
      );
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('session');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('beta');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['→']);

      // 1-finger long-press + swipe Left (step 1: -80px) -> tabPrev (deck_alpha_brain) + watermark ['←']
      const betaPane = screen.getByTestId('session-pane-deck_beta_brain');
      await dispatchLongPressSwipe(
        betaPane,
        { identifier: 1, clientX: 200, clientY: 200 },
        { identifier: 1, clientX: 120, clientY: 202 },
      );
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('session');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('alpha');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['←']);

      // Multi-step: 1-finger long-press + swipe Right (step 2: +112px >= 100px) -> jumps straight alpha -> gamma + watermark ['→', '×2']
      await dispatchLongPressSwipe(
        screen.getByTestId('session-pane-deck_alpha_brain'),
        { identifier: 1, clientX: 60, clientY: 200 },
        { identifier: 1, clientX: 172, clientY: 202 },
      );
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('gamma');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['→', '×2']);

      // Multi-step back: 1-finger long-press + swipe Left (step 2: -112px) -> jumps straight gamma -> alpha + watermark ['←', '×2']
      await dispatchLongPressSwipe(
        screen.getByTestId('session-pane-deck_gamma_brain'),
        { identifier: 1, clientX: 220, clientY: 200 },
        { identifier: 1, clientX: 108, clientY: 200 },
      );
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['←', '×2']);

      // 1-finger long-press + swipe Down -> serverNext (Server Two) + watermark ['↓']
      await dispatchLongPressSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 160 },
        { identifier: 1, clientX: 122, clientY: 240 },
      );
      await screen.findByTestId('session-pane-deck_delta_brain');
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server Two');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['↓']);

      // Single-tab server (srv-2 has only deck_delta_brain): Left/Right safely no-ops
      await dispatchLongPressSwipe(
        view.container,
        { identifier: 1, clientX: 200, clientY: 200 },
        { identifier: 1, clientX: 120, clientY: 202 },
      );
      expect(screen.getByTestId('session-pane-deck_delta_brain').getAttribute('data-is-active')).toBe('true');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['↓']);

      // 1-finger long-press + swipe Up -> serverPrev (Server One) + watermark ['↑']
      await dispatchLongPressSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 260 },
        { identifier: 1, clientX: 118, clientY: 180 },
      );
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One'));
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['↑']);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('blocks mobile gesture navigation on 2-finger touches, open sidebar, blocking modal/settings, normal 1-finger scroll, pinch, and desktop', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mkTouchEvent = (
      type: string,
      touches: Array<{ identifier: number; clientX: number; clientY: number }>,
      changedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = [],
    ) => {
      const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        touches: typeof touches;
        changedTouches: typeof touches;
      };
      Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
      Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
      return evt;
    };
    const dispatchLongPressTouches = async (
      target: EventTarget,
      start: Array<{ identifier: number; clientX: number; clientY: number }>,
      move: Array<{ identifier: number; clientX: number; clientY: number }>,
    ) => {
      await act(async () => {
        target.dispatchEvent(mkTouchEvent('touchstart', start, start));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkTouchEvent('touchmove', move, move));
        target.dispatchEvent(mkTouchEvent('touchend', [], move));
      });
    };

    try {
      // Desktop (!isMobile) ignores 1-finger long-press swipe completely
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      {
        const { App } = await importApp();
        const desktopView = render(<App />);
        const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
        await dispatchLongPressTouches(
          alphaPane,
          [{ identifier: 1, clientX: 80, clientY: 200 }],
          [{ identifier: 1, clientX: 160, clientY: 202 }],
        );
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
        desktopView.unmount();
      }

      // Mobile guards
      const originalUserAgent = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        const { App } = await importApp();
        const mobileView = render(<App />);
        const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');

        // Normal 1-finger scroll (no long-press delay) ignored
        await act(async () => {
          alphaPane.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 200, clientY: 200 }]));
          alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 80, clientY: 200 }]));
          alphaPane.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 80, clientY: 200 }]));
        });
        // 2-finger swipe (disabled!) & pinch/spread completely ignored
        await dispatchLongPressTouches(
          alphaPane,
          [{ identifier: 1, clientX: 80, clientY: 200 }, { identifier: 2, clientX: 84, clientY: 250 }],
          [{ identifier: 1, clientX: 160, clientY: 202 }, { identifier: 2, clientX: 164, clientY: 252 }],
        );
        await dispatchLongPressTouches(
          alphaPane,
          [{ identifier: 1, clientX: 140, clientY: 200 }, { identifier: 2, clientX: 160, clientY: 200 }],
          [{ identifier: 1, clientX: 100, clientY: 200 }, { identifier: 2, clientX: 200, clientY: 200 }],
        );
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
        expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();

        // Blocking DOM dialog -> 1-finger long-press swipe Down blocked
        const modal = document.createElement('div');
        modal.setAttribute('role', 'dialog');
        document.body.appendChild(modal);
        await dispatchLongPressTouches(
          alphaPane,
          [{ identifier: 1, clientX: 120, clientY: 160 }],
          [{ identifier: 1, clientX: 122, clientY: 240 }],
        );
        expect(screen.queryByTestId('session-pane-deck_delta_brain')).toBeNull();
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
        modal.remove();

        // Open mobile sidebar -> 1-finger long-press swipe Right blocked
        fireEvent.click(mobileView.container.querySelector('.mobile-sidebar-toggle')!);
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeTruthy());
        await dispatchLongPressTouches(
          alphaPane,
          [{ identifier: 1, clientX: 80, clientY: 200 }],
          [{ identifier: 1, clientX: 160, clientY: 202 }],
        );
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

        // Close mobile sidebar by selecting current session, then verify mobile file browser overlay blocks 1-finger long-press swipe Down
        fireEvent.click(screen.getByText('tree-select-session-deck_alpha_brain'));
        await waitFor(() => expect(mobileView.container.querySelector('.mobile-sidebar-overlay.open')).toBeNull());

        fireEvent.click(mobileView.container.querySelector('.view-toggle[title="Files"]')!);
        await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-mobile-fb-open')).toBe('true'));
        await dispatchLongPressTouches(
          mobileView.container,
          [{ identifier: 1, clientX: 120, clientY: 160 }],
          [{ identifier: 1, clientX: 122, clientY: 240 }],
        );
        expect(screen.queryByTestId('session-pane-deck_delta_brain')).toBeNull();
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
      } finally {
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      }
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it('F1/F2: completes fast coalesced touchend swipes after long-press and blocks open VoiceOverlay / mobile-server-menu', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dispatchCoalescedSwipe = async (
      target: EventTarget,
      start: { identifier: number; clientX: number; clientY: number },
      subThresholdMove: { identifier: number; clientX: number; clientY: number },
      endChanged: { identifier: number; clientX: number; clientY: number },
    ) => {
      const mkEvent = (type: string, touches: typeof start[], changedTouches: typeof start[] = []) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: typeof start[];
          changedTouches: typeof start[];
        };
        Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
        Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
        return evt;
      };
      await act(async () => {
        target.dispatchEvent(mkEvent('touchstart', [start], [start]));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkEvent('touchmove', [subThresholdMove], [subThresholdMove]));
        target.dispatchEvent(mkEvent('touchend', [], [endChanged]));
      });
    };

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');

      // F2: open VoiceOverlay DOM -> 1-finger long-press swipe inside its textarea does NOT navigate or show watermark
      const voiceBackdrop = document.createElement('div');
      voiceBackdrop.className = 'voice-overlay-backdrop';
      const voiceOverlay = document.createElement('div');
      voiceOverlay.className = 'voice-overlay';
      const voiceTa = document.createElement('textarea');
      voiceOverlay.appendChild(voiceTa);
      document.body.appendChild(voiceBackdrop);
      document.body.appendChild(voiceOverlay);

      await dispatchCoalescedSwipe(
        voiceTa,
        { identifier: 1, clientX: 80, clientY: 200 },
        { identifier: 1, clientX: 118, clientY: 200 },
        { identifier: 1, clientX: 165, clientY: 200 },
      );
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
      voiceOverlay.remove();
      voiceBackdrop.remove();

      // F2: open .mobile-server-menu -> 1-finger long-press swipe Down is blocked
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      expect(view.container.querySelector('.mobile-server-menu')).toBeTruthy();
      await dispatchCoalescedSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 200 },
        { identifier: 1, clientX: 120, clientY: 238 },
        { identifier: 1, clientX: 120, clientY: 280 },
      );
      expect(screen.queryByTestId('session-pane-deck_delta_brain')).toBeNull();
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      expect(view.container.querySelector('.mobile-server-menu')).toBeNull();

      // F1: fast coalesced touchend swipe Right (move=38px, end=85px) -> switches to deck_beta_brain
      await dispatchCoalescedSwipe(
        alphaPane,
        { identifier: 1, clientX: 80, clientY: 200 },
        { identifier: 1, clientX: 118, clientY: 200 },
        { identifier: 1, clientX: 165, clientY: 200 },
      );
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('beta');

      // F1: fast coalesced touchend swipe Down (move=40px, end=80px) -> switches to Server Two
      await dispatchCoalescedSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 200 },
        { identifier: 1, clientX: 120, clientY: 240 },
        { identifier: 1, clientX: 120, clientY: 280 },
      );
      await screen.findByTestId('session-pane-deck_delta_brain');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server Two');
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('F3: mobile 1-finger navigation safely no-ops for <=1 server or <=1 tab regardless of dashboard, null, or stale selection', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dispatchSwipe = async (
      target: EventTarget,
      start: { identifier: number; clientX: number; clientY: number },
      move: { identifier: number; clientX: number; clientY: number },
    ) => {
      const mkEvent = (type: string, touches: typeof start[], changedTouches: typeof start[] = []) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: typeof start[];
          changedTouches: typeof start[];
        };
        Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
        Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
        return evt;
      };
      await act(async () => {
        target.dispatchEvent(mkEvent('touchstart', [start], [start]));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkEvent('touchmove', [move], [move]));
        target.dispatchEvent(mkEvent('touchend', [], [move]));
      });
    };

    let mockServers = [serverList().servers[0]];
    let mockSessions: Array<Record<string, unknown>> = [
      { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
    ];
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: mockServers };
      if (path === '/api/server/srv-1/sessions') return { sessions: mockSessions };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      // Case 1: Single server + single tab with stale saved session -> Left/Right safely no-op, while vertical swipe toggles srv-1 <-> Workspace
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'stale_deleted_session');

      const { App } = await importApp();
      const view = render(<App />);
      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');

      // Horizontal swipe Left/Right on 1 tab safely no-ops without watermark
      await dispatchSwipe(
        alphaPane,
        { identifier: 1, clientX: 80, clientY: 200 },
        { identifier: 1, clientX: 165, clientY: 200 },
      );
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      // Vertical swipe Down toggles 1-server srv-1 -> Workspace (#1)
      await dispatchSwipe(
        alphaPane,
        { identifier: 1, clientX: 120, clientY: 200 },
        { identifier: 1, clientX: 120, clientY: 290 },
      );
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));

      // Case 2: 0 servers (only Workspace in rail, <=1 item) on dashboard -> Down/Up safely no-op without watermark
      view.unmount();
      mockServers = [];
      localStorage.removeItem('rcc_server');
      localStorage.removeItem('rcc_session');
      const viewEmpty = render(<App />);
      expect(await screen.findByText('dashboard-page')).toBeTruthy();
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      await dispatchSwipe(
        viewEmpty.container,
        { identifier: 1, clientX: 120, clientY: 200 },
        { identifier: 1, clientX: 120, clientY: 290 },
      );
      await dispatchSwipe(
        viewEmpty.container,
        { identifier: 1, clientX: 120, clientY: 290 },
        { identifier: 1, clientX: 120, clientY: 200 },
      );
      expect(screen.getByText('dashboard-page')).toBeTruthy();
      expect(localStorage.getItem('rcc_server')).toBeNull();
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('F3: mobile 1-finger navigation safely no-ops for zero tabs with stale selection', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dispatchSwipe = async (
      target: EventTarget,
      start: { identifier: number; clientX: number; clientY: number },
      move: { identifier: number; clientX: number; clientY: number },
    ) => {
      const mkEvent = (type: string, touches: typeof start[], changedTouches: typeof start[] = []) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: typeof start[];
          changedTouches: typeof start[];
        };
        Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
        Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
        return evt;
      };
      await act(async () => {
        target.dispatchEvent(mkEvent('touchstart', [start], [start]));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkEvent('touchmove', [move], [move]));
        target.dispatchEvent(mkEvent('touchend', [], [move]));
      });
    };

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [serverList().servers[0]] };
      if (path === '/api/server/srv-1/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'stale_tab');
      const { App } = await importApp();
      const emptyView = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
      await act(async () => {
        wsInstances[0].connectedHandler?.();
        wsInstances[0].emit({ type: 'session_list', daemon: 'srv-1', sessions: [] });
      });
      await waitFor(() => expect(emptyView.container.querySelector('.mobile-server-btn-name')?.textContent).toBe('Alpha Server'));
      await dispatchSwipe(
        emptyView.container,
        { identifier: 1, clientX: 80, clientY: 200 },
        { identifier: 1, clientX: 165, clientY: 200 },
      );
      await dispatchSwipe(
        emptyView.container,
        { identifier: 1, clientX: 200, clientY: 200 },
        { identifier: 1, clientX: 115, clientY: 200 },
      );
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('uses desktop shell with persistent sidebar on native Capacitor iOS-on-Mac and updates reactively on imcodes:native-host', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const prevCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;
    const prevHost = (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
    const prevUA = navigator.userAgent;
    const prevMaxTouch = navigator.maxTouchPoints;

    try {
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
      };
      // Start with an iPad-like UA + 0 touch points before native host signal arrives
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
      });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
      delete (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;

      const { App } = await importApp();
      const view = render(<App />);

      await screen.findByTestId('session-pane-deck_alpha_brain');
      // Before native host arrives with iPad UA and coarse pointer, shell starts mobile
      expect(view.container.querySelector('.layout')?.classList.contains('layout-mobile')).toBe(true);
      expect(view.container.querySelector('.mobile-sidebar-overlay')).toBeTruthy();

      // Native Swift host signals isiOSAppOnMac + native WKWebView pageZoom applied
      (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__ = {
        isMacDesktop: true,
        pageZoomApplied: true,
      };
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:native-host'));
      });

      await waitFor(() => {
        expect(view.container.querySelector('.layout')?.classList.contains('layout-mobile')).toBe(false);
      });
      expect(view.container.querySelector('.mobile-sidebar-overlay')).toBeNull();
      expect(screen.getByTestId('desktop-cloud-docs-btn')).toBeTruthy();
      expect(document.documentElement.classList.contains('native-ios-mac')).toBe(false);
    } finally {
      if (prevCapacitor === undefined) delete (globalThis as { Capacitor?: unknown }).Capacitor;
      else (globalThis as { Capacitor?: unknown }).Capacitor = prevCapacitor;
      if (prevHost === undefined) delete (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__;
      else (globalThis as { __IMCODES_NATIVE_HOST__?: unknown }).__IMCODES_NATIVE_HOST__ = prevHost;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prevUA });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: prevMaxTouch });
    }
  }, 15000);

  it('cycles keyboard shortcuts across 1 owned + 1 shared-in full server, shows HUD for shared server & tabs, and returns cleanly', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [serverList().servers[0]] };
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const sharedServerEntry = {
      id: 'share-srv-2',
      serverId: 'srv-shared',
      serverName: 'Shared Beta',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Beta',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);

    let resolveSharedOpen!: (value: unknown) => void;
    openSharedEntryMock.mockImplementation(() => new Promise((resolve) => {
      resolveSharedOpen = resolve;
    }));

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));
      // Wait for shared discovery to project srv-shared into unifiedServers
      await screen.findByText('server-select-srv-shared');

      // Press Alt+k (serverNext) with 1 owned + 1 shared-in server -> switches to srv-shared
      const nextEvt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(nextEvt);
      expect(nextEvt.defaultPrevented).toBe(true);

      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedServerEntry.target));
      const pendingHud = await screen.findByTestId('server-switch-watermark');
      expect(pendingHud.getAttribute('data-switch-kind')).toBe('server');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Shared Beta');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).not.toMatch(/alpha/i);

      await act(async () => {
        resolveSharedOpen({
          server: { id: 'srv-shared', name: 'Shared Beta', status: 'active', lastHeartbeatAt: Date.now() },
          target: sharedServerEntry.target,
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-srv-2'],
            primaryShareId: 'share-srv-2',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_shared_one', title: 'Shared One', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
            { sessionName: 'deck_shared_two', title: 'Shared Two', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
          ],
          subSessions: [],
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('Shared One');
      });
      const sharedOneComposer = await screen.findByTestId('pane-composer-deck_shared_one');
      await waitFor(() => expect(document.activeElement).toBe(sharedOneComposer));

      // Tab switching inside shared-in full server shows session watermark with server name
      const tabNextEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      sharedOneComposer.dispatchEvent(tabNextEvt);
      expect(tabNextEvt.defaultPrevented).toBe(true);

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_shared_two').getAttribute('data-is-active')).toBe('true');
      });
      expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('session');
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Shared Beta');
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('Shared Two');

      const sharedTwoComposer = await screen.findByTestId('pane-composer-deck_shared_two');
      // Press Alt+i (serverPrev) -> switches back to owned Alpha Server via handleSelectServer
      const prevEvt = new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', altKey: true, bubbles: true, cancelable: true });
      sharedTwoComposer.dispatchEvent(prevEvt);
      expect(prevEvt.defaultPrevented).toBe(true);

      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Alpha Server');
      });
      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(alphaPane.getAttribute('data-is-active')).toBe('true');
      expect(alphaPane.getAttribute('data-share-target-kind')).toBe('');
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('toggles mobile 1-finger long-press vertical swipes between 1 owned server and 1 shared-in server', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dispatchSwipe = async (
      target: EventTarget,
      start: { identifier: number; clientX: number; clientY: number },
      move: { identifier: number; clientX: number; clientY: number },
    ) => {
      const mkEvent = (type: string, touches: typeof start[], changedTouches: typeof start[] = []) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: typeof start[];
          changedTouches: typeof start[];
        };
        Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
        Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
        return evt;
      };
      await act(async () => {
        target.dispatchEvent(mkEvent('touchstart', [start], [start]));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkEvent('touchmove', [move], [move]));
        target.dispatchEvent(mkEvent('touchend', [], [move]));
      });
    };

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [serverList().servers[0]] };
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const sharedServerEntry = {
      id: 'share-mob-2',
      serverId: 'srv-shared',
      serverName: 'Shared Mobile',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Mobile',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Mobile', status: 'active', lastHeartbeatAt: Date.now() },
      target: sharedServerEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-mob-2'],
        primaryShareId: 'share-mob-2',
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_shared_mob', title: 'Shared Mob Tab', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
      ],
      subSessions: [],
    });

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      await waitFor(() => expect(view.container.querySelectorAll('.mobile-server-btn')).toHaveLength(1));
      // Wait for shared entry projection to include srv-shared in unifiedServers
      await waitFor(() => expect(discoverSharedEntriesMock).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
      });

      // 1-finger long-press swipe Down -> switches owned srv-1 -> shared srv-shared
      await dispatchSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 160 },
        { identifier: 1, clientX: 120, clientY: 250 },
      );

      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedServerEntry.target));
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Shared Mobile'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['↓']);
      await screen.findByTestId('session-pane-deck_shared_mob');

      // 1-finger long-press swipe Up -> switches shared srv-shared -> owned srv-1
      await dispatchSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 260 },
        { identifier: 1, clientX: 120, clientY: 160 },
      );

      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Alpha Server'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['↑']);
      await screen.findByTestId('session-pane-deck_alpha_brain');
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('suppresses watermark on restricted main-tab shares while allowing Alt+k/i fallback into unifiedServers', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const restrictedEntry = {
      id: 'share-restricted-1',
      serverId: 'srv-restricted',
      serverName: 'Restricted Host',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Restricted Main',
      target: { kind: 'main' as const, serverId: 'srv-restricted', sessionName: 'deck_restricted_main' },
    };
    discoverSharedEntriesMock.mockResolvedValue([restrictedEntry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-restricted', name: 'Restricted Host', status: 'active', lastHeartbeatAt: Date.now() },
      target: restrictedEntry.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-restricted-1'],
        primaryShareId: 'share-restricted-1',
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_restricted_main', title: 'Restricted Main', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
      ],
      subSessions: [],
    });

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const entryBtn = (await screen.findByText('Restricted Main')).closest('button')!;
      fireEvent.click(entryBtn);

      const restrictedPane = await screen.findByTestId('session-pane-deck_restricted_main');
      expect(restrictedPane.getAttribute('data-share-target-kind')).toBe('main');
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      // Even if a restricted target is not in unifiedServers or wraps at the end, Alt+k cycles cleanly to slot #1 (Workspace) then srv-1
      const restrictedComposer = await screen.findByTestId('pane-composer-deck_restricted_main');
      await waitFor(() => expect(document.activeElement).toBe(restrictedComposer));
      const evt = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      restrictedComposer.dispatchEvent(evt);
      expect(evt.defaultPrevented).toBe(true);

      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title');
      });

      const evt2 = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(evt2);
      expect(evt2.defaultPrevented).toBe(true);

      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Server One');
      });
      await screen.findByTestId('session-pane-deck_alpha_brain');
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it('deduplicates 3 shared sessions on 1 remote server into 1 virtual server when cycling Alt+k / Alt+i across owned + whole-server + merged shared-session servers', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [serverList().servers[0]] };
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const wholeShare = {
      id: 'share-whole',
      serverId: 'srv-whole',
      serverName: 'Whole Remote',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Whole Remote',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server' as const, serverId: 'srv-whole' },
    };
    const subShareOne = {
      id: 'share-sub-1',
      serverId: 'srv-virtual',
      serverName: 'Virtual Cluster',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Sub One',
      target: { kind: 'subsession' as const, serverId: 'srv-virtual', sessionName: 'deck_sub_1', subSessionId: 'sub1' },
    };
    const mainShare = {
      id: 'share-main-best',
      serverId: 'srv-virtual',
      serverName: 'Virtual Cluster',
      role: 'viewer' as const,
      status: 'active' as const,
      targetLabel: 'Main Session',
      target: { kind: 'main' as const, serverId: 'srv-virtual', sessionName: 'deck_virt_main' },
    };
    const subShareTwo = {
      id: 'share-sub-2',
      serverId: 'srv-virtual',
      serverName: 'Virtual Cluster',
      role: 'viewer' as const,
      status: 'active' as const,
      targetLabel: 'Sub Two',
      target: { kind: 'subsession' as const, serverId: 'srv-virtual', sessionName: 'deck_sub_2', subSessionId: 'sub2' },
    };

    discoverSharedEntriesMock.mockResolvedValue([wholeShare, subShareOne, mainShare, subShareTwo]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      if (target.serverId === 'srv-whole') {
        return {
          server: { id: 'srv-whole', name: 'Whole Remote', status: 'active', lastHeartbeatAt: Date.now() },
          target,
          coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-whole'], primaryShareId: 'share-whole', authorizedAt: Date.now() },
          sessions: [{ sessionName: 'deck_whole_one', title: 'Whole One', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null }],
          subSessions: [],
        };
      }
      return {
        server: { id: 'srv-virtual', name: 'Virtual Cluster', status: 'active', lastHeartbeatAt: Date.now() },
        target,
        coverage: { effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-main-best'], primaryShareId: 'share-main-best', authorizedAt: Date.now() },
        sessions: [{ sessionName: 'deck_virt_main', title: 'Main Session', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null }],
        subSessions: [],
      };
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaComposer));
      // Only 1 virtual server button is projected for the 3 shared grants on srv-virtual
      await screen.findByText('server-select-srv-whole');
      expect(screen.getAllByText('Virtual Cluster').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText(/server-select-srv-virtual/)).toHaveLength(1);

      // Step 1: srv-1 -> srv-whole
      alphaComposer.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(wholeShare.target));
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Whole Remote'));
      const wholeComposer = await screen.findByTestId('pane-composer-deck_whole_one');

      // Step 2: srv-whole -> srv-virtual (opens representative main grant, displays serverName 'Virtual Cluster')
      wholeComposer.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(mainShare.target));
      await waitFor(() => {
        expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Virtual Cluster');
      });
      await screen.findByTestId('session-pane-deck_virt_main');

      // Step 3: Pressing Alt+k from srv-virtual wraps to Workspace (#1), then Alt+k returns directly to srv-1 (NOT cycling 3 times through subShareOne/subShareTwo!)
      const virtPane = await screen.findByTestId('session-pane-deck_virt_main');
      virtPane.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Alpha Server'));
      await screen.findByTestId('session-pane-deck_alpha_brain');
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15000);

  it.each(['server', 'main', 'subsession'] as const)(
    'preserves and updates ServerSwitchWatermark when 1-finger long-press swiping from mobile Home/dashboard onto slow async %s share',
    async (shareKind) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const dispatchSwipe = async (
        target: EventTarget,
        start: { identifier: number; clientX: number; clientY: number },
        move: { identifier: number; clientX: number; clientY: number },
      ) => {
        const mkEvent = (type: string, touches: typeof start[], changedTouches: typeof start[] = []) => {
          const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
            touches: typeof start[];
            changedTouches: typeof start[];
          };
          Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
          Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
          return evt;
        };
        await act(async () => {
          target.dispatchEvent(mkEvent('touchstart', [start], [start]));
          vi.advanceTimersByTime(400);
          target.dispatchEvent(mkEvent('touchmove', [move], [move]));
          target.dispatchEvent(mkEvent('touchend', [], [move]));
        });
      };

      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return { servers: [serverList().servers[0]] };
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      const target = shareKind === 'server'
        ? { kind: 'server' as const, serverId: 'srv-dash-shared' }
        : shareKind === 'main'
          ? { kind: 'main' as const, serverId: 'srv-dash-shared', sessionName: 'deck_shared_dash' }
          : { kind: 'subsession' as const, serverId: 'srv-dash-shared', sessionName: 'deck_sub_dash', subSessionId: 'subdash' };
      const sharedEntry = {
        id: `share-dash-${shareKind}`,
        serverId: 'srv-dash-shared',
        serverName: 'Shared Dash Remote',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: shareKind === 'server' ? 'Shared Dash Remote' : 'Dash Tab',
        lastHeartbeatAt: Date.now(),
        target,
      };
      discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);

      let resolveOpen!: (value: unknown) => void;
      openSharedEntryMock.mockImplementation(() => new Promise((resolve) => {
        resolveOpen = resolve;
      }));

      const originalUserAgent = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      try {
        localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
        localStorage.setItem('rcc_server', 'srv-1');
        localStorage.setItem('rcc_session', 'deck_alpha_brain');

        const { App } = await importApp();
        const view = render(<App />);
        await screen.findByTestId('session-pane-deck_alpha_brain');
        await waitFor(() => expect(discoverSharedEntriesMock).toHaveBeenCalled());

        // Enter Home / dashboard explicitly via mobile menu Home button
        fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
        fireEvent.click(view.container.querySelector('.mobile-server-menu-home')!);
        expect(await screen.findByText('dashboard-page')).toBeTruthy();

        // 1-finger long-press swipe Up (serverPrev) from Home hits unifiedServers tail (srv-dash-shared)
        await dispatchSwipe(
          view.container,
          { identifier: 1, clientX: 120, clientY: 260 },
          { identifier: 1, clientX: 120, clientY: 160 },
        );

        await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(target));
        const pendingHud = await screen.findByTestId('server-switch-watermark');
        expect(pendingHud.getAttribute('data-switch-kind')).toBe('server');
        expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Shared Dash Remote');
        expect(screen.getByTestId('server-switch-watermark-session').textContent).not.toMatch(/alpha/i);

        await act(async () => {
          resolveOpen({
            server: { id: 'srv-dash-shared', name: 'Shared Dash Remote', status: 'active', lastHeartbeatAt: Date.now() },
            target,
            coverage: {
              effectiveRole: 'participant',
              historyCutoffAt: 0,
              nextCoverageRecheckAt: null,
              coveringShareIds: [sharedEntry.id],
              primaryShareId: sharedEntry.id,
              authorizedAt: Date.now(),
            },
            sessions: [
              { sessionName: 'deck_shared_dash', title: 'Dash Main Session', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
            ],
            subSessions: shareKind === 'subsession'
              ? [{ subSessionId: 'subdash', sessionName: 'deck_sub_dash', parentSessionName: 'deck_shared_dash', title: 'Dash Sub', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null }]
              : [],
          });
        });

        await waitFor(() => {
          expect(screen.getByTestId('server-switch-watermark').getAttribute('data-switch-kind')).toBe('server');
          expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Shared Dash Remote');
          expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('Dash Main Session');
        });
        await screen.findByTestId('session-pane-deck_shared_dash');
      } finally {
        vi.useRealTimers();
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      }
    },
    15000,
  );

  it('clears pending dashboard ServerSwitchWatermark cleanly on share error and blocks stale late resolve after switching away', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dispatchSwipe = async (
      target: EventTarget,
      start: { identifier: number; clientX: number; clientY: number },
      move: { identifier: number; clientX: number; clientY: number },
    ) => {
      const mkEvent = (type: string, touches: typeof start[], changedTouches: typeof start[] = []) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: typeof start[];
          changedTouches: typeof start[];
        };
        Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
        Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
        return evt;
      };
      await act(async () => {
        target.dispatchEvent(mkEvent('touchstart', [start], [start]));
        vi.advanceTimersByTime(400);
        target.dispatchEvent(mkEvent('touchmove', [move], [move]));
        target.dispatchEvent(mkEvent('touchend', [], [move]));
      });
    };

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return { servers: [serverList().servers[0]] };
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/alpha', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const sharedEntry = {
      id: 'share-dash-err',
      serverId: 'srv-dash-err',
      serverName: 'Shared Err Host',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Err Host',
      lastHeartbeatAt: Date.now(),
      target: { kind: 'server' as const, serverId: 'srv-dash-err' },
    };
    discoverSharedEntriesMock.mockResolvedValue([sharedEntry]);

    let rejectOpen!: (err: Error) => void;
    let resolveStaleOpen!: (value: unknown) => void;
    let attempt = 0;
    openSharedEntryMock.mockImplementation(() => new Promise((resolve, reject) => {
      attempt += 1;
      if (attempt === 1) rejectOpen = reject;
      else resolveStaleOpen = resolve;
    }));

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      await waitFor(() => expect(discoverSharedEntriesMock).toHaveBeenCalled());

      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      fireEvent.click(view.container.querySelector('.mobile-server-menu-home')!);
      expect(await screen.findByText('dashboard-page')).toBeTruthy();

      // Attempt 1: pending HUD appears from dashboard, then request rejects -> HUD clears and stays on dashboard
      await dispatchSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 260 },
        { identifier: 1, clientX: 120, clientY: 160 },
      );
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(1));
      expect((await screen.findByTestId('server-switch-watermark-server')).textContent).toBe('Shared Err Host');

      await act(async () => {
        rejectOpen(new Error('Share denied'));
      });
      await waitFor(() => expect(screen.queryByTestId('server-switch-watermark')).toBeNull());
      expect(screen.getByText('dashboard-page')).toBeTruthy();

      // Attempt 2: pending shared open from dashboard, then swipe Down synchronously steps through Workspace -> owned srv-1 (or swipe Up to srv-1) -> abort + late resolve ignored
      await dispatchSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 260 },
        { identifier: 1, clientX: 120, clientY: 160 },
      );
      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledTimes(2));
      expect((await screen.findByTestId('server-switch-watermark-server')).textContent).toBe('Shared Err Host');

      await dispatchSwipe(
        view.container,
        { identifier: 1, clientX: 120, clientY: 260 },
        { identifier: 1, clientX: 120, clientY: 160 },
      );
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Alpha Server'));
      await screen.findByTestId('session-pane-deck_alpha_brain');

      // Late resolution of superseded shared open must NOT overwrite owned srv-1 or revive Shared Err Host HUD
      await act(async () => {
        resolveStaleOpen({
          server: { id: 'srv-dash-err', name: 'Shared Err Host', status: 'active', lastHeartbeatAt: Date.now() },
          target: sharedEntry.target,
          coverage: { effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null, coveringShareIds: ['share-dash-err'], primaryShareId: 'share-dash-err', authorizedAt: Date.now() },
          sessions: [{ sessionName: 'deck_err_sess', title: 'Err Session', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null }],
          subSessions: [],
        });
      });
      expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('Alpha Server');
      expect(screen.queryByTestId('session-pane-deck_err_sess')).toBeNull();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('uses only unfolded servers for both mobile swipe previews and the actual switch', async () => {
    syncedPrefs.enabled = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      const foldKey = 'rcc_sync_user-1:server_folded';
      localStorage.setItem(foldKey, JSON.stringify({ v: ['srv-1'], t: 100 }));
      discoverSharedEntriesMock.mockResolvedValue([{
        id: 'share-swipe-folded',
        serverId: 'srv-shared-swipe',
        serverName: 'Shared Swipe Host',
        role: 'participant',
        status: 'active',
        targetLabel: 'Shared Swipe Host',
        target: { kind: 'server', serverId: 'srv-shared-swipe' },
      }]);
      const { App } = await importApp();
      const view = render(<App />);
      await screen.findByTestId('session-pane-deck_alpha_brain');
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      await waitFor(() => expect(view.container.querySelector('.mobile-server-menu [data-server-id="srv-shared-swipe"]')).toBeTruthy());
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);

      const touch = (type: string, y: number) => {
        const point = { identifier: 1, clientX: 120, clientY: y };
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          touches: { value: type === 'touchend' ? [] : [point] },
          changedTouches: { value: [point] },
        });
        view.container.querySelector('.main')!.dispatchEvent(event);
      };
      const swipe = async (expectPreview: boolean) => {
        await act(async () => {
          touch('touchstart', 160);
          vi.advanceTimersByTime(400);
          touch('touchmove', 246);
        });
        const preview = screen.queryByTestId('mobile-swipe-hud-dir-target-down');
        if (expectPreview) {
          // Ordered rail with srv-1 folded is [Workspace, srv-2, srv-shared-swipe]; from folded srv-1:
          // Down (+1) previews Workspace, Up (-1) wraps to Shared Swipe Host (never folded srv-1).
          expect(preview?.textContent).toBe('workspace.title');
          expect(screen.getByTestId('mobile-swipe-hud-dir-target-up').textContent).toBe('Shared Swipe Host');
        } else {
          expect(preview?.getAttribute('data-available')).toBe('false');
        }
        await act(async () => { touch('touchend', 246); });
      };

      await swipe(true);
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
      // Swipe Down once more moves Workspace -> Server Two (srv-2), skipping folded srv-1.
      await act(async () => {
        touch('touchstart', 160);
        vi.advanceTimersByTime(400);
        touch('touchmove', 246);
      });
      expect(screen.queryByTestId('mobile-swipe-hud-dir-target-down')?.textContent).toBe('Server Two');
      await act(async () => { touch('touchend', 246); });
      await screen.findByTestId('session-pane-deck_delta_brain');
      expect(localStorage.getItem('rcc_server')).toBe('srv-2');
      expect(openSharedEntryMock).not.toHaveBeenCalled();

      // Fold all servers so only Workspace remains in rail (navTargets.length < 2) -> vertical swipe HUD marks unavailable & no-ops
      const allFolded = JSON.stringify({ v: ['srv-1', 'srv-2', 'srv-shared-swipe'], t: 200 });
      localStorage.setItem(foldKey, allFolded);
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key: foldKey, newValue: allFolded })); });
      await swipe(false);
      expect(localStorage.getItem('rcc_server')).toBe('srv-2');
      expect(openSharedEntryMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('shows multi-level 4-direction MobileSwipeHud on 1-finger long-press, switches multi-step by distance, and ignores bottom drag/scroll surfaces', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mkTouchEvent = (
      type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
      touches: Array<{ identifier: number; clientX: number; clientY: number }>,
      changedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = [],
    ) => {
      const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        touches: typeof touches;
        changedTouches: typeof touches;
      };
      Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
      Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
      return evt;
    };

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();

      // 1) Bottom control/scroll surfaces never open HUD or switch sessions
      for (const selector of ['.controls-wrapper', '.shortcuts-row', '.subsession-bar', '.tab-bar']) {
        const el = view.container.querySelector(selector);
        if (!el) continue;
        await act(async () => {
          el.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 80, clientY: 500 }]));
          vi.advanceTimersByTime(400);
          el.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 160, clientY: 500 }]));
        });
        expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
        await act(async () => {
          el.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 160, clientY: 500 }]));
        });
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.queryByTestId('server-switch-watermark')).toBeNull();
      }

      // 2) Long-press + drag 1 finger on session pane shows multi-level 4-direction HUD before threshold without switching yet
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 80, clientY: 200 }]));
        vi.advanceTimersByTime(400);
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 112, clientY: 200 }]));
      });

      const hud = screen.getByTestId('mobile-swipe-hud');
      expect(hud.getAttribute('data-direction')).toBe('right');
      expect(hud.getAttribute('data-armed')).toBe('false');
      expect(hud.getAttribute('data-step')).toBe('0');
      expect(screen.getByTestId('mobile-swipe-hud-dir-up')).toBeTruthy();
      expect(screen.getByTestId('mobile-swipe-hud-dir-down')).toBeTruthy();
      expect(screen.getByTestId('mobile-swipe-hud-dir-left')).toBeTruthy();
      expect(screen.getByTestId('mobile-swipe-hud-dir-right').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-up').textContent).toBe('workspace.title');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-down').textContent).toBe('Server Two');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-left').textContent).toBe('gamma');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-left-2').textContent).toBe('beta');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-right').textContent).toBe('beta');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-right-2').textContent).toBe('gamma');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // 3) Drag past step 1 threshold (60px) -> step=1 armed, then step 2 (110px) -> step=2 armed, STILL does not switch mid-drag
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 140, clientY: 200 }]));
      });
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-armed')).toBe('true');
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-step')).toBe('1');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-right').getAttribute('data-selected')).toBe('true');

      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 190, clientY: 200 }]));
      });
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-step')).toBe('2');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-right-2').getAttribute('data-selected')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // 4) Pull back below threshold before lifting -> disarms and does NOT switch on release
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 100, clientY: 200 }]));
      });
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-armed')).toBe('false');
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 100, clientY: 200 }]));
      });
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      expect(screen.queryByTestId('server-switch-watermark')).toBeNull();

      // 5) Drag past threshold and touchcancel -> clears HUD without switching
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 80, clientY: 200 }]));
        vi.advanceTimersByTime(400);
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 160, clientY: 200 }]));
      });
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-armed')).toBe('true');
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchcancel', []));
      });
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // 6) Drag past step 2 threshold (110px) and release -> clears HUD and jumps straight to deck_gamma_brain
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 80, clientY: 200 }]));
        vi.advanceTimersByTime(400);
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 190, clientY: 200 }]));
        alphaPane.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 190, clientY: 200 }]));
      });
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true'));
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['→', '×2']);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('switches tabs ±3 in App via 1-finger long-press drag distance on a 4-tab server', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mkTouchEvent = (
      type: 'touchstart' | 'touchmove' | 'touchend',
      touches: Array<{ identifier: number; clientX: number; clientY: number }>,
      changedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = [],
    ) => {
      const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        touches: typeof touches;
        changedTouches: typeof touches;
      };
      Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
      Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
      return evt;
    };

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
            { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);
      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
      expect(alphaPane.getAttribute('data-is-active')).toBe('true');

      // Right +3: alpha -> delta (155px >= 144px step-3 threshold)
      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 60, clientY: 200 }]));
        vi.advanceTimersByTime(400);
        alphaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 215, clientY: 200 }]));
      });
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-direction')).toBe('right');
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-armed')).toBe('true');
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-step')).toBe('3');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-right-3').textContent).toBe('delta');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-right-3').getAttribute('data-selected')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      await act(async () => {
        alphaPane.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 215, clientY: 200 }]));
      });
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_delta_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('delta');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['→', '×3']);

      // Left -3: delta -> alpha (-155px)
      const deltaPane = screen.getByTestId('session-pane-deck_delta_brain');
      await act(async () => {
        deltaPane.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 240, clientY: 200 }]));
        vi.advanceTimersByTime(400);
        deltaPane.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 85, clientY: 200 }]));
      });
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-direction')).toBe('left');
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-armed')).toBe('true');
      expect(screen.getByTestId('mobile-swipe-hud').getAttribute('data-step')).toBe('3');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-left-3').textContent).toBe('alpha');
      expect(screen.getByTestId('mobile-swipe-hud-dir-target-left-3').getAttribute('data-selected')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_delta_brain').getAttribute('data-is-active')).toBe('true');

      await act(async () => {
        deltaPane.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 85, clientY: 200 }]));
      });
      expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(screen.getByTestId('server-switch-watermark-session').textContent).toBe('alpha');
      expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['←', '×3']);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it.each([
    { direction: 'down' as const, step: 2, dy: 115, startServerId: 'srv-1', startSession: 'deck_s1_brain', expectedServerId: 'srv-3', expectedServerName: 'Server Three', expectedSession: 'deck_s3_brain', arrow: '↓' },
    { direction: 'up' as const, step: 2, dy: -115, startServerId: 'srv-3', startSession: 'deck_s3_brain', expectedServerId: 'srv-1', expectedServerName: 'Server One', expectedSession: 'deck_s1_brain', arrow: '↑' },
    { direction: 'down' as const, step: 3, dy: 160, startServerId: 'srv-1', startSession: 'deck_s1_brain', expectedServerId: 'srv-4', expectedServerName: 'Server Four', expectedSession: 'deck_s4_brain', arrow: '↓' },
    { direction: 'up' as const, step: 3, dy: -160, startServerId: 'srv-4', startSession: 'deck_s4_brain', expectedServerId: 'srv-1', expectedServerName: 'Server One', expectedSession: 'deck_s1_brain', arrow: '↑' },
    { direction: 'down' as const, step: 5, dy: 250, startServerId: 'srv-1', startSession: 'deck_s1_brain', expectedServerId: 'srv-6', expectedServerName: 'Server Six', expectedSession: 'deck_s6_brain', arrow: '↓' },
    { direction: 'up' as const, step: 5, dy: -250, startServerId: 'srv-6', startSession: 'deck_s6_brain', expectedServerId: 'srv-1', expectedServerName: 'Server One', expectedSession: 'deck_s1_brain', arrow: '↑' },
  ])(
    'switches servers $direction ×$step ($startServerId -> $expectedServerId) in App via 1-finger long-press drag distance on tall viewport (>=800px)',
    async ({ direction, step, dy, startServerId, startSession, expectedServerId, expectedServerName, expectedSession, arrow }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const mkTouchEvent = (
        type: 'touchstart' | 'touchmove' | 'touchend',
        touches: Array<{ identifier: number; clientX: number; clientY: number }>,
        changedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = [],
      ) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: typeof touches;
          changedTouches: typeof touches;
        };
        Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
        Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
        return evt;
      };

      const servers = [
        { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
        { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
        { id: 'srv-3', name: 'Server Three', status: 'online', lastHeartbeatAt: Date.now() },
        { id: 'srv-4', name: 'Server Four', status: 'online', lastHeartbeatAt: Date.now() },
        { id: 'srv-5', name: 'Server Five', status: 'online', lastHeartbeatAt: Date.now() },
        { id: 'srv-6', name: 'Server Six', status: 'online', lastHeartbeatAt: Date.now() },
      ];
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') return { servers };
        const match = /^\/api\/server\/(srv-\d+)\/sessions$/.exec(path);
        if (match) {
          const num = match[1].replace('srv-', '');
          return {
            sessions: [
              { name: `deck_s${num}_brain`, project_name: `s${num}`, role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: `/work/s${num}`, state: 'idle' },
            ],
          };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      const originalUserAgent = navigator.userAgent;
      const originalInnerHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight');
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
      try {
        localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
        localStorage.setItem('rcc_server', startServerId);
        localStorage.setItem('rcc_session', startSession);

        const { App } = await importApp();
        const view = render(<App />);
        await screen.findByTestId(`session-pane-${startSession}`);
        await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));

        await act(async () => {
          view.container.dispatchEvent(mkTouchEvent('touchstart', [{ identifier: 1, clientX: 140, clientY: 400 }]));
          vi.advanceTimersByTime(400);
          view.container.dispatchEvent(mkTouchEvent('touchmove', [{ identifier: 1, clientX: 140, clientY: 400 + dy }]));
        });

        const hud = screen.getByTestId('mobile-swipe-hud');
        expect(hud.getAttribute('data-direction')).toBe(direction);
        expect(hud.getAttribute('data-armed')).toBe('true');
        expect(hud.getAttribute('data-step')).toBe(String(step));
        const selectedTarget = screen.getByTestId(`mobile-swipe-hud-dir-target-${direction}-${step}`);
        expect(selectedTarget.textContent).toBe(expectedServerName);
        expect(selectedTarget.getAttribute('data-selected')).toBe('true');
        // Must NOT switch mid-drag during touchmove
        expect(screen.getByTestId(`session-pane-${startSession}`).getAttribute('data-is-active')).toBe('true');
        expect(screen.queryByTestId(`session-pane-${expectedSession}`)).toBeNull();

        await act(async () => {
          view.container.dispatchEvent(mkTouchEvent('touchend', [], [{ identifier: 1, clientX: 140, clientY: 400 + dy }]));
        });
        expect(screen.queryByTestId('mobile-swipe-hud')).toBeNull();

        await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe(expectedServerName));
        expect(Array.from(screen.getByTestId('server-switch-watermark-shortcut').querySelectorAll('kbd')).map((el) => el.textContent)).toEqual([arrow, `×${step}`]);
        const nextPane = await screen.findByTestId(`session-pane-${expectedSession}`);
        expect(nextPane.getAttribute('data-is-active')).toBe('true');
        expect(localStorage.getItem('rcc_server')).toBe(expectedServerId);
      } finally {
        vi.useRealTimers();
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
        if (originalInnerHeightDesc) Object.defineProperty(window, 'innerHeight', originalInnerHeightDesc);
      }
    },
    15000,
  );

  it('opens connect-by-id in-app above mobile panels without window.open or URL mutation and closes back cleanly', async () => {
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    const openSpy = vi.spyOn(window, 'open');
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    window.history.replaceState({}, '', '/');

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));

      // 1) Open from mobile header quick menu -> mounts RemoteDesktopGuestAccess overlay cleanly.
      const quickConnectBtns = await screen.findAllByTestId('controlled-node-quick-connect-by-id');
      fireEvent.click(quickConnectBtns[quickConnectBtns.length - 1]!);
      expect(openSpy).not.toHaveBeenCalled();

      const overlay = await waitFor(() => {
        const element = view.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      expect(overlay).toBeTruthy();
      expect(Number(overlay.style.zIndex)).toBeGreaterThanOrEqual(20000);
      expect(window.location.pathname).toBe('/');

      fireEvent.click(overlay.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
      expect(view.container.querySelector('.remote-desktop-guest-overlay')).toBeNull();

      // 2) Open from RemoteDesktopWall -> mounts above wall (zIndex 20000 > 7000) and returns to wall on exit.
      const wallBtns = await screen.findAllByTestId('controlled-node-quick-wall');
      fireEvent.click(wallBtns[wallBtns.length - 1]!);
      const wall = await screen.findByTestId('remote-desktop-wall');
      fireEvent.click(screen.getByRole('button', { name: 'remote-desktop-wall-connect-by-id' }));
      expect(openSpy).not.toHaveBeenCalled();
      const wallOverlay = await waitFor(() => {
        const element = view.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      expect(wallOverlay).toBeTruthy();
      expect(Number(wallOverlay.style.zIndex)).toBeGreaterThan(Number((wall as HTMLElement).style.zIndex || 7000));
      fireEvent.click(wallOverlay.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
      expect(view.container.querySelector('.remote-desktop-guest-overlay')).toBeNull();
      expect(screen.getByTestId('remote-desktop-wall')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'remote-desktop-wall-close' }));

      // 3) Open from ControlledNodesPanel saved device -> pre-fills publicNodeId and sits above FloatingPanel.
      fireEvent.click(view.container.querySelector('.mobile-server-btn')!);
      const controlledNodesButton = await screen.findByRole('button', { name: 'controlled_nodes.title' });
      fireEvent.click(controlledNodesButton);
      const panelConnectBtn = await screen.findByRole('button', { name: 'controlled-nodes-connect-by-id' });
      const panelFloating = panelConnectBtn.closest('.floating-panel') as HTMLElement | null;
      fireEvent.click(panelConnectBtn);
      expect(openSpy).not.toHaveBeenCalled();
      const panelOverlay = await waitFor(() => {
        const element = view.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      expect(panelOverlay).toBeTruthy();
      if (panelFloating?.style.zIndex) {
        expect(Number(panelOverlay.style.zIndex)).toBeGreaterThan(Number(panelFloating.style.zIndex));
      }
      expect((panelOverlay.querySelector('input[inputmode="numeric"]') as HTMLInputElement).value).toBe('5123456789');
      expect(window.location.pathname).toBe('/');
      fireEvent.click(panelOverlay.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
      expect(view.container.querySelector('.remote-desktop-guest-overlay')).toBeNull();
    } finally {
      openSpy.mockRestore();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20_000);

  it('prevents a stale embedded guest onWebLogin /me response from restoring auth after Logout and still updates host auth when current', async () => {
    loginAttemptState.mode = 'web';
    let meCallCount = 0;
    let resolveDelayedGuestMe!: (me: { id: string; r2RelayEnabled?: boolean }) => void;
    let resolveSecondGuestMe!: (me: { id: string; r2RelayEnabled?: boolean }) => void;

    const { ApiError } = await import('../src/api.js');
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') {
        meCallCount += 1;
        if (meCallCount === 1) return { id: 'user-1', r2RelayEnabled: false };
        if (meCallCount === 2) {
          return new Promise<{ id: string; r2RelayEnabled?: boolean }>((resolve) => {
            resolveDelayedGuestMe = resolve;
          });
        }
        return new Promise<{ id: string; r2RelayEnabled?: boolean }>((resolve) => {
          resolveSecondGuestMe = resolve;
        });
      }
      if (path === '/api/remote-desktop/unattended-password/proof') {
        throw new ApiError(401, 'auth_required');
      }
      if (path === '/api/auth/logout') return {};
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();

      // 1) Positive control: embedded web login updates host auth in-memory and keeps overlay + prefilled ID
      const view1 = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBe(1));
      const quickBtns1 = await screen.findAllByTestId('controlled-node-quick-connect-by-id');
      fireEvent.click(quickBtns1[quickBtns1.length - 1]!);
      const overlay1 = await waitFor(() => {
        const element = view1.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      fireEvent.input(overlay1.querySelector('input[inputmode="numeric"]') as HTMLInputElement, { target: { value: '5987654321' } });
      fireEvent.input(overlay1.querySelector('input[type="password"]') as HTMLInputElement, { target: { value: 'secret-password-123' } });
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
      await screen.findByText('remote_desktop.guest.state_auth_required');
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
      fireEvent.click(await screen.findByRole('button', { name: 'login-page' }));

      await waitFor(() => expect(meCallCount).toBe(2));
      expect((await screen.findByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
      await act(async () => {
        resolveDelayedGuestMe({ id: 'user-2', r2RelayEnabled: true });
      });
      await waitFor(() => {
        expect(JSON.parse(localStorage.getItem('rcc_auth') || '{}').userId).toBe('user-2');
      });
      expect(view1.container.querySelector('.remote-desktop-guest-overlay')).toBeTruthy();
      expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
      expect(loginAttemptState.webReloads).toBe(0);
      view1.unmount();

      // 2) Negative control: delayed onWebLogin /me settles AFTER exit + explicit Log Out -> must NOT restore auth
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      meCallCount = 0;
      const wsBeforeView2 = wsInstances.length;
      const view2 = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBeGreaterThan(wsBeforeView2));
      const quickBtns2 = await screen.findAllByTestId('controlled-node-quick-connect-by-id');
      fireEvent.click(quickBtns2[quickBtns2.length - 1]!);
      const overlay2 = await waitFor(() => {
        const element = view2.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      fireEvent.input(overlay2.querySelector('input[inputmode="numeric"]') as HTMLInputElement, { target: { value: '5123456789' } });
      fireEvent.input(overlay2.querySelector('input[type="password"]') as HTMLInputElement, { target: { value: 'secret-password-123' } });
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
      await screen.findByText('remote_desktop.guest.state_auth_required');
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
      fireEvent.click(await screen.findByRole('button', { name: 'login-page' }));
      await waitFor(() => expect(meCallCount).toBe(2));

      fireEvent.click(view2.container.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
      expect(view2.container.querySelector('.remote-desktop-guest-overlay')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
      await waitFor(() => expect(localStorage.getItem('rcc_auth')).toBeNull());
      expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();

      await act(async () => {
        resolveDelayedGuestMe({ id: 'user-1', r2RelayEnabled: true });
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(localStorage.getItem('rcc_auth')).toBeNull();
      expect(screen.getByRole('button', { name: 'login-page' })).toBeTruthy();
      view2.unmount();

      // 3) Negative control: stale /me #1 settles AFTER newer auth attempt /me #2 starts -> only #2 commits
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      meCallCount = 0;
      const wsBeforeView3 = wsInstances.length;
      const view3 = render(<App />);
      await waitFor(() => expect(wsInstances.length).toBeGreaterThan(wsBeforeView3));
      const quickBtns3 = await screen.findAllByTestId('controlled-node-quick-connect-by-id');
      fireEvent.click(quickBtns3[quickBtns3.length - 1]!);
      const overlay3 = await waitFor(() => {
        const element = view3.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      fireEvent.input(overlay3.querySelector('input[inputmode="numeric"]') as HTMLInputElement, { target: { value: '5123456789' } });
      fireEvent.input(overlay3.querySelector('input[type="password"]') as HTMLInputElement, { target: { value: 'secret-password-123' } });
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
      await screen.findByText('remote_desktop.guest.state_auth_required');
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
      fireEvent.click(await screen.findByRole('button', { name: 'login-page' }));
      await waitFor(() => expect(meCallCount).toBe(2));

      // Trigger a second embedded login attempt while the first /me is still pending
      fireEvent.input(overlay3.querySelector('input[type="password"]') as HTMLInputElement, { target: { value: 'secret-password-456' } });
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
      await screen.findByText('remote_desktop.guest.state_auth_required');
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
      fireEvent.click(await screen.findByRole('button', { name: 'login-page' }));
      await waitFor(() => expect(meCallCount).toBe(3));

      await act(async () => {
        resolveDelayedGuestMe({ id: 'stale-user', r2RelayEnabled: false });
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(JSON.parse(localStorage.getItem('rcc_auth') || '{}').userId).toBe('user-1');

      await act(async () => {
        resolveSecondGuestMe({ id: 'fresh-user', r2RelayEnabled: true });
      });
      await waitFor(() => {
        expect(JSON.parse(localStorage.getItem('rcc_auth') || '{}').userId).toBe('fresh-user');
      });
      view3.unmount();
    } finally {
      loginAttemptState.mode = 'native';
      loginAttemptState.webReloads = 0;
    }
  }, 20_000);

  it('omits Online/version from mobile top-right .mobile-server-actions and passes daemonBadgeState to SubSessionBar', async () => {
    const originalUserAgent = navigator.userAgent;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      const view = render(<App />);
      const ws = await getActiveWsClient();

      await waitFor(() => expect(view.container.querySelector('.mobile-server-actions')).toBeTruthy());
      const topActions = view.container.querySelector('.mobile-server-actions')!;
      expect(topActions.querySelector('.badge')).toBeNull();
      expect(topActions.textContent ?? '').not.toContain('Online');
      expect(topActions.textContent ?? '').not.toContain('Connecting');
      expect(topActions.textContent ?? '').not.toContain('Daemon Offline');
      expect(topActions.textContent ?? '').not.toMatch(/v\d+\/\d+\s+\d{2}:\d{2}/);

      const barBefore = await screen.findByTestId('app-shell-subsession-bar');
      expect(['connecting', 'offline']).toContain(barBefore.getAttribute('data-daemon-badge-state'));

      await act(async () => {
        ws.emit({ type: 'session.event', event: 'connected', session: '', state: 'connected' });
        ws.emit({
          type: 'daemon.stats',
          daemonVersion: '2026.9.4508-dev',
          cpu: 10, memUsed: 1, memTotal: 2, load1: 0.5, load5: 0, load15: 0, uptime: 10,
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('app-shell-subsession-bar').getAttribute('data-daemon-badge-state')).toBe('online');
      });
      expect(topActions.querySelector('.badge')).toBeNull();
      expect(topActions.textContent ?? '').not.toContain('Online');
      expect(topActions.textContent ?? '').not.toMatch(/v\d+\/\d+\s+\d{2}:\d{2}/);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  }, 20_000);

  it('grants whole-server participant full unscoped FileBrowser/file-preview without Share', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    history.replaceState(null, '', '/#/srv-shared?shared=share-srv-part');
    const serverGrant = {
      id: 'share-srv-part',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Server',
      target: { kind: 'server', serverId: 'srv-shared' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([serverGrant]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: serverGrant.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-srv-part'],
        primaryShareId: 'share-srv-part',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Shared Beta',
        state: 'idle',
        agentType: 'codex-sdk',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');

    fireEvent.click(screen.getByTitle('picker.files'));
    const desktopFb = await screen.findByTestId('file-browser');
    expect(desktopFb.getAttribute('data-scope-to-session-root')).toBe('false');
    expect(desktopFb.getAttribute('data-read-only')).toBe('false');
    expect(desktopFb.getAttribute('data-can-share')).toBe('false');
    fireEvent.click(screen.getByText('file-close'));

    fireEvent.click(screen.getByText('pane-preview-upload'));
    const previewFb = await screen.findByTestId('file-browser-preview');
    expect(previewFb.getAttribute('data-scope-to-session-root')).toBe('false');
    expect(previewFb.getAttribute('data-read-only')).toBe('false');
    expect(previewFb.getAttribute('data-can-share')).toBe('false');
  }, 20_000);

  it('audit: retains group policy for group machine with overlapping viewer share and maintains direct participant policy after refresh', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    history.replaceState(null, '', '/#/srv-group');

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'My Server', status: 'online', lastHeartbeatAt: Date.now(), isOwner: true, blockMyPrivateDevices: false },
            { id: 'srv-group', name: 'Group Server', status: 'online', lastHeartbeatAt: Date.now(), isOwner: false, blockMyPrivateDevices: true },
          ],
        };
      }
      if (path === '/api/server/srv-group/sessions') {
        return {
          sessions: [{
            name: 'deck_group_main',
            project: 'group-proj',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'idle',
            label: 'Group Main',
          }],
        };
      }
      if (path === '/api/server/srv-1/sessions') return { sessions: [] };
      if (path === '/api/server/srv-direct/sessions') {
        return {
          sessions: [{
            name: 'deck_direct_main',
            project: 'direct-proj',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'idle',
            label: 'Direct Main',
          }],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    let directBlockPolicy = false;
    discoverSharedEntriesMock.mockImplementation(async () => [
      {
        id: 'share-viewer-tab',
        serverId: 'srv-group',
        serverName: 'Group Server',
        role: 'viewer',
        status: 'active',
        targetLabel: 'Group Viewer Tab',
        target: { kind: 'main', serverId: 'srv-group', sessionName: 'deck_group_viewer' },
      },
      {
        id: 'share-direct-part',
        serverId: 'srv-direct',
        serverName: 'Direct Server',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: directBlockPolicy,
        targetLabel: 'Direct Server',
        target: { kind: 'server', serverId: 'srv-direct' },
      },
    ]);

    openSharedEntryMock.mockImplementation(async (target: any) => ({
      server: { id: target.serverId, name: 'Direct Server', status: 'online', lastHeartbeatAt: Date.now() },
      target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-direct-part'],
        primaryShareId: 'share-direct-part',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_direct_main',
        title: 'Direct Main',
        state: 'idle',
        agentType: 'codex-sdk',
      }],
      subSessions: [],
    }));

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_group_main');

    // 1. Group server has policy toggle despite overlapping viewer tab, and it is checked
    const groupToggle = await screen.findByTestId('shared-private-policy-srv-group');
    expect(groupToggle).toBeDefined();
    const groupCheckbox = groupToggle.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(groupCheckbox.checked).toBe(true);

    // 2. Open direct whole-server share
    const directShareItem = await screen.findByTestId('server-icon-srv-direct');
    fireEvent.click(directShareItem);
    await screen.findByTestId('session-pane-deck_direct_main');

    // Direct participant toggle is displayed, and initially unchecked
    const directToggle = await screen.findByTestId('shared-private-policy-srv-direct');
    expect(directToggle).toBeDefined();
    const directCheckbox = directToggle.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(directCheckbox.checked).toBe(false);

    // 3. Refresh shared entries where directBlockPolicy is updated to true
    directBlockPolicy = true;
    const refreshBtn = document.querySelector('.shared-entries-refresh') as HTMLButtonElement;
    expect(refreshBtn).not.toBeNull();
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      const updatedToggle = screen.getByTestId('shared-private-policy-srv-direct');
      const updatedCheckbox = updatedToggle.querySelector('input[type="checkbox"]') as HTMLInputElement;
      expect(updatedCheckbox.checked).toBe(true);
    });
  }, 20_000);

  it('keeps tab-share viewer file-preview scoped, readOnly, and without Share', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-tab-view');
    const tabGrant = {
      id: 'share-tab-view',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Tab Beta',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([tabGrant]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: tabGrant.target,
      coverage: {
        effectiveRole: 'viewer',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-tab-view'],
        primaryShareId: 'share-tab-view',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Tab Beta',
        state: 'idle',
        agentType: 'codex-sdk',
      }],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);
    await screen.findByTestId('session-pane-deck_beta_brain');
    fireEvent.click(screen.getByText('pane-preview-upload'));
    const tabPreviewFb = await screen.findByTestId('file-browser-preview');
    expect(tabPreviewFb.getAttribute('data-scope-to-session-root')).toBe('true');
    expect(tabPreviewFb.getAttribute('data-read-only')).toBe('true');
    expect(tabPreviewFb.getAttribute('data-can-share')).toBe('false');
  }, 20_000);

  it('preserves composer focus across >100ms delayed server switch hydration, rapid repeats, and async task-pair mounts', async () => {
    let resolveSrv2!: (v: unknown) => void;
    const srv2Deferred = new Promise((r) => { resolveSrv2 = r; });
    let resolveSrv3!: (v: unknown) => void;
    const srv3Deferred = new Promise((r) => { resolveSrv3 = r; });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-3', name: 'Server Three', status: 'online', lastHeartbeatAt: Date.now() },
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
      if (path === '/api/server/srv-2/sessions') return srv2Deferred;
      if (path === '/api/server/srv-3/sessions') return srv3Deferred;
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

    // Rapid consecutive Alt+k switches (<50ms apart): srv-1 -> srv-2 -> srv-3
    alphaComposer.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));

    // Simulate >150ms delayed /sessions response for srv-3 (and stale srv-2 resolving before or after)
    await new Promise((r) => setTimeout(r, 160));
    await act(async () => {
      resolveSrv2({
        sessions: [
          { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/beta', state: 'idle' },
        ],
      });
      resolveSrv3({
        sessions: [
          { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/gamma', state: 'idle' },
        ],
      });
    });

    const gammaComposer = await screen.findByTestId('pane-composer-deck_gamma_brain');
    await waitFor(() => expect(document.activeElement).toBe(gammaComposer));

    // Async TaskPairStatusPanel / supervision:task-pairs arrival causing a transient blur to body must re-assert focus to gammaComposer
    act(() => {
      gammaComposer.blur();
      document.body.focus();
      const snapshot = {
        authoritative: true,
        serverId: 'srv-3',
        tasks: [
          { taskId: 'task-3', title: 'Async Task Bar', status: 'working', updatedAt: 100, pair: { status: 'working', executor: 'deck_sub_g1', auditor: 'none' } },
        ],
      };
      (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = snapshot;
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', { detail: snapshot }));
    });
    await waitFor(() => expect(document.activeElement).toBe(gammaComposer));

    // User focusing/clicking another control cancels the switch guard and never steals focus back
    const unrelatedBtn = screen.getByText('server-toggle-sidebar');
    fireEvent.pointerDown(unrelatedBtn);
    unrelatedBtn.focus();
    expect(document.activeElement).toBe(unrelatedBtn);
    act(() => {
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: { authoritative: true, serverId: 'srv-3', tasks: [] },
      }));
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(document.activeElement).toBe(unrelatedBtn);
  }, 20_000);

  it('preserves target composer focus when switching via serverNext to a delayed shared server', async () => {
    let resolveSharedOpen!: (v: unknown) => void;
    const sharedOpenDeferred = new Promise((r) => { resolveSharedOpen = r; });

    const sharedServerEntry = {
      id: 'share-srv-2',
      serverId: 'srv-shared',
      serverName: 'Shared Beta',
      role: 'participant',
      status: 'active',
      targetLabel: 'Shared Beta',
      target: { kind: 'server', serverId: 'srv-shared' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([sharedServerEntry]);
    openSharedEntryMock.mockReturnValue(sharedOpenDeferred);

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: Date.now() },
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

    alphaComposer.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith(sharedServerEntry.target));

    await new Promise((r) => setTimeout(r, 150));
    await act(async () => {
      resolveSharedOpen({
        server: { id: 'srv-shared', name: 'Shared Beta', status: 'active', lastHeartbeatAt: Date.now() },
        target: sharedServerEntry.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-srv-2'],
          primaryShareId: 'share-srv-2',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_shared_one', title: 'Shared One', state: 'idle', agentType: 'codex-sdk', activeDispatchId: null, supervisionMode: null },
        ],
        subSessions: [],
      });
    });

    const sharedComposer = await screen.findByTestId('pane-composer-deck_shared_one');
    await waitFor(() => expect(document.activeElement).toBe(sharedComposer));

    act(() => {
      sharedComposer.blur();
      document.body.focus();
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: { authoritative: true, serverId: 'srv-shared', tasks: [] },
      }));
    });
    await waitFor(() => expect(document.activeElement).toBe(sharedComposer));
  }, 20_000);

  it('remounts SessionPane cleanly when switching between servers with identical session names', async () => {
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
      if (path === '/api/server/srv-1/sessions' || path === '/api/server/srv-2/sessions') {
        return {
          sessions: [
            { name: 'deck_shared_brain', project_name: 'shared', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', project_dir: '/work/shared', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_shared_brain');

    const { App } = await importApp();
    render(<App />);

    const paneSrv1 = await screen.findByTestId('session-pane-deck_shared_brain');
    const server2Btn = await screen.findByText('server-select-srv-2');
    fireEvent.click(server2Btn);

    await waitFor(() => {
      const paneSrv2 = screen.getByTestId('session-pane-deck_shared_brain');
      expect(paneSrv2).not.toBe(paneSrv1);
    });
  }, 20_000);

  it('opens SettingsPage via imcodes:open-settings event and Cmd+, / Ctrl+, shortcuts while respecting IME and shortcut recording', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Alpha Server', status: 'online', lastHeartbeatAt: Date.now() },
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
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      const { App } = await importApp();
      render(<App />);

      const alphaComposer = await screen.findByTestId('pane-composer-deck_alpha_brain');

      // 1. Desktop PC App menu event opens Settings
      act(() => {
        window.dispatchEvent(new CustomEvent('imcodes:open-settings'));
      });
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());

      // 2. IME composition & active shortcut recording must not open Settings
      const imeEvt = new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, isComposing: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(imeEvt);
      expect(imeEvt.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('settings-page-overlay')).toBeNull();

      const recorder = document.createElement('button');
      recorder.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recorder);
      const recordingEvt = new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true, cancelable: true });
      recorder.dispatchEvent(recordingEvt);
      expect(recordingEvt.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('settings-page-overlay')).toBeNull();
      recorder.remove();

      // 3. Direct Cmd+, on macOS opens Settings from composer without leaking character input
      const macEvt = new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(macEvt);
      expect(macEvt.defaultPrevented).toBe(true);
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
      fireEvent.click(screen.getByText('settings-back'));
      await waitFor(() => expect(screen.queryByTestId('settings-page-overlay')).toBeNull());

      // 4. Ctrl+, on non-macOS opens Settings directly
      platformSpy.mockReturnValue('Win32');
      const winEvt = new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: true, bubbles: true, cancelable: true });
      alphaComposer.dispatchEvent(winEvt);
      expect(winEvt.defaultPrevented).toBe(true);
      expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();
    } finally {
      platformSpy.mockRestore();
    }
  }, 20_000);

  it('auto-scrolls target chat to bottom on shortcut server switch (including delayed session hydration), tab switch, sub-session quick focus, and return to main window', async () => {
    // Prior fake-timer tests in this file leave jsdom's requestAnimationFrame unreliable after vi.useRealTimers();
    // restore a working timer-backed rAF for this test and clean up in afterEach/restoreAllMocks.
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb(Date.now()), 16));
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
    autoRegisterChatScrollState.enabled = true;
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
            { name: 'deck_beta_brain', project_name: 'beta', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', project_dir: '/work/beta', state: 'idle' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') {
        // Simulate network latency past initial rAF so delayed SessionPane registration consumes pending scroll
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          sessions: [
            { name: 'deck_delta_brain', project_name: 'delta', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', project_dir: '/work/delta', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    useSubSessionsState.subSessions = [
      {
        id: 'sub-scroll-1',
        sessionName: 'deck_sub_scroll_1',
        parentSession: 'deck_alpha_brain',
        type: 'claude-code-sdk',
        runtimeType: 'transport',
        label: 'Sub 1',
        state: 'idle',
        serverId: 'srv-1',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      render(<App />);

      const alphaInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(alphaInput));
      await waitFor(() => expect(autoRegisterChatScrollState.mainCalls).toContain('deck_alpha_brain'), { timeout: 5000 });
      // Allow initial settle rAF to complete before resetting call log
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Clear initial load calls before testing shortcut switches
      autoRegisterChatScrollState.mainCalls = [];
      autoRegisterChatScrollState.subCalls = [];

      // 1) Shortcut tab switch (Alt+l) -> beta tab chat scrolls to bottom even if initial fn is stale (returns false) and re-registers after >100ms (past 4 rAFs)
      autoRegisterChatScrollState.staleDelayMs = 110;
      autoRegisterChatScrollState.staleMainOnce.add('deck_beta_brain');
      alphaInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'), { timeout: 5000 });
      const betaInput = screen.getByTestId('pane-composer-deck_beta_brain');
      await waitFor(() => expect(autoRegisterChatScrollState.mainCalls).toContain('deck_beta_brain'), { timeout: 5000 });

      // Switch back to alpha (Alt+j)
      autoRegisterChatScrollState.mainCalls = [];
      betaInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'), { timeout: 5000 });
      await waitFor(() => expect(autoRegisterChatScrollState.mainCalls).toContain('deck_alpha_brain'), { timeout: 5000 });

      // 2) Shortcut sub-session open/focus (Alt+1) -> sub-scroll-1 scrolls to bottom even with delayed (>100ms) registration; Ctrl+0 closes all and scrolls main back to bottom
      autoRegisterChatScrollState.subCalls = [];
      autoRegisterChatScrollState.staleSubOnce.add('sub-scroll-1');
      alphaInput.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true }));
      const sub1Input = await screen.findByTestId('sub-window-controls-input-sub-scroll-1', undefined, { timeout: 5000 });
      await waitFor(() => expect(autoRegisterChatScrollState.subCalls).toContain('sub-scroll-1'), { timeout: 5000 });

      autoRegisterChatScrollState.mainCalls = [];
      sub1Input.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(autoRegisterChatScrollState.mainCalls).toContain('deck_alpha_brain'), { timeout: 5000 });

      // 3) Pinned message locate still respects scrollToBottom: false (must NOT force scroll to bottom, even with delayed re-registration)
      autoRegisterChatScrollState.mainCalls = [];
      autoRegisterChatScrollState.staleMainOnce.add('deck_beta_brain');
      const { requestMessagePinNavigation } = await import('../src/message-pin-navigation.js');
      act(() => requestMessagePinNavigation({
        id: 'pin-check',
        serverId: 'srv-1',
        sessionName: 'deck_beta_brain',
        eventId: 'evt-pin',
        eventTs: 100,
        eventType: 'assistant.text',
        text: 'Pinned',
        createdAt: 100,
        updatedAt: 100,
      }));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true'), { timeout: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(autoRegisterChatScrollState.mainCalls).not.toContain('deck_beta_brain');

      // 4) Shortcut server switch (Alt+k) with delayed /api/server/srv-2/sessions -> deck_delta_brain auto-scrolls once mounted
      autoRegisterChatScrollState.mainCalls = [];
      const betaAfterPin = await screen.findByTestId('pane-composer-deck_beta_brain');
      betaAfterPin.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      await screen.findByTestId('session-pane-deck_delta_brain', undefined, { timeout: 5000 });
      await waitFor(() => expect(autoRegisterChatScrollState.mainCalls).toContain('deck_delta_brain'), { timeout: 5000 });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 30_000);

  it('scrolls target main and restored open/focused sub-sessions on shortcut server switch and cancels stale scroll on rapid A -> B -> C switch', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb(Date.now()), 16));
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
    autoRegisterChatScrollState.enabled = true;

    let resolveSrv2!: (value: unknown) => void;
    let resolveSrv3!: (value: unknown) => void;
    const srv2Promise = new Promise((resolve) => { resolveSrv2 = resolve; });
    const srv3Promise = new Promise((resolve) => { resolveSrv3 = resolve; });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-3', name: 'Server Three', status: 'online', lastHeartbeatAt: Date.now() },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_srv1_brain', project_name: 'srv1', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', project_dir: '/work/s1', state: 'idle' },
          ],
        };
      }
      if (path === '/api/server/srv-2/sessions') return srv2Promise;
      if (path === '/api/server/srv-3/sessions') return srv3Promise;
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const srv3Sub = {
      id: 'sub-srv3-1',
      sessionName: 'deck_sub_srv3_1',
      parentSession: 'deck_srv3_brain',
      type: 'claude-code-sdk',
      runtimeType: 'transport',
      label: 'Srv3 Sub 1',
      state: 'idle',
      serverId: 'srv-3',
    };
    useSubSessionsState.subSessions = [];
    useSubSessionsState.visibleSubSessions = [];

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_brain');
    localStorage.setItem('rcc_open_subs_deck_srv3_brain', JSON.stringify(['sub-srv3-1']));

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    try {
      const { App } = await importApp();
      const view = render(<App />);

      const srv1Composer = await screen.findByTestId('pane-composer-deck_srv1_brain');
      await waitFor(() => expect(document.activeElement).toBe(srv1Composer));
      await waitFor(() => expect(autoRegisterChatScrollState.mainCalls).toContain('deck_srv1_brain'), { timeout: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 40));

      autoRegisterChatScrollState.mainCalls = [];
      autoRegisterChatScrollState.subCalls = [];

      // Rapid A -> B -> C switch: Alt+k to srv-2, immediately Alt+k again to srv-3 before srv-2 resolves
      srv1Composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));

      // Stale srv-2 resolves first — must NOT steal active view or trigger srv-2 scroll
      await act(async () => {
        resolveSrv2({
          sessions: [
            { name: 'deck_srv2_brain', project_name: 'srv2', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', project_dir: '/work/s2', state: 'idle' },
          ],
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(autoRegisterChatScrollState.mainCalls).not.toContain('deck_srv2_brain');

      // Now target srv-3 resolves -> first main sessions arrive while sub-sessions are still hydrating,
      // then sub-sessions finish loading asynchronously (loadedServerId='srv-3') -> BOTH main AND restored sub-session scroll to bottom
      await act(async () => {
        resolveSrv3({
          sessions: [
            { name: 'deck_srv3_brain', project_name: 'srv3', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', project_dir: '/work/s3', state: 'idle' },
          ],
        });
      });

      await screen.findByTestId('session-pane-deck_srv3_brain', undefined, { timeout: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      useSubSessionsState.subSessions = [srv3Sub];
      useSubSessionsState.visibleSubSessions = [srv3Sub];
      useSubSessionsState.loadedServerId = 'srv-3';
      view.rerender(<App />);
      await screen.findByTestId('sub-session-window-sub-srv3-1', undefined, { timeout: 5000 });
      await waitFor(() => {
        expect(autoRegisterChatScrollState.mainCalls).toContain('deck_srv3_brain');
        expect(autoRegisterChatScrollState.subCalls).toContain('sub-srv3-1');
        expect(autoRegisterChatScrollState.mainCallDetails).toEqual(
          expect.arrayContaining([
            { target: 'deck_srv3_brain', passive: false },
            { target: 'deck_srv3_brain', passive: true },
          ]),
        );
        expect(autoRegisterChatScrollState.subCallDetails).toEqual(
          expect.arrayContaining([
            { target: 'sub-srv3-1', passive: false },
            { target: 'sub-srv3-1', passive: true },
          ]),
        );
      }, { timeout: 5000 });

      // Complete A -> B -> C -> Workspace -> A cycle back to srv-1 via Alt+k (wrapping around).
      autoRegisterChatScrollState.mainCalls = [];
      autoRegisterChatScrollState.subCalls = [];
      autoRegisterChatScrollState.mainCallDetails = [];
      autoRegisterChatScrollState.subCallDetails = [];
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('server-switch-watermark-server').textContent).toBe('workspace.title'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true, cancelable: true }));
      const srv1ReturnPane = await screen.findByTestId('session-pane-deck_srv1_brain', undefined, { timeout: 5000 });
      expect(srv1ReturnPane.getAttribute('data-is-active')).toBe('true');
      await waitFor(() => {
        expect(autoRegisterChatScrollState.mainCalls).toContain('deck_srv1_brain');
        expect(autoRegisterChatScrollState.mainCallDetails).toEqual(
          expect.arrayContaining([
            { target: 'deck_srv1_brain', passive: false },
            { target: 'deck_srv1_brain', passive: true },
          ]),
        );
      }, { timeout: 5000 });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 30_000);

  it('refreshes owned server heartbeat via onPongLiveness even when latency sample is suppressed, while preserving offline guard', async () => {
    const staleHeartbeatAt = Date.now() - 120_000;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        return {
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: staleHeartbeatAt },
          ],
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          sessions: [
            { name: 'deck_srv1_brain', project_name: 'srv1', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', project_dir: '/work/s1', state: 'idle' },
          ],
        };
      }
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_brain');

    const latencyStore = await import('../src/server-latency-store.js');
    latencyStore.setServerLatencyMs(null);

    const { App } = await importApp();
    render(<App />);

    const srvIcon = await screen.findByTestId('server-icon-srv-1');
    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    const ws = wsInstances[wsInstances.length - 1];

    expect(srvIcon.getAttribute('data-last-heartbeat-at')).toBe(String(staleHeartbeatAt));
    expect(latencyStore.getServerLatencyMs()).toBeNull();

    // Simulate correlated pong suppressed as an anomalous RTT spike: only onPongLiveness fires.
    await act(async () => {
      ws.emitPongLiveness();
    });

    const refreshedHeartbeat = Number(screen.getByTestId('server-icon-srv-1').getAttribute('data-last-heartbeat-at'));
    expect(refreshedHeartbeat).toBeGreaterThan(staleHeartbeatAt);
    expect(latencyStore.getServerLatencyMs()).toBeNull();

    // Normal RTT update updates external server-latency-store without regressing heartbeat
    await act(async () => {
      ws.emitLatency(29);
      ws.emitPongLiveness();
    });
    expect(latencyStore.getServerLatencyMs()).toBe(29);

    // Explicit daemon.offline must NOT be promoted back online by subsequent pong liveness
    await act(async () => {
      ws.emit({ type: 'daemon.offline' });
      ws.emitPongLiveness();
    });
    expect(screen.getByTestId('server-icon-srv-1').getAttribute('data-status')).toBe('offline');
  });

  it('P0-3: stops native background push before hanging key-revocation I/O, on change_server, and fences deferred getAuthKey after logout', async () => {
    const pushMod = await import('../src/push-notifications.js');
    vi.mocked(pushMod.initPushNotifications).mockClear();
    vi.mocked(pushMod.stopAndroidBackgroundPushOnLogout).mockClear();

    let resolvePushAuthKey!: (key: string | null) => void;
    let resolveDeleteKey!: () => void;
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('https://server-a.example');
    let authKeyCalls = 0;
    getAuthKeyMock.mockImplementation(() => {
      authKeyCalls += 1;
      if (authKeyCalls === 1) {
        return Promise.resolve('initial-key-a');
      }
      return new Promise<string | null>((r) => {
        resolvePushAuthKey = r;
      });
    });
    getAuthKeyIdMock.mockResolvedValue('hanging-key-id');
    apiFetchMock.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === '/api/auth/user/me') return { id: 'user-race' };
      if (path === '/api/server') return { servers: [] };
      if (path === '/api/auth/user/me/keys/hanging-key-id' && init?.method === 'DELETE') {
        return new Promise<Record<string, unknown>>((r) => {
          resolveDeleteKey = () => r({ ok: true });
        });
      }
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(authKeyCalls).toBeGreaterThanOrEqual(2));
    fireEvent.click(await screen.findByText('Log Out'));

    // stopAndroidBackgroundPushOnLogout runs BEFORE hanging DELETE key request settles
    await waitFor(() => expect(pushMod.stopAndroidBackgroundPushOnLogout).toHaveBeenCalled());
    // Resolve deferred getAuthKey after logout started -> initPushNotifications must NOT run with stale key
    resolvePushAuthKey('stale-key-a');
    await Promise.resolve();
    await Promise.resolve();
    expect(pushMod.initPushNotifications).not.toHaveBeenCalled();

    // Unblock hanging DELETE so logout finishes cleanly
    await waitFor(() => expect(resolveDeleteKey).toBeTypeOf('function'));
    resolveDeleteKey();
    expect(await screen.findByRole('button', { name: 'login-page' })).toBeTruthy();

    // Also verify clearAuthState via expired auth stops native background push
    vi.mocked(pushMod.stopAndroidBackgroundPushOnLogout).mockClear();
    authExpiredState.handler?.('token expired');
    await waitFor(() => expect(pushMod.stopAndroidBackgroundPushOnLogout).toHaveBeenCalled());
  });


});
