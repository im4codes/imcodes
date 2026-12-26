/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';

const copyToClipboardMock = vi.fn<
  (text: string, onSuccess: () => void, onFailure?: () => void) => void
>();

vi.mock('../../src/util/clipboard.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/util/clipboard.js')>('../../src/util/clipboard.js');
  return {
    ...actual,
    copyToClipboard: (text: string, onSuccess: () => void, onFailure?: () => void) =>
      copyToClipboardMock(text, onSuccess, onFailure),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, paramsOrFallback?: string | Record<string, unknown>) => {
      const vars = paramsOrFallback && typeof paramsOrFallback === 'object' ? paramsOrFallback : undefined;
      if (key === 'session.actions') return 'Actions';
      if (key === 'session.copy_send_command') return 'Copy send command';
      if (key === 'session.copy_send_command_copied') return `Copied command: ${String(vars?.command ?? '')}`;
      if (key === 'session.copy_send_command_failed') return 'Failed to copy command';
      return typeof paramsOrFallback === 'string' ? paramsOrFallback : key.split('.').at(-1) ?? key;
    },
  }),
}));

vi.mock('../../src/api.js', () => ({
  apiFetch: vi.fn(),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  reorderSubSessions: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_s: string, _n: string, v: unknown) => v),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  uploadFile: vi.fn(),
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

import { SessionControls } from '../../src/components/SessionControls.js';
import { SessionTabs } from '../../src/components/SessionTabs.js';
import { SubSessionBar } from '../../src/components/SubSessionBar.js';
import type { SessionInfo } from '../../src/types.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';
import type { ResolvedWorkspaceAggregateTab } from '../../src/workspace-aggregate.js';

const quickData = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
};

function makeWs() {
  return {
    connected: true,
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendSessionMessage: vi.fn(),
    sendInput: vi.fn(),
    requestSessionList: vi.fn(),
    subscribeTransportSession: vi.fn(),
    unsubscribeTransportSession: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    isDaemonCapabilityStale: vi.fn(() => false),
  };
}

function makeSub(overrides: Partial<SubSession> = {}): SubSession {
  return {
    id: 'sub-1',
    serverId: 'srv-1',
    type: 'codex-sdk',
    runtimeType: 'transport',
    shellBin: null,
    cwd: '/tmp/project',
    label: 'Friendly Label',
    closed: false,
    sessionName: 'deck_sub_worker_42',
    state: 'idle',
    ...overrides,
  };
}

