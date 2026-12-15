/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { SessionControls } from '../../src/components/SessionControls.js';
import {
  QuickInputPanel,
  __resetQuickDataForTests,
  useQuickData,
  type QuickData,
} from '../../src/components/QuickInputPanel.js';
import type { SessionInfo } from '../../src/types.js';

const fetchSupervisorDefaultsMock = vi.fn().mockResolvedValue(null);
const patchSessionSupervisionMock = vi.fn().mockResolvedValue(null);
const apiFetchMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => {
      if (key === 'session.supervision.quickLabel') return 'Auto';
      if (key === 'session.supervision.quickTitle') return 'Auto mode';
      if (key === 'session.settings') return 'Settings';
      if (key === 'session.supervision.settingsTitle') return 'Supervision settings';
      if (key === 'session.actions') return 'Actions';
      return key.split('.').at(-1) ?? key;
    },
  }),
}));

vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
  fetchSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: (...args: unknown[]) => patchSessionSupervisionMock(...args),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_serverId: string, _sessionName: string, value: unknown) => value),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  uploadFile: vi.fn(),
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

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

function sharedSession(
  role: 'participant' | 'viewer',
  targetKind: 'server' | 'main' = 'main',
  supervisionMode: 'off' | 'supervised_audit' = 'supervised_audit',
): SessionInfo {
  return {
    name: 'deck_shared_brain',
    project: 'shared-project',
    role: 'brain',
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    state: 'idle',
    supervisionMode,
    sharedState: { targetKind, effectiveRole: role, status: 'active' },
  } as SessionInfo;
}

function renderControls(role: 'participant' | 'viewer', onSettings: (intent?: { surface?: string }) => void) {
  return render(
    <SessionControls
      ws={makeWs() as never}
      connected
      serverId="server-shared"
      activeSession={sharedSession(role)}
      quickData={quickData}
      onSettings={onSettings}
    />,
  );
}

