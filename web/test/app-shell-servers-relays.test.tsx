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

describe('App shell keyboard shortcuts (merged shares, presence & Live Activity)', () => {
  beforeEach(() => setupKeyboardShortcutsBeforeEach());

  it('App merged shared server: preserves sibling tabs across narrow session_list and cancels slow switch B on quick re-click of A', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entryA = {
      id: 'share-m-a',
      serverId: 'srv-shared',
      serverName: 'Partner Cloud',
      role: 'participant',
      status: 'active',
      targetLabel: 'Proj A',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_proj_a_brain' },
      sessionState: 'running',
      agentType: 'claude-code',
    } as const;
    const entryB = {
      id: 'share-m-b',
      serverId: 'srv-shared',
      serverName: 'Partner Cloud',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Proj B',
      target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_proj_b_brain' },
      sessionState: 'idle',
      agentType: 'codex-sdk',
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entryA, entryB]);

    let resolveSlowB!: (value: unknown) => void;
    let slowSignal: AbortSignal | undefined;
    openSharedEntryOptionsMock.mockImplementation((_target: unknown, opts?: { signal?: AbortSignal }) => {
      slowSignal = opts?.signal;
    });
    openSharedEntryMock.mockImplementation((target: { sessionName?: string }) => {
      if (target.sessionName === 'deck_proj_b_brain') {
        return new Promise((resolve) => { resolveSlowB = resolve; });
      }
      return Promise.resolve({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: entryA.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [entryA.id], primaryShareId: entryA.id, authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_proj_a_brain', title: 'Proj A', state: 'running', agentType: 'claude-code', activeDispatchId: 'd-a' },
        ],
        subSessions: [],
      });
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // Open shared server via unified server icon
    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_proj_a_brain?shared=share-m-a'));

    // Both sibling tabs exist despite open returning only A
    expect(screen.getByText('tabs-select-deck_proj_a_brain')).toBeTruthy();
    expect(screen.getByText('tabs-select-deck_proj_b_brain')).toBeTruthy();

    // Narrow WS session_list returning only A must NOT drop sibling B
    const sharedWs = wsInstances[wsInstances.length - 1]!;
    await act(async () => {
      sharedWs.emit({
        type: 'session_list',
        sessions: [{ name: 'deck_proj_a_brain', project: 'proj_a', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'Proj A' }],
      });
    });
    expect(screen.getByText('tabs-select-deck_proj_b_brain')).toBeTruthy();

    // Click sibling B (slow async open), then immediately re-click already-open A
    fireEvent.click(screen.getByText('tabs-select-deck_proj_b_brain'));
    expect(slowSignal?.aborted).toBe(false);
    fireEvent.click(screen.getByText('tabs-select-deck_proj_a_brain'));
    expect(slowSignal?.aborted).toBe(true);

    // Late resolution of B must be ignored as superseded; A remains active
    await act(async () => {
      resolveSlowB({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: entryB.target,
        coverage: {
          effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [entryB.id], primaryShareId: entryB.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_proj_b_brain', title: 'Proj B', state: 'idle', agentType: 'codex-sdk' }],
        subSessions: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(window.location.hash).toBe('#/srv-shared/deck_proj_a_brain?shared=share-m-a');
    expect(screen.getByTestId('session-pane-deck_proj_a_brain').getAttribute('data-is-active')).toBe('true');
  }, 20_000);

  it('App merged shared server: renders parentless & nested subsessions in direct group and awaits open before maximize', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const subOne = {
      id: 'share-sub-orphan',
      serverId: 'srv-shared',
      serverName: 'Partner Cloud',
      role: 'viewer',
      status: 'active',
      targetLabel: 'Orphan Worker',
      target: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'sub_orphan_1' },
      agentType: 'shell',
    } as const;
    const subNested = {
      id: 'share-sub-nested',
      serverId: 'srv-shared',
      serverName: 'Partner Cloud',
      role: 'participant',
      status: 'active',
      targetLabel: 'Nested Worker',
      target: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'sub_nested_2' },
      agentType: 'codex-sdk',
      parentSessionName: 'deck_sub_missing_parent',
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([subOne, subNested]);

    openSharedEntryMock.mockImplementation((target: { kind: string; subSessionId?: string }) => {
      if (target.subSessionId === 'sub_orphan_1') {
        return Promise.resolve({
          server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
          target: subOne.target,
          coverage: {
            effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [subOne.id], primaryShareId: subOne.id, authorizedAt: Date.now(),
          },
          sessions: [],
          subSessions: [{ subSessionId: 'sub_orphan_1', sessionName: 'deck_sub_sub_orphan_1', title: 'Orphan Worker', type: 'shell', parentSessionName: null }],
        });
      }
      return Promise.resolve({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: subNested.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [subNested.id], primaryShareId: subNested.id, authorizedAt: Date.now(),
        },
        sessions: [],
        subSessions: [{ subSessionId: 'sub_nested_2', sessionName: 'deck_sub_sub_nested_2', title: 'Nested Worker', type: 'codex-sdk', parentSessionName: 'deck_sub_missing_parent' }],
      });
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared?shared=share-sub-nested'));

    // Both parentless and nested deck_sub_* sub-sessions are visible in SessionTree direct group & SubSessionBar
    expect(screen.getByTestId('session-tree-direct-shared')).toBeTruthy();
    expect(screen.getByText('tree-direct-sub-sub_orphan_1')).toBeTruthy();
    expect(screen.getByText('tree-direct-sub-sub_nested_2')).toBeTruthy();

    // Switch to orphan first, then trigger maximize on sibling nested sub-session via SubSessionBar
    fireEvent.click(screen.getByText('tree-direct-sub-sub_orphan_1'));
    await waitFor(() => expect(screen.getByTestId('sub-session-window-sub_orphan_1')).toBeTruthy());

    let resolveSiblingMax!: (value: unknown) => void;
    openSharedEntryMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSiblingMax = resolve; }));
    fireEvent.click(screen.getByText('subbar-open-max-sub_nested_2'));
    // Window must NOT mount/maximize before open authorization resolves
    expect(screen.queryByTestId('sub-session-window-sub_nested_2')).toBeNull();

    await act(async () => {
      resolveSiblingMax({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: subNested.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [subNested.id], primaryShareId: subNested.id, authorizedAt: Date.now(),
        },
        sessions: [],
        subSessions: [{ subSessionId: 'sub_nested_2', sessionName: 'deck_sub_sub_nested_2', title: 'Nested Worker', type: 'codex-sdk', parentSessionName: 'deck_sub_missing_parent' }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const nestedWin = await screen.findByTestId('sub-session-window-sub_nested_2');
    expect(nestedWin.getAttribute('data-maximized')).toBe('true');
    expect(nestedWin.getAttribute('data-share-role')).toBe('participant');
  }, 20_000);

  it('App merged shared server: recovers across 403 revoked A -> unavailable B -> valid C and exits safely when all revoked', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entryA = {
      id: 'share-rec-a', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Rec A', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_rec_a_brain' },
    } as const;
    const entryB = {
      id: 'share-rec-b', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Rec B', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_rec_b_brain' },
    } as const;
    const entryC = {
      id: 'share-rec-c', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Rec C', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_rec_c_brain' },
    } as const;

    const { ApiError } = await import('../src/api.js');
    discoverSharedEntriesMock.mockResolvedValue([entryA, entryB, entryC]);
    openSharedEntryMock.mockImplementation(async (target: { sessionName?: string }) => {
      if (target.sessionName === 'deck_rec_b_brain') {
        throw new ApiError(403, JSON.stringify({ error: 'forbidden', reason: 'share-target-unavailable' }));
      }
      const idMap: Record<string, { id: string; role: 'participant' | 'viewer'; label: string }> = {
        deck_rec_a_brain: { id: 'share-rec-a', role: 'participant', label: 'Rec A' },
        deck_rec_c_brain: { id: 'share-rec-c', role: 'viewer', label: 'Rec C' },
      };
      const meta = idMap[target.sessionName ?? 'deck_rec_a_brain']!;
      return {
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: { kind: 'main', serverId: 'srv-shared', sessionName: target.sessionName },
        coverage: {
          effectiveRole: meta.role, historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [meta.id], primaryShareId: meta.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: target.sessionName, title: meta.label, state: 'idle', agentType: 'codex-sdk' }],
        subSessions: [],
      };
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_rec_a_brain?shared=share-rec-a'));

    // Now revoke A on the server; B is still listed but returns 403 target-unavailable; C is valid
    discoverSharedEntriesMock.mockResolvedValue([entryB, entryC]);
    fireEvent.click(screen.getByTitle('share.sharedWithMe.refresh'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_rec_c_brain?shared=share-rec-c'));
    expect(screen.queryByText('tabs-select-deck_rec_a_brain')).toBeNull();
    expect(screen.queryByText('tabs-select-deck_rec_b_brain')).toBeNull();
    expect(screen.getByText('tabs-select-deck_rec_c_brain')).toBeTruthy();

    // Now revoke C too (0 grants left on srv-shared) -> safely exits shared server back to return server
    discoverSharedEntriesMock.mockResolvedValue([]);
    fireEvent.click(screen.getByTitle('share.sharedWithMe.refresh'));
    await waitFor(() => expect(window.location.hash).not.toContain('srv-shared'));
    await waitFor(() => expect(wsInstances.at(-1)?.options?.shareTarget ?? null).toBeNull());
  }, 20_000);

  it('App merged shared server: keeps authoritative participant coverage on overlapping server+main and locks parent SessionPane on subsession open', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const mainViewer = {
      id: 'share-main-v', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Main V', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_role_brain' },
    } as const;
    const subParticipant = {
      id: 'share-sub-p', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Sub P', target: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'sub_role_1' },
      agentType: 'codex-sdk', parentSessionName: 'deck_role_brain',
    } as const;
    const mainOverlap = {
      id: 'share-overlap-v', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Overlap V', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_overlap_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([mainViewer, subParticipant, mainOverlap]);

    openSharedEntryMock.mockImplementation(async (target: { kind: string; sessionName?: string; subSessionId?: string }) => {
      if (target.kind === 'main' && target.sessionName === 'deck_overlap_brain') {
        // Overlapping whole-server participant + narrow main viewer: open returns authoritative participant
        return {
          server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
          target: mainOverlap.target,
          coverage: {
            effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [mainOverlap.id], primaryShareId: mainOverlap.id, authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_overlap_brain', title: 'Overlap V', state: 'running', agentType: 'claude-code' }],
          subSessions: [],
        };
      }
      if (target.kind === 'main') {
        return {
          server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
          target: mainViewer.target,
          coverage: {
            effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [mainViewer.id], primaryShareId: mainViewer.id, authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_role_brain', title: 'Main V', state: 'running', agentType: 'claude-code' }],
          subSessions: [],
        };
      }
      return {
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: subParticipant.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [subParticipant.id], primaryShareId: subParticipant.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_role_brain', title: 'Main V', state: 'running', agentType: 'claude-code' }],
        subSessions: [{ subSessionId: 'sub_role_1', sessionName: 'deck_sub_sub_role_1', title: 'Sub P', type: 'codex-sdk', parentSessionName: 'deck_role_brain' }],
      };
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // Open mainOverlap where narrow discovery says viewer but server coverage returns participant
    fireEvent.click((await screen.findAllByText('Overlap V'))[0]!.closest('button')!);
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_overlap_brain?shared=share-overlap-v'));
    // Must preserve authoritative 'participant' on SessionPane (never downgraded to mainOverlap's 'viewer')
    expect(screen.getByTestId('session-pane-deck_overlap_brain').getAttribute('data-share-role')).toBe('participant');

    // Switch to mainViewer (viewer), then open child subsession participant grant: sub-window is participant, parent SessionPane MUST lock to viewer!
    fireEvent.click(screen.getByText('tabs-select-deck_role_brain'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_role_brain?shared=share-main-v'));
    expect(screen.getByTestId('session-pane-deck_role_brain').getAttribute('data-share-role')).toBe('viewer');

    fireEvent.click(screen.getByText('tree-select-sub-sub_role_1'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_role_brain?shared=share-sub-p'));
    const subWin = await screen.findByTestId('sub-session-window-sub_role_1');
    expect(subWin.getAttribute('data-share-role')).toBe('participant');
    expect(screen.getByTestId('session-pane-deck_role_brain').getAttribute('data-share-role')).toBe('viewer');
  }, 20_000);

  it('keeps cached tabs on early REST [] until authoritative WS session_list, and rejects late REST rollback after WS [A,C] and rapid A->B->A switch', async () => {
    apiConfigState.baseUrl = window.location.origin;
    writeCachedServerSessions('srv-1', [
      {
        name: 'deck_a_brain',
        project: 'a',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        runtimeType: 'transport',
        modelDisplay: 'claude-opus-4-6',
        activeModel: 'claude-opus-4-6',
        quotaLabel: '5h 10% · 7d 20%',
      },
      {
        name: 'deck_b_brain',
        project: 'b',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        runtimeType: 'transport',
        modelDisplay: 'claude-sonnet-4-6',
        activeModel: 'claude-sonnet-4-6',
      },
    ]);
    writeCachedServerSessions('srv-2', [
      {
        name: 'deck_srv2_brain',
        project: 'srv2',
        role: 'brain',
        agentType: 'codex-sdk',
        state: 'idle',
        runtimeType: 'transport',
        modelDisplay: 'gpt-5.5',
        activeModel: 'gpt-5.5',
      },
    ]);

    const srv1RestResolvers: Array<(data: { sessions: unknown[] }) => void> = [];
    let resolveSrv2Rest!: (data: { sessions: unknown[] }) => void;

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
          srv1RestResolvers.push(resolve as (data: { sessions: unknown[] }) => void);
        });
      }
      if (path === '/api/server/srv-2/sessions') {
        return new Promise((resolve) => {
          resolveSrv2Rest = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem(serverSessionStorageKey('srv-1'), 'deck_a_brain');

    const { App } = await importApp();
    render(<App />);

    // Frame 1 from cache before REST or WS settles: both A and B tabs + modelDisplay must appear immediately
    const initialTabs = await screen.findByTestId('app-shell-session-tabs');
    expect(within(initialTabs).getByText('tabs-select-deck_a_brain')).toBeTruthy();
    expect(within(initialTabs).getByText('tabs-select-deck_b_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_a_brain').getAttribute('data-model-display')).toBe('claude-opus-4-6');

    await waitFor(() => expect(srv1RestResolvers.length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));

    // 1. Pre-authoritative REST [] must NOT clear cached [A, B]
    await act(async () => {
      srv1RestResolvers[0]!({ sessions: [] });
    });
    expect(within(screen.getByTestId('app-shell-session-tabs')).getByText('tabs-select-deck_a_brain')).toBeTruthy();
    expect(within(screen.getByTestId('app-shell-session-tabs')).getByText('tabs-select-deck_b_brain')).toBeTruthy();

    // 2. Rapid A -> B -> A switch while B and new A REST calls remain pending
    const srv2Icon = await screen.findByTestId('server-icon-srv-2');
    fireEvent.click(srv2Icon);
    expect(within(screen.getByTestId('app-shell-session-tabs')).getByText('tabs-select-deck_srv2_brain')).toBeTruthy();

    fireEvent.click(screen.getByTestId('server-icon-srv-1'));
    expect(within(screen.getByTestId('app-shell-session-tabs')).getByText('tabs-select-deck_a_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_a_brain').getAttribute('data-model-display')).toBe('claude-opus-4-6');

    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(3));
    await waitFor(() => expect(srv1RestResolvers.length).toBeGreaterThanOrEqual(2));
    const srv1WsAfterReturn = wsInstances[wsInstances.length - 1]!;

    // 3. Authoritative WS [A, C] arrives BEFORE late REST [A, B]
    await act(async () => {
      srv1WsAfterReturn.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_a_brain', project: 'a', role: 'brain', agentType: 'claude-code-sdk', state: 'running', runtimeType: 'transport', modelDisplay: 'claude-opus-4-6', activeModel: 'claude-opus-4-6' },
          { name: 'deck_c_brain', project: 'c', role: 'brain', agentType: 'claude-code-sdk', state: 'idle', runtimeType: 'transport', modelDisplay: 'claude-haiku-4-5', activeModel: 'claude-haiku-4-5' },
        ],
      });
    });

    const tabsAfterWs = screen.getByTestId('app-shell-session-tabs');
    expect(within(tabsAfterWs).getByText('tabs-select-deck_a_brain')).toBeTruthy();
    expect(within(tabsAfterWs).getByText('tabs-select-deck_c_brain')).toBeTruthy();
    expect(within(tabsAfterWs).queryByText('tabs-select-deck_b_brain')).toBeNull();
    expect(readCachedServerSessions('srv-1').map((s) => s.name)).toEqual(['deck_a_brain', 'deck_c_brain']);

    // User switches to C on srv-1
    fireEvent.click(within(tabsAfterWs).getByText('tabs-select-deck_c_brain'));
    expect(screen.getByTestId('session-pane-deck_c_brain').getAttribute('data-is-active')).toBe('true');

    // Late srv-2 REST and late srv-1 REST [A, B] arrive AFTER authoritative WS [A, C] — must NOT resurrect B, drop C, leak srv-2, or steal active tab
    await act(async () => {
      resolveSrv2Rest?.({
        sessions: [
          { name: 'deck_srv2_brain', project_name: 'srv2', role: 'brain', agent_type: 'codex-sdk', runtime_type: 'transport', state: 'idle' },
        ],
      });
      srv1RestResolvers[1]!({
        sessions: [
          { name: 'deck_a_brain', project_name: 'a', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          { name: 'deck_b_brain', project_name: 'b', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
        ],
      });
    });

    const finalTabs = screen.getByTestId('app-shell-session-tabs');
    expect(within(finalTabs).getByText('tabs-select-deck_a_brain')).toBeTruthy();
    expect(within(finalTabs).getByText('tabs-select-deck_c_brain')).toBeTruthy();
    expect(within(finalTabs).queryByText('tabs-select-deck_b_brain')).toBeNull();
    expect(within(finalTabs).queryByText('tabs-select-deck_srv2_brain')).toBeNull();
    expect(screen.getByTestId('session-pane-deck_c_brain').getAttribute('data-is-active')).toBe('true');
  }, 20_000);

  it('App merged shared server: distinguishes same-grant child subsession switches (B/X -> B/Y) and normal->maximize layouts', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entryA = {
      id: 'share-main-a', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Main A', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_a_brain' },
    } as const;
    const entryB = {
      id: 'share-main-b', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Main B', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_b_brain' },
    } as const;
    const subXParticipant = {
      id: 'share-sub-x', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Worker X', target: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'sub_x' },
      agentType: 'shell', parentSessionName: 'deck_b_brain',
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entryA, entryB, subXParticipant]);

    const openResolvers: Array<{ resolve: (val: unknown) => void }> = [];
    const deferredSignals: Array<AbortSignal | undefined> = [];
    const buildBOpen = () => ({
      server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
      target: entryB.target,
      coverage: {
        effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
        coveringShareIds: [entryB.id], primaryShareId: entryB.id, authorizedAt: Date.now(),
      },
      sessions: [{ sessionName: 'deck_b_brain', title: 'Main B', state: 'running', agentType: 'claude-code' }],
      subSessions: [
        { subSessionId: 'sub_x', sessionName: 'deck_sub_sub_x', title: 'Worker X', type: 'shell', parentSessionName: 'deck_b_brain' },
        { subSessionId: 'sub_y', sessionName: 'deck_sub_sub_y', title: 'Worker Y', type: 'codex-sdk', parentSessionName: 'deck_b_brain' },
        { subSessionId: 'sub_z', sessionName: 'deck_sub_sub_z', title: 'Worker Z', type: 'codex-sdk', parentSessionName: 'deck_b_brain' },
      ],
    });
    const buildSubXOpen = () => ({
      server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
      target: subXParticipant.target,
      coverage: {
        effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
        coveringShareIds: [subXParticipant.id], primaryShareId: subXParticipant.id, authorizedAt: Date.now(),
      },
      sessions: [{ sessionName: 'deck_b_brain', title: 'Main B', state: 'running', agentType: 'claude-code' }],
      subSessions: [
        { subSessionId: 'sub_x', sessionName: 'deck_sub_sub_x', title: 'Worker X', type: 'shell', parentSessionName: 'deck_b_brain' },
      ],
    });
    let phase: 'initial' | 'deferred' = 'initial';
    openSharedEntryOptionsMock.mockImplementation((target: { kind?: string; sessionName?: string; subSessionId?: string }, opts?: { signal?: AbortSignal }) => {
      if ((target.sessionName === 'deck_b_brain' || target.subSessionId === 'sub_x') && phase === 'deferred') {
        deferredSignals.push(opts?.signal);
      }
    });
    openSharedEntryMock.mockImplementation((target: { kind?: string; sessionName?: string; subSessionId?: string }) => {
      if ((target.sessionName === 'deck_b_brain' || target.subSessionId === 'sub_x') && phase === 'deferred') {
        return new Promise((resolve) => {
          openResolvers.push({ resolve });
        });
      }
      if (target.subSessionId === 'sub_x') {
        return Promise.resolve(buildSubXOpen());
      }
      if (target.sessionName === 'deck_b_brain') {
        return Promise.resolve(buildBOpen());
      }
      return Promise.resolve({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: entryA.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [entryA.id], primaryShareId: entryA.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_a_brain', title: 'Main A', state: 'running', agentType: 'claude-code' }],
        subSessions: [],
      });
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // Open B once to populate cached subSessions X and Y, then return to A
    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_a_brain?shared=share-main-a'));
    fireEvent.click(screen.getByText('tabs-select-deck_b_brain'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_b_brain?shared=share-main-b'));
    await waitFor(() => expect(screen.getByText('tree-select-sub-sub_x')).toBeTruthy());
    fireEvent.click(screen.getByText('tabs-select-deck_a_brain'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_a_brain?shared=share-main-a'));

    // From A click B/sub_y (same grant entryB), then before resolve click B/sub_z (same grant entryB)
    phase = 'deferred';
    fireEvent.click(screen.getByText('tree-select-sub-sub_y'));
    fireEvent.click(screen.getByText('tree-select-sub-sub_z'));
    expect(openResolvers).toHaveLength(2);
    expect(deferredSignals[0]?.aborted).toBe(true);
    expect(deferredSignals[1]?.aborted).toBe(false);

    // Resolve Z first then stale Y: Z opens, Y does NOT open
    await act(async () => {
      openResolvers[1]!.resolve(buildBOpen());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByTestId('sub-session-window-sub_z')).toBeTruthy();
    expect(screen.queryByTestId('sub-session-window-sub_y')).toBeNull();

    await act(async () => {
      openResolvers[0]!.resolve(buildBOpen());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('sub-session-window-sub_y')).toBeNull();

    // Now on B (viewer), sub_x (participant grant) is in SubSessionBar: click tree-select-sub-sub_x (normal) -> click subbar-open-max-sub_x (maximized)
    openResolvers.length = 0;
    deferredSignals.length = 0;
    fireEvent.click(screen.getByText('tree-select-sub-sub_x'));
    fireEvent.click(screen.getByText('subbar-open-max-sub_x'));
    expect(openResolvers).toHaveLength(2);
    expect(deferredSignals[0]?.aborted).toBe(true);

    await act(async () => {
      openResolvers[1]!.resolve(buildSubXOpen());
      await Promise.resolve();
      await Promise.resolve();
    });
    const xWin = await screen.findByTestId('sub-session-window-sub_x');
    expect(xWin.getAttribute('data-maximized')).toBe('true');
  }, 20_000);

  it('App merged shared server: hides revoked tab during slow B fallback and resets shared snapshot before delayed owned server hydrate', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entryA = {
      id: 'share-rev-a', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Rev A', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_rev_a_brain' },
    } as const;
    const entryB = {
      id: 'share-rev-b', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Rev B', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_rev_b_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entryA, entryB]);

    let slowFallbackResolve: ((v: unknown) => void) | null = null;
    let slowFallbackSignal: AbortSignal | undefined;
    openSharedEntryOptionsMock.mockImplementation((target: { sessionName?: string }, opts?: { signal?: AbortSignal }) => {
      if (target.sessionName === 'deck_rev_b_brain') {
        slowFallbackSignal = opts?.signal;
      }
    });
    openSharedEntryMock.mockImplementation((target: { sessionName?: string }) => {
      if (target.sessionName === 'deck_rev_b_brain') {
        return new Promise((resolve) => { slowFallbackResolve = resolve; });
      }
      return Promise.resolve({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: entryA.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [entryA.id], primaryShareId: entryA.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_rev_a_brain', title: 'Rev A', state: 'idle', agentType: 'claude-code' }],
        subSessions: [],
      });
    });

    let deferOwnedSessions = false;
    let resolveOwnedSessions!: (v: unknown) => void;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') {
        if (deferOwnedSessions) {
          return new Promise((resolve) => { resolveOwnedSessions = resolve; });
        }
        return sessionList();
      }
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // Enter owned srv-1 first so sharedReturnServer captures srv-1, then click srv-shared
    await screen.findByText('tabs-select-deck_alpha_brain');
    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_rev_a_brain?shared=share-rev-a'));

    // Revoke A while B fallback open stays pending
    discoverSharedEntriesMock.mockResolvedValue([entryB]);
    fireEvent.click(screen.getByTitle('share.sharedWithMe.refresh'));
    await waitFor(() => expect(slowFallbackResolve).not.toBeNull());
    // Revoked tab A must disappear immediately while B is still loading
    expect(screen.queryByText('tabs-select-deck_rev_a_brain')).toBeNull();
    expect(slowFallbackSignal?.aborted).toBe(false);

    // Resolve slow fallback B
    await act(async () => {
      slowFallbackResolve!({
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: entryB.target,
        coverage: {
          effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [entryB.id], primaryShareId: entryB.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_rev_b_brain', title: 'Rev B', state: 'idle', agentType: 'codex-sdk' }],
        subSessions: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_rev_b_brain?shared=share-rev-b'));

    // Now revoke B too (0 grants left) while owned srv-1 REST sessions are delayed
    deferOwnedSessions = true;
    discoverSharedEntriesMock.mockResolvedValue([]);
    fireEvent.click(screen.getByTitle('share.sharedWithMe.refresh'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-1'));
    // Must NEVER keep stale deck_rev_b_brain snapshot on srv-1 while srv-1 sessions are still loading
    expect(screen.queryByText('tabs-select-deck_rev_b_brain')).toBeNull();
    expect(screen.queryByTestId('session-pane-deck_rev_b_brain')).toBeNull();
    await waitFor(() => expect(wsInstances.at(-1)?.options?.shareTarget ?? null).toBeNull());

    // Delayed owned server response resolves -> owned tab hydrates cleanly
    await act(async () => {
      resolveOwnedSessions(sessionList());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByText('tabs-select-deck_alpha_brain')).toBeTruthy();
  }, 20_000);

  it('App merged shared server: enforces authoritative viewer coverage over stale participant summary and applies matching share.role_changed', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const stalePartEntry = {
      id: 'share-stale-p', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Stale Part', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_stale_brain' },
    } as const;
    const downgradableEntry = {
      id: 'share-live-p', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Live Role', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_live_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([stalePartEntry, downgradableEntry]);

    openSharedEntryMock.mockImplementation(async (target: { sessionName?: string }) => {
      if (target.sessionName === 'deck_live_brain') {
        return {
          server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
          target: downgradableEntry.target,
          coverage: {
            effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [downgradableEntry.id], primaryShareId: downgradableEntry.id, authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_live_brain', title: 'Live Role', state: 'running', agentType: 'claude-code' }],
          subSessions: [],
        };
      }
      // Discovery entry says participant (stale), but open returns authoritative viewer!
      return {
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: stalePartEntry.target,
        coverage: {
          effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [stalePartEntry.id], primaryShareId: stalePartEntry.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_stale_brain', title: 'Stale Part', state: 'running', agentType: 'claude-code' }],
        subSessions: [],
      };
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    fireEvent.click(await screen.findByText('tabs-select-deck_stale_brain'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_stale_brain?shared=share-stale-p'));
    // Must stay read-only viewer despite stale discovery entry claiming participant
    expect(screen.getByTestId('session-pane-deck_stale_brain').getAttribute('data-share-role')).toBe('viewer');

    // Switch to downgradable participant tab
    fireEvent.click(screen.getByText('tabs-select-deck_live_brain'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_live_brain?shared=share-live-p'));
    expect(screen.getByTestId('session-pane-deck_live_brain').getAttribute('data-share-role')).toBe('participant');

    // Mismatched share.role_changed target must be ignored
    const liveWs = wsInstances[wsInstances.length - 1]!;
    await act(async () => {
      liveWs.emit({
        type: 'share.role_changed',
        reason: 'share-role-changed',
        effectiveRole: 'viewer',
        target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_stale_brain' },
      });
    });
    expect(screen.getByTestId('session-pane-deck_live_brain').getAttribute('data-share-role')).toBe('participant');

    // Matching share.role_changed downgrades live pane immediately to viewer
    await act(async () => {
      liveWs.emit({
        type: 'share.role_changed',
        reason: 'share-role-changed',
        effectiveRole: 'viewer',
        target: downgradableEntry.target,
      });
    });
    expect(screen.getByTestId('session-pane-deck_live_brain').getAttribute('data-share-role')).toBe('viewer');
  }, 20_000);

  it('App merged shared server: opens recursively covered nested subsession M->X->Y read-only without direct grant while keeping out-of-scope subs blocked', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const mainM = {
      id: 'share-main-m', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Main M', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_m_brain' },
    } as const;
    const outEntry = {
      id: 'share-main-other', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'viewer', status: 'active',
      targetLabel: 'Other Main', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_other_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([mainM, outEntry]);

    openSharedEntryMock.mockImplementation(async (target: { sessionName?: string }) => {
      if (target.sessionName === 'deck_other_brain') {
        return {
          server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
          target: outEntry.target,
          coverage: {
            effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [outEntry.id], primaryShareId: outEntry.id, authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_other_brain', title: 'Other Main', state: 'idle', agentType: 'claude-code' }],
          subSessions: [
            { subSessionId: 'sub_other', sessionName: 'deck_sub_sub_other', title: 'Other Sub', type: 'shell', parentSessionName: 'deck_other_brain' },
          ],
        };
      }
      return {
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: mainM.target,
        coverage: {
          effectiveRole: 'viewer', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [mainM.id], primaryShareId: mainM.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_m_brain', title: 'Main M', state: 'running', agentType: 'claude-code' }],
        subSessions: [
          { subSessionId: 'sub_x', sessionName: 'deck_sub_sub_x', title: 'Child X', type: 'shell', parentSessionName: 'deck_m_brain' },
          { subSessionId: 'sub_y', sessionName: 'deck_sub_sub_y', title: 'Nested Y', type: 'codex-sdk', parentSessionName: 'deck_sub_sub_x' },
        ],
      };
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // Visit Other Main once to cache sub_other, then revoke outEntry so sub_other is out-of-scope
    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    fireEvent.click(await screen.findByText('tabs-select-deck_other_brain'));
    await waitFor(() => expect(screen.getByText('tree-select-sub-sub_other')).toBeTruthy());

    // Revoke outEntry on refresh and switch to Main M (returns X under M and nested Y under deck_sub_sub_x)
    discoverSharedEntriesMock.mockResolvedValue([mainM]);
    fireEvent.click(screen.getByTitle('share.sharedWithMe.refresh'));
    await waitFor(() => expect(screen.queryByText('tabs-select-deck_other_brain')).toBeNull());
    fireEvent.click(screen.getByText('tabs-select-deck_m_brain'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_m_brain?shared=share-main-m'));

    // Nested Y has parent deck_sub_sub_x (not in visibleMainSessions), so it appears in direct-shared group AND SubSessionBar
    expect(await screen.findByText('tree-direct-sub-sub_y')).toBeTruthy();
    expect(screen.queryByText('tree-select-sub-sub_other')).toBeNull();

    // Clicking nested Y opens SubSessionWindow locally without another /shares/open call and locks role to viewer
    const openCountBeforeY = openSharedEntryMock.mock.calls.length;
    fireEvent.click(screen.getByText('tree-direct-sub-sub_y'));
    const yWin = await screen.findByTestId('sub-session-window-sub_y');
    expect(yWin.getAttribute('data-share-role')).toBe('viewer');
    expect(openSharedEntryMock).toHaveBeenCalledTimes(openCountBeforeY);

    // Maximizing nested Y also works smoothly
    fireEvent.click(screen.getByText('subbar-open-max-sub_y'));
    await waitFor(() => expect(screen.getByTestId('sub-session-window-sub_y').getAttribute('data-maximized')).toBe('true'));
  }, 20_000);

  it('App merged shared server: downgrades /open participant to viewer when ticket snapshot role is viewer', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const entry = {
      id: 'share-ticket-down', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Ticket Down', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_t_brain' },
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([entry]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
      target: entry.target,
      coverage: {
        effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
        coveringShareIds: [entry.id], primaryShareId: entry.id, authorizedAt: Date.now(),
      },
      sessions: [{ sessionName: 'deck_t_brain', title: 'Ticket Down', state: 'running', agentType: 'claude-code' }],
      subSessions: [],
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    fireEvent.click(await screen.findByTestId('server-icon-srv-shared'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_t_brain?shared=share-ticket-down'));
    expect(screen.getByTestId('session-pane-deck_t_brain').getAttribute('data-share-role')).toBe('participant');

    // WsClient delivers share-ticket-snapshot from /api/shares/ws-ticket claims on socket open/reconnect
    await waitFor(() => expect(wsInstances.at(-1)?.options?.shareTarget).toEqual(entry.target));
    const ws = wsInstances.at(-1)!;
    await act(async () => {
      ws.emit({
        type: 'share.role_changed',
        reason: 'share-ticket-snapshot',
        effectiveRole: 'viewer',
        target: entry.target,
      });
    });
    expect(screen.getByTestId('session-pane-deck_t_brain').getAttribute('data-share-role')).toBe('viewer');
  }, 20_000);

  it('App merged shared server: locks already-open covered subsession on main participant->viewer downgrade until re-click opens independent participant grant', async () => {
    useSubSessionsState.enableReactiveHydrateShared = true;
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const mainPart = {
      id: 'share-main-p', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Main P', target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_m_brain' },
    } as const;
    const indSubPart = {
      id: 'share-sub-p', serverId: 'srv-shared', serverName: 'Partner Cloud', role: 'participant', status: 'active',
      targetLabel: 'Sub P', target: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'sub_cov_p' },
      agentType: 'shell', parentSessionName: 'deck_m_brain',
    } as const;
    discoverSharedEntriesMock.mockResolvedValue([mainPart, indSubPart]);

    openSharedEntryMock.mockImplementation(async (target: { kind: string; subSessionId?: string }) => {
      if (target.kind === 'subsession') {
        return {
          server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
          target: indSubPart.target,
          coverage: {
            effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
            coveringShareIds: [indSubPart.id], primaryShareId: indSubPart.id, authorizedAt: Date.now(),
          },
          sessions: [{ sessionName: 'deck_m_brain', title: 'Main P', state: 'running', agentType: 'claude-code' }],
          subSessions: [
            { subSessionId: 'sub_cov_p', sessionName: 'deck_sub_sub_cov_p', title: 'Sub P', type: 'shell', parentSessionName: 'deck_m_brain' },
          ],
        };
      }
      return {
        server: { id: 'srv-shared', name: 'Partner Cloud', status: 'online', lastHeartbeatAt: Date.now() },
        target: mainPart.target,
        coverage: {
          effectiveRole: 'participant', historyCutoffAt: 0, nextCoverageRecheckAt: null,
          coveringShareIds: [mainPart.id], primaryShareId: mainPart.id, authorizedAt: Date.now(),
        },
        sessions: [{ sessionName: 'deck_m_brain', title: 'Main P', state: 'running', agentType: 'claude-code' }],
        subSessions: [
          { subSessionId: 'sub_cov_p', sessionName: 'deck_sub_sub_cov_p', title: 'Sub P', type: 'shell', parentSessionName: 'deck_m_brain' },
        ],
      };
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') return serverList();
      if (path === '/api/server/srv-1/sessions') return sessionList();
      if (path === '/api/server/srv-shared/sessions') return { sessions: [] };
      if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
      return {};
    });

    const { App } = await importApp();
    render(<App />);

    // Open Main P (participant), then open covered sub_cov_p locally (no second /shares/open call)
    fireEvent.click((await screen.findAllByText('Main P'))[0]!.closest('button')!);
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_m_brain?shared=share-main-p'));
    const openCallsAfterMain = openSharedEntryMock.mock.calls.length;
    fireEvent.click(await screen.findByText('tree-select-sub-sub_cov_p'));
    const subWin = await screen.findByTestId('sub-session-window-sub_cov_p');
    expect(subWin.getAttribute('data-share-role')).toBe('participant');
    expect(openSharedEntryMock).toHaveBeenCalledTimes(openCallsAfterMain);

    // Main connection downgrades to viewer while independent sub-session participant grant remains in sharedEntries
    await waitFor(() => expect(wsInstances.at(-1)?.options?.shareTarget).toEqual(mainPart.target));
    const mainWs = wsInstances.at(-1)!;
    await act(async () => {
      mainWs.emit({
        type: 'share.role_changed',
        reason: 'share-role-changed',
        effectiveRole: 'viewer',
        target: mainPart.target,
      });
    });

    // Both parent pane AND already-open subsession window must drop to viewer (even with share-sub-p still listed)
    expect(screen.getByTestId('session-pane-deck_m_brain').getAttribute('data-share-role')).toBe('viewer');
    expect(screen.getByTestId('sub-session-window-sub_cov_p').getAttribute('data-share-role')).toBe('viewer');
    // Tree navigation badge still shows switchable participant grant
    expect(screen.getByText('tree-select-sub-sub_cov_p').getAttribute('data-share-role')).toBe('participant');

    // Re-clicking the subsession switches via /api/shares/open to the independent sub-session participant grant
    fireEvent.click(screen.getByText('tree-select-sub-sub_cov_p'));
    await waitFor(() => expect(window.location.hash).toBe('#/srv-shared/deck_m_brain?shared=share-sub-p'));
    expect(screen.getByTestId('sub-session-window-sub_cov_p').getAttribute('data-share-role')).toBe('participant');
    expect(screen.getByTestId('session-pane-deck_m_brain').getAttribute('data-share-role')).toBe('viewer');
  }, 20_000);

  it('switches main session tabs with Ctrl+1..9, collapses floating sub-sessions on re-press, exits Task Mode, and respects recording/modal guards and custom modifiers (including macOS Option+Digit)', async () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });

    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');
      useSubSessionsState.subSessions = [
        { id: 'sub-main-1', sessionName: 'deck_sub_main_1', parentSession: 'deck_beta_brain', label: 'Helper1', description: '', cwd: '/work/beta', type: 'claude-code-sdk', runtimeType: 'transport', state: 'idle', serverId: 'srv-1' },
      ];
      useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

      const { App } = await importApp();
      render(<App />);

      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
      await waitFor(() => expect(alphaPane.getAttribute('data-is-active')).toBe('true'));

      const mainInput = await screen.findByTestId('pane-composer-deck_alpha_brain');
      await waitFor(() => expect(document.activeElement).toBe(mainInput));

      // Blocking guards: IME composition, active shortcut recording, and dialogs must NOT trigger Ctrl+2
      const imeEvt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(imeEvt);
      expect(imeEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      const recorder = document.createElement('button');
      recorder.setAttribute('data-shortcut-recording', 'true');
      document.body.appendChild(recorder);
      const recEvt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      recorder.dispatchEvent(recEvt);
      expect(recEvt.defaultPrevented).toBe(false);
      recorder.remove();

      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      document.body.appendChild(modal);
      const modalEvt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(modalEvt);
      expect(modalEvt.defaultPrevented).toBe(false);
      modal.remove();

      // Out-of-bounds Ctrl+5 in workspace Composer MUST be consumed while staying a safe no-op!
      const oobEvt = new KeyboardEvent('keydown', { key: '5', code: 'Digit5', ctrlKey: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(oobEvt);
      expect(oobEvt.defaultPrevented).toBe(true);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      // Ctrl+2 switches cleanly to deck_beta_brain
      const switchTo2Evt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      mainInput.dispatchEvent(switchTo2Evt);
      expect(switchTo2Evt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('false');
      });

      // Open floating sub-session on deck_beta_brain via Alt+1 (macOS Option+1 = '¡'), then press Ctrl+2 again to collapse it cleanly (never stops session!)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '¡', code: 'Digit1', altKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('sub-session-window-sub-main-1').getAttribute('data-visible')).toBe('true'));

      const collapseOnActiveTabEvt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(collapseOnActiveTabEvt);
      expect(collapseOnActiveTabEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('sub-session-window-sub-main-1').getAttribute('data-visible')).toBe('false');
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      });

      // Open Task Mode via real desktop-task-mode-btn, verify global-task-mode-overlay is present,
      // then press Ctrl+1 -> overlay disappears & switches to deck_alpha_brain
      fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
      expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
      const backTo1FromTaskMode = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(backTo1FromTaskMode);
      expect(backTo1FromTaskMode.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
      });

      // Click real server-home entry -> enters Dashboard; verify workspace tabs unmounted,
      // Ctrl+5 keeps Dashboard safely, and Ctrl+2 returns directly to srv-1 tab #2 (deck_beta_brain)!
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());
      const dashOobEvt = new KeyboardEvent('keydown', { key: '5', code: 'Digit5', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(dashOobEvt);
      expect(dashOobEvt.defaultPrevented).toBe(true);
      expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull();

      const returnFromDashToTab2 = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(returnFromDashToTab2);
      expect(returnFromDashToTab2.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('app-shell-session-tabs')).toBeTruthy();
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      });

      // Switch back to Tab #1 first, then customize mainTabQuickModifiers to ['ctrl', 'alt']:
      // plain Ctrl+2 stops switching, Ctrl+Alt+2 (including macOS Option+2 glyph) switches!
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));

      fireEvent.click(screen.getByText('server-settings'));
      fireEvent.click(await screen.findByText('settings-maintab-ctrl-alt'));
      fireEvent.click(screen.getByText('settings-back'));

      const ignoredCtrl2 = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ignoredCtrl2);
      expect(ignoredCtrl2.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');

      const customCtrlAlt2 = new KeyboardEvent('keydown', { key: '™', code: 'Digit2', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(customCtrlAlt2);
      expect(customCtrlAlt2.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15_000);

  it('keeps Ctrl+1..9 inert when no server/workspace has been entered (fresh Dashboard safe fallback)', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') return Promise.resolve({ servers: [] });
      if (path.startsWith('/api/preferences')) return Promise.resolve({ preferences: {} });
      return Promise.resolve({});
    });
    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());
    const evt = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(evt);
    expect(evt.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull();
  }, 15_000);

  it('returns from Dashboard to A / incognito B / C by original slot without cache renumbering, keeps incognito out of storage/URL, and refuses to pick replacement when target disappears', async () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });

    const sessionA = { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' };
    const sessionBIncog = { name: 'deck_incog_mid_brain', project: 'incog-mid', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', incognito: true };
    const sessionC = { name: 'deck_gamma_brain', project: 'gamma', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' };

    const restResolvers: Array<(data: { sessions: unknown[] }) => void> = [];
    try {
      apiFetchMock.mockImplementation((path: string) => {
        if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
        if (path === '/api/server') {
          return Promise.resolve({
            servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
          });
        }
        if (path === '/api/server/srv-1/sessions') {
          return new Promise((resolve) => {
            restResolvers.push(resolve as (data: { sessions: unknown[] }) => void);
          });
        }
        if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
        return Promise.resolve({});
      });

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(1));
      await act(async () => {
        restResolvers[0]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      const ws1 = wsInstances[wsInstances.length - 1]!;
      ws1.connected = true;
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({ type: 'session_list', sessions: [sessionA, sessionBIncog, sessionC] });
      });

      await waitFor(() => expect(screen.getByTestId('session-pane-deck_incog_mid_brain')).toBeTruthy());
      // Persistent cache drops incognito B, retaining only [A, C]
      expect(readCachedServerSessions('srv-1').map((s) => s.name)).toEqual(['deck_alpha_brain', 'deck_gamma_brain']);

      // 1. Go to Dashboard -> Ctrl+2 selects incognito B (slot 2), NOT cached slot 2 (C),
      // and MUST NOT activate B between REST resolve and delayed WS session_list!
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());

      const ctrl2ToIncog = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrl2ToIncog);
      expect(ctrl2ToIncog.defaultPrevented).toBe(true);

      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(2));
      await act(async () => {
        restResolvers[1]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      // Window between REST and delayed WS: incognito candidate B is NOT yet confirmed or active
      expect(screen.getByTestId('session-pane-deck_incog_mid_brain').getAttribute('data-is-active')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('false');

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      const ws2 = wsInstances[wsInstances.length - 1]!;
      ws2.connected = true;
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'connected' });
        ws2.emit({ type: 'session_list', sessions: [sessionA, sessionBIncog, sessionC] });
      });

      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_incog_mid_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('false');
      });
      // Incognito active tab must never leak into URL hash, tab route, or localStorage
      expect(window.location.hash).toBe('#/srv-1');
      expect(localStorage.getItem('rcc_session')).toBeNull();
      expect(JSON.stringify({ ...localStorage })).not.toContain('deck_incog_mid_brain');
      expect(JSON.parse(sessionStorage.getItem('rcc_tab_route_v1')!).sessionName).toBeNull();

      // 2. Return to Dashboard -> Ctrl+3 switches cleanly to C (REST confirms C directly)
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());

      const ctrl3ToC = new KeyboardEvent('keydown', { key: '3', code: 'Digit3', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrl3ToC);
      expect(ctrl3ToC.defaultPrevented).toBe(true);

      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(3));
      await act(async () => {
        restResolvers[2]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(3));
      const ws3 = wsInstances[wsInstances.length - 1]!;
      ws3.connected = true;
      await act(async () => {
        ws3.emit({ type: 'session.event', event: 'connected' });
        ws3.emit({ type: 'session_list', sessions: [sessionA, sessionBIncog, sessionC] });
      });
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true'));

      // 3. Switch to A first, go to Dashboard, then B disappears on srv-1 while C shifts to index 2:
      // B must NOT activate between REST [A, C] and WS [A, C], and pressing Ctrl+2 must fall back to A (never C)!
      fireEvent.click(within(screen.getByTestId('app-shell-session-tabs')).getByText('tabs-select-deck_alpha_brain'));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());

      const ctrl2MissingIncog = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrl2MissingIncog);
      expect(ctrl2MissingIncog.defaultPrevented).toBe(true);

      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(4));
      await act(async () => {
        restResolvers[3]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_gamma_brain', project_name: 'gamma', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      expect(screen.getByTestId('session-pane-deck_incog_mid_brain').getAttribute('data-is-active')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('false');

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(4));
      const ws4 = wsInstances[wsInstances.length - 1]!;
      ws4.connected = true;
      await act(async () => {
        ws4.emit({ type: 'session.event', event: 'connected' });
        ws4.emit({ type: 'session_list', sessions: [sessionA, sessionC] });
      });
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('false');
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 20_000);

  it('never persists a single incognito tab name across Dashboard round-trip via Ctrl+1', async () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });

    const soloIncog = { name: 'deck_solo_incog_brain', project: 'solo-incog', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', incognito: true };

    try {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return { servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }] };
        }
        if (path === '/api/server/srv-1/sessions') {
          return { sessions: [] };
        }
        if (path.startsWith('/api/watch/sessions')) return { sessions: [] };
        return {};
      });

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      const ws1 = wsInstances[wsInstances.length - 1]!;
      ws1.connected = true;
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({ type: 'session_list', sessions: [soloIncog] });
      });

      await waitFor(() => expect(screen.getByTestId('session-pane-deck_solo_incog_brain').getAttribute('data-is-active')).toBe('true'));
      expect(readCachedServerSessions('srv-1')).toEqual([]);
      expect(window.location.hash).toBe('#/srv-1');

      // Leave to Dashboard and press Ctrl+1
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());

      const ctrl1SoloIncog = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrl1SoloIncog);
      expect(ctrl1SoloIncog.defaultPrevented).toBe(true);

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      const ws2 = wsInstances[wsInstances.length - 1]!;
      ws2.connected = true;
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'connected' });
        ws2.emit({ type: 'session_list', sessions: [soloIncog] });
      });

      await waitFor(() => expect(screen.getByTestId('session-pane-deck_solo_incog_brain').getAttribute('data-is-active')).toBe('true'));
      expect(localStorage.getItem('rcc_session')).toBeNull();
      expect(JSON.stringify({ ...localStorage })).not.toContain('deck_solo_incog_brain');
      expect(JSON.parse(sessionStorage.getItem('rcc_tab_route_v1')!).sessionName).toBeNull();
      expect(window.location.hash).toBe('#/srv-1');
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15_000);

  it('keeps Alt+1, Ctrl+Shift+1, and tab navigation guarded when Task Mode overlays a PTY terminal tab while allowing Ctrl+2 to exit and switch tabs', async () => {
    useSubSessionsState.subSessions = [
      {
        id: 'sub-tm-pty',
        serverId: 'srv-1',
        sessionName: 'deck_sub_tm_pty',
        parentSession: 'deck_alpha_brain',
        type: 'claude-code-sdk',
        runtimeType: 'transport',
        label: 'TM Sub',
        state: 'idle',
      },
    ];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });

    try {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/auth/user/me') return { id: 'user-1' };
        if (path === '/api/server') {
          return { servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }] };
        }
        if (path === '/api/server/srv-1/sessions') {
          return {
            sessions: [
              // Desktop PTY main session -> viewMode defaults to 'terminal'
              { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code', runtime_type: 'process', state: 'idle' },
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

      const { App } = await importApp();
      render(<App />);

      const alphaPane = await screen.findByTestId('session-pane-deck_alpha_brain');
      await waitFor(() => expect(alphaPane.getAttribute('data-is-active')).toBe('true'));

      // Set up task-pair snapshot so Ctrl+Shift+1 would trigger if unguarded
      (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
        authoritative: true,
        serverId: 'srv-1',
        tasks: [
          { taskId: 'task-pty-1', title: 'PTY Pair', status: 'working', updatedAt: 10, pair: { status: 'working', executor: 'deck_sub_tm_pty', auditor: 'deck_sub_tm_pty' } },
        ],
      };

      // Open real Task Mode overlay over PTY terminal tab & move focus onto an overlay button
      fireEvent.click(await screen.findByTestId('desktop-task-mode-btn'));
      const overlay = await screen.findByTestId('global-task-mode-overlay');
      const overlayFocusable = document.createElement('button');
      overlayFocusable.textContent = 'tm-focus-item';
      overlay.appendChild(overlayFocusable);
      overlayFocusable.focus();
      expect(document.activeElement).toBe(overlayFocusable);

      // Alt+1, Ctrl+Shift+1, and Alt+l MUST stay blocked by the underlying PTY terminal viewMode guard
      const alt1Evt = new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true, cancelable: true });
      overlayFocusable.dispatchEvent(alt1Evt);
      expect(alt1Evt.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('sub-session-window-sub-tm-pty')).toBeNull();

      const ctrlShift1Evt = new KeyboardEvent('keydown', { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      overlayFocusable.dispatchEvent(ctrlShift1Evt);
      expect(ctrlShift1Evt.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('sub-session-window-sub-tm-pty')).toBeNull();

      const altLEvt = new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, bubbles: true, cancelable: true });
      overlayFocusable.dispatchEvent(altLEvt);
      expect(altLEvt.defaultPrevented).toBe(false);
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('false');
      expect(localStorage.getItem('rcc_session')).toBe('deck_alpha_brain');
      expect(window.location.hash).toBe('#/srv-1/deck_alpha_brain');
      expect(screen.getByTestId('global-task-mode-overlay')).toBeTruthy();

      // Ctrl+2 (mainTabMatch) still exits Task Mode cleanly and switches to tab #2
      const ctrl2ExitEvt = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true });
      overlayFocusable.dispatchEvent(ctrl2ExitEvt);
      expect(ctrl2ExitEvt.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull();
        expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 15_000);

  it('keeps unconfirmed cached normal tab inactive between delayed REST and WS on Dashboard return, activating on WS confirmation or falling back on removal', async () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });

    const sessionA = { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' };
    const sessionC = { name: 'deck_cached_c_brain', project: 'cached-c', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' };
    const sessionD = { name: 'deck_delta_brain', project: 'delta', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' };
    const restResolvers: Array<(data: { sessions: unknown[] }) => void> = [];

    try {
      apiFetchMock.mockImplementation((path: string) => {
        if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
        if (path === '/api/server') {
          return Promise.resolve({
            servers: [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() }],
          });
        }
        if (path === '/api/server/srv-1/sessions') {
          return new Promise((resolve) => {
            restResolvers.push(resolve as (data: { sessions: unknown[] }) => void);
          });
        }
        if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
        return Promise.resolve({});
      });

      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(1));
      await act(async () => {
        restResolvers[0]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_cached_c_brain', project_name: 'cached-c', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      const ws1 = wsInstances[wsInstances.length - 1]!;
      ws1.connected = true;
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({ type: 'session_list', sessions: [sessionA, sessionC] });
      });
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      expect(readCachedServerSessions('srv-1').map((s) => s.name)).toEqual(['deck_alpha_brain', 'deck_cached_c_brain']);

      // 1. Go to Dashboard, press Ctrl+2 (cached C), REST returns only [A] (omits C):
      // C MUST remain inactive until WS confirms [A, C].
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true }));

      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(2));
      await act(async () => {
        restResolvers[1]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      expect(screen.getByTestId('session-pane-deck_cached_c_brain').getAttribute('data-is-active')).toBe('false');
      expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('false');

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
      const ws2 = wsInstances[wsInstances.length - 1]!;
      ws2.connected = true;
      await act(async () => {
        ws2.emit({ type: 'session.event', event: 'connected' });
        ws2.emit({ type: 'session_list', sessions: [sessionA, sessionC] });
      });
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_cached_c_brain').getAttribute('data-is-active')).toBe('true'));

      // 2. Switch back to A, return to Dashboard, press Ctrl+2 (cached C), REST returns only [A],
      // and WS confirms C was removed and replaced in slot 2 by D: C stays inactive, falls back to A (never D!).
      fireEvent.click(within(screen.getByTestId('app-shell-session-tabs')).getByText('tabs-select-deck_alpha_brain'));
      await waitFor(() => expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true'));
      fireEvent.click(screen.getByText('server-home'));
      await waitFor(() => expect(screen.queryByTestId('app-shell-session-tabs')).toBeNull());
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true, bubbles: true, cancelable: true }));

      await waitFor(() => expect(restResolvers.length).toBeGreaterThanOrEqual(3));
      await act(async () => {
        restResolvers[2]!({
          sessions: [
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      });
      expect(screen.getByTestId('session-pane-deck_cached_c_brain').getAttribute('data-is-active')).toBe('false');

      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(3));
      const ws3 = wsInstances[wsInstances.length - 1]!;
      ws3.connected = true;
      await act(async () => {
        ws3.emit({ type: 'session.event', event: 'connected' });
        ws3.emit({ type: 'session_list', sessions: [sessionA, sessionD] });
      });
      await waitFor(() => {
        expect(screen.getByTestId('session-pane-deck_alpha_brain').getAttribute('data-is-active')).toBe('true');
        expect(screen.getByTestId('session-pane-deck_delta_brain').getAttribute('data-is-active')).toBe('false');
      });
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  }, 20_000);

  it('does not treat another server incognito session with the same name as incognito on the target server', async () => {
    const sharedName = 'deck_shared_x_brain';
    apiConfigState.baseUrl = window.location.origin;
    writeCachedServerSessions('srv-2', [
      {
        name: 'deck_srv2_other_brain',
        project: 'srv2-other',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        runtimeType: 'transport',
      },
      {
        name: sharedName,
        project: 'shared-x',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        runtimeType: 'transport',
      },
    ]);
    localStorage.setItem(serverSessionStorageKey('srv-2'), sharedName);

    let resolveSrv2Rest!: (data: { sessions: unknown[] }) => void;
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
            { name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path === '/api/server/srv-2/sessions') {
        return new Promise((resolve) => {
          resolveSrv2Rest = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: window.location.origin }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
    const ws1 = wsInstances[wsInstances.length - 1]!;
    ws1.connected = true;
    await act(async () => {
      ws1.emit({ type: 'session.event', event: 'connected' });
      ws1.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
          { name: sharedName, project: 'shared-x', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', incognito: true },
        ],
      });
    });

    // Activate incognito deck_shared_x_brain on srv-1
    await waitFor(() => expect(screen.getByTestId(`session-pane-${sharedName}`)).toBeTruthy());
    fireEvent.click(within(screen.getByTestId('app-shell-session-tabs')).getByText(`tabs-select-${sharedName}`));
    await waitFor(() => expect(screen.getByTestId(`session-pane-${sharedName}`).getAttribute('data-is-active')).toBe('true'));

    // Switch to srv-2 where deck_shared_x_brain is a normal remembered session:
    // sync restore MUST keep rcc_session and #/srv-2/deck_shared_x_brain intact!
    fireEvent.click(await screen.findByTestId('server-icon-srv-2'));
    await waitFor(() => {
      expect(screen.getByTestId(`session-pane-${sharedName}`).getAttribute('data-is-active')).toBe('true');
      expect(localStorage.getItem('rcc_session')).toBe(sharedName);
      expect(window.location.hash).toBe(`#/srv-2/${sharedName}`);
    });

    // Delayed REST & WS on srv-2 arrive with another session listed first -> deck_shared_x_brain stays active!
    await act(async () => {
      resolveSrv2Rest?.({
        sessions: [
          { name: 'deck_srv2_other_brain', project_name: 'srv2-other', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          { name: sharedName, project_name: 'shared-x', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
        ],
      });
    });
    expect(screen.getByTestId(`session-pane-${sharedName}`).getAttribute('data-is-active')).toBe('true');
    expect(window.location.hash).toBe(`#/srv-2/${sharedName}`);

    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2));
    const ws2 = wsInstances[wsInstances.length - 1]!;
    ws2.connected = true;
    await act(async () => {
      ws2.emit({ type: 'session.event', event: 'connected' });
      ws2.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_srv2_other_brain', project: 'srv2-other', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
          { name: sharedName, project: 'shared-x', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
        ],
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId(`session-pane-${sharedName}`).getAttribute('data-is-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_srv2_other_brain').getAttribute('data-is-active')).toBe('false');
    });
    expect(localStorage.getItem('rcc_session')).toBe(sharedName);
    expect(window.location.hash).toBe(`#/srv-2/${sharedName}`);
  }, 15_000);

  it('server presence foreground recovery: throttles focus/visibility, skips hidden, and discards out-of-order stale online responses', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const startTime = new Date('2026-05-31T12:00:00Z');
    vi.setSystemTime(startTime);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    let serverRequestCount = 0;
    let readyForRaceTest = false;
    let deferredOnlineResolve: ((value: any) => void) | null = null;
    let deferredOfflineResolve: ((value: any) => void) | null = null;

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        serverRequestCount++;
        if (!readyForRaceTest) {
          return {
            servers: [
              { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 100 },
              { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 200 },
            ],
          };
        }
        if (!deferredOnlineResolve) {
          return new Promise((resolve) => {
            deferredOnlineResolve = resolve;
          });
        }
        if (!deferredOfflineResolve) {
          return new Promise((resolve) => {
            deferredOfflineResolve = resolve;
          });
        }
        return { servers: [] };
      }
      if (path.startsWith('/api/server/')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const { App } = await importApp();
    render(<App />);

    // Allow initial auth and server requests to resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    // Initial load finishes
    await waitFor(() => {
      expect(document.body.textContent).toContain('Server One');
      expect(document.body.textContent).toContain('Server Two');
    });
    const initialRequests = serverRequestCount;
    expect(initialRequests).toBeGreaterThanOrEqual(1);
    expect(discoverSharedEntriesMock).toHaveBeenCalled();
    const initialSharedCalls = discoverSharedEntriesMock.mock.calls.length;

    // Both servers initially online
    const onlineDots = document.querySelectorAll('.server-item-dot-online');
    expect(onlineDots.length).toBe(2);

    // 1. Hidden document when < 10s cooldown: visibilitychange must NOT trigger refresh
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000); // 2s < 10s
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(window, new Event('focus'));
    });
    expect(serverRequestCount).toBe(initialRequests);
    expect(discoverSharedEntriesMock.mock.calls.length).toBe(initialSharedCalls);

    // 2. Visible document but < 10s cooldown: must NOT trigger refresh
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000); // 2s + 3s = 5s < 10s
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(window, new Event('focus'));
    });
    expect(serverRequestCount).toBe(initialRequests);

    // 3. Hidden document even when >= 10s cooldown: must NOT trigger refresh
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000); // 2s + 3s + 5s = 10s >= 10s
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(window, new Event('focus'));
    });
    expect(serverRequestCount).toBe(initialRequests);

    // Enable race test responses before next foreground refresh
    readyForRaceTest = true;

    // 4. Visible document and >= 10s cooldown: triggers refresh (race request 1, online response pending)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
    });
    expect(serverRequestCount).toBe(initialRequests + 1);
    expect(discoverSharedEntriesMock.mock.calls.length).toBe(initialSharedCalls + 1);

    // Immediate second focus within 10s: throttled
    await act(async () => {
      fireEvent(window, new Event('focus'));
    });
    expect(serverRequestCount).toBe(initialRequests + 1);
    expect(discoverSharedEntriesMock.mock.calls.length).toBe(initialSharedCalls + 1);

    // 5. Polling triggers next request (reaches 30s interval from mount) (race request 2, offline response pending)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(serverRequestCount).toBe(initialRequests + 2);
    expect(discoverSharedEntriesMock.mock.calls.length).toBe(initialSharedCalls + 2);

    // Focus immediately after polling (e.g. 20ms): throttled because polling updated lastServerRefreshAtRef!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
      fireEvent(window, new Event('focus'));
      fireEvent(document, new Event('visibilitychange'));
    });
    expect(serverRequestCount).toBe(initialRequests + 2);
    expect(discoverSharedEntriesMock.mock.calls.length).toBe(initialSharedCalls + 2);

    // 6. Out-of-order response resolution: the newer request (returning offline) resolves first
    await act(async () => {
      deferredOfflineResolve!({
        servers: [
          { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 100 },
          { id: 'srv-2', name: 'Server Two', status: 'offline', lastHeartbeatAt: Date.now() - 50_000, createdAt: 200 },
        ],
      });
      await vi.advanceTimersByTimeAsync(50);
    });

    // Verify srv-2 is now offline
    await waitFor(() => {
      expect(document.body.textContent).toContain('Server Two');
      expect(document.querySelector('.server-item-dot-offline')).toBeTruthy();
    });

    // Older in-flight response returning online resolves later
    // Must be discarded by requestSeq and not revive srv-2!
    await act(async () => {
      deferredOnlineResolve!({
        servers: [
          { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 100 },
          { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 200 },
        ],
      });
      await vi.advanceTimersByTimeAsync(50);
    });

    // Assert srv-2 remains offline!
    expect(document.querySelector('.server-item-dot-offline')).toBeTruthy();
    const onlineDotsAfterLateResponse = document.querySelectorAll('.server-item-dot-online');
    expect(onlineDotsAfterLateResponse.length).toBe(1); // Only Server One is online
  }, 20_000);

  it('discards late in-flight server list response from previous auth context after logout and account switch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let deferredUser1Resolve: ((value: any) => void) | null = null;
    let currentUser = 'user-1';

    loginState.userId = 'user-2';
    loginState.baseUrl = 'http://localhost';
    loginAttemptState.mode = 'native';

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: currentUser };
      if (path === '/api/server') {
        if (currentUser === 'user-1') {
          return new Promise((resolve) => {
            deferredUser1Resolve = resolve;
          });
        }
        return {
          servers: [
            { id: 'srv-user-2', name: 'Server Two User 2', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 200 },
          ],
        };
      }
      if (path === '/api/auth/logout') return {};
      if (path.startsWith('/api/server/')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const { App } = await importApp();
    render(<App />);

    // Allow user-1 mount to start loadServers
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(deferredUser1Resolve).toBeTruthy();

    // User 1 logs out: authRef.current is cleared to null synchronously
    currentUser = 'user-2';
    fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'login-page' })).toBeTruthy());

    // Delayed User 1 server response arrives while logged out (authRef.current is null)
    // Must be discarded immediately and not populate servers or crash
    await act(async () => {
      deferredUser1Resolve!({
        servers: [
          { id: 'srv-user-1', name: 'Server One User 1', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 100 },
        ],
      });
      await vi.advanceTimersByTimeAsync(100);
    });

    // Ensure User 1 server was NOT rendered/leaked
    expect(document.body.textContent).not.toContain('Server One User 1');

    // User 2 logs in via login-page
    fireEvent.click(screen.getByRole('button', { name: 'login-page' }));

    // Wait for User 2 servers to be loaded and rendered
    await waitFor(() => {
      expect(document.body.textContent).toContain('Server Two User 2');
    });

    // Ensure User 1 server did NOT overwrite User 2 server
    expect(document.body.textContent).toContain('Server Two User 2');
    expect(document.body.textContent).not.toContain('Server One User 1');
  }, 20_000);

  it('discards late in-flight server list response from previous port when switching endpoints on same host for same user', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let deferredPort4100Resolve: ((value: any) => void) | null = null;
    let deferredPort4200Resolve: ((value: any) => void) | null = null;
    let currentEndpoint = 'http://localhost:4100';

    loginState.userId = 'user-1';
    loginState.baseUrl = 'http://localhost:4200';
    loginAttemptState.mode = 'native';

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return { id: 'user-1' };
      if (path === '/api/server') {
        if (currentEndpoint === 'http://localhost:4100') {
          return new Promise((resolve) => {
            deferredPort4100Resolve = resolve;
          });
        }
        return new Promise((resolve) => {
          deferredPort4200Resolve = resolve;
        });
      }
      if (path === '/api/auth/logout') return {};
      if (path.startsWith('/api/server/')) return { sessions: [] };
      return {};
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost:4100' }));
    apiConfigState.baseUrl = 'http://localhost:4100';
    const { App } = await importApp();
    render(<App />);

    // Allow port 4100 mount to start loadServers
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(deferredPort4100Resolve).toBeTruthy();

    // User switches to port 4200 on same host with same userId
    currentEndpoint = 'http://localhost:4200';
    fireEvent.click(screen.getByRole('button', { name: 'Log Out' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'login-page' })).toBeTruthy());

    // Login to port 4200 as same user-1
    fireEvent.click(screen.getByRole('button', { name: 'login-page' }));

    // Wait for port 4200 loadServers to be initiated and held in-flight
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(deferredPort4200Resolve).toBeTruthy();

    // Now release delayed port 4100 server response while 4200 is still pending
    // sequence number (seq 1 >= applied 0) does not block it; only the endpoint guard blocks it!
    await act(async () => {
      deferredPort4100Resolve!({
        servers: [
          { id: 'srv-port-4100', name: 'Server Port 4100', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 100 },
        ],
      });
      await vi.advanceTimersByTimeAsync(100);
    });

    // Ensure port 4100 server was NOT rendered/applied because endpoint guard rejected it
    expect(document.body.textContent).not.toContain('Server Port 4100');

    // Finally, release port 4200 response
    await act(async () => {
      deferredPort4200Resolve!({
        servers: [
          { id: 'srv-port-4200', name: 'Server Port 4200', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 200 },
        ],
      });
      await vi.advanceTimersByTimeAsync(100);
    });

    // Verify port 4200 server loaded and rendered cleanly, while port 4100 server is absent
    await waitFor(() => {
      expect(document.body.textContent).toContain('Server Port 4200');
    });
    expect(document.body.textContent).not.toContain('Server Port 4100');
  }, 20_000);

  it('wires ServerLatencyIndicator into real App shell for desktop (with and without active session) and mobile', async () => {
    // 1. Desktop: without active session -> .desktop-view-toggle first child is .desktop-server-latency
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.removeItem('rcc_session');

    const { App } = await importApp();
    const { container: container1, unmount: unmount1 } = render(<App />);

    await waitFor(() => {
      const toggle = container1.querySelector('.desktop-view-toggle');
      expect(toggle).not.toBeNull();
      const firstChild = toggle?.firstElementChild;
      expect(firstChild?.classList.contains('desktop-server-latency')).toBe(true);
      expect(firstChild?.getAttribute('title')).toBe('Disconnected');
    });

    await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
    const activeWs1 = wsInstances[wsInstances.length - 1]!;
    activeWs1.connected = true;
    await act(async () => {
      activeWs1.emit({ type: 'session.event', event: 'connected' });
      activeWs1.emitLatency(36);
    });

    await waitFor(() => {
      const latencyEl = container1.querySelector('.desktop-server-latency');
      expect(latencyEl?.textContent).toBe('● 36ms');
      expect(latencyEl?.getAttribute('title')).toBe('36ms');
    });

    unmount1();

    // 2. Desktop: with active session -> .desktop-view-toggle first child is .desktop-server-latency
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { container: containerDesktopActive, unmount: unmountDesktopActive } = render(<App />);

    await screen.findByTestId('session-pane-deck_alpha_brain');
    await waitFor(() => {
      const toggle = containerDesktopActive.querySelector('.desktop-view-toggle');
      expect(toggle).not.toBeNull();
      const firstChild = toggle?.firstElementChild;
      expect(firstChild?.classList.contains('desktop-server-latency')).toBe(true);
    });

    unmountDesktopActive();

    // 3. Mobile: .mobile-server-btn has .mobile-server-latency between name and chevron
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      const { container: containerMobile, unmount: unmountMobile } = render(<App />);
      await waitFor(() => {
        const btn = containerMobile.querySelector('.mobile-server-btn');
        expect(btn).not.toBeNull();
        const latency = btn?.querySelector('.mobile-server-latency');
        expect(latency).not.toBeNull();

        const nameEl = btn?.querySelector('.mobile-server-btn-name');
        const chevronEl = btn?.querySelector('.mobile-server-btn-chevron');
        expect(nameEl).not.toBeNull();
        expect(chevronEl).not.toBeNull();

        const children = Array.from(btn!.children);
        expect(children.indexOf(nameEl!)).toBeLessThan(children.indexOf(latency!));
        expect(children.indexOf(latency!)).toBeLessThan(children.indexOf(chevronEl!));
      });

      await waitFor(() => expect(wsInstances.length).toBeGreaterThan(0));
      const mobileWs = wsInstances[wsInstances.length - 1]!;
      mobileWs.connected = true;
      await act(async () => {
        mobileWs.emit({ type: 'session.event', event: 'connected' });
        mobileWs.emitLatency(48);
      });

      await waitFor(() => {
        const latency = containerMobile.querySelector('.mobile-server-latency');
        expect(latency?.textContent).toBe('● 48ms');
        expect(latency?.getAttribute('title')).toBe('48ms');
      });

      unmountMobile();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 25_000);

  it('requests session_list again when WebSocket reconnects with reason probe_recovered on a shared server', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-srv-probe');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    const serverGrant = {
      id: 'share-srv-probe',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    discoverSharedEntriesMock.mockResolvedValue([serverGrant]);
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: serverGrant.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-srv-probe'],
        primaryShareId: 'share-srv-probe',
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
      ],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);

    await screen.findByTestId('session-pane-deck_beta_brain');
    const sharedWs = await waitFor(() => {
      const found = wsInstances.find((instance) => (instance.options?.shareTarget as { kind?: string } | undefined)?.kind === 'server');
      if (!found) throw new Error('missing share ws');
      return found;
    });

    sharedWs.requestSessionList.mockClear();
    await act(async () => {
      sharedWs.emit({ type: 'session.event', event: 'connected', reason: 'probe_recovered' });
    });

    expect(sharedWs.requestSessionList).toHaveBeenCalledTimes(1);
    await act(async () => {
      sharedWs.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_beta_brain', project: 'Beta', role: 'brain', state: 'running', agentType: 'codex-sdk' },
          { name: 'deck_gamma_brain', project: 'Control Center', role: 'brain', state: 'idle', agentType: 'claude-code-sdk' },
        ],
      });
    });

    expect(await screen.findByText('tabs-select-deck_gamma_brain')).toBeTruthy();
  }, 20_000);

  it('upgrades a hash-fallback main share to the authoritative server share once discovery resolves', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-srv-upgrade');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));

    const serverGrant = {
      id: 'share-srv-upgrade',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };

    // First discovery is empty -> hash fallback initially opens kind: 'main'
    discoverSharedEntriesMock.mockResolvedValueOnce([]);
    discoverSharedEntriesMock.mockResolvedValue([serverGrant]);

    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      if (target.kind === 'main') {
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-srv-upgrade'],
            primaryShareId: 'share-srv-upgrade',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          ],
          subSessions: [],
        };
      }
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: serverGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-srv-upgrade'],
          primaryShareId: 'share-srv-upgrade',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          { sessionName: 'deck_gamma_brain', title: 'Control Center', state: 'idle', agentType: 'claude-code-sdk' },
        ],
        subSessions: [],
      };
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith({
      kind: 'main',
      serverId: 'srv-shared',
      sessionName: 'deck_beta_brain',
    }));
    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();

    fireEvent.click(screen.getByText('server-settings'));
    expect(await screen.findByTestId('settings-page-overlay')).toBeTruthy();

    // Trigger foreground refresh (advance Date.now past 10s throttle so handleForeground invokes refreshSharedEntries)
    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
    } finally {
      Date.now = realDateNow;
    }

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith({
      kind: 'server',
      serverId: 'srv-shared',
    }));
    expect(await screen.findByText('tabs-select-deck_gamma_brain')).toBeTruthy();
    expect(screen.getByText('tabs-select-deck_beta_brain')).toBeTruthy();
    expect(screen.getByTestId('settings-page-overlay')).toBeTruthy();
  }, 20_000);

  it('coalesces duplicate focus refreshes against an active cold-start discovery and retries transient cold-start failure without clearing rcc_server', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-shared');
    const serverGrant = {
      id: 'share-srv-cold',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };

    const signals: AbortSignal[] = [];
    let attempt = 0;
    let resolveFirstAttempt!: () => void;
    const firstAttemptGate = new Promise<void>((resolve) => {
      resolveFirstAttempt = resolve;
    });
    discoverSharedEntriesMock.mockImplementation(async (options?: { signal?: AbortSignal }) => {
      attempt += 1;
      if (options?.signal) signals.push(options.signal);
      if (attempt === 1) {
        await firstAttemptGate;
        throw new Error('cold start network blip');
      }
      return [serverGrant];
    });
    openSharedEntryMock.mockResolvedValue({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: serverGrant.target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-srv-cold'],
        primaryShareId: 'share-srv-cold',
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
        { sessionName: 'deck_gamma_brain', title: 'Control Center', state: 'idle', agentType: 'claude-code-sdk' },
      ],
      subSessions: [],
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(attempt).toBe(1));

    // Focus while cold-start discovery is still in flight must NOT abort the active discovery
    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
    } finally {
      Date.now = realDateNow;
    }

    expect(signals[0]?.aborted).toBe(false);
    expect(attempt).toBe(1);

    // Let first attempt fail; rcc_server must stay intact and bounded retry must recover cleanly
    await act(async () => {
      resolveFirstAttempt();
    });

    await waitFor(() => expect(attempt).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    expect(localStorage.getItem('rcc_server')).toBe('srv-shared');
    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith({
      kind: 'server',
      serverId: 'srv-shared',
    }), { timeout: 5_000 });
    expect(await screen.findByText('tabs-select-deck_gamma_brain')).toBeTruthy();
  }, 20_000);

  it('retries upgrading a downgraded main share on the next discovery when the first upgrade POST fails transiently', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-srv-upgrade-transient');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));

    const serverGrant = {
      id: 'share-srv-upgrade-transient',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };

    discoverSharedEntriesMock.mockResolvedValueOnce([]);
    discoverSharedEntriesMock.mockResolvedValue([serverGrant]);

    let serverOpenAttempt = 0;
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      if (target.kind === 'main') {
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-srv-upgrade-transient'],
            primaryShareId: 'share-srv-upgrade-transient',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          ],
          subSessions: [],
        };
      }
      serverOpenAttempt += 1;
      if (serverOpenAttempt === 1) {
        throw new Error('temporary 503 during upgrade');
      }
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: serverGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-srv-upgrade-transient'],
          primaryShareId: 'share-srv-upgrade-transient',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          { sessionName: 'deck_gamma_brain', title: 'Control Center', state: 'idle', agentType: 'claude-code-sdk' },
        ],
        subSessions: [],
      };
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();

    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(serverOpenAttempt).toBe(1));
      // Main scope stays open with active tab intact after transient upgrade error
      expect(screen.getByTestId('session-pane-deck_beta_brain')).toBeTruthy();
      expect(screen.queryByText('tabs-select-deck_gamma_brain')).toBeNull();

      fakeNow += 20_000;
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
    } finally {
      Date.now = realDateNow;
    }

    await waitFor(() => expect(serverOpenAttempt).toBe(2));
    expect(await screen.findByText('tabs-select-deck_gamma_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_beta_brain')).toBeTruthy();
  }, 20_000);

  it('recovers when initial hash-fallback POST fails transiently and discovery later resolves the server grant', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-srv-fallback-fail');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));

    const serverGrant = {
      id: 'share-srv-fallback-fail',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };

    discoverSharedEntriesMock.mockResolvedValueOnce([]);
    discoverSharedEntriesMock.mockResolvedValue([serverGrant]);

    let mainAttempts = 0;
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => {
      if (target.kind === 'main') {
        mainAttempts += 1;
        throw new Error('temporary fallback network timeout');
      }
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: serverGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-srv-fallback-fail'],
          primaryShareId: 'share-srv-fallback-fail',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          { sessionName: 'deck_gamma_brain', title: 'Control Center', state: 'idle', agentType: 'claude-code-sdk' },
        ],
        subSessions: [],
      };
    });

    const { App } = await importApp();
    render(<App />);

    await waitFor(() => expect(mainAttempts).toBe(1));
    expect(await screen.findByText('temporary fallback network timeout')).toBeTruthy();

    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
    } finally {
      Date.now = realDateNow;
    }

    await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith({
      kind: 'server',
      serverId: 'srv-shared',
    }));
    expect(await screen.findByText('tabs-select-deck_gamma_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_beta_brain')).toBeTruthy();
  }, 20_000);

  it('preserves backoff retry timer, retry budget cap, and rcc_server when focus fires inside a backoff window', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-06-01T10:00:00Z'));
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-shared');
      const serverGrant = {
        id: 'share-srv-backoff',
        serverId: 'srv-shared',
        serverName: 'Shared Server',
        role: 'participant' as const,
        status: 'active' as const,
        targetLabel: 'Shared Server',
        target: { kind: 'server' as const, serverId: 'srv-shared' },
      };

      const deferreds: Array<{ resolve: (v: any) => void; reject: (e: Error) => void }> = [];
      discoverSharedEntriesMock.mockImplementation(() => new Promise((resolve, reject) => {
        deferreds.push({ resolve, reject });
      }));
      openSharedEntryMock.mockResolvedValue({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: serverGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-srv-backoff'],
          primaryShareId: 'share-srv-backoff',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          { sessionName: 'deck_gamma_brain', title: 'Control Center', state: 'idle', agentType: 'claude-code-sdk' },
        ],
        subSessions: [],
      });

      const { App } = await importApp();
      render(<App />);

      await waitFor(() => expect(deferreds.length).toBe(1));
      // Advance past 10s foreground throttle while first discovery is still in flight (<15s timeout)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      await act(async () => {
        deferreds[0]!.reject(new Error('attempt 1 network error'));
        await Promise.resolve();
      });

      // Inside retry #1's 1500ms backoff window: dispatch focus (throttle elapsed)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
        window.dispatchEvent(new Event('focus'));
      });
      expect(deferreds.length).toBe(1);
      expect(localStorage.getItem('rcc_server')).toBe('srv-shared');

      // Scheduled retry #1 fires at 1500ms (remaining 1000ms); fail it to enter retry #2's 3500ms window
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100);
      });
      expect(deferreds.length).toBe(2);
      await act(async () => {
        deferreds[1]!.reject(new Error('attempt 2 network error'));
        await Promise.resolve();
      });

      // Dispatch focus inside retry #2's 3500ms backoff window; must NOT reset budget or shorten backoff to 1500ms
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
        window.dispatchEvent(new Event('focus'));
      });
      expect(deferreds.length).toBe(2);
      expect(localStorage.getItem('rcc_server')).toBe('srv-shared');

      // At +1600ms (< 3500ms), retry #2 still hasn't fired (proving backoff stayed at tier 2 = 3500ms)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(deferreds.length).toBe(2);
      expect(localStorage.getItem('rcc_server')).toBe('srv-shared');

      // At >=3500ms, retry #2 fires and succeeds -> restores original shared server
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(deferreds.length).toBe(3);
      await act(async () => {
        deferreds[2]!.resolve([serverGrant]);
        await Promise.resolve();
      });

      await waitFor(() => expect(openSharedEntryMock).toHaveBeenCalledWith({
        kind: 'server',
        serverId: 'srv-shared',
      }));
      expect(localStorage.getItem('rcc_server')).toBe('srv-shared');
      expect(await screen.findByText('tabs-select-deck_gamma_brain')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('keeps explicit same-server external route ahead of older transient recovery when discovery resolves while new POST is pending', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-old-srv');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));

    const oldServerGrant = {
      id: 'share-old-srv',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'viewer' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server Old',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const altMainGrant = {
      id: 'share-alt-main',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Alt Shared Tab',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_alt_brain' },
    };

    let discoveryCalls = 0;
    discoverSharedEntriesMock.mockImplementation(async () => {
      discoveryCalls += 1;
      if (discoveryCalls === 1) return [];
      return [oldServerGrant, altMainGrant];
    });

    let serverUpgradeAttempts = 0;
    let resolveAltPost!: (val: unknown) => void;
    const altPostDeferred = new Promise((resolve) => {
      resolveAltPost = resolve;
    });
    let altPostSignal: AbortSignal | undefined;

    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      if (target.kind === 'main' && target.sessionName === 'deck_beta_brain') {
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
          coverage: {
            effectiveRole: 'viewer',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-old-srv'],
            primaryShareId: 'share-old-srv',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          ],
          subSessions: [],
        };
      }
      if (target.kind === 'server') {
        serverUpgradeAttempts += 1;
        throw new Error('transient 503 old server upgrade');
      }
      const lastCall = openSharedEntryOptionsMock.mock.calls.at(-1);
      altPostSignal = (lastCall?.[1] as { signal?: AbortSignal } | undefined)?.signal;
      return altPostDeferred;
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();

    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      // Discovery #2 finds oldServerGrant + altMainGrant; oldServerGrant upgrade fails transiently
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(serverUpgradeAttempts).toBe(1));

      // User navigates to another discovered share link on the SAME server and keeps POST pending
      await act(async () => {
        window.location.hash = '#/srv-shared/deck_alt_brain?shared=share-alt-main';
        window.dispatchEvent(new Event('hashchange'));
      });
      await waitFor(() => expect(altPostSignal).toBeDefined());
      expect(altPostSignal?.aborted).toBe(false);

      // Next foreground discovery completes while altMainGrant POST is still pending
      fakeNow += 20_000;
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(discoveryCalls).toBe(3));
    } finally {
      Date.now = realDateNow;
    }

    expect(altPostSignal?.aborted).toBe(false);
    expect(serverUpgradeAttempts).toBe(1);

    await act(async () => {
      resolveAltPost({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: altMainGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-alt-main'],
          primaryShareId: 'share-alt-main',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_alt_brain', title: 'Alt', state: 'running', agentType: 'codex-sdk' },
        ],
        subSessions: [],
      });
    });

    expect(await screen.findByTestId('session-pane-deck_alt_brain')).toBeTruthy();
  }, 20_000);

  it('keeps same-server UI click navigation (omitted source) ahead of older transient recovery when discovery resolves while POST is pending', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-old-ui');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));

    const oldServerGrant = {
      id: 'share-old-ui',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server Old UI',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const altUiGrant = {
      id: 'share-alt-ui',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Alt Shared Tab UI',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_alt_brain' },
    };

    let discoveryCalls = 0;
    discoverSharedEntriesMock.mockImplementation(async () => {
      discoveryCalls += 1;
      if (discoveryCalls === 1) return [];
      return [oldServerGrant, altUiGrant];
    });

    let serverUpgradeAttempts = 0;
    let resolveUiPost!: (val: unknown) => void;
    const uiPostDeferred = new Promise((resolve) => {
      resolveUiPost = resolve;
    });
    let uiPostSignal: AbortSignal | undefined;

    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      if (target.kind === 'main' && target.sessionName === 'deck_beta_brain') {
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-old-ui'],
            primaryShareId: 'share-old-ui',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          ],
          subSessions: [],
        };
      }
      if (target.kind === 'server') {
        serverUpgradeAttempts += 1;
        throw new Error('transient 503 old UI upgrade');
      }
      const lastCall = openSharedEntryOptionsMock.mock.calls.at(-1);
      uiPostSignal = (lastCall?.[1] as { signal?: AbortSignal } | undefined)?.signal;
      return uiPostDeferred;
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();

    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(serverUpgradeAttempts).toBe(1));

      // Click the same-server sidebar entry (uses default omitted options.source -> 'ui')
      const altBtn = (await screen.findByText('Alt Shared Tab UI')).closest('button')!;
      fireEvent.click(altBtn);
      await waitFor(() => expect(uiPostSignal).toBeDefined());
      expect(uiPostSignal?.aborted).toBe(false);

      fakeNow += 20_000;
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(discoveryCalls).toBe(3));
    } finally {
      Date.now = realDateNow;
    }

    expect(uiPostSignal?.aborted).toBe(false);
    expect(serverUpgradeAttempts).toBe(1);

    await act(async () => {
      resolveUiPost({
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: altUiGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-alt-ui'],
          primaryShareId: 'share-alt-ui',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_alt_brain', title: 'Alt', state: 'running', agentType: 'codex-sdk' },
        ],
        subSessions: [],
      });
    });

    expect(await screen.findByTestId('session-pane-deck_alt_brain')).toBeTruthy();
  }, 20_000);

  it('preserves the requested tab when an undiscovered same-server external route is opened after an older failed upgrade, and upgrades only on a newer matching discovery', async () => {
    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-old-srv');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));

    const oldServerGrant = {
      id: 'share-old-srv',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'viewer' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server Old',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const altServerGrant = {
      id: 'share-alt-new',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server Alt',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };

    let discoveryCalls = 0;
    discoverSharedEntriesMock.mockImplementation(async () => {
      discoveryCalls += 1;
      if (discoveryCalls === 1) return [];
      if (discoveryCalls === 2) return [oldServerGrant];
      // Discovery #3 includes the newly granted server share matching share-alt-new
      return [oldServerGrant, altServerGrant];
    });

    let serverOpenCount = 0;
    let resolveAltFallback!: (val: unknown) => void;
    const altFallbackDeferred = new Promise((resolve) => {
      resolveAltFallback = resolve;
    });
    let altFallbackSignal: AbortSignal | undefined;

    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      if (target.kind === 'main' && target.sessionName === 'deck_beta_brain') {
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
          coverage: {
            effectiveRole: 'viewer',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-old-srv'],
            primaryShareId: 'share-old-srv',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          ],
          subSessions: [],
        };
      }
      if (target.kind === 'main' && target.sessionName === 'deck_alt_brain') {
        const lastCall = openSharedEntryOptionsMock.mock.calls.at(-1);
        altFallbackSignal = (lastCall?.[1] as { signal?: AbortSignal } | undefined)?.signal;
        return altFallbackDeferred;
      }
      serverOpenCount += 1;
      if (serverOpenCount === 1) {
        throw new Error('transient 503 old upgrade');
      }
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target: altServerGrant.target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-alt-new'],
          primaryShareId: 'share-alt-new',
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'codex-sdk' },
          { sessionName: 'deck_alt_brain', title: 'Alt', state: 'running', agentType: 'claude-code-sdk' },
          { sessionName: 'deck_gamma_brain', title: 'Control Center', state: 'idle', agentType: 'codex-sdk' },
        ],
        subSessions: [],
      };
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();

    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      // Discovery #2 sees oldServerGrant; old upgrade fails transiently (seq=2)
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(serverOpenCount).toBe(1));

      // Navigate to an undiscovered same-server external route (not in discovery #2's snapshot)
      // Do NOT trigger a new discovery yet!
      await act(async () => {
        window.location.hash = '#/srv-shared/deck_alt_brain?shared=share-alt-new';
        window.dispatchEvent(new Event('hashchange'));
      });
      await waitFor(() => expect(altFallbackSignal).toBeDefined());
      // Stale snapshot from discovery #2 must NOT trigger an upgrade or abort altFallbackSignal
      expect(altFallbackSignal?.aborted).toBe(false);
      expect(serverOpenCount).toBe(1);

      await act(async () => {
        resolveAltFallback({
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_alt_brain' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-alt-new'],
            primaryShareId: 'share-alt-new',
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_alt_brain', title: 'Alt', state: 'running', agentType: 'claude-code-sdk' },
          ],
          subSessions: [],
        });
      });

      expect(await screen.findByTestId('session-pane-deck_alt_brain')).toBeTruthy();
      expect(window.location.hash).toBe('#/srv-shared/deck_alt_brain?shared=share-alt-new');
      expect(altFallbackSignal?.aborted).toBe(false);
      expect(serverOpenCount).toBe(1);

      // Subsequent discovery #3 resolves matching share-alt-new server grant -> upgrades keeping deck_alt_brain
      fakeNow += 20_000;
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(serverOpenCount).toBe(2));
    } finally {
      Date.now = realDateNow;
    }

    expect(await screen.findByTestId('session-pane-deck_alt_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_alt_brain').getAttribute('data-is-active')).toBe('true');
    expect(screen.getByText('tabs-select-deck_gamma_brain')).toBeTruthy();
  }, 20_000);

  it('startup hash and remembered-tab restore prefer covering server participant share over overlapping main share while selecting the requested tab and preserving viewer+participant boundary', async () => {
    const serverPart = {
      id: 'share-server-all',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const mainPart = {
      id: 'share-main-rules',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Rules',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_soft_dev_rules_brain' },
    };

    history.replaceState(null, '', '/#/srv-shared/deck_soft_dev_rules_brain?shared=share-main-rules');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');
    sessionStorage.setItem('imcodes:shared-tab-restore:v1', JSON.stringify({
      version: 1,
      entryId: mainPart.id,
      serverId: 'srv-shared',
      targetKey: 'main:srv-shared:deck_soft_dev_rules_brain',
    }));

    discoverSharedEntriesMock.mockResolvedValue([mainPart, serverPart]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string }) => ({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: [serverPart.id, mainPart.id],
        primaryShareId: serverPart.id,
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_alpha_other_brain', title: 'Other', state: 'idle', agentType: 'codex-sdk' },
        { sessionName: 'deck_soft_dev_rules_brain', title: 'Rules', state: 'running', agentType: 'agy-sdk' },
      ],
      subSessions: [],
    }));

    const { App } = await importApp();
    const { unmount } = render(<App />);

    expect(await screen.findByTestId('session-pane-deck_soft_dev_rules_brain')).toBeTruthy();
    expect(openSharedEntryMock).toHaveBeenCalledWith({ kind: 'server', serverId: 'srv-shared' });
    expect(screen.getByTestId('session-pane-deck_soft_dev_rules_brain').getAttribute('data-is-active')).toBe('true');
    expect(screen.getByTestId('session-pane-deck_soft_dev_rules_brain').getAttribute('data-share-role')).toBe('participant');
    expect(screen.getByText('tabs-select-deck_alpha_other_brain')).toBeTruthy();
    expect(window.location.hash).toBe('#/srv-shared/deck_soft_dev_rules_brain?shared=share-server-all');

    unmount();
    cleanup();

    // Boundary check: whole-server viewer + main participant must keep main participant (no downgrade)
    openSharedEntryMock.mockClear();
    const serverViewer = { ...serverPart, id: 'share-server-viewer', role: 'viewer' as const };
    history.replaceState(null, '', '/#/srv-shared/deck_soft_dev_rules_brain?shared=share-main-rules');
    discoverSharedEntriesMock.mockResolvedValue([mainPart, serverViewer]);
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => ({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target,
      coverage: {
        effectiveRole: target.kind === 'main' ? 'participant' : 'viewer',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: [mainPart.id],
        primaryShareId: mainPart.id,
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_soft_dev_rules_brain', title: 'Rules', state: 'running', agentType: 'agy-sdk' },
      ],
      subSessions: [],
    }));

    render(<App />);
    expect(await screen.findByTestId('session-pane-deck_soft_dev_rules_brain')).toBeTruthy();
    expect(openSharedEntryMock).toHaveBeenCalledWith(mainPart.target);
    expect(screen.getByTestId('session-pane-deck_soft_dev_rules_brain').getAttribute('data-share-role')).toBe('participant');
  }, 20_000);

  it('falls back to original valid main share when covering server share returns 403 share-revoked on startup and same-server external route', async () => {
    const { ApiError } = await import('../src/api.js');
    const serverPart = {
      id: 'share-server-revoking',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const mainOther = {
      id: 'share-main-other',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Other Main',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_alpha_other_brain' },
    };
    const mainRules = {
      id: 'share-main-rules',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Rules',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_soft_dev_rules_brain' },
    };

    // 1. Startup restore: discovery returns [mainRules, serverPart], then [mainRules];
    // serverPart returns 403 share-revoked, so startup retries mainRules cleanly.
    history.replaceState(null, '', '/#/srv-shared/deck_soft_dev_rules_brain?shared=share-main-rules');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    let discoveryCall = 0;
    discoverSharedEntriesMock.mockImplementation(async () => {
      discoveryCall += 1;
      if (discoveryCall === 1) return [mainRules, serverPart];
      return [mainRules];
    });
    const startupTargets: Array<{ kind: string; sessionName?: string }> = [];
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      startupTargets.push(target);
      if (target.kind === 'server') {
        throw new ApiError(403, JSON.stringify({ error: 'forbidden', reason: 'share-revoked' }));
      }
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [mainRules.id],
          primaryShareId: mainRules.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: 'deck_soft_dev_rules_brain', title: 'Rules', state: 'running', agentType: 'agy-sdk' },
        ],
        subSessions: [],
      };
    });

    const { App } = await importApp();
    const { unmount } = render(<App />);

    expect(await screen.findByTestId('session-pane-deck_soft_dev_rules_brain')).toBeTruthy();
    expect(startupTargets).toEqual([
      { kind: 'server', serverId: 'srv-shared' },
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_soft_dev_rules_brain' },
    ]);
    expect(screen.getByTestId('session-pane-deck_soft_dev_rules_brain').getAttribute('data-is-active')).toBe('true');
    expect(window.location.hash).toBe('#/srv-shared/deck_soft_dev_rules_brain?shared=share-main-rules');

    unmount();
    cleanup();

    // 2. Same-server external hash navigation: open mainOther first, focus discovery later
    // adds serverPart, and then navigating externally to mainRules while serverPart is
    // revoked (403) retries mainRules cleanly and never picks denied serverPart again.
    openSharedEntryMock.mockClear();
    history.replaceState(null, '', '/#/srv-shared/deck_alpha_other_brain?shared=share-main-other');
    let extDiscoveryCall = 0;
    discoverSharedEntriesMock.mockImplementation(async () => {
      extDiscoveryCall += 1;
      if (extDiscoveryCall === 1) return [mainOther, mainRules];
      return [mainOther, mainRules, serverPart];
    });
    const externalTargets: Array<{ kind: string; sessionName?: string }> = [];
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      externalTargets.push(target);
      if (target.kind === 'server') {
        throw new ApiError(403, JSON.stringify({ error: 'forbidden', reason: 'share-revoked' }));
      }
      const sessName = target.sessionName ?? 'deck_alpha_other_brain';
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [sessName === 'deck_soft_dev_rules_brain' ? mainRules.id : mainOther.id],
          primaryShareId: sessName === 'deck_soft_dev_rules_brain' ? mainRules.id : mainOther.id,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: sessName, title: sessName, state: 'running', agentType: 'agy-sdk' },
        ],
        subSessions: [],
      };
    });

    render(<App />);
    expect(await screen.findByTestId('session-pane-deck_alpha_other_brain')).toBeTruthy();

    const realDateNow = Date.now;
    Date.now = () => realDateNow() + 20_000;
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(extDiscoveryCall).toBeGreaterThanOrEqual(2));
    } finally {
      Date.now = realDateNow;
    }

    await act(async () => {
      window.location.hash = '#/srv-shared/deck_soft_dev_rules_brain?shared=share-main-rules';
      window.dispatchEvent(new Event('hashchange'));
    });
    expect(await screen.findByTestId('session-pane-deck_soft_dev_rules_brain')).toBeTruthy();
    expect(externalTargets).toEqual([
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_alpha_other_brain' },
      { kind: 'server', serverId: 'srv-shared' },
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_soft_dev_rules_brain' },
    ]);

    // Denied serverPart stays excluded from findSharedEntryForHash / external route
    externalTargets.length = 0;
    await act(async () => {
      window.location.hash = '#/srv-shared/deck_alpha_other_brain';
      window.dispatchEvent(new Event('hashchange'));
    });
    expect(await screen.findByTestId('session-pane-deck_alpha_other_brain')).toBeTruthy();
    expect(externalTargets).toEqual([
      { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_alpha_other_brain' },
    ]);
  }, 20_000);

  it('direct main entry click without options preserves the clicked tab even when /shares/open returns widened server target with sibling first', async () => {
    const mainRules = {
      id: 'share-main-rules',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Clicked Rules Entry',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_soft_dev_rules_brain' },
    };

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    discoverSharedEntriesMock.mockResolvedValue([mainRules]);
    openSharedEntryMock.mockImplementation(async () => ({
      server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'srv-shared' },
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-server-all', mainRules.id],
        primaryShareId: 'share-server-all',
        authorizedAt: Date.now(),
      },
      sessions: [
        { sessionName: 'deck_first_sibling_brain', title: 'First Sibling', state: 'idle', agentType: 'codex-sdk' },
        { sessionName: 'deck_soft_dev_rules_brain', title: 'Rules', state: 'running', agentType: 'agy-sdk' },
      ],
      subSessions: [],
    }));

    const { App } = await importApp();
    render(<App />);

    const clickedBtn = (await screen.findByText('Clicked Rules Entry')).closest('button')!;
    fireEvent.click(clickedBtn);

    expect(await screen.findByTestId('session-pane-deck_soft_dev_rules_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_soft_dev_rules_brain').getAttribute('data-is-active')).toBe('true');
    expect(screen.getByText('tabs-select-deck_first_sibling_brain')).toBeTruthy();
    expect(screen.getByText('tabs-select-deck_soft_dev_rules_brain')).toBeTruthy();
  }, 20_000);

  it('preserves active Beta tab when upgraded server grant is later revoked leaving Gamma first and Beta main, then falls back generically if Beta is also revoked', async () => {
    const serverAll = {
      id: 'share-server-all',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Shared Server',
      target: { kind: 'server' as const, serverId: 'srv-shared' },
    };
    const gammaMain = {
      id: 'share-main-gamma',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Gamma',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_gamma_brain' },
    };
    const betaMain = {
      id: 'share-main-beta',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: 'Beta',
      target: { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
    };

    history.replaceState(null, '', '/#/srv-shared/deck_beta_brain?shared=share-main-beta');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    let discoveryStep = 0;
    discoverSharedEntriesMock.mockImplementation(async () => {
      discoveryStep += 1;
      if (discoveryStep === 1) return [gammaMain, betaMain, serverAll];
      if (discoveryStep === 2) return [gammaMain, betaMain];
      return [gammaMain];
    });
    const openCalls: Array<{ kind: string; sessionName?: string }> = [];
    openSharedEntryMock.mockImplementation(async (target: { kind: string; serverId: string; sessionName?: string }) => {
      openCalls.push(target);
      if (target.kind === 'server') {
        return {
          server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
          target,
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: [serverAll.id, betaMain.id],
            primaryShareId: serverAll.id,
            authorizedAt: Date.now(),
          },
          sessions: [
            { sessionName: 'deck_gamma_brain', title: 'Gamma', state: 'idle', agentType: 'codex-sdk' },
            { sessionName: 'deck_beta_brain', title: 'Beta', state: 'running', agentType: 'agy-sdk' },
          ],
          subSessions: [],
        };
      }
      const sessName = target.sessionName ?? 'deck_gamma_brain';
      const entryId = sessName === 'deck_beta_brain' ? betaMain.id : gammaMain.id;
      return {
        server: { id: 'srv-shared', name: 'Shared Server', status: 'online', lastHeartbeatAt: Date.now() },
        target,
        coverage: {
          effectiveRole: 'participant',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: [entryId],
          primaryShareId: entryId,
          authorizedAt: Date.now(),
        },
        sessions: [
          { sessionName: sessName, title: sessName, state: 'running', agentType: 'agy-sdk' },
        ],
        subSessions: [],
      };
    });

    const { App } = await importApp();
    render(<App />);

    expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
    expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
    expect(openCalls).toEqual([{ kind: 'server', serverId: 'srv-shared' }]);

    const realDateNow = Date.now;
    let fakeNow = realDateNow() + 20_000;
    Date.now = () => fakeNow;
    try {
      // Discovery #2 removes serverAll while keeping [gammaMain, betaMain]:
      // must retry betaMain directly, keep Beta active, and persist share-main-beta in URL hash.
      openCalls.length = 0;
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(openCalls).toEqual([
        { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_beta_brain' },
      ]));
      expect(await screen.findByTestId('session-pane-deck_beta_brain')).toBeTruthy();
      expect(screen.getByTestId('session-pane-deck_beta_brain').getAttribute('data-is-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-shared/deck_beta_brain?shared=share-main-beta');

      // Discovery #3 removes betaMain too -> generic fallback opens remaining gammaMain.
      fakeNow += 20_000;
      openCalls.length = 0;
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(openCalls).toEqual([
        { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_gamma_brain' },
      ]));
      expect(await screen.findByTestId('session-pane-deck_gamma_brain')).toBeTruthy();
      expect(screen.getByTestId('session-pane-deck_gamma_brain').getAttribute('data-is-active')).toBe('true');
      expect(window.location.hash).toBe('#/srv-shared/deck_gamma_brain?shared=share-main-gamma');
    } finally {
      Date.now = realDateNow;
    }
  }, 20_000);

  it('tracks existingServerSharesLoaded across deferred load and excludes expired managed shares from outgoing badge state', async () => {
    const expiredServerGrant = {
      id: 'srv-grant-exp',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'viewer',
      status: 'active',
      expiresAt: Date.now() - 30_000,
      target: { kind: 'server', serverId: 'srv-1' },
    };
    const expiredSubGrant = {
      id: 'sub-grant-exp',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'participant',
      status: 'active',
      expiresAt: Date.now() - 60_000,
      target: { kind: 'subsession', serverId: 'srv-1', subSessionId: 'sub-exp' },
    };
    const activeServerGrant = {
      id: 'srv-grant-1',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'viewer',
      status: 'active',
      expiresAt: Date.now() + 60_000,
      target: { kind: 'server', serverId: 'srv-1' },
    };

    let resolveShares!: (value: any[]) => void;
    listManagedSharesForServerMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveShares = resolve;
    }));
    useSubSessionsState.subSessions = [{
      id: 'sub-exp',
      serverId: 'srv-1',
      sessionName: 'deck_sub_alpha_exp',
      parentSession: 'deck_alpha_brain',
      label: 'Sub Exp',
      type: 'claude-code',
      state: 'idle',
      runtimeType: 'process',
    }];
    useSubSessionsState.visibleSubSessions = useSubSessionsState.subSessions;

    const { App } = await importApp();
    render(<App />);
    await waitFor(() => expect(listManagedSharesForServerMock).toHaveBeenCalledWith('srv-1'));

    fireEvent.click(screen.getByText('subbar-open-sub-exp'));
    fireEvent.click(await screen.findByText('sub-window-share-sub-exp'));

    const dialog = screen.getByTestId('share-session-dialog');
    expect(dialog.getAttribute('data-shares-loaded')).toBe('false');
    expect(dialog.getAttribute('data-shares-count')).toBe('0');

    resolveShares([expiredServerGrant, expiredSubGrant]);
    await waitFor(() => {
      expect(screen.getByTestId('share-session-dialog').getAttribute('data-shares-loaded')).toBe('true');
      expect(screen.getByTestId('share-session-dialog').getAttribute('data-shares-count')).toBe('2');
    });

    // Expired active-status server & sub-session shares must NOT produce outgoing shared state.
    expect(screen.getByTestId('sub-session-window-sub-exp').getAttribute('data-shared-outgoing')).toBe('false');

    // Refreshing with a valid non-expired share activates outgoing shared state.
    listManagedSharesForServerMock.mockResolvedValue([activeServerGrant]);
    fireEvent.click(screen.getByText('share-session-refresh'));
    await waitFor(() => {
      expect(screen.getByTestId('sub-session-window-sub-exp').getAttribute('data-shared-outgoing')).toBe('true');
    });
  });

  it('lets EnterpriseConsole open ControlledNodesPanel above overlay with initialTab and one-shot onClose', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const closeInstallSpy = vi.fn();
    const closeTeamsSpy = vi.fn();
    let activeInstallSpy = closeInstallSpy;
    enterpriseMockState.enabled = true;
    enterpriseMockState.canAccessPanel = vi.fn(() => true);
    enterpriseMockState.EnterpriseConsole = (({ onBack, onOpenControlledNodes }: any) => (
      <div data-testid="enterprise-console-root">
        <button
          data-testid="ee-open-install"
          onClick={() => onOpenControlledNodes?.({ initialTab: 'install', onClose: activeInstallSpy })}
        >
          open-install
        </button>
        <button
          data-testid="ee-open-teams"
          onClick={() => onOpenControlledNodes?.({ initialTab: 'teams', onClose: closeTeamsSpy })}
        >
          open-teams
        </button>
        <button data-testid="ee-close" onClick={onBack}>
          close-ee
        </button>
      </div>
    )) as any;

    const { App } = await importApp();
    render(<App />);

    fireEvent.click(await screen.findByTestId('desktop-enterprise-console-btn'));
    const eeOverlay = await screen.findByTestId('enterprise-console-overlay');
    const eeOverlayZ = Number(eeOverlay.style.zIndex);
    expect(eeOverlayZ).toBe(9999);

    // 1. Open ControlledNodesPanel on 'install' from Enterprise Console -> elevated zIndex > 9999, EE stays open.
    fireEvent.click(await screen.findByTestId('ee-open-install'));
    const cnFloating = await screen.findByTestId('floating-panel-controlled-nodes');
    expect(Number(cnFloating.style.zIndex)).toBeGreaterThan(eeOverlayZ);
    expect(screen.getByTestId('enterprise-console-overlay')).toBeTruthy();
    expect(screen.getByTestId('controlled-nodes-mock').getAttribute('data-initial-tab')).toBe('install');
    const firstNonce = Number(screen.getByTestId('controlled-nodes-mock').getAttribute('data-initial-tab-nonce'));
    expect(firstNonce).toBeGreaterThan(0);

    // 2. Re-open while open with a different tab and callback -> switches tab and replaces callback without firing old one prematurely.
    fireEvent.click(screen.getByTestId('ee-open-teams'));
    await waitFor(() => {
      expect(screen.getByTestId('controlled-nodes-mock').getAttribute('data-initial-tab')).toBe('teams');
    });
    expect(Number(screen.getByTestId('controlled-nodes-mock').getAttribute('data-initial-tab-nonce'))).toBeGreaterThan(firstNonce);
    expect(closeInstallSpy).not.toHaveBeenCalled();

    // 3. Closing FloatingPanel invokes active onClose exactly once.
    const closeBtn = cnFloating.querySelector('button')!; // floating-focus / pin / toggle-max / floating-close
    const floatingCloseBtn = Array.from(cnFloating.querySelectorAll('button')).find((b) => b.textContent === 'floating-close')!;
    expect(closeBtn).toBeTruthy();
    fireEvent.click(floatingCloseBtn);
    await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
    expect(closeTeamsSpy).toHaveBeenCalledTimes(1);
    expect(closeInstallSpy).not.toHaveBeenCalled();

    // 4. Close Enterprise Console, then trigger normal zero-arg open -> default 'machines', normal zIndex < 9999, stale callback never fires.
    fireEvent.click(screen.getByTestId('ee-close'));
    await waitFor(() => expect(screen.queryByTestId('enterprise-console-overlay')).toBeNull());

    fireEvent.click(screen.getByTestId('sidebar-panel').querySelector('.controlled-nodes-shortcut-main')! as Element);
    const normalCnFloating = await screen.findByTestId('floating-panel-controlled-nodes');
    expect(Number(normalCnFloating.style.zIndex)).toBeLessThan(9999);
    expect(screen.getByTestId('controlled-nodes-mock').getAttribute('data-initial-tab')).toBe('machines');
    fireEvent.click(Array.from(normalCnFloating.querySelectorAll('button')).find((b) => b.textContent === 'floating-close')!);
    await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
    expect(closeTeamsSpy).toHaveBeenCalledTimes(1);

    // 5. Closing via Ctrl+0 (returnToMainWindow) or deck:navigate while Enterprise Console stays open
    // consumes and invokes onClose once, never firing stale callbacks on later normal closes or EE close.
    fireEvent.click(await screen.findByTestId('desktop-enterprise-console-btn'));
    expect(await screen.findByTestId('enterprise-console-overlay')).toBeTruthy();

    const ctrlZeroSpy = vi.fn();
    activeInstallSpy = ctrlZeroSpy;
    fireEvent.click(screen.getByTestId('ee-open-install'));
    expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
    expect(screen.getByTestId('enterprise-console-overlay')).toBeTruthy();
    expect(ctrlZeroSpy).toHaveBeenCalledTimes(1);

    // deck:navigate while Controlled Nodes is open from Enterprise Console also consumes onClose once.
    const deckNavSpy = vi.fn();
    activeInstallSpy = deckNavSpy;
    fireEvent.click(screen.getByTestId('ee-open-install'));
    expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('deck:navigate', { detail: { serverId: 'srv-1', session: 'deck_alpha_brain' } }));
    });
    await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
    expect(screen.getByTestId('enterprise-console-overlay')).toBeTruthy();
    expect(deckNavSpy).toHaveBeenCalledTimes(1);

    // Leaving Enterprise Console via onBack clears any unconsumed onClose WITHOUT invoking it.
    const unclosedSpy = vi.fn();
    activeInstallSpy = unclosedSpy;
    fireEvent.click(screen.getByTestId('ee-open-install'));
    expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();
    fireEvent.click(screen.getByTestId('ee-close'));
    await waitFor(() => expect(screen.queryByTestId('enterprise-console-overlay')).toBeNull());
    expect(unclosedSpy).not.toHaveBeenCalled();

    // Closing the still-mounted normal panel afterwards never triggers the discarded callback.
    const afterLeaveCn = await screen.findByTestId('floating-panel-controlled-nodes');
    fireEvent.click(Array.from(afterLeaveCn.querySelectorAll('button')).find((b) => b.textContent === 'floating-close')!);
    await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
    expect(unclosedSpy).not.toHaveBeenCalled();
    expect(ctrlZeroSpy).toHaveBeenCalledTimes(1);
    expect(deckNavSpy).toHaveBeenCalledTimes(1);

    // 6. Also works on mobile viewports when opened from Enterprise Console (renders above 9999 overlay).
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      const mobileCloseSpy = vi.fn();
      activeInstallSpy = mobileCloseSpy;
      cleanup();
      render(<App />);
      fireEvent.click(await screen.findByTestId('mobile-enterprise-console-btn'));
      expect(await screen.findByTestId('enterprise-console-overlay')).toBeTruthy();
      fireEvent.click(await screen.findByTestId('ee-open-install'));
      const mobileCn = await screen.findByTestId('floating-panel-controlled-nodes');
      expect(Number(mobileCn.style.zIndex)).toBeGreaterThan(9999);
      expect(screen.getByTestId('controlled-nodes-mock').getAttribute('data-initial-tab')).toBe('install');
      fireEvent.click(Array.from(mobileCn.querySelectorAll('button')).find((b) => b.textContent === 'floating-close')!);
      await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());
      expect(mobileCloseSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 15000);

  it('hides AI Desk and EnterpriseConsole on mobile when launching terminal, RD, or wall from AI Desk, keeps Connect by ID on top, and restores cleanly on close', async () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
      localStorage.setItem('rcc_server', 'srv-1');
      localStorage.setItem('rcc_session', 'deck_alpha_brain');

      enterpriseMockState.enabled = true;
      enterpriseMockState.canAccessPanel = vi.fn(() => true);
      enterpriseMockState.EnterpriseConsole = (({ onBack, onOpenControlledNodes }: any) => (
        <div data-testid="enterprise-console-root">
          <button
            data-testid="ee-open-machines"
            onClick={() => onOpenControlledNodes?.({ initialTab: 'machines' })}
          >
            open-machines
          </button>
          <button data-testid="ee-close" onClick={onBack}>close-ee</button>
        </div>
      )) as any;

      const { App } = await importApp();
      const view = render(<App />);
      const layout = () => view.container.querySelector('.layout') as HTMLElement;
      await waitFor(() => expect(wsInstances.length).toBe(1));

      // 1) Normal mobile AI Desk -> open terminal hides AI Desk & sets mobileRemoteSurfaceActive, closing restores AI Desk.
      fireEvent.click(document.querySelector('.mobile-server-btn')!);
      fireEvent.click(await screen.findByText('controlled_nodes.title'));
      expect(await screen.findByTestId('floating-panel-controlled-nodes')).toBeTruthy();

      fireEvent.click(screen.getByText('controlled-nodes-terminal'));
      const term = await screen.findByTestId('machine-terminal-panel');
      await waitFor(() => {
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(true);
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(Number((term as HTMLElement).style.zIndex)).toBeGreaterThan(7010);
      });
      fireEvent.click(screen.getByText('machine-terminal-close'));
      await waitFor(() => {
        expect(screen.queryByTestId('machine-terminal-panel')).toBeNull();
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect(screen.getByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      });
      fireEvent.click(Array.from(screen.getByTestId('floating-panel-controlled-nodes').querySelectorAll('button')).find((b) => b.textContent === 'floating-close')!);
      await waitFor(() => expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull());

      // 2) Enterprise Console context on mobile: opening terminal, RD, or Wall from AI Desk MUST hide AI Desk and sit above 9999.
      fireEvent.click(await screen.findByTestId('mobile-enterprise-console-btn'));
      const eeOverlay = await screen.findByTestId('enterprise-console-overlay');
      fireEvent.click(await screen.findByTestId('ee-open-machines'));
      const cnPanel = await screen.findByTestId('floating-panel-controlled-nodes');
      expect(Number(cnPanel.style.zIndex)).toBeGreaterThan(9999);

      // 2a) Terminal
      fireEvent.click(screen.getByText('controlled-nodes-terminal'));
      const eeTerm = await screen.findByTestId('machine-terminal-panel');
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(eeOverlay.style.display).toBe('none');
        expect(Number((eeTerm as HTMLElement).style.zIndex)).toBeGreaterThan(9999);
      });
      fireEvent.click(screen.getByText('machine-terminal-close'));
      await waitFor(() => {
        expect(eeOverlay.style.display).toBe('flex');
        expect(screen.getByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      });

      // 2b) Remote Desktop: open -> minimize -> AI Desk restores -> dock sits above real mobile FloatingPanel (> 14000) & < Guest (20000) -> restore RD hides AI Desk again -> close
      const { resolveMobileFloatingPanelZIndex } = await import('../src/window-stack.js');
      fireEvent.click(screen.getByText('controlled-nodes-panel'));
      const eeRd = await screen.findByTestId('remote-desktop-workspace');
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(eeOverlay.style.display).toBe('none');
        expect(Number((eeRd as HTMLElement).style.zIndex)).toBeGreaterThan(9999);
      });
      fireEvent.click(screen.getByText('remote-desktop-minimize'));
      const restoredCnForRd = await screen.findByTestId('floating-panel-controlled-nodes');
      const rdDock = await screen.findByTestId('remote-desktop-restore-dock');
      await waitFor(() => {
        expect(eeOverlay.style.display).toBe('flex');
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect(Number(rdDock.style.zIndex)).toBeGreaterThan(
          resolveMobileFloatingPanelZIndex(Number(restoredCnForRd.style.zIndex)),
        );
        expect(Number(rdDock.style.zIndex)).toBeLessThan(20000);
      });
      fireEvent.click(rdDock);
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(eeOverlay.style.display).toBe('none');
        expect(screen.getByText('remote-desktop-minimized:false')).toBeTruthy();
      });
      fireEvent.click(screen.getByText('remote-desktop-close'));
      await waitFor(() => {
        expect(eeOverlay.style.display).toBe('flex');
        expect(screen.getByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      });

      // 2c) Desktop Wall: open -> minimize -> AI Desk restores -> dock sits above real mobile FloatingPanel & < Guest -> restore Wall hides AI Desk again -> close
      fireEvent.click(screen.getByText('controlled-nodes-wall'));
      const eeWall = await screen.findByTestId('remote-desktop-wall');
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(eeOverlay.style.display).toBe('none');
        expect(Number((eeWall as HTMLElement).style.zIndex)).toBeGreaterThan(9999);
      });
      fireEvent.click(screen.getByText('remote-desktop-wall-minimize'));
      const restoredCnForWall = await screen.findByTestId('floating-panel-controlled-nodes');
      const wallDock = await screen.findByTestId('remote-desktop-wall-restore-dock');
      await waitFor(() => {
        expect(eeOverlay.style.display).toBe('flex');
        expect(layout().classList.contains('layout-mobile-remote-surface-active')).toBe(false);
        expect(Number(wallDock.style.zIndex)).toBeGreaterThan(
          resolveMobileFloatingPanelZIndex(Number(restoredCnForWall.style.zIndex)),
        );
        expect(Number(wallDock.style.zIndex)).toBeLessThan(20000);
      });
      fireEvent.click(wallDock);
      await waitFor(() => {
        expect(screen.queryByTestId('floating-panel-controlled-nodes')).toBeNull();
        expect(eeOverlay.style.display).toBe('none');
        expect(screen.getByText('remote-desktop-wall-minimized:false')).toBeTruthy();
      });
      fireEvent.click(screen.getByText('remote-desktop-wall-close'));
      await waitFor(() => {
        expect(eeOverlay.style.display).toBe('flex');
        expect(screen.getByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      });

      // 2d) Connect by ID floats above elevated AI Desk and closes back to AI Desk.
      const cnBeforeGuestZ = Number(screen.getByTestId('floating-panel-controlled-nodes').style.zIndex);
      fireEvent.click(screen.getByText('controlled-nodes-connect-by-id'));
      const guestOverlay = await waitFor(() => {
        const element = view.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
      expect(guestOverlay).toBeTruthy();
      expect(Number(guestOverlay.style.zIndex)).toBeGreaterThan(cnBeforeGuestZ);
      fireEvent.click(guestOverlay.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
      await waitFor(() => {
        expect(view.container.querySelector('.remote-desktop-guest-overlay')).toBeNull();
        expect(screen.getByTestId('floating-panel-controlled-nodes')).toBeTruthy();
      });
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    }
  }, 20_000);

  it('elevates desktop terminal, RD, wall, and Connect by ID strictly above Enterprise-elevated AI Desk while preserving focus switching', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    enterpriseMockState.enabled = true;
    enterpriseMockState.canAccessPanel = vi.fn(() => true);
    enterpriseMockState.EnterpriseConsole = (({ onBack, onOpenControlledNodes }: any) => (
      <div data-testid="enterprise-console-root">
        <button
          data-testid="ee-open-machines"
          onClick={() => onOpenControlledNodes?.({ initialTab: 'machines' })}
        >
          open-machines
        </button>
        <button data-testid="ee-close" onClick={onBack}>close-ee</button>
      </div>
    )) as any;

    const { App } = await importApp();
    const view = render(<App />);
    await waitFor(() => expect(wsInstances.length).toBe(1));

    fireEvent.click(await screen.findByTestId('desktop-enterprise-console-btn'));
    const eeOverlay = await screen.findByTestId('enterprise-console-overlay');
    const eeZ = Number(eeOverlay.style.zIndex);
    fireEvent.click(await screen.findByTestId('ee-open-machines'));
    const aiDesk = await screen.findByTestId('floating-panel-controlled-nodes');
    const aiDeskZ = () => Number((aiDesk as HTMLElement).style.zIndex);
    expect(aiDeskZ()).toBeGreaterThan(eeZ);

    // Terminal opens above AI Desk & Enterprise Console.
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    const term = await screen.findByTestId('machine-terminal-panel');
    await waitFor(() => expect(Number((term as HTMLElement).style.zIndex)).toBeGreaterThan(aiDeskZ()));

    // User can focus AI Desk in front of Terminal, then re-open Terminal back in front.
    const focusAiDesk = Array.from(aiDesk.querySelectorAll('button')).find((b) => b.textContent === 'floating-focus')!;
    fireEvent.click(focusAiDesk);
    await waitFor(() => expect(aiDeskZ()).toBeGreaterThan(Number((term as HTMLElement).style.zIndex)));
    fireEvent.click(screen.getByText('controlled-nodes-terminal'));
    await waitFor(() => expect(Number((term as HTMLElement).style.zIndex)).toBeGreaterThan(aiDeskZ()));

    // Remote Desktop & Desktop Wall & Connect by ID also open strictly above AI Desk,
    // and minimized docks sit above Enterprise desktop AI Desk and restore windows back on top.
    fireEvent.click(screen.getByText('controlled-nodes-panel'));
    const rd = await screen.findByTestId('remote-desktop-workspace');
    await waitFor(() => expect(Number((rd as HTMLElement).style.zIndex)).toBeGreaterThan(aiDeskZ()));
    fireEvent.click(screen.getByText('remote-desktop-minimize'));
    const desktopRdDock = await screen.findByTestId('remote-desktop-restore-dock');
    expect(Number(desktopRdDock.style.zIndex)).toBeGreaterThan(aiDeskZ());
    fireEvent.click(desktopRdDock);
    await waitFor(() => expect(Number((rd as HTMLElement).style.zIndex)).toBeGreaterThan(aiDeskZ()));

    fireEvent.click(screen.getByText('controlled-nodes-wall'));
    const wall = await screen.findByTestId('remote-desktop-wall');
    await waitFor(() => expect(Number((wall as HTMLElement).style.zIndex)).toBeGreaterThan(aiDeskZ()));
    fireEvent.click(screen.getByText('remote-desktop-wall-minimize'));
    fireEvent.click(focusAiDesk);
    const desktopWallDock = await screen.findByTestId('remote-desktop-wall-restore-dock');
    expect(Number(desktopWallDock.style.zIndex)).toBeGreaterThan(aiDeskZ());
    fireEvent.click(desktopWallDock);
    await waitFor(() => expect(Number((wall as HTMLElement).style.zIndex)).toBeGreaterThan(aiDeskZ()));

    fireEvent.click(screen.getByText('controlled-nodes-connect-by-id'));
    const guestOverlay = await waitFor(() => {
        const element = view.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
        expect(element).not.toBeNull();
        return element;
      });
    expect(guestOverlay).toBeTruthy();
    expect(Number(guestOverlay.style.zIndex)).toBeGreaterThan(Number((wall as HTMLElement).style.zIndex));
  }, 20_000);

  it('shows localized error toast for CODEX_UNSUPPORTED_PRESET_PROTOCOL session.error and keeps incognito session out of watch projection', async () => {
    const { CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE } = await import('@shared/cc-presets.js');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_alpha_brain');

    const { App } = await importApp();
    const { watchProjectionStore } = await import('../src/watch-projection.js');
    const view = render(<App />);

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();

    vi.mocked(watchProjectionStore.pushDurableEvent).mockClear();
    await act(async () => {
      ws.emit({
        type: 'session.error',
        id: 'sub-stale-chat',
        session: 'deck_sub_sub-stale-chat',
        sessionName: 'deck_sub_sub-stale-chat',
        project: 'deck_alpha_brain',
        errorCode: CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE,
        message: 'Raw English fallback text',
      });
    });

    await waitFor(() => {
      const errToast = view.container.querySelector('.toast.toast-error');
      expect(errToast?.textContent).toContain('ccPreset.codexChatIncompatible');
    });
    expect(vi.mocked(watchProjectionStore.pushDurableEvent)).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'deck_alpha_brain',
      message: 'ccPreset.codexChatIncompatible',
    }));

    vi.mocked(watchProjectionStore.pushDurableEvent).mockClear();
    await act(async () => {
      ws.emit({
        type: 'session.error',
        id: 'sub-stale-incog',
        session: 'deck_sub_sub-stale-incog',
        sessionName: 'deck_sub_sub-stale-incog',
        project: 'deck_alpha_brain',
        incognito: true,
        errorCode: CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE,
        message: 'Raw English fallback text',
      });
    });

    await waitFor(() => {
      const errToasts = Array.from(view.container.querySelectorAll('.toast.toast-error'));
      expect(errToasts.some((el) => el.textContent?.includes('ccPreset.codexChatIncompatible'))).toBe(true);
    });
    expect(vi.mocked(watchProjectionStore.pushDurableEvent)).not.toHaveBeenCalled();
  }, 15000);

  it('closes open technical panels on entering Non-Developer Mode and exposes machine-wide cross-session Team stop buttons until terminal state', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_beta_brain');

    const { App } = await importApp();
    const { UsageFooter } = await import('../src/components/UsageFooter.js');
    const view = render(
      <>
        <App />
        <UsageFooter
          usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 1000 }}
          sessionName="deck_beta_brain"
          agentType="claude-code-sdk"
        />
      </>,
    );

    expect(await screen.findByText('session-tabs')).toBeTruthy();
    const ws = await getActiveWsClient();

    // Session alpha runs a P2P team discussion while UI is on session beta.
    await act(async () => {
      ws.emit({
        type: P2P_MSG.RUN_UPDATE,
        run: {
          id: 'run-alpha',
          initiatorSession: 'deck_alpha_brain',
          mainSession: 'deck_alpha_brain',
          state: 'running',
          current_round: 1,
          max_rounds: 2,
          mode_key: 'brainstorm',
        },
      });
    });

    // Open technical Discussions panel in Developer Mode first
    fireEvent.click(screen.getByText('subbar-discussions'));
    expect(await screen.findByTestId('floating-panel-discussions')).toBeTruthy();

    // Switch global Non-Developer Mode ON via UsageFooter toggle
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));

    // Open detail panels close immediately
    await waitFor(() => {
      expect(screen.queryByTestId('floating-panel-discussions')).toBeNull();
    });

    // Session beta in Non-Developer Mode exposes concise Stop button for session alpha's active Team discussion
    const discStopBtn = await screen.findByTestId('mock-nd-stop-disc-p2p_run-alpha');

    // Stopping sends daemon command and keeps button visible until terminal ack/state
    fireEvent.click(discStopBtn);
    await waitFor(() => {
      expect(discStopBtn.hasAttribute('disabled')).toBe(true);
    });

    // Failure on stop ACK re-enables for retry and keeps the stop button present
    await act(async () => {
      ws.emit({ type: P2P_MSG.CANCEL_RESPONSE, ok: false, runId: 'run-alpha' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('mock-nd-stop-disc-p2p_run-alpha').getAttribute('data-stop-failed')).toBe('true');
    });

    // Terminal event removes the Stop button cleanly
    await act(async () => {
      ws.emit({ type: P2P_MSG.CANCEL_RESPONSE, ok: true, runId: 'run-alpha' });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('mock-nd-stop-disc-p2p_run-alpha')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    nonDevMockState.set('developer');
    view.unmount();
  }, 15000);

  it('routes proOpenSession and proOpenVoice strictly to the target server/session once without firing on stale sessions', async () => {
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

    let resolveSrv2Rest!: (data: { sessions: unknown[] }) => void;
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
            { name: 'deck_srv1_a', project_name: 'a', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
            { name: 'deck_srv1_b', project_name: 'b', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path === '/api/server/srv-2/sessions') {
        return new Promise((resolve) => {
          resolveSrv2Rest = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
    const ws1 = wsInstances[wsInstances.length - 1]!;
    ws1.connected = true;
    await act(async () => {
      ws1.emit({ type: 'session.event', event: 'connected' });
      ws1.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_srv1_a', project: 'a', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
          { name: 'deck_srv1_b', project: 'b', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
        ],
      });
    });

    await waitFor(() => expect(proListeners.has('proOpenSession')).toBe(true));
    expect(proListeners.has('proOpenVoice')).toBe(true);
    expect(screen.getByTestId('session-pane-deck_srv1_a').getAttribute('data-is-active')).toBe('true');

    // 1) proOpenSession switches cleanly within the same server without firing voice.
    await act(async () => {
      proListeners.get('proOpenSession')?.({ serverId: 'srv-1', sessionName: 'deck_srv1_b' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-is-active')).toBe('true');
    });
    expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-voice-open-count')).toBe('0');

    // 2) proOpenVoice for current session fires once only on that active pane.
    await act(async () => {
      proListeners.get('proOpenVoice')?.({ serverId: 'srv-1', sessionName: 'deck_srv1_b' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_srv1_b').getAttribute('data-voice-open-count')).toBe('1');
    });
    expect(screen.getByTestId('session-pane-deck_srv1_a').getAttribute('data-voice-open-count')).toBe('0');

    // 3) Cross-server proOpenVoice to unhydrated srv-2 switches away from srv-1 and waits until srv-2 sessions hydrate, never firing on srv-1 or deck_srv2_a.
    await act(async () => {
      proListeners.get('proOpenVoice')?.({ serverId: 'srv-2', sessionName: 'deck_srv2_b' });
    });
    expect(screen.queryByTestId('session-pane-deck_srv2_b')).toBeNull();

    await act(async () => {
      resolveSrv2Rest?.({
        sessions: [
          { name: 'deck_srv2_a', project_name: 's2a', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          { name: 'deck_srv2_b', project_name: 's2b', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_srv2_b').getAttribute('data-is-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_srv2_b').getAttribute('data-voice-open-count')).toBe('1');
    });
    expect(screen.getByTestId('session-pane-deck_srv2_a').getAttribute('data-voice-open-count')).toBe('0');

    view.unmount();
    nativeState.value = false;
    vi.unstubAllGlobals();
  }, 20000);

  it('keeps the latest cross-server proOpenVoice intent when a second server target arrives before the first hydrates', async () => {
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

    let resolveSrv2Rest!: (data: { sessions: unknown[] }) => void;
    let resolveSrv3Rest!: (data: { sessions: unknown[] }) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now() },
            { id: 'srv-3', name: 'Server Three', status: 'online', lastHeartbeatAt: Date.now() },
          ],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_srv1_a', project_name: 'a', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path === '/api/server/srv-2/sessions') {
        return new Promise((resolve) => {
          resolveSrv2Rest = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path === '/api/server/srv-3/sessions') {
        return new Promise((resolve) => {
          resolveSrv3Rest = resolve as (data: { sessions: unknown[] }) => void;
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(proListeners.has('proOpenVoice')).toBe(true));
    await waitFor(() => expect(screen.getByTestId('session-pane-deck_srv1_a').getAttribute('data-is-active')).toBe('true'));

    // First cross-server voice intent targets srv-2 while srv-2 is still unhydrated.
    await act(async () => {
      proListeners.get('proOpenVoice')?.({ serverId: 'srv-2', sessionName: 'deck_srv2_b' });
    });

    // Before srv-2 hydrates, a second cross-server voice intent overrides it for srv-3.
    await act(async () => {
      proListeners.get('proOpenVoice')?.({ serverId: 'srv-3', sessionName: 'deck_srv3_c' });
    });

    // Old srv-2 hydration arrives first -> must not activate or trigger voice.
    await act(async () => {
      resolveSrv2Rest?.({
        sessions: [
          { name: 'deck_srv2_a', project_name: 's2a', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          { name: 'deck_srv2_b', project_name: 's2b', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
        ],
      });
    });
    expect(screen.queryByTestId('session-pane-deck_srv2_b')).toBeNull();

    // Target srv-3 hydrates -> deck_srv3_c activates and opens voice once.
    await act(async () => {
      resolveSrv3Rest?.({
        sessions: [
          { name: 'deck_srv3_a', project_name: 's3a', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          { name: 'deck_srv3_c', project_name: 's3c', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('session-pane-deck_srv3_c').getAttribute('data-is-active')).toBe('true');
      expect(screen.getByTestId('session-pane-deck_srv3_c').getAttribute('data-voice-open-count')).toBe('1');
    });
    expect(screen.getByTestId('session-pane-deck_srv3_a').getAttribute('data-voice-open-count')).toBe('0');

    view.unmount();
    nativeState.value = false;
    vi.unstubAllGlobals();
  }, 20000);

  it('forwards totalCount and UI locale in native Pro Live Activity updates and updates snapshotKey when session states change', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: updateLiveActivityMock,
        },
      },
    });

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
            { name: 'deck_srv1_b', project_name: 'Beta', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { App } = await importApp();
    const view = render(<App />);

    await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
    const ws1 = wsInstances[wsInstances.length - 1]!;
    ws1.connected = true;
    await act(async () => {
      ws1.emit({ type: 'session.event', event: 'connected' });
      ws1.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
          { name: 'deck_srv1_b', project: 'Beta', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
          { name: 'deck_srv1_c', project: 'Gamma', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
        ],
      });
    });

    await waitFor(() => {
      const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(lastCall).toBeTruthy();
      expect(lastCall?.runningCount).toBe(1);
      expect(lastCall?.totalCount).toBe(3);
      expect(lastCall?.waitingCount).toBe(0);
      expect(lastCall?.locale).toBe('en');
      expect(lastCall?.activeItems).toEqual([
        { label: 'Alpha', badge: 'cc', colorHex: '#7c3aed', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_a' },
      ]);
    }, { timeout: 2500 });

    // Adding a pending question on Beta + 4 running sessions prioritizes waiting and retains up to 8 activeItems
    await act(async () => {
      ws1.emit({
        type: 'session_list',
        sessions: [
          { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
          { name: 'deck_srv1_b', project: 'Beta', role: 'brain', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' },
          { name: 'deck_srv1_c', project: 'Gamma', role: 'brain', agentType: 'agy-sdk', runtimeType: 'transport', state: 'running' },
          { name: 'deck_srv1_d', project: 'Delta', role: 'brain', agentType: 'shell', runtimeType: 'process', state: 'running' },
          { name: 'deck_srv1_e', project: 'Echo', role: 'brain', agentType: 'script', runtimeType: 'process', state: 'running' },
        ],
      });
      ws1.emit({
        type: 'timeline.event',
        event: {
          id: 'evt-beta-live-ask',
          ts: Date.now(),
          sessionId: 'deck_srv1_b',
          type: 'ask.question',
          payload: { toolUseId: 'toolu_srv1_b', waitMs: 60_000, questions: [{ question: 'Approve Beta?' }] },
        },
      });
    });

    await waitFor(() => {
      const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(lastCall?.runningCount).toBe(4);
      expect(lastCall?.totalCount).toBe(5);
      expect(lastCall?.waitingCount).toBe(1);
      expect(lastCall?.activeItems).toEqual([
        { label: 'Beta', badge: 'cx', colorHex: '#d97706', state: 'waiting', detail: 'Approve Beta?', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_b' },
        { label: 'Alpha', badge: 'cc', colorHex: '#7c3aed', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_a' },
        { label: 'Gamma', badge: 'ag', colorHex: '#2563eb', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_c' },
        { label: 'Delta', badge: 'sh', colorHex: '#475569', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_d' },
        { label: 'Echo', badge: 'sc', colorHex: '#64748b', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_e' },
      ]);
    });

    view.unmount();
    nativeState.value = false;
    vi.unstubAllGlobals();
  }, 20000);

  it('acquires globalTaskModeStore without opening Task Mode when native Pro plugin is active, survives Task Mode open/exit, and releases on unmount', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: updateLiveActivityMock,
        },
      },
    });

    const taskWsInstances: Array<{
      url: string;
      readyState: number;
      sent: string[];
      closed: boolean;
      open: () => void;
      emitMessage: (data: unknown) => void;
    }> = [];
    class MockGlobalTaskWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      closed = false;
      private listeners = new Map<string, Set<(ev: any) => void>>();
      constructor(public url: string) {
        const self = this;
        taskWsInstances.push({
          url,
          get readyState() { return self.readyState; },
          sent: self.sent,
          get closed() { return self.closed; },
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
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
        this.readyState = 3;
        for (const fn of this.listeners.get('close') ?? []) fn({ code: 1000 });
      }
    }
    vi.stubGlobal('WebSocket', MockGlobalTaskWebSocket);

    const nowTs = Date.now();
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me') return Promise.resolve({ id: 'user-1' });
      if (path === '/api/server') {
        return Promise.resolve({
          servers: [
            { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: nowTs },
            { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: nowTs },
          ],
        });
      }
      if (path === '/api/server/srv-1/sessions') {
        return Promise.resolve({
          sessions: [
            { name: 'deck_shared_brain', project_name: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      if (path.startsWith('/api/global-tasks/ws-ticket')) return Promise.resolve({ ticket: 'gt-ticket-1' });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_shared_brain');

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const storeInternals = globalTaskModeStore as unknown as {
      activeConsumerCount: number;
    };
    const { App } = await importApp();
    const view = render(<App />);

    // 1. Stream is acquired cleanly on normal chat page without opening Task Mode
    await waitFor(() => expect(storeInternals.activeConsumerCount).toBe(1));
    await waitFor(() => expect(taskWsInstances.length).toBe(1));
    const gtWs = taskWsInstances[0]!;
    await act(async () => {
      gtWs.open();
      gtWs.emitMessage({
        type: 'global_tasks.snapshot',
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'Server One',
            serverOnline: true,
            projectName: 'Alpha',
            brainSession: 'deck_shared_brain',
            brainLabel: 'Alpha',
            taskId: 'tsk_shared',
            title: 'Local working task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 0, audited: 0 },
            executorModel: 'claude-sonnet-4',
            liveSummary: 'Editing Pro bridge',
            startedAt: 1_700_000_500_000,
            createdAt: 1_700_000_400_000,
            updatedAt: nowTs,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Server Two',
            serverOnline: true,
            projectName: 'Beta',
            brainSession: 'deck_shared_brain',
            brainLabel: 'Beta',
            taskId: 'tsk_shared',
            title: 'Remote shared task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            startedAt: 1_700_000_600_000,
            createdAt: 1_700_000_550_000,
            updatedAt: nowTs,
            isTerminal: false,
            needsAttention: false,
          },
        ],
        brains: [
          {
            serverId: 'srv-2',
            serverName: 'Server Two',
            serverOnline: true,
            sessionName: 'deck_shared_brain',
            projectName: 'Beta',
            label: 'Beta',
            state: 'idle',
            agentType: 'codex-sdk',
          },
        ],
        servers: [
          { id: 'srv-1', name: 'Server One', online: true },
          { id: 'srv-2', name: 'Server Two', online: true },
        ],
        ts: nowTs,
      });
    });

    await waitFor(() => {
      const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(lastCall?.activeItems).toEqual([
        {
          label: 'Local working task',
          badge: 'cc',
          colorHex: '#7c3aed',
          state: 'running',
          stage: 'working',
          round: 1,
          startedAt: 1_700_000_500_000,
          detail: 'Editing Pro bridge',
          taskId: 'tsk_shared',
          serverId: 'srv-1',
          serverName: 'Server One',
          sessionName: 'deck_shared_brain',
        },
        {
          label: 'Remote shared task',
          badge: 'cx',
          colorHex: '#d97706',
          state: 'running',
          stage: 'working',
          round: 1,
          startedAt: 1_700_000_600_000,
          taskId: 'tsk_shared',
          serverId: 'srv-2',
          serverName: 'Server Two',
          sessionName: 'deck_shared_brain',
        },
      ]);
    }, { timeout: 2500 });

    // 2. Open and close Task Mode overlay: refcount goes 1 -> 2 -> 1 cleanly with zero second WS
    const taskModeBtn = screen.queryByTestId('desktop-task-mode-btn')
      ?? await screen.findByTestId('mobile-task-mode-btn');
    fireEvent.click(taskModeBtn);
    expect(await screen.findByTestId('global-task-mode-overlay')).toBeTruthy();
    await waitFor(() => expect(storeInternals.activeConsumerCount).toBe(2));
    expect(taskWsInstances.length).toBe(1);

    fireEvent.click(await screen.findByTestId('task-mode-exit-btn'));
    await waitFor(() => expect(screen.queryByTestId('global-task-mode-overlay')).toBeNull());
    await waitFor(() => expect(storeInternals.activeConsumerCount).toBe(1));
    expect(gtWs.closed).toBe(false);

    // 3. After closing Task Mode, live WS UPSERT frame with rework + needs_input escalates to blocked priority 1
    await act(async () => {
      gtWs.emitMessage({
        type: 'global_tasks.upsert',
        task: {
          serverId: 'srv-1',
          serverName: 'Server One',
          serverOnline: true,
          projectName: 'Alpha',
          brainSession: 'deck_shared_brain',
          brainLabel: 'Alpha',
          taskId: 'tsk_shared',
          title: 'Local working task',
          status: 'rework',
          flags: ['needs_input'],
          round: 2,
          checklist: { total: 2, implemented: 1, audited: 0 },
          executorModel: 'claude-sonnet-4',
          lastAudit: {
            verb: 'REWORK',
            round: 2,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Confirm scope decision',
          },
          startedAt: 1_700_000_500_000,
          createdAt: 1_700_000_400_000,
          updatedAt: Date.now() + 1000,
          isTerminal: false,
          needsAttention: true,
        },
      });
    });

    await waitFor(() => {
      const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(lastCall?.activeItems).toEqual([
        {
          label: 'Local working task',
          badge: 'cc',
          colorHex: '#7c3aed',
          state: 'running',
          stage: 'rework',
          round: 2,
          startedAt: 1_700_000_500_000,
          detail: 'Confirm scope decision',
          isAbnormal: true,
          taskId: 'tsk_shared',
          serverId: 'srv-1',
          serverName: 'Server One',
          sessionName: 'deck_shared_brain',
        },
        {
          label: 'Remote shared task',
          badge: 'cx',
          colorHex: '#d97706',
          state: 'running',
          stage: 'working',
          round: 1,
          startedAt: 1_700_000_600_000,
          taskId: 'tsk_shared',
          serverId: 'srv-2',
          serverName: 'Server Two',
          sessionName: 'deck_shared_brain',
        },
      ]);
    }, { timeout: 2500 });

    // 4. Unmount cleanly releases consumer (1 -> 0), closes socket, and clears test store state
    view.unmount();
    await waitFor(() => expect(storeInternals.activeConsumerCount).toBe(0));
    expect(gtWs.closed).toBe(true);
    globalTaskModeStore.clearSessionState();
    nativeState.value = false;
    vi.unstubAllGlobals();
  }, 20000);

  it('hides deck_sub_* sessions in foreground Live Activity updates by default and syncs liveActivityPreferencesChanged without echo loops', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    const setLiveActivityPreferencesMock = vi.fn(async () => undefined);
    const getLiveActivityPreferencesMock = vi.fn(async () => ({ mainSessionsOnly: true }));
    const nativeListeners = new Map<string, (payload: Record<string, unknown>) => void>();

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
          getLiveActivityPreferences: getLiveActivityPreferencesMock,
          setLiveActivityPreferences: setLiveActivityPreferencesMock,
        },
      },
    });

    const subEntry = {
      id: 'sub-1',
      serverId: 'srv-1',
      sessionName: 'deck_sub_worker',
      parentSession: 'deck_srv1_a',
      type: 'codex-sdk',
      runtimeType: 'transport',
      label: 'Sub Worker',
      state: 'running',
      closedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    useSubSessionsState.subSessions = [subEntry];
    useSubSessionsState.visibleSubSessions = [subEntry];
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
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const pushMod = await import('../src/push-notifications.js');
    vi.mocked(pushMod.syncPushNotificationPreferences).mockClear();

    const { App } = await importApp();
    const view = render(<App />);
    try {
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(nativeListeners.has('liveActivityPreferencesChanged')).toBe(true));

      const ws1 = wsInstances[wsInstances.length - 1]!;
      ws1.connected = true;
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running' },
          ],
        });
        ws1.emit({
          type: 'timeline.event',
          event: {
            id: 'evt-sub-live-ask',
            ts: Date.now(),
            sessionId: 'deck_sub_worker',
            type: 'ask.question',
            payload: { toolUseId: 'toolu_sub_1', waitMs: 60_000, questions: [{ question: 'Hidden sub question?' }] },
          },
        });
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall).toBeTruthy();
        expect(lastCall?.runningCount).toBe(1);
        expect(lastCall?.totalCount).toBe(1);
        expect(lastCall?.waitingCount).toBe(0);
        expect(lastCall?.urgentPrompt).toBeUndefined();
        expect(lastCall?.activeItems).toEqual([
          { label: 'Alpha', badge: 'cc', colorHex: '#7c3aed', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_srv1_a' },
        ]);
      }, { timeout: 2500 });

      // Initial sync sets native preference to true once; emitting liveActivityPreferencesChanged(false) syncs Web prefs WITHOUT bouncing back
      setLiveActivityPreferencesMock.mockClear();
      await act(async () => {
        nativeListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: false });
      });

      expect(pushMod.syncPushNotificationPreferences).toHaveBeenCalledWith(
        expect.arrayContaining(['live_activity_subsession']),
      );
      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.runningCount).toBe(1);
        expect(lastCall?.totalCount).toBe(2);
        expect(lastCall?.waitingCount).toBe(1);
        expect(lastCall?.urgentPrompt).toBe('Hidden sub question?');
      });
      expect(setLiveActivityPreferencesMock).not.toHaveBeenCalled();

      // Rapid Web toggle (false -> true) followed immediately by real native reversal (false) syncs cleanly without echo suppression
      vi.mocked(pushMod.syncPushNotificationPreferences).mockClear();
      await act(async () => {
        for (const fn of pushTypeListeners) fn(['task_complete']);
      });
      await waitFor(() => expect(setLiveActivityPreferencesMock).toHaveBeenCalledWith({ mainSessionsOnly: true }));
      setLiveActivityPreferencesMock.mockClear();
      await act(async () => {
        nativeListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: false });
      });
      expect(pushMod.syncPushNotificationPreferences).toHaveBeenCalledWith(
        expect.arrayContaining(['live_activity_subsession']),
      );
      expect(setLiveActivityPreferencesMock).not.toHaveBeenCalled();

      // Malformed/empty liveActivityPreferencesChanged payload is ignored cleanly
      await act(async () => {
        nativeListeners.get('liveActivityPreferencesChanged')?.({});
        nativeListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: 'true' });
      });
      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.waitingCount).toBe(1);
      });
    } finally {
      view.unmount();
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('matches server projection counts for main permission + blocked tasks, preserves opt-in when GET fails & getter is null, and rejects delayed stale getter after edit', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    const setLiveActivityPreferencesMock = vi.fn(async () => undefined);
    let resolveDelayedGetter!: (val: { mainSessionsOnly: boolean }) => void;
    const getLiveActivityPreferencesMock = vi.fn(
      () => new Promise<{ mainSessionsOnly: boolean }>((resolve) => { resolveDelayedGetter = resolve; }),
    );
    const nativeListeners = new Map<string, (payload: Record<string, unknown>) => void>();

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
          getLiveActivityPreferences: getLiveActivityPreferencesMock,
          setLiveActivityPreferences: setLiveActivityPreferencesMock,
        },
      },
    });

    const pushMod = await import('../src/push-notifications.js');
    const defaultLocalPrefs = [
      'task_complete',
      'waiting_input',
      'session_error',
      'task_pair_done',
      'task_pair_paused',
      'remote_desktop',
    ];
    vi.mocked(pushMod.getLocalPushNotificationPreferences).mockReturnValue(defaultLocalPrefs);
    vi.mocked(pushMod.fetchPushNotificationSettings).mockResolvedValueOnce(null);
    vi.mocked(pushMod.syncPushNotificationPreferences).mockClear();

    const subEntry = {
      id: 'sub-custom',
      serverId: 'srv-1',
      sessionName: 'custom_worker_sub',
      parentSession: 'deck_srv1_a',
      type: 'codex-sdk',
      runtimeType: 'transport',
      label: 'Custom Worker',
      state: 'running',
      closedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    useSubSessionsState.subSessions = [subEntry];
    useSubSessionsState.visibleSubSessions = [subEntry];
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
            { name: 'deck_srv1_a', project_name: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'permission' },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const taskWsInstances: Array<{
      readyState: number;
      open: () => void;
      emitMessage: (data: unknown) => void;
    }> = [];
    class MockGlobalTaskWs {
      static readonly OPEN = 1;
      readyState = 0;
      private listeners = new Map<string, Set<(ev: any) => void>>();
      constructor() {
        const self = this;
        taskWsInstances.push({
          get readyState() { return self.readyState; },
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
      send() {}
      close() { this.readyState = 3; }
    }
    vi.stubGlobal('WebSocket', MockGlobalTaskWs);

    const { globalTaskModeStore } = await import('../src/global-task-mode-store.js');
    const { App } = await importApp();
    const view = render(<App />);
    try {
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(taskWsInstances.length).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(nativeListeners.has('liveActivityPreferencesChanged')).toBe(true));
      await waitFor(() => expect(getLiveActivityPreferencesMock).toHaveBeenCalledTimes(1));

      // User toggles via native event while delayed getter is STILL pending; delayed getter resolving mainSessionsOnly=true MUST be ignored!
      await act(async () => {
        nativeListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: false });
      });
      await act(async () => {
        resolveDelayedGetter({ mainSessionsOnly: true });
      });
      await Promise.resolve();
      // Opt-in MUST remain intact (no sync reverting to default without live_activity_subsession)
      expect(pushMod.syncPushNotificationPreferences).not.toHaveBeenCalledWith(
        expect.not.arrayContaining(['live_activity_subsession']),
      );

      // Verify projection counts parity for main permission + blocked task + non-prefix sub
      const ws1 = wsInstances[wsInstances.length - 1]!;
      ws1.connected = true;
      const taskWs = taskWsInstances[taskWsInstances.length - 1]!;
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'permission' },
          ],
        });
        taskWs.open();
        taskWs.emitMessage({
          type: 'global_tasks.snapshot',
          tasks: [
            {
              serverId: 'srv-1',
              serverName: 'Server One',
              serverOnline: true,
              projectName: 'Alpha',
              brainSession: 'deck_srv1_a',
              taskId: 'tsk_blk_1',
              title: 'Blocked Task',
              status: 'blocked',
              round: 1,
              checklist: { total: 1, implemented: 0, audited: 0 },
              executorLabel: 'custom_worker_sub',
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
              isTerminal: false,
              needsAttention: true,
            },
          ],
          stats: { h24: { completedCount: 7, avgDurationMs: 12_000 } },
          servers: [{ id: 'srv-1', name: 'Server One', online: true }],
          ts: Date.now(),
        });
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.runningCount).toBe(1); // Custom Worker sub + Blocked Task deduplicated onto same active task/worker slot
        expect(lastCall?.waitingCount).toBe(1); // Alpha main permission only (internal pair blocked does not alert user)
        expect(lastCall?.totalCount).toBe(2);
        expect(lastCall?.completedCount).toBe(7);
      }, { timeout: 2500 });

      // Updating only h24.completedCount updates snapshotKey and pushes the new completedCount
      const callsBeforeCompletedDelta = updateLiveActivityMock.mock.calls.length;
      await act(async () => {
        taskWs.emitMessage({
          type: 'global_tasks.snapshot',
          tasks: [
            {
              serverId: 'srv-1',
              serverName: 'Server One',
              serverOnline: true,
              projectName: 'Alpha',
              brainSession: 'deck_srv1_a',
              taskId: 'tsk_blk_1',
              title: 'Blocked Task',
              status: 'blocked',
              round: 1,
              checklist: { total: 1, implemented: 0, audited: 0 },
              executorLabel: 'custom_worker_sub',
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
              isTerminal: false,
              needsAttention: true,
            },
          ],
          stats: { h24: { completedCount: 8, avgDurationMs: 11_000 } },
          servers: [{ id: 'srv-1', name: 'Server One', online: true }],
          ts: Date.now(),
        });
      });
      await waitFor(() => {
        expect(updateLiveActivityMock.mock.calls.length).toBeGreaterThan(callsBeforeCompletedDelta);
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.completedCount).toBe(8);
      }, { timeout: 2500 });

      // Rework task with audit/liveSummary detail keeps rework stage item in activeItems
      // but MUST NOT populate native urgentPrompt (which triggers false ASK // DECISION).
      const callsBeforeRework = updateLiveActivityMock.mock.calls.length;
      await act(async () => {
        taskWs.emitMessage({
          type: 'global_tasks.snapshot',
          tasks: [
            {
              serverId: 'srv-1',
              serverName: 'Server One',
              serverOnline: true,
              projectName: 'Alpha',
              brainSession: 'deck_srv1_a',
              taskId: 'tsk_rwk_1',
              title: 'Rework Task',
              status: 'rework',
              round: 2,
              liveSummary: 'Auditing found a P0 race',
              lastAudit: { verb: 'REWORK', p0: 1, p1: 0, blocking: 'P0', summary: 'Fix race condition' },
              checklist: { total: 2, implemented: 2, audited: 1 },
              executorLabel: 'custom_worker_sub',
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_001_000,
              isTerminal: false,
              needsAttention: false,
            },
          ],
          stats: { h24: { completedCount: 8, avgDurationMs: 11_000 } },
          servers: [{ id: 'srv-1', name: 'Server One', online: true }],
          ts: Date.now(),
        });
      });
      await waitFor(() => {
        expect(updateLiveActivityMock.mock.calls.length).toBeGreaterThan(callsBeforeRework);
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.urgentPrompt).toBeUndefined();
        expect(lastCall?.activeItems).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              taskId: 'tsk_rwk_1',
              stage: 'rework',
              state: 'running',
              detail: 'Auditing found a P0 race',
            }),
          ]),
        );
      }, { timeout: 2500 });
    } finally {
      view.unmount();
      vi.mocked(pushMod.getLocalPushNotificationPreferences).mockReturnValue(defaultLocalPrefs);
      globalTaskModeStore.clearSessionState();
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);

  it('preserves local live_activity_subsession opt-in when GET fails (null) and older native plugin lacks getLiveActivityPreferences', async () => {
    nativeState.value = true;
    getServerUrlMock.mockResolvedValue('http://localhost');
    const updateLiveActivityMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
          syncCustomServers: vi.fn(async () => undefined),
          updateLiveActivity: updateLiveActivityMock,
        },
      },
    });

    const pushMod = await import('../src/push-notifications.js');
    const defaultLocalPrefs = [
      'task_complete',
      'waiting_input',
      'session_error',
      'task_pair_done',
      'task_pair_paused',
      'remote_desktop',
    ];
    vi.mocked(pushMod.getLocalPushNotificationPreferences).mockReturnValue([
      ...defaultLocalPrefs,
      'live_activity_subsession',
    ]);
    vi.mocked(pushMod.fetchPushNotificationSettings).mockResolvedValueOnce(null);
    vi.mocked(pushMod.syncPushNotificationPreferences).mockClear();

    const subEntry = {
      id: 'sub-keep',
      serverId: 'srv-1',
      sessionName: 'deck_sub_keep',
      parentSession: 'deck_srv1_a',
      type: 'codex-sdk',
      runtimeType: 'transport',
      label: 'Kept Sub',
      state: 'running',
      closedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    useSubSessionsState.subSessions = [subEntry];
    useSubSessionsState.visibleSubSessions = [subEntry];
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
            { name: 'deck_srv1_a', project_name: 'Alpha', role: 'brain', agent_type: 'claude-code-sdk', runtime_type: 'transport', state: 'idle' },
          ],
        });
      }
      if (path.startsWith('/api/watch/sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve({});
    });

    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-1', baseUrl: 'http://localhost' }));
    localStorage.setItem('rcc_server', 'srv-1');
    localStorage.setItem('rcc_session', 'deck_srv1_a');

    const { App } = await importApp();
    const view = render(<App />);
    try {
      await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
      const ws1 = wsInstances[wsInstances.length - 1]!;
      ws1.connected = true;
      await act(async () => {
        ws1.emit({ type: 'session.event', event: 'connected' });
        ws1.emit({
          type: 'session_list',
          sessions: [
            { name: 'deck_srv1_a', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' },
          ],
        });
      });

      await waitFor(() => {
        const lastCall = updateLiveActivityMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
        expect(lastCall?.runningCount).toBe(1);
        expect(lastCall?.activeItems).toEqual([
          { label: 'Kept Sub', badge: 'cx', colorHex: '#d97706', state: 'running', serverId: 'srv-1', serverName: 'Server One', sessionName: 'deck_sub_keep' },
        ]);
      }, { timeout: 2500 });
      expect(pushMod.syncPushNotificationPreferences).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      vi.mocked(pushMod.getLocalPushNotificationPreferences).mockReturnValue(defaultLocalPrefs);
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  }, 20000);


});