describe('copy send command menu integration', () => {
  beforeEach(() => {
    copyToClipboardMock.mockReset();
    copyToClipboardMock.mockImplementation((_text, onSuccess) => onSuccess());
  });

  afterEach(() => {
    cleanup();
  });

  it('SessionControls copies canonical main/sub sessionName, shows toast, and handles failure', () => {
    const onSuccessToast = vi.fn();
    const onErrorToast = vi.fn();
    const mainSession: SessionInfo = {
      name: 'deck_myapp_brain',
      project: 'myapp',
      role: 'brain',
      label: 'My Display Brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'idle',
    };

    const view = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv-1"
        activeSession={mainSession}
        quickData={quickData}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
      />,
    );

    fireEvent.click(screen.getByTitle('Actions'));
    const mainBtn = screen.getByTestId('session-menu-copy-send-command');
    expect(mainBtn.querySelector('.session-action-menu-icon-copy-command svg')).not.toBeNull();
    expect(mainBtn.textContent).toBe('Copy send command');

    fireEvent.click(mainBtn);
    expect(copyToClipboardMock).toHaveBeenCalledWith(
      'imcodes send deck_myapp_brain',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onSuccessToast).toHaveBeenCalledWith('Copied command: imcodes send deck_myapp_brain');
    expect(document.querySelector('.session-actions-menu')).toBeNull();

    // Failure path for a sub-session shell window
    copyToClipboardMock.mockImplementationOnce((_text, _onSuccess, onFailure) => onFailure?.());
    view.rerender(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv-1"
        subSessionId="sub-1"
        activeSession={{
          name: 'deck_sub_shell_7',
          project: 'Display Sub',
          role: 'w1',
          label: 'Display Sub',
          agentType: 'shell',
          runtimeType: 'process',
          state: 'idle',
        }}
        quickData={quickData}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    fireEvent.click(screen.getByTestId('session-menu-copy-send-command'));
    expect(copyToClipboardMock).toHaveBeenLastCalledWith(
      'imcodes send deck_sub_shell_7',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onErrorToast).toHaveBeenCalledWith('Failed to copy command');
  });

  it('SessionControls enforces sharing and empty-name guards', () => {
    const cases: Array<{ name: string; session: SessionInfo; expectedVisible: boolean }> = [
      {
        name: 'incoming viewer tab share',
        session: {
          name: 'deck_shared_main',
          project: 'shared',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
          sharedState: { targetKind: 'main', effectiveRole: 'viewer', status: 'active' },
        },
        expectedVisible: false,
      },
      {
        name: 'incoming participant tab share (not server-manageable)',
        session: {
          name: 'deck_shared_main',
          project: 'shared',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
          sharedState: { targetKind: 'main', effectiveRole: 'participant', status: 'active' },
        },
        expectedVisible: false,
      },
      {
        name: 'incoming active server participant',
        session: {
          name: 'deck_shared_srv',
          project: 'shared',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
          sharedState: { targetKind: 'server', effectiveRole: 'participant', status: 'active' },
        },
        expectedVisible: true,
      },
      {
        name: 'outgoing owner share',
        session: {
          name: 'deck_owner_main',
          project: 'owner',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
          sharedState: { targetKind: 'main', effectiveRole: 'viewer', status: 'active', outgoing: true },
        },
        expectedVisible: true,
      },
      {
        name: 'blank session name',
        session: {
          name: '   ',
          project: 'blank',
          role: 'brain',
          agentType: 'codex-sdk',
          state: 'idle',
        },
        expectedVisible: false,
      },
    ];

    for (const tc of cases) {
      const view = render(
        <SessionControls
          ws={makeWs() as never}
          connected
          serverId="srv-1"
          activeSession={tc.session}
          quickData={quickData}
        />,
      );
      fireEvent.click(screen.getByTitle('Actions'));
      const item = document.querySelector('[data-testid="session-menu-copy-send-command"]');
      expect(Boolean(item), tc.name).toBe(tc.expectedVisible);
      view.unmount();
    }
  });

  it('SessionTabs supports regular tabs, aggregated live tabs, and hides on read-only shared tabs', () => {
    const onSuccessToast = vi.fn();
    const onErrorToast = vi.fn();
    const ownSession: SessionInfo = {
      name: 'deck_alpha_brain',
      project: 'alpha',
      role: 'brain',
      label: 'Alpha Display',
      agentType: 'codex-sdk',
      state: 'idle',
    };
    const sharedViewerSession: SessionInfo = {
      name: 'deck_ro_brain',
      project: 'ro',
      role: 'brain',
      label: 'Readonly Tab',
      agentType: 'codex-sdk',
      state: 'idle',
      sharedState: { targetKind: 'main', effectiveRole: 'viewer', status: 'active' },
    };

    const view = render(
      <SessionTabs
        sessions={[ownSession, sharedViewerSession]}
        activeSession="deck_alpha_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
      />,
    );

    // Regular tab copies canonical name and fires success toast
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Alpha Display/i }));
    const regBtn = screen.getByTestId('tab-ctx-copy-send-command');
    expect(regBtn.querySelector('.session-action-menu-icon-copy-command svg')).not.toBeNull();
    fireEvent.click(regBtn);
    expect(copyToClipboardMock).toHaveBeenLastCalledWith(
      'imcodes send deck_alpha_brain',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onSuccessToast).toHaveBeenCalledWith('Copied command: imcodes send deck_alpha_brain');
    expect(document.querySelector('.tab-context-menu')).toBeNull();

    // Read-only shared tab hides item
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Readonly Tab/i }));
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).toBeNull();
    fireEvent.mouseDown(document.body);

    // Aggregated workspace live tab branch
    copyToClipboardMock.mockImplementationOnce((_text, _onSuccess, onFailure) => onFailure?.());
    const aggTab: ResolvedWorkspaceAggregateTab = {
      tabId: 'srv-1::deck_alpha_brain',
      serverId: 'srv-1',
      serverName: 'Srv 1',
      serverOnline: true,
      sessionName: 'deck_alpha_brain',
      displayLabel: 'Alpha Display',
      project: 'alpha',
      agentType: 'codex-sdk',
      state: 'idle',
      isSharedIn: false,
      liveSession: ownSession,
      serverMissing: false,
      sessionMissing: false,
    };

    view.rerender(
      <SessionTabs
        sessions={[ownSession]}
        activeSession="deck_alpha_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
        workspaceAggregateMode={{
          tabs: [aggTab],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );

    fireEvent.contextMenu(screen.getByRole('tab', { name: /Alpha Display/i }));
    const aggBtn = screen.getByTestId('tab-ctx-copy-send-command');
    expect(aggBtn.querySelector('.session-action-menu-icon-copy-command svg')).not.toBeNull();
    fireEvent.click(aggBtn);
    expect(copyToClipboardMock).toHaveBeenLastCalledWith(
      'imcodes send deck_alpha_brain',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onErrorToast).toHaveBeenCalledWith('Failed to copy command');

    // Non-live aggregated tab hides copy command
    const offlineAggTab: ResolvedWorkspaceAggregateTab = {
      ...aggTab,
      tabId: 'srv-2::deck_offline_brain',
      serverId: 'srv-2',
      serverName: 'Srv 2',
      serverOnline: false,
      sessionName: 'deck_offline_brain',
      displayLabel: 'Offline Display',
      liveSession: undefined,
    };
    view.rerender(
      <SessionTabs
        sessions={[ownSession]}
        activeSession="deck_alpha_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
        workspaceAggregateMode={{
          tabs: [offlineAggTab],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Offline Display/i }));
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).toBeNull();
  });

  it('SubSessionBar context menu copies canonical sub.sessionName and respects shared guards', () => {
    const onSuccessToast = vi.fn();
    const onErrorToast = vi.fn();
    const subOwn = makeSub({ id: 'sub-own', sessionName: 'deck_sub_own_9', label: 'Own Worker' });
    const subSharedRo = makeSub({ id: 'sub-ro', sessionName: 'deck_sub_ro_9', label: 'Shared RO' });
    const subSharedOutgoing = makeSub({ id: 'sub-out', sessionName: 'deck_sub_out_9', label: 'Outgoing' });

    const sharedStates = new Map([
      ['sub-ro', { targetKind: 'subsession' as const, effectiveRole: 'viewer' as const, status: 'active' as const }],
      ['sub-out', { targetKind: 'subsession' as const, effectiveRole: 'viewer' as const, status: 'active' as const, outgoing: true }],
    ]);

    const view = render(
      <SubSessionBar
        subSessions={[subOwn, subSharedRo, subSharedOutgoing]}
        sharedSubSessionStates={sharedStates}
        openIds={new Set()}
        desktopLayout="horizontal"
        collapsed
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRenameSubSession={vi.fn()}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
        ws={null}
        connected
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    fireEvent.contextMenu(view.container.querySelector('[data-sub-id="sub-own"]') as HTMLButtonElement);
    const btn = document.body.querySelector('[data-testid="subsession-context-copy-send-command"]') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.querySelector('.session-action-menu-icon-copy-command svg')).not.toBeNull();
    fireEvent.click(btn);
    expect(copyToClipboardMock).toHaveBeenLastCalledWith(
      'imcodes send deck_sub_own_9',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onSuccessToast).toHaveBeenCalledWith('Copied command: imcodes send deck_sub_own_9');

    // Read-only shared sub-session hides copy command
    fireEvent.contextMenu(view.container.querySelector('[data-sub-id="sub-ro"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="subsession-context-copy-send-command"]')).toBeNull();
    fireEvent.mouseDown(document.body);

    // Outgoing share keeps copy command for the owner
    copyToClipboardMock.mockImplementationOnce((_text, _onSuccess, onFailure) => onFailure?.());
    fireEvent.contextMenu(view.container.querySelector('[data-sub-id="sub-out"]') as HTMLButtonElement);
    const outBtn = document.body.querySelector('[data-testid="subsession-context-copy-send-command"]') as HTMLButtonElement;
    expect(outBtn).not.toBeNull();
    fireEvent.click(outBtn);
    expect(copyToClipboardMock).toHaveBeenLastCalledWith(
      'imcodes send deck_sub_out_9',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onErrorToast).toHaveBeenCalledWith('Failed to copy command');
  });

  it('re-evaluates copy-send-command permission live when an open menu target downgrades or vanishes', () => {
    const ownSession: SessionInfo = {
      name: 'deck_live_brain',
      project: 'live',
      role: 'brain',
      label: 'Live Tab',
      agentType: 'codex-sdk',
      state: 'idle',
    };
    const viewerSession: SessionInfo = {
      ...ownSession,
      sharedState: { targetKind: 'main', effectiveRole: 'viewer', status: 'active' },
    };

    // 1. Regular SessionTabs context menu: open while owner, downgrade to viewer, then remove
    const view = render(
      <SessionTabs
        sessions={[ownSession]}
        activeSession="deck_live_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Live Tab/i }));
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).not.toBeNull();

    view.rerender(
      <SessionTabs
        sessions={[viewerSession]}
        activeSession="deck_live_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
      />,
    );
    expect(document.querySelector('.tab-context-menu')).not.toBeNull();
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).toBeNull();

    view.rerender(
      <SessionTabs
        sessions={[]}
        activeSession={null}
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
      />,
    );
    expect(document.querySelector('.tab-context-menu')).toBeNull();
    view.unmount();

    // 2. Aggregated workspace live tab context menu: open while owner, downgrade to viewer, then remove
    const aggTabOwn: ResolvedWorkspaceAggregateTab = {
      tabId: 'srv-1::deck_live_brain',
      serverId: 'srv-1',
      serverName: 'Srv 1',
      serverOnline: true,
      sessionName: 'deck_live_brain',
      displayLabel: 'Live Agg Tab',
      project: 'live',
      agentType: 'codex-sdk',
      state: 'idle',
      isSharedIn: false,
      liveSession: ownSession,
      serverMissing: false,
      sessionMissing: false,
    };
    const aggTabViewer: ResolvedWorkspaceAggregateTab = {
      ...aggTabOwn,
      isSharedIn: true,
      sharedState: viewerSession.sharedState,
      liveSession: viewerSession,
    };
    const aggView = render(
      <SessionTabs
        sessions={[ownSession]}
        activeSession="deck_live_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        workspaceAggregateMode={{
          tabs: [aggTabOwn],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Live Agg Tab/i }));
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).not.toBeNull();

    aggView.rerender(
      <SessionTabs
        sessions={[viewerSession]}
        activeSession="deck_live_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        workspaceAggregateMode={{
          tabs: [aggTabViewer],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );
    expect(document.querySelector('.tab-context-menu')).not.toBeNull();
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).toBeNull();

    // Downgrade by removing liveSession / target vanishing closes menu
    aggView.rerender(
      <SessionTabs
        sessions={[]}
        activeSession={null}
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        workspaceAggregateMode={{
          tabs: [],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );
    expect(document.querySelector('.tab-context-menu')).toBeNull();
    aggView.unmount();

    // 3. Outgoing share flipped to incoming viewer while open in aggregated branch
    const outgoingSession: SessionInfo = {
      ...ownSession,
      sharedState: { targetKind: 'main', effectiveRole: 'viewer', status: 'active', outgoing: true },
    };
    const aggTabOutgoing: ResolvedWorkspaceAggregateTab = {
      ...aggTabOwn,
      liveSession: outgoingSession,
      sharedState: outgoingSession.sharedState,
    };
    const outgoingView = render(
      <SessionTabs
        sessions={[outgoingSession]}
        activeSession="deck_live_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        workspaceAggregateMode={{
          tabs: [aggTabOutgoing],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Live Agg Tab/i }));
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).not.toBeNull();

    outgoingView.rerender(
      <SessionTabs
        sessions={[viewerSession]}
        activeSession="deck_live_brain"
        sessionsLoaded
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        workspaceAggregateMode={{
          tabs: [aggTabViewer],
          activeServerId: 'srv-1',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );
    expect(document.querySelector('[data-testid="tab-ctx-copy-send-command"]')).toBeNull();
    outgoingView.unmount();

    // 4. SubSessionBar context menu: open while owner, downgrade sharedSubSessionStates to viewer
    const subLive = makeSub({ id: 'sub-live', sessionName: 'deck_sub_live_1', label: 'Live Sub' });
    const subView = render(
      <SubSessionBar
        subSessions={[subLive]}
        openIds={new Set()}
        desktopLayout="horizontal"
        collapsed
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRenameSubSession={vi.fn()}
        ws={null}
        connected
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    fireEvent.contextMenu(subView.container.querySelector('[data-sub-id="sub-live"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="subsession-context-copy-send-command"]')).not.toBeNull();

    subView.rerender(
      <SubSessionBar
        subSessions={[subLive]}
        sharedSubSessionStates={new Map([
          ['sub-live', { targetKind: 'subsession' as const, effectiveRole: 'viewer' as const, status: 'active' as const }],
        ])}
        openIds={new Set()}
        desktopLayout="horizontal"
        collapsed
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRenameSubSession={vi.fn()}
        ws={null}
        connected
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );
    expect(document.body.querySelector('[data-testid="subsession-context-copy-send-command"]')).toBeNull();
  });
});