describe('SessionControls shared participant settings entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchSupervisorDefaultsMock.mockResolvedValue(null);
    patchSessionSupervisionMock.mockResolvedValue(null);
  });

  afterEach(() => cleanup());

  it('opens the owner settings surface from the Auto dropdown for an active participant', () => {
    const onSettings = vi.fn();
    renderControls('participant', onSettings);

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    const autoMenu = document.querySelector('.menu-dropdown-auto') as HTMLElement;
    const settings = within(autoMenu).getByRole('button', { name: 'Supervision settings' });
    fireEvent.click(settings);

    expect(onSettings).toHaveBeenCalledWith({ surface: 'supervision' });
  });

  it('lets an active participant change the mode, because a participant drives the session', async () => {
    renderControls('participant', vi.fn());

    const auto = screen.getByRole('button', { name: 'Auto' });
    expect(auto.textContent).toContain('quickAuditLabel');
    fireEvent.click(auto);

    const menu = document.querySelector('.menu-dropdown-auto') as HTMLElement;
    expect(within(menu).getByTestId('peer-audit-menu-item')).toBeTruthy();
    const options = within(menu).getAllByRole('button').filter(
      (button) => button.textContent !== 'Supervision settings' && button.getAttribute('data-testid') !== 'peer-audit-menu-item',
    );
    expect(options).toHaveLength(2);
    for (const option of options) {
      expect((option as HTMLButtonElement).disabled).toBe(false);
    }

    // The projected share row contains no owner transport config. The client
    // therefore sends only the requested mode; the server merges it into the
    // existing owner-authoritative snapshot.
    fireEvent.click(options[0]!);
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'server-shared',
      'deck_shared_brain',
      { mode: 'off' },
    ));
  });

  it('never offers the control to a viewer', () => {
    renderControls('viewer', vi.fn());
    expect(screen.queryByRole('button', { name: 'Auto' })).toBeNull();
  });

  it('opens supervision settings when enabling without any owner defaults configured', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('participant', 'main', 'off')}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(within(document.querySelector('.menu-dropdown-auto') as HTMLElement)
      .getByRole('button', { name: /supervised_audit/i }));

    // A participant may now author a fresh configuration, but only once the
    // owner's account-level runtime defaults are known. With none configured
    // yet (mocked null), the toggle sends the caller to Settings instead of
    // persisting a mode-only patch the server would reject as incomplete.
    await waitFor(() => expect(fetchSupervisorDefaultsMock).toHaveBeenCalledWith('server-shared', 'deck_shared_brain'));
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith({ surface: 'supervision', supervisionMode: 'supervised_audit' }));
    expect(patchSessionSupervisionMock).not.toHaveBeenCalled();
  });

  it('enables audit for a share participant by authoring the owner account defaults', async () => {
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.6-sol',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
      maxAutoContinueStreak: 2,
      maxAutoContinueTotal: 0,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6-sol',
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.6-sol',
          }],
          controls: {},
        },
        economyTaskPool: { configs: [], controls: {} },
      },
    });
    render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('participant', 'main', 'off')}
        quickData={quickData}
        onSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(within(document.querySelector('.menu-dropdown-auto') as HTMLElement)
      .getByRole('button', { name: /supervised_audit/i }));

    // A participant authoring from scratch sends the full owner-default
    // runtime config the server needs to validate and persist a new snapshot
    // -- not just the bare mode the mode-only merge path used to send.
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'server-shared',
      'deck_shared_brain',
      expect.objectContaining({
        mode: 'supervised_audit',
        backend: 'codex-sdk',
        model: 'gpt-5.6-sol',
      }),
    ));
  });

  it('keeps stop restricted for a session share but exposes it for a server-share participant', () => {
    const view = renderControls('participant', vi.fn());
    fireEvent.click(screen.getByTitle('Actions'));
    expect(within(document.querySelector('.session-actions-menu') as HTMLElement)
      .queryByRole('button', { name: /stop_plain/i })).toBeNull();

    view.unmount();
    const serverView = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('participant', 'server')}
        quickData={quickData}
        onSettings={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    expect(within(document.querySelector('.session-actions-menu') as HTMLElement)
      .getByRole('button', { name: /stop_plain/i })).toBeDefined();
    serverView.unmount();
  });

  it('offers independent session and supervision settings from the session action menu', () => {
    const onSettings = vi.fn();
    renderControls('participant', onSettings);

    fireEvent.click(screen.getByTitle('Actions'));
    const actionMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    const settings = within(actionMenu).getByRole('button', { name: 'Settings' });
    fireEvent.click(settings);
    expect(onSettings).toHaveBeenLastCalledWith({ surface: 'session' });

    fireEvent.click(screen.getByTitle('Actions'));
    const reopenedMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    fireEvent.click(within(reopenedMenu).getByRole('button', { name: 'Supervision settings' }));

    expect(onSettings).toHaveBeenLastCalledWith({ surface: 'supervision' });
    expect(onSettings).toHaveBeenCalledTimes(2);
  });

  it('keeps both independent settings entries available in the mobile action menu', () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      const onSettings = vi.fn();
      renderControls('participant', onSettings);
      fireEvent.click(screen.getByTitle('Actions'));
      const actionMenu = document.querySelector('.session-actions-menu') as HTMLElement;
      fireEvent.click(within(actionMenu).getByRole('button', { name: 'Supervision settings' }));
      expect(onSettings).toHaveBeenCalledWith({ surface: 'supervision' });
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('opens the independent supervision surface from a sub-session action menu', () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={{
          ...sharedSession('participant'),
          name: 'deck_sub_worker',
          role: 'worker',
        } as SessionInfo}
        subSessionId="sub-1"
        onSubStop={vi.fn()}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const actionMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    fireEvent.click(within(actionMenu).getByRole('button', { name: 'Supervision settings' }));
    expect(onSettings).toHaveBeenCalledWith({ surface: 'supervision' });
  });

  it('keeps toolbar workflow controls hidden while keeping Supervision settings in the action menu when subSessionId and hideWorkflowControls are both set', () => {
    const onSettings = vi.fn();
    const view = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={{
          ...sharedSession('participant'),
          name: 'deck_sub_worker',
          role: 'worker',
        } as SessionInfo}
        subSessionId="sub-1"
        hideWorkflowControls
        onSubStop={vi.fn()}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    expect(view.container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
    expect((view.container.querySelector('[data-testid="quick-skills-btn"]') as HTMLButtonElement).disabled).toBe(false);
    expect(view.container.querySelector('.shortcut-btn-auto')).toBeNull();

    fireEvent.click(screen.getByTitle('Actions'));
    const actionMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    fireEvent.click(within(actionMenu).getByRole('button', { name: 'Supervision settings' }));
    expect(onSettings).toHaveBeenCalledWith({ surface: 'supervision' });

    view.rerender(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={{
          ...sharedSession('viewer'),
          name: 'deck_sub_worker',
          role: 'worker',
        } as SessionInfo}
        subSessionId="sub-1"
        hideWorkflowControls
        onSubStop={vi.fn()}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const viewerMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(viewerMenu).not.toBeNull();
    expect((view.container.querySelector('[data-testid="quick-skills-btn"]') as HTMLButtonElement).disabled).toBe(true);
    expect(within(viewerMenu).queryByRole('button', { name: 'Supervision settings' })).toBeNull();
    expect(within(viewerMenu).queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(within(viewerMenu).queryByTestId('peer-audit-menu-item')).toBeNull();
    view.unmount();

    const shellView = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={{
          ...sharedSession('participant'),
          name: 'deck_sub_shell',
          role: 'worker',
          agentType: 'shell',
          runtimeType: 'process',
        } as SessionInfo}
        subSessionId="sub-1"
        hideWorkflowControls
        onSubStop={vi.fn()}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const shellMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(shellMenu).not.toBeNull();
    expect(within(shellMenu).queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(within(shellMenu).queryByRole('button', { name: 'Supervision settings' })).toBeNull();
    shellView.unmount();

    render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={{
          ...sharedSession('participant'),
          name: 'deck_sub_proc',
          role: 'worker',
          agentType: 'claude-code',
          runtimeType: 'process',
        } as SessionInfo}
        subSessionId="sub-1"
        hideWorkflowControls
        onSubStop={vi.fn()}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const procMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(procMenu).not.toBeNull();
    expect(within(procMenu).getByRole('button', { name: 'Settings' })).toBeDefined();
    expect(within(procMenu).queryByRole('button', { name: 'Supervision settings' })).toBeNull();
  });

  it('removes both settings entries when an open participant surface is downgraded to viewer', () => {
    const onSettings = vi.fn();
    const view = renderControls('participant', onSettings);

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    expect(within(document.querySelector('.menu-dropdown-auto') as HTMLElement)
      .getByRole('button', { name: 'Supervision settings' })).toBeDefined();
    view.rerender(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('viewer')}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();

    view.rerender(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('participant')}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByTitle('Actions'));
    expect(within(document.querySelector('.session-actions-menu') as HTMLElement)
      .getByRole('button', { name: 'Settings' })).toBeDefined();
    expect(within(document.querySelector('.session-actions-menu') as HTMLElement)
      .getByRole('button', { name: 'Supervision settings' })).toBeDefined();

    view.rerender(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('viewer')}
        quickData={quickData}
        onSettings={onSettings}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('shows group clone menu when a whole-server participant views a group with shell/script members while hiding it for tab-scoped shares', () => {
    const serverParticipant = {
      name: 'deck_proj_brain',
      project: 'proj',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      userCreated: true,
      sharedState: {
        targetKind: 'server',
        effectiveRole: 'participant',
        status: 'active',
        outgoing: false,
      },
    } as SessionInfo;

    const mixedView = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={serverParticipant}
        subSessions={[
          { sessionName: 'deck_sub_sh1', type: 'shell', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={quickData}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const mixedMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(mixedMenu).getByRole('button', { name: 'menu' })).toBeDefined();
    mixedView.unmount();

    const tabParticipantView = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={sharedSession('participant')}
        subSessions={[
          { sessionName: 'deck_sub_sh1', type: 'shell', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={quickData}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const tabParticipantMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(tabParticipantMenu).queryByRole('button', { name: 'menu' })).toBeNull();
    tabParticipantView.unmount();

    const stoppedShellView = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={serverParticipant}
        subSessions={[
          { sessionName: 'deck_sub_shstop', type: 'shell', state: 'stopped', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_llm1', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' },
        ]}
        quickData={quickData}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const stoppedShellMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(stoppedShellMenu).getByRole('button', { name: 'menu' })).toBeDefined();
    stoppedShellView.unmount();

    const llmView = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-shared"
        activeSession={serverParticipant}
        subSessions={[
          { sessionName: 'deck_sub_llm1', type: 'codex-sdk', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={quickData}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const llmMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(llmMenu).getByRole('button', { name: 'menu' })).toBeDefined();
    llmView.unmount();

    render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="server-owner"
        activeSession={{
          name: 'deck_proj_brain',
          project: 'proj',
          role: 'brain',
          agentType: 'claude-code-sdk',
          runtimeType: 'transport',
          userCreated: true,
        } as SessionInfo}
        subSessions={[
          { sessionName: 'deck_sub_sh1', type: 'shell', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={quickData}
      />,
    );
    fireEvent.click(screen.getByTitle('Actions'));
    const ownerMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(ownerMenu).getByRole('button', { name: 'menu' })).toBeDefined();
  });

  it('persists shared-participant composer send under canonical sessionName and projects it in another device QuickInputPanel', async () => {
    __resetQuickDataForTests();
    let persistedQuickData: QuickData = {
      history: [],
      sessionHistory: {},
      commands: [],
      phrases: [],
    };
    const putPayloads: QuickData[] = [];

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        return Promise.resolve({ data: persistedQuickData, version: 'v1:shared-init' });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData };
        persistedQuickData = parsed.data;
        putPayloads.push(parsed.data);
        return Promise.resolve({ ok: true, version: 'v1:shared-saved' });
      }
      return Promise.resolve({ aliases: [] });
    });

    const sharedParticipantTarget: SessionInfo = {
      name: 'deck_owner_sub_canonical_42',
      label: 'Shared Alias Label',
      project: 'alias-project-id',
      role: 'w1',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'idle',
      sharedState: {
        targetKind: 'subsession',
        scopeLabel: 'Share Target Alias',
        effectiveRole: 'participant',
        status: 'active',
      },
    };

    const ws = makeWs();
    function DeviceASharedParticipant() {
      const realQuick = useQuickData();
      return (
        <SessionControls
          ws={ws as never}
          connected
          serverId="server-shared"
          activeSession={sharedParticipantTarget}
          subSessions={[]}
          quickData={realQuick}
        />
      );
    }

    vi.useFakeTimers();
    try {
      const viewA = render(<DeviceASharedParticipant />);
      await Promise.resolve();
      await Promise.resolve();

      const input = screen.getByRole('textbox');
      input.textContent = 'shared participant canonical prompt';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: 'send' }));

      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_owner_sub_canonical_42',
        text: 'shared participant canonical prompt',
      }));

      await vi.advanceTimersByTimeAsync(2100);
      expect(putPayloads).toHaveLength(1);
      expect(Object.keys(putPayloads[0]!.sessionHistory)).toEqual(['deck_owner_sub_canonical_42']);
      expect(putPayloads[0]!.sessionHistory['deck_owner_sub_canonical_42']).toEqual(['shared participant canonical prompt']);
      viewA.unmount();

      // Simulate Device B fresh load fetching from server and projecting the same canonical sessionName
      __resetQuickDataForTests();
      function DeviceBQuickPanel() {
        const realQuick = useQuickData();
        return (
          <QuickInputPanel
            open={true}
            onClose={vi.fn()}
            onSelect={vi.fn()}
            onSend={vi.fn()}
            agentType="claude-code-sdk"
            sessionName="deck_owner_sub_canonical_42"
            data={realQuick.data}
            loaded={realQuick.loaded}
            onAddCommand={realQuick.addCommand}
            onAddPhrase={realQuick.addPhrase}
            onRemoveCommand={realQuick.removeCommand}
            onRemovePhrase={realQuick.removePhrase}
            onRemoveHistory={realQuick.removeHistory}
            onRemoveSessionHistory={realQuick.removeSessionHistory}
            onClearHistory={realQuick.clearHistory}
            onClearSessionHistory={realQuick.clearSessionHistory}
          />
        );
      }

      render(<DeviceBQuickPanel />);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(screen.getByText('shared participant canonical prompt')).toBeTruthy();
    } finally {
      vi.useRealTimers();
      __resetQuickDataForTests();
    }
  });
});
