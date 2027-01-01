/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { h } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key.split('.').pop() ?? key,
  }),
}));

import { AtPicker } from '../../src/components/AtPicker.js';

const getUserPrefMock = vi.fn();
const saveUserPrefMock = vi.fn();

vi.mock('../../src/api.js', () => ({
  getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
}));

const listAgentSkillsMock = vi.fn();
vi.mock('../../src/api/agent-skills.js', () => ({
  listAgentSkills: (...args: unknown[]) => listAgentSkillsMock(...args),
}));

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function PressKeyDuringOpeningLayout({ keyName }: { keyName: string }) {
  useLayoutEffect(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: keyName,
      bubbles: true,
      cancelable: true,
    }));
  }, [keyName]);
  return null;
}

describe('AtPicker', () => {
  beforeEach(() => {
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
    listAgentSkillsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function pickerWithQuery(
    query: string,
    options: { serverId?: string; projectDir?: string; sessionName?: string; onSelectSkill?: (skill: unknown) => void } = {},
  ) {
    const wsClient = {
      connected: true,
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    };
    return (
      <AtPicker
        query={query}
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_worker1', label: 'Worker 1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_worker2', label: 'Worker 2', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_other9', label: 'Other 9', agentType: 'codex', state: 'idle', parentSession: 'deck_other_brain' },
          { name: 'deck_other_brain', agentType: 'claude-code', state: 'idle', parentSession: null },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir={options.projectDir ?? '/tmp/proj'}
        sessionName={options.sessionName}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectSkill={options.onSelectSkill as never}
        serverId={options.serverId}
        onClose={vi.fn()}
        visible
      />
    );
  }

  function renderPicker(query = '') {
    return render(pickerWithQuery(query));
  }

  it('defaults focus to quick-collab strip while keeping files and legacy Sub-window categories visible', () => {
    renderPicker();

    const quickRow = screen.getByTestId('at-picker-quick-collab-row');
    const addBtn = screen.getByTestId('at-picker-quick-add-btn');
    const filesLabel = screen.getByText('files');
    const agentsLabel = screen.getByText('agents');
    expect(quickRow).toBeDefined();
    expect(addBtn.getAttribute('data-quick-hl')).toBe('true');
    expect(filesLabel).toBeDefined();
    expect(agentsLabel).toBeDefined();
    expect(filesLabel.closest('div')?.getAttribute('data-hl')).toBeNull();
    expect(agentsLabel.closest('div')?.getAttribute('data-hl')).toBeNull();
    expect(screen.getByText('search_project_files')).toBeDefined();
    expect(screen.getByText('delegate_to_agent')).toBeDefined();
  });

  it('does not handle picker keyboard shortcuts while IME composition is active', () => {
    renderPicker();

    const addBtn = screen.getByTestId('at-picker-quick-add-btn');
    const filesLabel = screen.getByText('files');

    fireEvent.keyDown(document, { key: 'ArrowDown', isComposing: true, keyCode: 229 });

    expect(addBtn.getAttribute('data-quick-hl')).toBe('true');
    expect(filesLabel.closest('div')?.getAttribute('data-hl')).toBeNull();
  });

  it('keeps one synchronous keyboard listener while rapid navigation updates the highlight', () => {
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    try {
      renderPicker();

      // ArrowDown moves from top quick-collab strip into files(0), then team(1), then agents(2)
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      fireEvent.keyDown(document, { key: 'Enter' });

      expect(screen.getByText('proj')).toBeDefined();
      expect(addSpy.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(1);

      cleanup();
      expect(removeSpy.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(1);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it.each([
    ['ArrowDown', 'files'],
    ['ArrowUp', '🌐'],
  ])('applies the first %s pressed immediately after the picker mounts', (keyName, highlightedText) => {
    const wsClient = {
      connected: true,
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    };

    const { container } = render(
      <>
        <AtPicker
          query=""
          sessions={[]}
          rootSession="deck_proj_brain"
          wsClient={wsClient as any}
          projectDir="/tmp/proj"
          onSelectFile={vi.fn()}
          onSelectAgent={vi.fn()}
          onSelectDelegateAgent={vi.fn()}
          onClose={vi.fn()}
          visible
        />
        <PressKeyDuringOpeningLayout keyName={keyName} />
      </>,
    );

    expect(container.querySelector('[data-hl="true"]')?.textContent).toContain(highlightedText);
  });

  it('opens quick-collab manager when Enter is pressed on default empty quick-collab strip', () => {
    const wsClient = {
      connected: true,
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    };
    const onOpenQuickCollabManager = vi.fn();

    render(
      <>
        <AtPicker
          query=""
          sessions={[]}
          rootSession="deck_proj_brain"
          wsClient={wsClient as any}
          projectDir="/tmp/proj"
          onSelectFile={vi.fn()}
          onSelectAgent={vi.fn()}
          onSelectDelegateAgent={vi.fn()}
          onOpenQuickCollabManager={onOpenQuickCollabManager}
          onClose={vi.fn()}
          visible
        />
        <PressKeyDuringOpeningLayout keyName="Enter" />
      </>,
    );

    expect(onOpenQuickCollabManager).toHaveBeenCalledTimes(1);
  });

  it('shows the current session but greys it out (cannot delegate to self)', () => {
    renderPicker();

    fireEvent.click(screen.getByText('agents'));

    // The active session ("proj", isSelf) stays visible but disabled — a greyed
    // row is clearer than silently dropping it, and it must be non-selectable.
    expect(screen.getByText('proj')).toBeDefined();
    expect(screen.getByText('proj').closest('div')?.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('Worker 1')).toBeDefined();
    expect(screen.getByText('Worker 2')).toBeDefined();
    expect(screen.queryByText('Other 9')).toBeNull();
  });

  it('keeps a long @ agent list visible, wraps, and skips the disabled self row', async () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          ...Array.from({ length: 10 }, (_, index) => ({
            name: `deck_sub_worker${index + 1}`,
            label: `Worker ${index + 1}`,
            agentType: 'codex',
            state: 'idle',
            parentSession: 'deck_proj_brain',
          })),
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible
      />,
    );
    fireEvent.click(screen.getByText('agents'));

    const target = screen.getByText('Worker 9').closest('div') as HTMLElement;
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;
    for (let index = 0; index < 8; index += 1) fireEvent.keyDown(document, { key: 'ArrowDown' });

    await waitFor(() => expect(target.getAttribute('data-hl')).toBe('true'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    fireEvent.keyDown(document, { key: 'Home' });
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(screen.getByText('Worker 10').closest('div')?.getAttribute('data-hl')).toBe('true');
    expect(screen.getByText('proj').closest('div')?.getAttribute('data-hl')).toBeNull();
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(screen.getByText('Worker 1').closest('div')?.getAttribute('data-hl')).toBe('true');
  });

  it('agents step includes SDK transport agents and keeps shell/script out', () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    const onSelectDelegateAgent = vi.fn();

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_worker1', label: 'Worker 1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_shell', label: 'Shell', agentType: 'shell', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_transport', label: 'Transport', agentType: 'codex-sdk', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_stopped', label: 'Stopped', agentType: 'gemini', state: 'stopped', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={onSelectDelegateAgent}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('agents'));

    expect(screen.getByText('Worker 1')).toBeDefined();
    expect(screen.getByText('proj').closest('div')?.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('Shell')).toBeNull();
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onSelectDelegateAgent).toHaveBeenCalledWith('deck_sub_worker1');
    onSelectDelegateAgent.mockClear();
    fireEvent.click(screen.getByText('Transport'));
    expect(onSelectDelegateAgent).toHaveBeenCalledWith('deck_sub_transport');
    expect(screen.getByText('Stopped')).toBeDefined();
    expect(screen.queryByText('All Agents')).toBeNull();
  });

  it('team step shows only combo rows and launches the selected combo', () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    const onSelectAgent = vi.fn();
    const onSelectAllConfig = vi.fn();
    const onLaunchTeam = vi.fn();
    const config = {
      sessions: {
        'deck_sub_w1': { enabled: true, mode: 'audit' },
        'deck_sub_w2': { enabled: true, mode: 'review' },
      },
      rounds: 2,
    };

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_w1', label: 'W1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_w2', label: 'W2', agentType: 'gemini', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={onSelectAgent}
        onSelectDelegateAgent={vi.fn()}
        onSelectAllConfig={onSelectAllConfig}
        onLaunchTeam={onLaunchTeam}
        p2pConfig={config}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('team'));

    expect(screen.queryByText((_, el) => el?.textContent?.includes('all_label') ?? false)).toBeNull();
    expect(screen.queryByText((_, el) => el?.textContent?.includes('all_plus') ?? false)).toBeNull();
    expect(screen.queryByText((_, el) => el?.textContent?.includes('All Agents') ?? false)).toBeNull();

    fireEvent.click(screen.getByText('audit › review › plan', { selector: 'span' }));
    expect(onLaunchTeam).toHaveBeenCalled();
    expect(onSelectAllConfig).not.toHaveBeenCalled();
    expect(onSelectAgent).not.toHaveBeenCalled();
  });

  it('Escape from agents step returns to category chooser', () => {
    renderPicker();

    fireEvent.click(screen.getByText('agents'));
    expect(screen.getByText('proj')).toBeDefined();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.getByText('files')).toBeDefined();
    expect(screen.getByText('agents')).toBeDefined();
  });

  it('consumes Escape before the chat input can handle it', () => {
    const targetKeyDown = vi.fn();
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };

    render(
      <div>
        <input aria-label="chat input" onKeyDown={targetKeyDown} />
        <AtPicker
          query=""
          sessions={[
            { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null },
            { name: 'deck_sub_worker1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          ]}
          rootSession="deck_proj_brain"
          wsClient={wsClient as any}
          projectDir="/tmp/proj"
          onSelectFile={vi.fn()}
          onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
          onClose={vi.fn()}
          visible
        />
      </div>,
    );

    fireEvent.click(screen.getByText('agents'));
    fireEvent.keyDown(screen.getByLabelText('chat input'), { key: 'Escape' });

    expect(targetKeyDown).not.toHaveBeenCalled();
    expect(screen.getByText('files')).toBeDefined();
    expect(screen.getByText('agents')).toBeDefined();
  });

  it('with p2pConfig, individual agents list shows ALL agents (config only affects @@all)', () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_w1', label: 'W1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_w2', label: 'W2', agentType: 'gemini', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_w3', label: 'W3', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        p2pConfig={{
          sessions: {
            'deck_sub_w1': { enabled: true, mode: 'audit' },
            'deck_sub_w2': { enabled: false, mode: 'review' },
            'deck_sub_w3': { enabled: true, mode: 'discuss' },
          },
          rounds: 1,
        }}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('agents'));

    // All agents visible regardless of config enabled state
    expect(screen.getByText('W1')).toBeDefined();
    expect(screen.getByText('W2')).toBeDefined();
    expect(screen.getByText('W3')).toBeDefined();
  });

  it('with p2pConfig, agents not in config are still shown individually', () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_w1', label: 'W1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_w2', label: 'W2', agentType: 'gemini', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        p2pConfig={{
          sessions: {
            'deck_sub_w1': { enabled: true, mode: 'audit' },
            // w2 NOT in config — still shown individually
          },
          rounds: 1,
        }}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('agents'));

    expect(screen.getByText('W1')).toBeDefined();
    expect(screen.getByText('W2')).toBeDefined();
  });

  it('shows localized empty-state labels in agents step', () => {
    const wsClient = {
      connected: true,
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    };

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_sub_other9', agentType: 'codex', state: 'idle', parentSession: 'deck_other_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('agents'));
    expect(screen.getByText('no_agents_available')).toBeDefined();
    expect(screen.getByText(/← back/i)).toBeDefined();
  });

  it('delegates immediately for a single agent without showing the P2P mode chooser', () => {
    const wsClient = {
      connected: true,
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    };
    const onSelectAgent = vi.fn();
    const onSelectDelegateAgent = vi.fn();

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null },
          { name: 'deck_sub_worker1', label: 'Worker 1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={onSelectAgent}
        onSelectDelegateAgent={onSelectDelegateAgent}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('Worker 1'));

    expect(onSelectDelegateAgent).toHaveBeenCalledWith('deck_sub_worker1');
    expect(onSelectAgent).not.toHaveBeenCalled();
    expect(screen.queryByText('Discuss')).toBeNull();
  });

  it('team keyboard launches the highlighted combo with selected rounds', () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    const onLaunchTeam = vi.fn();

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_w1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain', label: 'Cron' },
          { name: 'deck_sub_w2', agentType: 'claude-code', state: 'idle', parentSession: 'deck_proj_brain', label: 'mm0' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onLaunchTeam={onLaunchTeam}
        onClose={vi.fn()}
        visible
      />,
    );

    fireEvent.click(screen.getByText('team'));
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'Enter' });

    expect(onLaunchTeam).toHaveBeenCalledWith('audit>review>plan', 2);
  });

  it('lists saved custom combos directly in Team', async () => {
    getUserPrefMock.mockResolvedValue(JSON.stringify(['audit>discuss']));
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    const onLaunchTeam = vi.fn();

    render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_w1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain', label: 'Cron' },
          { name: 'deck_sub_w2', agentType: 'claude-code', state: 'idle', parentSession: 'deck_proj_brain', label: 'mm0' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onLaunchTeam={onLaunchTeam}
        onClose={vi.fn()}
        visible
      />,
    );

    await flush();
    fireEvent.click(screen.getByText('team'));
    fireEvent.click(screen.getByText('audit › discuss'));

    expect(onLaunchTeam).toHaveBeenCalledWith('audit>discuss', 1);
  });
  it('filters quick-collab strip inline when query is typed after @ without auto-jumping to files', () => {
    renderPicker('src/index');

    expect(screen.getByTestId('at-picker-quick-collab-row')).toBeDefined();
    expect(screen.getByText('agents')).toBeDefined();
    expect(screen.getByText('files')).toBeDefined();
  });

  it('scopes shared-session file search without exposing an absolute project path', async () => {
    const wsClient = { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    render(
      <AtPicker
        query="readme"
        sessions={[]}
        rootSession="deck_project_brain"
        wsClient={wsClient as any}
        projectDir=":session-root:"
        sessionName="deck_project_brain"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible
      />,
    );
    fireEvent.click(screen.getByText('files'));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    expect(wsClient.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'file.search',
      query: 'readme',
      projectDir: ':session-root:',
      sessionName: 'deck_project_brain',
    }));
  });

  it('still shows the chooser for a bare @ so other categories stay reachable', () => {
    renderPicker('');

    expect(screen.getByText('files')).toBeDefined();
    expect(screen.getByText('agents')).toBeDefined();
  });

  it('lists skills with source labels and selects a source-qualified entry', async () => {
    listAgentSkillsMock.mockResolvedValue([
      { name: 'writer', description: 'Concise prose', source: 'team/skills' },
    ]);
    const onSelectSkill = vi.fn();
    render(pickerWithQuery('', { serverId: 'srv1', onSelectSkill }));
    fireEvent.click(screen.getAllByText('category')[1]);
    await flush();
    expect(listAgentSkillsMock).toHaveBeenCalledWith('srv1', {
      projectDir: '/tmp/proj',
      sessionName: undefined,
    });
    expect(screen.getByText('writer')).toBeDefined();
    expect(screen.getByText('team/skills')).toBeDefined();
    fireEvent.click(screen.getByText('writer'));
    expect(onSelectSkill).toHaveBeenCalledWith(expect.objectContaining({ name: 'writer', source: 'team/skills' }));
  });

  it('refetches skills when projectDir or sessionName changes while open', async () => {
    listAgentSkillsMock.mockResolvedValue([
      { name: 'proj-skill', description: 'Skill from new project' },
    ]);
    const onSelectSkill = vi.fn();
    const { rerender } = render(pickerWithQuery('', { serverId: 'srv1', projectDir: '/tmp/proj-a', sessionName: 'deck_a_brain', onSelectSkill }));
    fireEvent.click(screen.getAllByText('category')[1]);
    await flush();
    expect(listAgentSkillsMock).toHaveBeenCalledWith('srv1', {
      projectDir: '/tmp/proj-a',
      sessionName: 'deck_a_brain',
    });

    listAgentSkillsMock.mockClear();
    rerender(pickerWithQuery('', { serverId: 'srv1', projectDir: '/tmp/proj-b', sessionName: 'deck_b_brain', onSelectSkill }));
    await flush();
    expect(listAgentSkillsMock).toHaveBeenCalledWith('srv1', {
      projectDir: '/tmp/proj-b',
      sessionName: 'deck_b_brain',
    });
  });
  it('returns to the chooser after Escape even when a filter query is still typed', () => {
    // Every back/Escape handler returns to the chooser WITHOUT clearing the
    // query. A standing "non-empty query means files" rule re-fired on the way
    // back and made the chooser unreachable once the user had typed anything.
    const { rerender } = renderPicker('');

    fireEvent.click(screen.getByText('agents'));
    expect(screen.getByText('proj')).toBeDefined();

    // The user filters inside agents — the composer forwards the query.
    rerender(pickerWithQuery('pro'));
    fireEvent.keyDown(document, { key: 'Escape' });

    // Chooser, not a file search for "bra".
    expect(screen.getByText('files')).toBeDefined();
    expect(screen.getByText('agents')).toBeDefined();
  });

  it('stays in chooser with quick-collab filter on first typed character instead of auto-entering files', () => {
    const { rerender } = renderPicker('');
    expect(screen.getByText('agents')).toBeDefined();

    rerender(pickerWithQuery('src/index'));
    expect(screen.getByText('agents')).toBeDefined();
    expect(screen.getByTestId('at-picker-quick-collab-row')).toBeDefined();
  });

  it('renders semantic <button type="button"> back buttons that prevent blur and return to chooser across all 7 sub-categories', async () => {
    const { container } = render(pickerWithQuery('', { serverId: 'srv1' }));
    // chooser has 7 options: [files(0), team(1), agents(2), aliases(3), skills(4), machines(5), servers(6)]
    const categories: Array<{ idx: number; expectedBackHighlightIdx: number }> = [
      { idx: 0, expectedBackHighlightIdx: 0 }, // files
      { idx: 1, expectedBackHighlightIdx: 1 }, // team
      { idx: 2, expectedBackHighlightIdx: 0 }, // agents
      { idx: 3, expectedBackHighlightIdx: 3 }, // aliases
      { idx: 4, expectedBackHighlightIdx: 4 }, // skills
      { idx: 5, expectedBackHighlightIdx: 5 }, // machines
      { idx: 6, expectedBackHighlightIdx: 6 }, // servers
    ];

    for (const { idx, expectedBackHighlightIdx } of categories) {
      const chooserOptions = container.querySelectorAll('[role="listbox"] > [role="option"]');
      expect(chooserOptions).toHaveLength(7);
      fireEvent.click(chooserOptions[idx] as HTMLElement);
      await flush();

      const backBtn = container.querySelector('button[type="button"]') as HTMLButtonElement | null;
      expect(backBtn).not.toBeNull();
      expect(backBtn?.textContent).toContain('← back');
      expect(backBtn?.closest('[role="listbox"]')).toBeNull();

      const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      backBtn!.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);

      fireEvent.click(backBtn!);
      const restoredOptions = Array.from(container.querySelectorAll('[role="listbox"] > [role="option"]'));
      expect(restoredOptions).toHaveLength(7);
      expect(restoredOptions[expectedBackHighlightIdx]?.getAttribute('aria-selected')).toBe('true');
      expect(restoredOptions[expectedBackHighlightIdx]?.getAttribute('data-hl')).toBe('true');
    }
  });

  it('exposes valid role="listbox", role="option", and aria-selected across chooser, files, team, skills, agents, and empty states', async () => {
    listAgentSkillsMock.mockResolvedValue([
      { name: 'writer', description: 'Concise prose', source: 'team/skills' },
      { name: 'reviewer', description: 'Code review', source: 'team/skills' },
    ]);

    let wsHandler: ((msg: unknown) => void) | null = null;
    const sent: Array<Record<string, unknown>> = [];
    const wsClient = {
      connected: true,
      send: vi.fn((msg: Record<string, unknown>) => { sent.push(msg); }),
      onMessage: vi.fn((cb: (msg: unknown) => void) => {
        wsHandler = cb;
        return () => { wsHandler = null; };
      }),
    };

    const { container, rerender } = render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_worker1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
          { name: 'deck_sub_worker2', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        serverId="srv1"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectSkill={vi.fn()}
        onLaunchTeam={vi.fn()}
        onClose={vi.fn()}
        visible
      />,
    );

    // 1. Chooser: role="listbox" with default focus on quick-collab strip, ArrowDown entering categories
    const chooserListbox = container.querySelector('[role="listbox"]') as HTMLElement;
    expect(chooserListbox).not.toBeNull();
    let options = Array.from(chooserListbox.querySelectorAll(':scope > [role="option"]'));
    expect(options).toHaveLength(7);
    expect(options.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'false', 'false', 'false', 'false', 'false', 'false']);
    expect(screen.getByTestId('at-picker-quick-add-btn').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(options.map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false', 'false', 'false', 'false']);
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(options.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false', 'false', 'false', 'false']);
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(options.map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false', 'false', 'false', 'false']);

    // 2. Team: listbox wraps only combo options (not back button or footer hint)
    fireEvent.click(options[1] as HTMLElement);
    const teamListbox = container.querySelector('[role="listbox"]') as HTMLElement;
    expect(teamListbox).not.toBeNull();
    expect(teamListbox.querySelector('button')).toBeNull();
    const teamOptions = Array.from(teamListbox.querySelectorAll('[role="option"]'));
    expect(teamOptions.length).toBeGreaterThan(1);
    expect(teamOptions[0]?.getAttribute('aria-selected')).toBe('true');
    expect(teamOptions[1]?.getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(teamOptions[0]?.getAttribute('aria-selected')).toBe('false');
    expect(teamOptions[1]?.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(container.querySelector('button[type="button"]') as HTMLButtonElement);

    // 3. Agents: listbox options track aria-selected and keep disabled self row aria-disabled="true" + aria-selected="false"
    options = Array.from(container.querySelectorAll('[role="listbox"] > [role="option"]'));
    fireEvent.click(options[2] as HTMLElement);
    const agentListbox = container.querySelector('[role="listbox"]') as HTMLElement;
    const agentOptions = Array.from(agentListbox.querySelectorAll('[role="option"]'));
    expect(agentOptions).toHaveLength(3);
    expect(agentOptions[0]?.getAttribute('aria-selected')).toBe('true');
    expect(agentOptions[1]?.getAttribute('aria-selected')).toBe('false');
    expect(agentOptions[2]?.getAttribute('aria-disabled')).toBe('true');
    expect(agentOptions[2]?.getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(agentOptions[0]?.getAttribute('aria-selected')).toBe('false');
    expect(agentOptions[1]?.getAttribute('aria-selected')).toBe('true');
    expect(agentOptions[2]?.getAttribute('aria-selected')).toBe('false');
    fireEvent.click(container.querySelector('button[type="button"]') as HTMLButtonElement);

    // 4. Skills: listbox options track aria-selected
    options = Array.from(container.querySelectorAll('[role="listbox"] > [role="option"]'));
    fireEvent.click(options[4] as HTMLElement);
    await flush();
    const skillListbox = container.querySelector('[role="listbox"]') as HTMLElement;
    const skillOptions = Array.from(skillListbox.querySelectorAll('[role="option"]'));
    expect(skillOptions).toHaveLength(2);
    expect(skillOptions.map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(skillOptions.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    fireEvent.click(container.querySelector('button[type="button"]') as HTMLButtonElement);

    // 5. Empty states must NOT receive role="option" (aliases, machines, agents-empty, files-empty)
    options = Array.from(container.querySelectorAll('[role="listbox"] > [role="option"]'));
    fireEvent.click(options[3] as HTMLElement); // aliases empty
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(screen.getByText('empty').getAttribute('role')).toBeNull();
    fireEvent.click(container.querySelector('button[type="button"]') as HTMLButtonElement);

    options = Array.from(container.querySelectorAll('[role="listbox"] > [role="option"]'));
    fireEvent.click(options[5] as HTMLElement); // machines empty
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(screen.getByText('empty').getAttribute('role')).toBeNull();
    fireEvent.click(container.querySelector('button[type="button"]') as HTMLButtonElement);

    // 6. Files: empty placeholder has no role="option"; results render inside role="listbox" with aria-selected
    rerender(
      <AtPicker
        query="app"
        sessions={[]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        serverId="srv1"
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible
      />,
    );
    fireEvent.click(screen.getByText('files'));
    expect(screen.getByText('no_files_found').getAttribute('role')).toBeNull();
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    const reqId = sent.at(-1)?.requestId;
    act(() => {
      wsHandler?.({
        type: 'file.search_response',
        requestId: reqId,
        results: ['src/app.tsx', 'src/App.css'],
      });
    });

    const fileOptions = Array.from(container.querySelectorAll('[role="listbox"] > [role="option"]'));
    expect(fileOptions).toHaveLength(2);
    expect(fileOptions.map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(fileOptions.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true']);
  });

  it('allows focused Back button Enter/Space activation and Tab traversal without selecting populated options across files, team, agents, and skills', async () => {
    listAgentSkillsMock.mockResolvedValue([
      { name: 'writer', description: 'Concise prose', source: 'team/skills' },
    ]);

    let wsHandler: ((msg: unknown) => void) | null = null;
    const sent: Array<Record<string, unknown>> = [];
    const wsClient = {
      connected: true,
      send: vi.fn((msg: Record<string, unknown>) => { sent.push(msg); }),
      onMessage: vi.fn((cb: (msg: unknown) => void) => {
        wsHandler = cb;
        return () => { wsHandler = null; };
      }),
    };
    const onSelectFile = vi.fn();
    const onSelectDelegateAgent = vi.fn();
    const onSelectSkill = vi.fn();
    const onLaunchTeam = vi.fn();
    const onClose = vi.fn();

    const { container, rerender } = render(
      <AtPicker
        query=""
        sessions={[
          { name: 'deck_proj_brain', agentType: 'claude-code', state: 'idle', parentSession: null, isSelf: true },
          { name: 'deck_sub_worker1', label: 'Worker 1', agentType: 'codex', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        serverId="srv1"
        onSelectFile={onSelectFile}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={onSelectDelegateAgent}
        onSelectSkill={onSelectSkill}
        onLaunchTeam={onLaunchTeam}
        onClose={onClose}
        visible
      />,
    );

    const assertFocusedBackPreservesKeys = (expectedReturnCategory?: string) => {
      const backBtn = container.querySelector('button[type="button"][data-at-picker-back="true"]') as HTMLButtonElement;
      expect(backBtn).not.toBeNull();
      backBtn.focus();
      expect(document.activeElement).toBe(backBtn);

      for (const key of ['Enter', ' ', 'Tab', 'ArrowDown']) {
        const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        backBtn.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(false);
      }
      expect(onSelectFile).not.toHaveBeenCalled();
      expect(onSelectDelegateAgent).not.toHaveBeenCalled();
      expect(onSelectSkill).not.toHaveBeenCalled();
      expect(onLaunchTeam).not.toHaveBeenCalled();

      fireEvent.click(backBtn);
      expect(container.querySelectorAll('[role="listbox"] > [role="option"]')).toHaveLength(7);
      if (expectedReturnCategory) {
        expect(container.querySelector('[data-hl="true"]')?.textContent).toContain(expectedReturnCategory);
      }
    };

    // 1. Populated Agents
    fireEvent.click(screen.getByText('agents'));
    expect(screen.getByText('Worker 1')).toBeDefined();
    assertFocusedBackPreservesKeys('files');

    // 2. Populated Team
    fireEvent.click(screen.getByText('team'));
    assertFocusedBackPreservesKeys('team');

    // 3. Populated Skills
    fireEvent.click(screen.getAllByText('category')[1]);
    await flush();
    expect(screen.getByText('writer')).toBeDefined();
    assertFocusedBackPreservesKeys('category');

    // 4. Populated Files (click files category since typing filters quick-collab strip inline)
    rerender(
      <AtPicker
        query="app"
        sessions={[]}
        rootSession="deck_proj_brain"
        wsClient={wsClient as any}
        projectDir="/tmp/proj"
        serverId="srv1"
        onSelectFile={onSelectFile}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={onSelectDelegateAgent}
        onSelectSkill={onSelectSkill}
        onLaunchTeam={onLaunchTeam}
        onClose={onClose}
        visible
      />,
    );
    fireEvent.click(screen.getByText('files'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    const reqId = sent.at(-1)?.requestId;
    act(() => {
      wsHandler?.({
        type: 'file.search_response',
        requestId: reqId,
        results: ['src/app.tsx'],
      });
    });
    expect(screen.getByText('app.tsx')).toBeDefined();
    assertFocusedBackPreservesKeys('files');
  });

  it('uses a viewport-clamped 360px maxHeight so all 7 categories fit without scrolling', () => {
    const { container } = renderPicker();
    const picker = container.querySelector('.at-picker') as HTMLElement | null;
    expect(picker).not.toBeNull();
    expect(picker!.getAttribute('style') ?? '').toContain('min(360px, max(96px, calc(var(--vvh, var(--imcodes-ui-dvh, 100vh)) - var(--sat, 0px) - 120px)))');
    expect(picker!.getAttribute('style') ?? '').not.toContain('280');
    expect(picker!.style.overflowY).toBe('auto');
    expect(picker!.querySelectorAll(':scope > [role="option"]')).toHaveLength(7);
    expect(picker!.querySelector('[data-testid="at-picker-quick-collab-row"]')).not.toBeNull();
  });

  it('expands quick-collab + button with cross-project/session/server label when empty, stays compact when populated, and has 7-locale parity', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');

    // Empty state: expanded pill with explanatory label and updated aria/title
    const { unmount } = renderPicker();
    const emptyAddBtn = screen.getByTestId('at-picker-quick-add-btn');
    expect(emptyAddBtn.classList.contains('is-expanded')).toBe(true);
    expect(emptyAddBtn.getAttribute('aria-label')).toBe('picker_add_aria');
    expect(emptyAddBtn.getAttribute('title')).toBe('picker_add_aria');
    expect(emptyAddBtn.querySelector('.quick-collab-strip-add-plus')?.textContent).toBe('+');
    expect(emptyAddBtn.querySelector('.quick-collab-strip-add-label')?.textContent).toBe('picker_add_empty_label');
    // Keyboard navigation still enters lower categories cleanly from empty expanded button
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(emptyAddBtn.getAttribute('data-quick-hl')).toBeNull();
    unmount();

    // Populated state: compact + circle without inline label, retains descriptive aria/title
    render(
      <AtPicker
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={{ connected: true, send: vi.fn(), onMessage: () => () => {} } as any}
        quickCollabAgents={[
          {
            id: 'qca_1',
            ownerUserId: 'u1',
            serverId: 'srv-1',
            serverName: 'Server 1',
            targetKind: 'main',
            targetSessionKey: 'deck_alpha_brain',
            displayName: 'Alpha',
            effectiveAlias: 'Alpha',
            alias: 'Alpha',
            source: 'user',
            missing: false,
            online: true,
            wakeOnMention: false,
            createdAt: 1,
            updatedAt: 1,
          } as any,
        ]}
        onSelectQuickCollabAgent={vi.fn()}
        onOpenQuickCollabManager={vi.fn()}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible={true}
      />,
    );
    const compactAddBtn = screen.getByTestId('at-picker-quick-add-btn');
    expect(compactAddBtn.classList.contains('is-expanded')).toBe(false);
    expect(compactAddBtn.querySelector('.quick-collab-strip-add-plus')?.textContent).toBe('+');
    expect(compactAddBtn.querySelector('.quick-collab-strip-add-label')).toBeNull();
    expect(compactAddBtn.getAttribute('aria-label')).toBe('picker_add_aria');
    expect(compactAddBtn.getAttribute('title')).toBe('picker_add_aria');

    // 7-locale parity check
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    for (const locale of locales) {
      const jsonPath = path.resolve(__dirname, `../../src/i18n/locales/${locale}.json`);
      const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
        quick_collab?: Record<string, string>;
      };
      expect(typeof data.quick_collab?.picker_add_empty_label, `${locale} picker_add_empty_label`).toBe('string');
      expect((data.quick_collab?.picker_add_empty_label ?? '').length, `${locale} non-empty label`).toBeGreaterThan(5);
      expect(typeof data.quick_collab?.picker_add_aria, `${locale} picker_add_aria`).toBe('string');
      expect((data.quick_collab?.picker_add_aria ?? '').length, `${locale} non-empty aria`).toBeGreaterThan(5);
    }
  });
});
