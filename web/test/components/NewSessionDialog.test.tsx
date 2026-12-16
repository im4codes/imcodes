/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/preact';
import { GIT_REMOTE_CLONE_CAPABILITY_V1 } from '../../../shared/git-remote-url.js';
import { CODEX_MODEL_IDS, selectLatestCodexSolModel } from '../../../src/shared/models/options.js';
import { AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';
import { __clearTransportModelCacheForTests } from '../../src/hooks/useTransportModels.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../../shared/hermes-agent.js';
import { DOUBAO_CLI_PROVIDER_ID } from '../../../shared/doubao-cli.js';
import { TRAE_CLI_PROVIDER_ID } from '../../../shared/trae-cli.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '../../../shared/agent-types.js';
import { AGENT_AVAILABILITY_MSG, AGENT_INSTALL_STAGE, AGENT_INSTALL_STATUS } from '../../../shared/agent-availability.js';
import { sanitizeProjectName } from '../../../shared/sanitize-project-name.js';
import { buildReadableProjectDir } from '../../src/util/project-dir-slug.js';

const {
  fetchSessionIdentityProfileMock,
  saveSessionIdentityProfileMock,
  clearSessionIdentityProfileMock,
} = vi.hoisted(() => ({
  fetchSessionIdentityProfileMock: vi.fn(async () => null),
  saveSessionIdentityProfileMock: vi.fn(),
  clearSessionIdentityProfileMock: vi.fn(),
}));

vi.mock('../../src/api.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/api.js')>(),
  fetchSessionIdentityProfile: (...args: unknown[]) => fetchSessionIdentityProfileMock(...args),
  saveSessionIdentityProfile: (...args: unknown[]) => saveSessionIdentityProfileMock(...args),
  clearSessionIdentityProfile: (...args: unknown[]) => clearSessionIdentityProfileMock(...args),
}));

vi.mock('../../src/session-identity-refresh.js', () => ({
  requestSessionIdentityRefresh: vi.fn(async () => {}),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, _opts?: Record<string, unknown>) => {
      if (key === 'session.agentGroup.transport_sdk') return 'SDK';
      if (key === 'session.agentGroup.cli_process') return 'CLI';
      // Return last segment of key as simple translation
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
  }),
}));

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: (props: {
    mode?: string;
    onConfirm?: (paths: string[], preview?: unknown) => void;
    onDirectoryCreated?: (path: string) => void;
  }) => (
    <div data-testid="mock-file-browser">
      <button onClick={() => props.onConfirm?.(['/home/user/selected'])}>mock-select-dir</button>
      {props.mode === 'file-single' && <button onClick={() => props.onConfirm?.(
        ['/home/user/agent-identity.md'],
        { status: 'ok', path: '/home/user/agent-identity.md', content: 'Identity loaded from a selected file.' },
      )}>mock-select-identity-file</button>}
      <button onClick={() => props.onDirectoryCreated?.('/home/user/new-project')}>mock-create-folder</button>
    </div>
  ),
}));

import { NewSessionDialog, PROJECT_DIR_LIST_TIMEOUT_MS } from '../../src/components/NewSessionDialog.js';

const makeWs = () => {
  const handlers = new Set<(msg: unknown) => void>();
  return {
    sendSessionCommand: vi.fn(),
    send: vi.fn(),
    requestSessionList: vi.fn(),
    connected: true,
    onMessage: vi.fn((handler: (msg: unknown) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    emit: (msg: unknown) => {
      handlers.forEach((handler) => handler(msg));
    },
    subSessionDetectShells: vi.fn(),
    detectAgents: vi.fn(),
    installAgent: vi.fn(),
    getDaemonCapabilitySnapshot: vi.fn(() => ({
      daemonId: 'daemon-test',
      capabilities: [GIT_REMOTE_CLONE_CAPABILITY_V1],
      helloEpoch: 1,
      sentAt: Date.now(),
      observedAt: Date.now(),
    })),
    isDaemonCapabilityStale: vi.fn(() => false),
  };
};

function getAgentButton(agentType: string): HTMLButtonElement {
  const button = document.querySelector(`[data-agent-type="${agentType}"]`) as HTMLButtonElement | null;
  if (!button) throw new Error(`missing agent card: ${agentType}`);
  return button;
}

function selectAgent(agentType: string): void {
  fireEvent.click(getAgentButton(agentType));
}

describe('NewSessionDialog', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __clearTransportModelCacheForTests();
  });

  it('renders project name input', () => {
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    expect(screen.getByPlaceholderText('my-project')).toBeDefined();
  });

  it('renders working directory input', () => {
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    expect(screen.getByPlaceholderText('~/.imcodes/projects/my-project')).toBeDefined();
  });

  it('renders one user/project/pair/session identity editor while creating a session', async () => {
    render(<NewSessionDialog serverId="srv-1" ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    expect(await screen.findAllByRole('tab')).toHaveLength(4);
    expect(screen.getByRole('tab', { name: 'identityScope_user' })).toBeDefined();
    expect(screen.getByRole('tab', { name: 'identityScope_project' })).toBeDefined();
    expect(screen.getByRole('tab', { name: 'identityScope_pair' })).toBeDefined();
    expect(screen.getByRole('tab', { name: 'identityScope_session' })).toBeDefined();
    expect(screen.getAllByLabelText('session-identity-content')).toHaveLength(1);
  });

  it('sends selected identity file content in session.start so the first SDK system prompt has it', async () => {
    const ws = makeWs();
    render(<NewSessionDialog serverId="srv-1" ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'identity-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '/tmp/identity-app' } });
    const identity = await screen.findByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(identity.disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'identityChooseFile' }));
    fireEvent.click(screen.getByText('mock-select-identity-file'));
    expect(identity.value).toBe('Identity loaded from a selected file.');

    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: 'identity-app',
      identityPrompt: 'Identity loaded from a selected file.',
    }));
  });

  it('uses a newly created folder from the directory picker as the working directory', async () => {
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.click(screen.getByTitle('browse'));
    fireEvent.click(screen.getByText('mock-create-folder'));

    await waitFor(() => {
      expect((screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement).value).toBe('/home/user/new-project');
    });
    expect(screen.queryByTestId('mock-file-browser')).toBeNull();
  });

  it('renders the expanded agent card selector', () => {
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    expect(document.querySelector('.session-agent-groups')).toBeDefined();
    expect(getAgentButton('claude-code-sdk')).toBeDefined();
    expect(getAgentButton(CLAUDE_CODE_CLI_SDK_AGENT_TYPE)).toBeDefined();
    expect(getAgentButton('pi')).toBeDefined();
  });

  it('agent cards separate transport/sdk and cli/process groups', () => {
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const groups = Array.from(document.querySelectorAll('.session-agent-group'));
    expect(groups.map((group) => group.querySelector('.session-agent-group-title')?.textContent)).toEqual(['SDK', 'CLI']);
    const options = groups.flatMap((group) => Array.from(group.querySelectorAll<HTMLButtonElement>('[data-agent-type]')).map((button) => button.dataset.agentType));
    expect(options.slice(0, 20)).toEqual([
      AGY_SDK_PROVIDER_ID,
      'codex-sdk',
      'claude-code-sdk',
      CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
      'qoder-sdk',
      'copilot-sdk',
      'cursor-headless',
      'opencode-sdk',
      'grok-sdk',
      'kimi-sdk',
      'muse-code-sdk',
      HERMES_AGENT_PROVIDER_ID,
      'deepseek-harness',
      'pi',
      'codebuddy-cn',
      'codebuddy-international',
      TRAE_CLI_PROVIDER_ID,
      DOUBAO_CLI_PROVIDER_ID,
      'qwen',
      'openclaw',
    ]);
    expect(options.slice(20)).toEqual([
      'claude-code',
      'codex',
      'opencode',
    ]);
  });

  it('defaults agent type to Antigravity (agy-sdk) with Codex second', () => {
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');
    const sdkButtons = Array.from(document.querySelectorAll('.session-agent-group:first-child [data-agent-type]'))
      .map((el) => el.getAttribute('data-agent-type'));
    expect(sdkButtons.slice(0, 2)).toEqual([AGY_SDK_PROVIDER_ID, 'codex-sdk']);
    expect(screen.getByText('agent_flavor_sdk')).toBeDefined();
    expect(screen.getByText('qwen_provider_hint')).toBeDefined();
  });

  it('cancel button calls onClose', () => {
    const onClose = vi.fn();
    render(<NewSessionDialog ws={makeWs() as any} onClose={onClose} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('submit with valid inputs calls ws.sendSessionCommand with correct payload', () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: 'my-app' },
    });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), {
      target: { value: '~/projects/my-app' },
    });

    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledOnce();
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', {
      project: 'my-app',
      dir: '~/projects/my-app',
      agentType: AGY_SDK_PROVIDER_ID,
      requestedModel: AGY_DEFAULT_MODEL_ID,
    });
  });

  it('hides and disables CC CLI SDK and CLI process modes while preserving usable SDK choices', () => {
    const ws = makeWs();
    const { container } = render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    expect(screen.queryByRole('button', { name: /cc_cli_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /claude_code_cli/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /codex_cli/i })).toBeNull();
    for (const hiddenType of [CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'claude-code', 'codex', 'opencode']) {
      const hidden = getAgentButton(hiddenType);
      expect(hidden.style.display).toBe('none');
      expect(hidden.disabled).toBe(true);
      fireEvent.click(hidden);
      expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');
    }
    const groups = Array.from(container.querySelectorAll('.session-agent-group')) as HTMLElement[];
    const cliGroup = groups.find((g) => g.querySelector('.session-agent-group-title')?.textContent?.trim() === 'CLI');
    expect(cliGroup?.style.display).toBe('none');
    expect(screen.getByRole('button', { name: /claude_code_sdk/i })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true');
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'claude-sdk-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/claude-sdk-app' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({ agentType: 'claude-code-sdk' }));
  });

  it('includes optional git remote URL for main-session starts', () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: 'my-app' },
    });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), {
      target: { value: '/work/my-app' },
    });
    fireEvent.input(screen.getByPlaceholderText('git_remote_url_placeholder'), {
      target: { value: 'https://github.com/acme/my-app.git' },
    });

    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: 'my-app',
      dir: '/work/my-app',
      gitRemoteUrl: 'https://github.com/acme/my-app.git',
    }));
  });

  it('shows error when submitting with empty project name', () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    // Clear the project field (it's empty by default)
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    // t('new_session.project_required') → 'project_required' via mock
    expect(screen.getByText('project_required')).toBeDefined();
  });

  it('shows error when not connected', () => {
    const ws = { sendSessionCommand: vi.fn(), connected: false, onMessage: vi.fn().mockReturnValue(() => {}) };
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: 'my-app' },
    });

    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    // t('new_session.daemon_offline') → 'daemon_offline' via mock
    expect(screen.getByText('daemon_offline')).toBeDefined();
  });

  it('agent type changes when selector is updated', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('codex-sdk');
    await waitFor(() => expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true'));

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: 'test-proj' },
    });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codex-sdk',
    }));
  });

  it('pressing Escape does not call onClose', () => {
    const onClose = vi.fn();
    const { container } = render(<NewSessionDialog ws={makeWs() as any} onClose={onClose} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const dialog = container.querySelector('[role="dialog"]')!;
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('clicking the backdrop does not call onClose', () => {
    const onClose = vi.fn();
    const { container } = render(<NewSessionDialog ws={makeWs() as any} onClose={onClose} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const backdrop = container.querySelector('[role="dialog"]')!;
    fireEvent.click(backdrop, { target: backdrop });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('matches started events for non-ASCII project names deterministically', () => {
    const ws = makeWs();
    const onClose = vi.fn();
    const onSessionStarted = vi.fn();
    render(<NewSessionDialog ws={ws as any} onClose={onClose} onSessionStarted={onSessionStarted} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: '测试' },
    });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), {
      target: { value: '~/projects/test' },
    });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: '测试',
      agentType: AGY_SDK_PROVIDER_ID,
    }));

    act(() => ws.emit({
      type: 'session.event',
      event: 'started',
      session: 'deck_u6d4b_u8bd5_brain',
      state: 'idle',
    }));

    expect(onSessionStarted).toHaveBeenCalledWith('deck_u6d4b_u8bd5_brain');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('accepts session_list as authoritative startup success after the local wait probe', () => {
    vi.useFakeTimers();
    try {
      const ws = makeWs();
      const onClose = vi.fn();
      const onSessionStarted = vi.fn();
      render(<NewSessionDialog ws={ws as any} onClose={onClose} onSessionStarted={onSessionStarted} isProviderConnected={() => false} />);

      fireEvent.input(screen.getByPlaceholderText('my-project'), {
        target: { value: 'my-app' },
      });
      fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), {
        target: { value: '~/projects/my-app' },
      });
      fireEvent.click(screen.getByRole('button', { name: /start/i }));

      act(() => {
        vi.advanceTimersByTime(15_000);
      });

      expect(ws.requestSessionList).toHaveBeenCalledOnce();
      expect(screen.queryByText('timeout')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      act(() => ws.emit({
        type: 'session_list',
        sessions: [
          {
            name: 'deck_my_app_brain',
            project: 'my-app',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'idle',
          },
        ],
      }));

      expect(onSessionStarted).toHaveBeenCalledWith('deck_my_app_brain');
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores session.error for other projects while a start is pending', () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: 'my-app' },
    });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), {
      target: { value: '~/projects/my-app' },
    });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    act(() => ws.emit({
      type: 'session.error',
      project: 'other-project',
      message: 'Other failed',
    }));
    expect(screen.queryByText('Other failed')).toBeNull();
    expect(screen.getAllByText('starting').length).toBeGreaterThan(0);

    act(() => ws.emit({
      type: 'session.error',
      project: 'my-app',
      message: 'Start failed',
    }));
    expect(screen.getByText('Start failed')).toBeDefined();
  });

  it('shows sdk hint when switching between sdk and non-sdk agent types', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    expect(screen.getByText('agent_flavor_sdk')).toBeDefined();

    selectAgent('openclaw');
    await waitFor(() => expect(screen.queryByText('agent_flavor_sdk')).toBeNull());

    selectAgent('claude-code-sdk');
    await waitFor(() => expect(screen.getByText('agent_flavor_sdk')).toBeDefined());
  });

  it('selects qoder-sdk without showing proof-gated model or thinking controls', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'qoder-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/qoder-app' } });
    selectAgent('qoder-sdk');

    await waitFor(() => expect(screen.getByText('agent_flavor_sdk')).toBeDefined());
    expect(screen.queryByText('thinking')).toBeNull();
    expect(screen.queryByText('model')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.not.objectContaining({
      thinking: expect.anything(),
      requestedModel: expect.anything(),
    }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'qoder-sdk',
    }));
  });

  it('shows the qwen provider-specific hint when qwen is selected', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('qwen');

    await waitFor(() => expect(screen.getByText('qwen_provider_selected_hint')).toBeDefined());
  });

  it('includes thinking level when starting codex-sdk', async () => {
    const ws = makeWs();
    const expectedFallback = selectLatestCodexSolModel(CODEX_MODEL_IDS)!;
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('codex-sdk');
    await waitFor(() => {
      const modelSelect = screen.getAllByRole('combobox')[1] as HTMLSelectElement;
      expect(modelSelect.value).toBe(expectedFallback);
    });
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codex-sdk',
      requestedModel: expectedFallback,
      thinking: 'high',
    }));
  });

  it('selects a CC SDK model from one compatible-provider preset', async () => {
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [
          {
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
          },
        ],
      });
      return () => {};
    });

    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('claude-code-sdk');
    expect(screen.getByText('api_provider')).toBeDefined();

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });

    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options ?? []).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    presetSelect!.value = 'MiniMax';
    fireEvent.input(presetSelect!, { target: { value: presetSelect!.value } });
    const modelSelect = await waitFor(() => {
      const found = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax-M3'));
      expect(found).toBeDefined();
      return found!;
    });
    fireEvent.input(modelSelect, { target: { value: 'MiniMax-M3' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M3',
    }));
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.list_models',
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
    }));
  });

  it('shows CC preset controls and submits preset for qwen', async () => {
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [
          {
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            defaultModel: 'MiniMax-M2.7',
            availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-Text-01' }],
          },
        ],
      });
      return () => {};
    });

    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('qwen');
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());
    expect(screen.getByText('qwen_provider_selected_hint')).toBeDefined();
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });

    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    presetSelect!.value = 'MiniMax';
    fireEvent.input(presetSelect!, { target: { value: presetSelect!.value } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'qwen',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
      thinking: 'high',
    }));
  });

  it('custom provider SDK allows selecting dsh from the SDK-compatible types and uses a preset', async () => {
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [
          {
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            defaultModel: 'MiniMax-M2.7',
            availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-Text-01' }],
          },
        ],
      });
      return () => {};
    });

    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.click(screen.getByLabelText(/custom_provider_sdk/i));

    await waitFor(() => expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true'));
    expect(getAgentButton('codex-sdk').disabled).toBe(false);
    expect(screen.getByText('custom_provider_preset')).toBeDefined();
    // CLI process runners are hidden when custom provider SDK is enabled
    expect(document.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="codex"]')).toBeNull();
    // Hidden transport choice (qwen) stays rendered with display:none
    const hiddenQwenBtn = document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement | null;
    expect(hiddenQwenBtn).not.toBeNull();
    expect(hiddenQwenBtn!.style.display).toBe('none');

    // DSH, Pi, and Claude Code SDK are selectable compatibility layers; unsupported transports
    // (such as gemini-sdk) are removed from the expanded card selector.
    expect(getAgentButton('deepseek-harness')).toBeDefined();
    expect(getAgentButton('pi')).toBeDefined();
    expect(getAgentButton('claude-code-sdk')).toBeDefined();
    expect(document.querySelector('[data-agent-type="gemini-sdk"]')).toBeNull();

    selectAgent('deepseek-harness');
    // Confirm the agent-type state actually changed to dsh by checking the
    // resulting side effect (a transport.list_models request for dsh), not the
    // controlled <select>'s DOM value, which can revert to the React state.
    await waitFor(() => {
      expect(ws.send.mock.calls.some((call) => (
        call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'deepseek-harness'
      ))).toBe(true);
    });

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'deepseek-harness',
      ccPreset: 'MiniMax',
    }));
  });

  it('keeps the third-party SDK switch available from every agent selection', async () => {
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [{
          name: 'MiniMax',
          env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
          defaultModel: 'MiniMax-M2.7',
        }],
      });
      return () => {};
    });

    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent('openclaw');
    expect(getAgentButton('openclaw').getAttribute('aria-pressed')).toBe('true');

    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByText('custom_provider_preset')).toBeDefined();
      expect((screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement).checked).toBe(true);
    });
  });

  it('restores Antigravity and clears stale AGY model when switching agents or toggling custom provider mode', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');

    // Switching from default agy-sdk to claude-code-sdk clears stale AGY requestedModel
    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'cc-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/cc-app' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    const ccPayload = ws.sendSessionCommand.mock.calls[0]?.[1];
    expect(ccPayload?.agentType).toBe('claude-code-sdk');
    expect(ccPayload?.requestedModel).toBe('opus[1M]');

    // Switch back to agy-sdk, then toggle custom provider mode on & off: restores agy-sdk
    selectAgent(AGY_SDK_PROVIDER_ID);
    await waitFor(() => expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true'));

    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    fireEvent.click(toggle);
    await waitFor(() => expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true'));

    fireEvent.click(toggle);
    await waitFor(() => expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true'));
  });

  it('resets the model when switching third-party provider presets even if catalogs overlap', async () => {
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [
          {
            name: 'Provider A',
            env: { ANTHROPIC_MODEL: 'a-default' },
            defaultModel: 'a-default',
            availableModels: [{ id: 'a-default' }, { id: 'shared-model' }],
          },
          {
            name: 'Provider B',
            env: { ANTHROPIC_MODEL: 'b-default' },
            defaultModel: 'b-default',
            availableModels: [{ id: 'b-default' }, { id: 'shared-model' }],
          },
        ],
      });
      return () => {};
    });

    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.click(screen.getByLabelText(/custom_provider_sdk/i));
    selectAgent('pi');

    const presetSelect = await waitFor(() => {
      const select = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((candidate) => Array.from(candidate.options).some((option) => option.value === 'Provider B'));
      expect(select).toBeDefined();
      return select!;
    });
    const modelSelect = await waitFor(() => {
      const select = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((candidate) => Array.from(candidate.options).some((option) => option.value === 'shared-model'));
      expect(select).toBeDefined();
      return select!;
    });

    fireEvent.input(modelSelect, { target: { value: 'shared-model' } });
    expect(modelSelect.value).toBe('shared-model');
    fireEvent.input(presetSelect, { target: { value: 'Provider B' } });

    await waitFor(() => {
      const switchedModel = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((candidate) => Array.from(candidate.options).some((option) => option.value === 'b-default'));
      expect(switchedModel?.value).toBe('b-default');
    });
  });

  it('shows a toast when qwen preset JSON is copied to the clipboard', async () => {
    const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    });
    const onToast = vi.fn();
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [
          {
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            defaultModel: 'MiniMax-M2.7',
          },
        ],
      });
      return () => {};
    });

    render(
      <NewSessionDialog
        ws={ws as any}
        onClose={vi.fn()}
        onSessionStarted={vi.fn()}
        isProviderConnected={() => false}
        onToast={onToast}
      />,
    );

    selectAgent('qwen');
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());

    fireEvent.click(screen.getByText('api_provider_add_edit'));
    fireEvent.click(screen.getByRole('button', { name: 'api_provider_export_json' }));

    await waitFor(() => {
      expect(clipboardWriteText).toHaveBeenCalledOnce();
    });
    expect(JSON.parse(clipboardWriteText.mock.calls[0][0])).toMatchObject({ name: 'MiniMax' });
    expect(onToast).toHaveBeenCalledWith('api_provider_export_success');
  });

  it('saves qwen presets with the new default env template', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const listReq1 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.list_response', requestId: listReq1.requestId, presets: [] }));

    selectAgent('qwen');
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());

    fireEvent.click(screen.getByText('api_provider_add_edit'));
    fireEvent.input(screen.getByPlaceholderText('namePlaceholder'), { target: { value: 'MiniMax' } });
    fireEvent.click(screen.getByRole('button', { name: 'savePresetButton' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'cc.presets.save',
      requestId: expect.any(String),
      presets: [
        expect.objectContaining({
          name: 'MiniMax',
          transportMode: 'qwen-compatible-api',
          authType: 'anthropic',
          defaultModel: 'MiniMax-M2.7',
          env: expect.objectContaining({
            ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
            ANTHROPIC_MODEL: 'MiniMax-M2.7',
            API_TIMEOUT_MS: '3000000',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
          }),
        }),
      ],
    }));
  });

  it('saves OpenAI compatible preset when selected in preset editor', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const listReq2 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.list_response', requestId: listReq2.requestId, presets: [] }));

    selectAgent('qwen');
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());

    fireEvent.click(screen.getByText('api_provider_add_edit'));
    const openaiRadio = screen.getByLabelText(/protocolOpenAi/i);
    fireEvent.click(openaiRadio);

    expect((screen.getByDisplayValue('https://api.minimax.chat/v1') as HTMLInputElement)).toBeDefined();
    expect((screen.getByDisplayValue('MiniMax-Text-01') as HTMLInputElement)).toBeDefined();

    fireEvent.input(screen.getByPlaceholderText('namePlaceholder'), { target: { value: 'MiniMax-OpenAI' } });
    fireEvent.click(screen.getByRole('button', { name: 'savePresetButton' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'cc.presets.save',
      requestId: expect.any(String),
      presets: [
        expect.objectContaining({
          name: 'MiniMax-OpenAI',
          transportMode: 'qwen-compatible-api',
          authType: 'openai',
          defaultModel: 'MiniMax-Text-01',
          env: expect.objectContaining({
            OPENAI_BASE_URL: 'https://api.minimax.chat/v1',
            OPENAI_MODEL: 'MiniMax-Text-01',
          }),
        }),
      ],
    }));
  });

  it('keeps the preset env model authoritative for qwen after discovery', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const listReq3 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.list_response', requestId: listReq3.requestId, presets: [] }));

    selectAgent('qwen');
    fireEvent.click(screen.getByText('api_provider_add_edit'));
    fireEvent.input(screen.getByPlaceholderText('namePlaceholder'), { target: { value: 'MiniMax' } });
    fireEvent.input(screen.getByPlaceholderText('apiKeyPlaceholder'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));

    const discoverSaveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.save_response', requestId: discoverSaveCall.requestId, ok: true }));

    await waitFor(() => {
      expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'cc.presets.discover_models', presetName: 'MiniMax' }));
    });

    act(() => ws.emit({
      type: 'cc.presets.discover_models_response',
      ok: true,
      presetName: 'MiniMax',
      preset: {
        name: 'MiniMax',
        env: {
          ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'secret',
          ANTHROPIC_MODEL: 'MiniMax-M2.7',
        },
        defaultModel: 'MiniMax-Text-01',
        availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-Text-01' }],
      },
    }));

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    await waitFor(() => {
      const startBtn = screen.getByRole('button', { name: /start/i });
      expect((startBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
        agentType: 'qwen',
        ccPreset: 'MiniMax',
        requestedModel: 'MiniMax-M2.7',
      }));
    });
  });

  it('does not replay prior discovery into newly opened NewSessionDialog or overwrite switched preset when stale discovery resolves', async () => {
    const ws = makeWs();
    const { CcPresetManagerDialog } = await import('../../src/components/CcPresetManager.js');

    const mgr = render(<CcPresetManagerDialog ws={ws as any} onClose={vi.fn()} />);
    const mgrListReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.list_response',
      requestId: mgrListReq.requestId,
      presets: [
        { name: 'PresetA', env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' }, defaultModel: 'a1' },
        { name: 'PresetB', env: { ANTHROPIC_BASE_URL: 'https://b.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'b1' }, defaultModel: 'b1' },
      ],
    }));
    fireEvent.click(screen.getAllByRole('button', { name: 'editButton' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));
    const mgrSaveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.save_response', requestId: mgrSaveCall.requestId, ok: true }));
    await waitFor(() => {
      expect(ws.send.mock.calls.some((call: any[]) => call[0]?.type === 'cc.presets.discover_models')).toBe(true);
    });
    const mgrDiscover = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.discover_models_response',
      requestId: mgrDiscover.requestId,
      ok: true,
      presetName: 'PresetA',
      preset: {
        name: 'PresetA',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' },
        defaultModel: 'a1',
        availableModels: [{ id: 'a1' }, { id: 'a2' }],
      },
    }));
    mgr.unmount();

    // Open NewSessionDialog AFTER CcPresetManagerDialog discovered PresetA:
    // default selection for qwen must stay empty (Default), never replaying PresetA or model 'a1'.
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const dlgListReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.list_response',
      requestId: dlgListReq.requestId,
      presets: [
        { name: 'PresetA', env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' }, defaultModel: 'a1', availableModels: [{ id: 'a1' }, { id: 'a2' }] },
        { name: 'PresetB', env: { ANTHROPIC_BASE_URL: 'https://b.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'b1' }, defaultModel: 'b1', availableModels: [{ id: 'b1' }] },
      ],
    }));

    selectAgent('claude-code-sdk');
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((s) => Array.from(s.options).some((o) => o.value === 'PresetA'))!;
    expect(presetSelect.value).toBe('');

    // Start in-flight discovery on PresetA in NewSessionDialog, then switch selection to PresetB before response arrives.
    fireEvent.click(screen.getByText('api_provider_add_edit'));
    fireEvent.click(screen.getAllByRole('button', { name: 'editButton' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));
    const dlgSaveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.save_response', requestId: dlgSaveCall.requestId, ok: true }));
    await waitFor(() => {
      expect(ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').length).toBe(2);
    });
    const dlgDiscover = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];

    fireEvent.input(presetSelect, { target: { value: 'PresetB' } });
    expect(presetSelect.value).toBe('PresetB');

    act(() => ws.emit({
      type: 'cc.presets.discover_models_response',
      requestId: dlgDiscover.requestId,
      ok: true,
      presetName: 'PresetA',
      preset: {
        name: 'PresetA',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a2' },
        defaultModel: 'a2',
        availableModels: [{ id: 'a1' }, { id: 'a2' }],
      },
    }));

    // Confirm async resolution of PresetA's discovery response keeps PresetB & b1 (and child editor NEVER calls onSelectPresetName('PresetA')).
    fireEvent.click(presetSelect);
    const editRowA = document.querySelector('[data-cc-preset-row="PresetA"] button') as HTMLButtonElement;
    expect(editRowA).not.toBeNull();
    fireEvent.click(editRowA);
    fireEvent.input(presetSelect, { target: { value: 'PresetB' } });
    expect(presetSelect.value).toBe('PresetB');

    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));
    const dlgSaveCall2 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.save_response', requestId: dlgSaveCall2.requestId, ok: true }));
    await waitFor(() => {
      expect(ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').length).toBe(3);
    });
    const dlgDiscover2 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.discover_models_response',
      requestId: dlgDiscover2.requestId,
      ok: true,
      presetName: 'PresetA',
      preset: {
        name: 'PresetA',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a2' },
        defaultModel: 'a2',
        availableModels: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
      },
    }));

    // Wait an extra microtask tick to confirm neither parent nor child overwrote PresetB
    await waitFor(() => {
      expect(presetSelect.value).toBe('PresetB');
    });

    // Also test Default ('') kept when user switches from PresetA back to Default before response settles
    fireEvent.input(presetSelect, { target: { value: 'PresetA' } });
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));
    const dlgSaveCall3 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.save_response', requestId: dlgSaveCall3.requestId, ok: true }));
    await waitFor(() => {
      expect(ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').length).toBe(4);
    });
    const dlgDiscover3 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];
    fireEvent.input(presetSelect, { target: { value: '' } });
    act(() => ws.emit({
      type: 'cc.presets.discover_models_response',
      requestId: dlgDiscover3.requestId,
      ok: true,
      presetName: 'PresetA',
      preset: {
        name: 'PresetA',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a3' },
        defaultModel: 'a3',
        availableModels: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
      },
    }));
    await waitFor(() => {
      expect(presetSelect.value).toBe('');
    });

    // Must keep Default (''), or PresetB before. Switch to PresetB and verify Start payload
    fireEvent.input(presetSelect, { target: { value: 'PresetB' } });
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'switch-safe' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '/tmp/switch-safe' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
        ccPreset: 'PresetB',
      }));
    });
  });

  it('preserves switched PresetB across async Save/Delete of PresetA and preserves manual model choice during PresetA discovery', async () => {
    const ws = makeWs();
    const onSelectSpy = vi.fn();
    void onSelectSpy;
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.list_response',
      requestId: listReq.requestId,
      version: 'v1',
      presets: [
        { name: 'PresetA', env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' }, defaultModel: 'a1', availableModels: [{ id: 'a1' }, { id: 'a2' }] },
        { name: 'PresetB', env: { ANTHROPIC_BASE_URL: 'https://b.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'b1' }, defaultModel: 'b1', availableModels: [{ id: 'b1' }] },
      ],
    }));

    selectAgent('claude-code-sdk');
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((s) => Array.from(s.options).some((o) => o.value === 'PresetB'))!;

    // 1) Save PresetA -> user immediately selects PresetB while SAVE_RESPONSE is in-flight -> PresetB must stay active
    fireEvent.click(screen.getByText('api_provider_add_edit'));
    fireEvent.input(screen.getByPlaceholderText('namePlaceholder'), { target: { value: 'PresetNew' } });
    fireEvent.input(screen.getByPlaceholderText('apiKeyPlaceholder'), { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: 'savePresetButton' }));
    const saveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];

    fireEvent.input(presetSelect, { target: { value: 'PresetB' } });
    expect(presetSelect.value).toBe('PresetB');

    await act(async () => {
      ws.emit({ type: 'cc.presets.save_response', requestId: saveCall.requestId, ok: true, version: 'v2', presets: saveCall.presets });
    });
    expect(presetSelect.value).toBe('PresetB');

    // 2) Delete PresetNew after switching to PresetB while delete SAVE_RESPONSE is in-flight -> PresetB must not be cleared
    const newRowButtons = document.querySelectorAll('[data-cc-preset-row="PresetNew"] button');
    fireEvent.click(newRowButtons[newRowButtons.length - 1]);
    const deleteCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    await act(async () => {
      ws.emit({ type: 'cc.presets.save_response', requestId: deleteCall.requestId, ok: true, version: 'v3', presets: deleteCall.presets });
    });
    expect(presetSelect.value).toBe('PresetB');

    // 3) Select PresetA -> click Discover -> user explicitly picks model a2 -> DISCOVER_MODELS_RESPONSE resolves -> a2 preserved
    fireEvent.input(presetSelect, { target: { value: 'PresetA' } });
    const editBtnA = document.querySelector('[data-cc-preset-row="PresetA"] button') as HTMLButtonElement;
    fireEvent.click(editBtnA);
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));
    const discSaveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    act(() => ws.emit({ type: 'cc.presets.save_response', requestId: discSaveCall.requestId, ok: true, version: 'v4', presets: discSaveCall.presets }));
    await waitFor(() => {
      expect(ws.send.mock.calls.some((call: any[]) => call[0]?.type === 'cc.presets.discover_models')).toBe(true);
    });
    const discCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];

    const modelSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((s) => Array.from(s.options).some((o) => o.value === 'a2'))!;
    fireEvent.input(modelSelect, { target: { value: 'a2' } });
    expect(modelSelect.value).toBe('a2');

    await act(async () => {
      ws.emit({
        type: 'cc.presets.discover_models_response',
        requestId: discCall.requestId,
        ok: true,
        presetName: 'PresetA',
        preset: {
          name: 'PresetA',
          env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' },
          defaultModel: 'a1',
          availableModels: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
        },
        version: 'v5',
      });
    });

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'race-safe' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '/tmp/race-safe' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
        ccPreset: 'PresetA',
        requestedModel: 'a2',
      }));
    });
  });

  it('includes thinking level when starting qwen', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('qwen');
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'qwen',
      thinking: 'high',
    }));
  });

  it('passes requestedModel when starting copilot-sdk', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('copilot-sdk');
    await waitFor(() => expect(screen.getAllByRole('combobox').length).toBeGreaterThanOrEqual(2));
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[1], { target: { value: 'gpt-5.4-mini' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'copilot-sdk',
      requestedModel: 'gpt-5.4-mini',
      thinking: 'high',
    }));
  });

  it('passes requestedModel when starting cursor-headless', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('cursor-headless');
    await waitFor(() => expect(screen.getAllByRole('combobox').length).toBeGreaterThanOrEqual(1));
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'composer-2.5-fast' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'cursor-headless',
      requestedModel: 'composer-2.5-fast',
    }));
  });

  it('omits deprecated Gemini SDK and Gemini CLI from SDK and CLI selectors while keeping Antigravity default', () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    expect(screen.queryByRole('button', { name: /gemini_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini cli/i })).toBeNull();
    expect(document.querySelector('[data-agent-type="gemini-sdk"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="gemini"]')).toBeNull();
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');
  });

  it('uses dynamically discovered kimi-sdk models when starting a session', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('kimi-sdk');

    await waitFor(() => {
      expect(ws.send.mock.calls.some((call) => (
        call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'kimi-sdk'
      ))).toBe(true);
    });
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'kimi-sdk'
    ))?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'kimi-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'moonshot-v1-auto', name: 'Moonshot Auto' },
        { id: 'moonshot-v1-auto,thinking', name: 'Moonshot Auto Thinking' },
      ],
    }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'moonshot-v1-auto,thinking' })).toBeDefined());
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'moonshot-v1-auto,thinking' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'kimi-sdk',
      requestedModel: 'moonshot-v1-auto,thinking',
    }));
  });

  it('actively discovers Hermes models and starts with the selected model', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent(HERMES_AGENT_PROVIDER_ID);

    await waitFor(() => {
      expect(ws.send.mock.calls.some((call) => (
        call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === HERMES_AGENT_PROVIDER_ID
        && call[0]?.force === true
      ))).toBe(true);
    });
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === HERMES_AGENT_PROVIDER_ID
    ))?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: HERMES_AGENT_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'nous-free', name: 'Nous Free' },
        { id: 'minimax-oauth', name: 'MiniMax OAuth' },
      ],
      defaultModel: 'nous-free',
      isAuthenticated: true,
    }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'minimax-oauth' })).toBeDefined());
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'minimax-oauth' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: HERMES_AGENT_PROVIDER_ID,
      requestedModel: 'minimax-oauth',
    }));
  });

  it('starts the China CodeBuddy provider with its Hy3 model independently from International', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('codebuddy-cn');

    await waitFor(() => {
      expect(ws.send.mock.calls.some((call) => (
        call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codebuddy-cn'
      ))).toBe(true);
    });
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codebuddy-cn'
    ))?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codebuddy-cn',
      requestId: request?.requestId,
      models: [{ id: 'hy3', name: 'Hy3' }],
      defaultModel: 'hy3',
    }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'hy3' })).toBeDefined());
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'hy3' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codebuddy-cn',
      requestedModel: 'hy3',
    }));
    expect(getAgentButton('codebuddy-international')).toBeDefined();
  });

  it('offers a free-text model input for deepseek-harness and starts with the typed model', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('deepseek-harness');

    await waitFor(() => {
      expect(ws.send.mock.calls.some((call) => (
        call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'deepseek-harness'
      ))).toBe(true);
    });
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'deepseek-harness'
    ))?.[0];
    // `dsh` resolves provider routes from its own ~/.dsh config, so the daemon
    // catalog is always empty — the first load must not burn a forced probe.
    expect(request).not.toHaveProperty('force');
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'deepseek-harness',
      requestId: request?.requestId,
      models: [],
    }));

    // Empty catalogue ⇒ free text, exactly like Kimi/Grok with no models.
    const modelInput = await screen.findByPlaceholderText('selectModel');
    expect(modelInput.tagName).toBe('INPUT');
    // An empty catalogue remains a free-text input: no model dropdown appears.
    expect(document.querySelectorAll('select')).toHaveLength(0);
    fireEvent.input(modelInput, { target: { value: 'deepseek-reasoner' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'deepseek-harness',
      requestedModel: 'deepseek-reasoner',
    }));
  });

  it('uses a provider-qualified OpenCode SDK model when starting a session', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('opencode-sdk');

    await waitFor(() => expect(ws.send.mock.calls.some((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'opencode-sdk'
    ))).toBe(true));
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'opencode-sdk'
    ))?.[0];
    expect(request).toMatchObject({
      type: 'transport.list_models',
      agentType: 'opencode-sdk',
      force: true,
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'opencode-sdk',
      requestId: request?.requestId,
      models: [{ id: 'anthropic/claude-sonnet-4-5', name: 'Anthropic · Claude Sonnet 4.5' }],
      defaultModel: 'anthropic/claude-sonnet-4-5',
      isAuthenticated: true,
    }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'anthropic/claude-sonnet-4-5' })).toBeDefined());
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'anthropic/claude-sonnet-4-5' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'opencode-sdk',
      requestedModel: 'anthropic/claude-sonnet-4-5',
    }));
  });

  it('uses dynamically discovered grok-sdk models when starting a session', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent('grok-sdk');

    await waitFor(() => expect(ws.send.mock.calls.some((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'grok-sdk'
    ))).toBe(true));
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'grok-sdk'
    ))?.[0];
    expect(request).toMatchObject({ force: true });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'grok-sdk',
      requestId: request?.requestId,
      models: [{ id: 'grok-build', name: 'Grok Build' }],
      defaultModel: 'grok-build',
      isAuthenticated: true,
    }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'grok-build' })).toBeDefined());
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'grok-build' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'grok-sdk',
      requestedModel: 'grok-build',
    }));
  });

  it('shows an actionable Grok prerequisite error returned by the daemon', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent('grok-sdk');
    await waitFor(() => expect(ws.send.mock.calls.some((call) => call[0]?.agentType === 'grok-sdk')).toBe(true));
    const request = ws.send.mock.calls.find((call) => call[0]?.agentType === 'grok-sdk')?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'grok-sdk',
      requestId: request?.requestId,
      models: [],
      isAuthenticated: false,
      error: 'Grok authentication is required. Run `grok login`.',
    }));
    expect((await screen.findByRole('alert')).textContent).toContain('grok_prerequisite_error');
  });

  it('keeps Antigravity options and Hydrogen High default available offline', async () => {
    const ws = Object.assign(makeWs(), { connected: false });
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent(AGY_SDK_PROVIDER_ID);
    expect(await screen.findByRole('option', { name: 'gemini-4-hydrogen-high' })).toBeDefined();
    const option = screen.getByRole('option', { name: 'gemini-4-hydrogen-high' });
    expect((option.parentElement as HTMLSelectElement).value).toBe('gemini-4-hydrogen-high');
  });

  it('uses dynamically discovered agy-sdk models when starting a session', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'my-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/my-app' } });
    selectAgent(AGY_SDK_PROVIDER_ID);

    await waitFor(() => expect(ws.send.mock.calls.some((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === AGY_SDK_PROVIDER_ID
    ))).toBe(true));
    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === AGY_SDK_PROVIDER_ID
    ))?.[0];
    expect(request).toMatchObject({ force: true });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: request?.requestId,
      models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      defaultModel: 'gemini-2.5-pro',
      isAuthenticated: true,
    }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'gemini-2.5-pro' })).toBeDefined());
    expect(screen.queryByRole('option', { name: 'gemini-4-argon-medium' })).toBeNull();
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'gemini-2.5-pro' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: AGY_SDK_PROVIDER_ID,
      requestedModel: 'gemini-2.5-pro',
    }));
    expect(localStorage.getItem('imcodes-agy-model')).toBe('gemini-2.5-pro');
  });

  it('defaults agy-sdk to gemini-4-hydrogen-high over upstream carbon-medium when no preference exists, then remembers user-selected AGY models on reopen', async () => {
    const ws1 = makeWs();
    const first = render(<NewSessionDialog ws={ws1 as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'agy-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/agy-app' } });
    selectAgent(AGY_SDK_PROVIDER_ID);

    const req1 = ws1.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models' && call[0]?.agentType === AGY_SDK_PROVIDER_ID
    ))?.[0];
    act(() => ws1.emit({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: req1?.requestId,
      models: [
        { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { id: AGY_DEFAULT_MODEL_ID, name: 'Gemini 4 Hydrogen (High)' },
        { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
      ],
      defaultModel: 'gemini-4-carbon-medium',
      isAuthenticated: true,
    }));

    const select1 = (await screen.findByRole('option', { name: 'gemini-4-argon-high' })).parentElement as HTMLSelectElement;
    expect(select1.value).toBe(AGY_DEFAULT_MODEL_ID);

    // User selects gemini-4-argon-high and starts the session:
    fireEvent.input(select1, { target: { value: 'gemini-4-argon-high' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws1.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: AGY_SDK_PROVIDER_ID,
      requestedModel: 'gemini-4-argon-high',
    }));
    expect(localStorage.getItem('imcodes-agy-model')).toBe('gemini-4-argon-high');

    first.unmount();

    // Reopening NewSessionDialog pre-fills the remembered gemini-4-argon-high model:
    const ws2 = makeWs();
    render(<NewSessionDialog ws={ws2 as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent(AGY_SDK_PROVIDER_ID);
    const select2 = (await screen.findByRole('option', { name: 'gemini-4-argon-high' })).parentElement as HTMLSelectElement;
    expect(select2.value).toBe('gemini-4-argon-high');
  });

  it('defaults dir to ~/.imcodes/projects/ and auto-fills ~/.imcodes/projects/<readable-slug> while typing project name', () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    expect(dirInput.value).toBe('~/.imcodes/projects/');

    fireEvent.input(projectInput, { target: { value: 'My App!' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/my_app');

    fireEvent.input(projectInput, { target: { value: '无论' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    fireEvent.input(projectInput, { target: { value: '我的项目' } });
    expect(dirInput.value).toBe(buildReadableProjectDir('我的项目'));
    expect(dirInput.value).toBe('~/.imcodes/projects/wo_de_xiang_mu');

    fireEvent.input(projectInput, { target: { value: 'my-project' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/my_project');

    fireEvent.input(projectInput, { target: { value: '../../etc/passwd' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/etc_passwd');

    fireEvent.input(projectInput, { target: { value: '   ' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/');
  });

  it('queries ~/.imcodes/projects once on mount, appends _1/_2/_3 only when colliding, and does not override manual dir edits', async () => {
    const ws = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'ls-req-1'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const rendered = render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    expect(ws.fsListDir).toHaveBeenCalledTimes(1);
    expect(ws.fsListDir).toHaveBeenCalledWith('~/.imcodes/projects', true, false, { includeSymlinkNames: true });

    // Before fs.ls_response arrives, default dir has no random suffix
    fireEvent.input(projectInput, { target: { value: '无论' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');
    expect(ws.fsListDir).toHaveBeenCalledTimes(1);

    // Unmatched requestId is ignored
    act(() => ws.emit({
      type: 'fs.ls_response',
      requestId: 'other-req',
      status: 'ok',
      entries: [{ name: 'wu_lun', isDir: true }],
    }));
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    // Matching response with existing wu_lun (including symlink name entry with isDir: false) and wu_lun_1 increments dir to wu_lun_2
    act(() => ws.emit({
      type: 'fs.ls_response',
      requestId: 'ls-req-1',
      status: 'ok',
      entries: [
        { name: 'wu_lun', isDir: false },
        { name: 'wu_lun_1', isDir: true },
      ],
    }));
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun_2');

    // Manual edit locks dir against late fs.ls_response updates
    rendered.unmount();
    const ws2 = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'ls-req-2'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const second = render(<NewSessionDialog ws={ws2 as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const projectInput2 = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput2 = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;
    fireEvent.input(projectInput2, { target: { value: '无论' } });
    fireEvent.input(dirInput2, { target: { value: '/custom/wu_lun' } });

    act(() => ws2.emit({
      type: 'fs.ls_response',
      requestId: 'ls-req-2',
      status: 'ok',
      entries: [{ name: 'wu_lun', isDir: true }],
    }));
    expect(dirInput2.value).toBe('/custom/wu_lun');

    // Unmounting before response arrives cleans up owned data request
    second.unmount();
    const ws3 = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'ls-req-3'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const third = render(<NewSessionDialog ws={ws3 as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    third.unmount();
    expect(ws3.forgetOwnedDataRequest).toHaveBeenCalledWith('ls-req-3');
  });

  it('defers Enter/Click start on auto-dir while ~/.imcodes/projects query is pending, resolves collision/error/timeout cleanly, and does not delay manual dir', async () => {
    // 1. Pressing Enter while listing is pending waits, then launches with deduplicated wu_lun_1
    const wsEnter = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-enter'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const rEnter = render(<NewSessionDialog ws={wsEnter as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: '无论' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
    expect(wsEnter.sendSessionCommand).not.toHaveBeenCalled();

    act(() => wsEnter.emit({
      type: 'fs.ls_response',
      requestId: 'req-enter',
      status: 'ok',
      entries: [{ name: 'wu_lun', isDir: false }],
    }));
    expect(wsEnter.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(wsEnter.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: '无论',
      dir: '~/.imcodes/projects/wu_lun_1',
    }));
    rEnter.unmount();

    // 2. Clicking Start while listing is pending waits; error response falls back to empty set (wu_lun)
    const wsClickErr = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-err'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const rErr = render(<NewSessionDialog ws={wsClickErr as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: '无论' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(wsClickErr.sendSessionCommand).not.toHaveBeenCalled();

    act(() => wsClickErr.emit({
      type: 'fs.ls_response',
      requestId: 'req-err',
      status: 'error',
      error: 'forbidden_path',
    }));
    expect(wsClickErr.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(wsClickErr.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: '无论',
      dir: '~/.imcodes/projects/wu_lun',
    }));
    rErr.unmount();

    // 3. Bounded timeout releases ownedDataRequest and starts with base dir
    vi.useFakeTimers();
    try {
      const wsTimeout = {
        ...makeWs(),
        fsListDir: vi.fn(() => 'req-timeout'),
        forgetOwnedDataRequest: vi.fn(),
      };
      const rTimeout = render(<NewSessionDialog ws={wsTimeout as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
      fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: '无论' } });
      fireEvent.click(screen.getByRole('button', { name: /start/i }));
      expect(wsTimeout.sendSessionCommand).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(PROJECT_DIR_LIST_TIMEOUT_MS);
      });
      expect(wsTimeout.forgetOwnedDataRequest).toHaveBeenCalledWith('req-timeout');
      expect(wsTimeout.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(wsTimeout.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
        dir: '~/.imcodes/projects/wu_lun',
      }));
      rTimeout.unmount();
    } finally {
      vi.useRealTimers();
    }

    // 4. Manual dir starts immediately even while fsListDir query is still pending
    const wsManual = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-manual'),
      forgetOwnedDataRequest: vi.fn(),
    };
    render(<NewSessionDialog ws={wsManual as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: '无论' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '/manual/path' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
    expect(wsManual.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(wsManual.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      dir: '/manual/path',
    }));
  });

  it('invalidates previous node directory listing and auto-dir on ws switch, falls back on B error, ignores late A responses, and preserves manual dir', async () => {
    const wsA = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-a'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const wsB = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-b'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const onClose = vi.fn();
    const onSessionStarted = vi.fn();
    const rendered = render(
      <NewSessionDialog serverId="srv-a" ws={wsA as any} onClose={onClose} onSessionStarted={onSessionStarted} isProviderConnected={() => false} />,
    );
    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    fireEvent.input(projectInput, { target: { value: '无论' } });
    act(() => wsA.emit({
      type: 'fs.ls_response',
      requestId: 'req-a',
      status: 'ok',
      entries: [{ name: 'wu_lun', isDir: true }],
    }));
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun_1');

    // Switch ws from A to B while dialog stays mounted
    rendered.rerender(
      <NewSessionDialog serverId="srv-b" ws={wsB as any} onClose={onClose} onSessionStarted={onSessionStarted} isProviderConnected={() => false} />,
    );
    // Stale A suffix is invalidated immediately while B query is in flight
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    // Late message on A is completely ignored
    act(() => wsA.emit({
      type: 'fs.ls_response',
      requestId: 'req-a',
      status: 'ok',
      entries: [{ name: 'wu_lun', isDir: true }, { name: 'wu_lun_1', isDir: true }],
    }));
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    // B returns error -> empty set fallback, subsequent typing does NOT use A entries
    act(() => wsB.emit({
      type: 'fs.ls_response',
      requestId: 'req-b',
      status: 'error',
      error: 'failed',
    }));
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');
    fireEvent.input(projectInput, { target: { value: '其他' } });
    fireEvent.input(projectInput, { target: { value: '无论' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    // Manual edit stays locked across node switch
    const wsC = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-c'),
      forgetOwnedDataRequest: vi.fn(),
    };
    fireEvent.input(dirInput, { target: { value: '/custom/locked/path' } });
    rendered.rerender(
      <NewSessionDialog serverId="srv-c" ws={wsC as any} onClose={onClose} onSessionStarted={onSessionStarted} isProviderConnected={() => false} />,
    );
    expect(dirInput.value).toBe('/custom/locked/path');
  });

  it('never routes a stale pending Enter start from node A into node B when A resolves during B commit before A cleanup', async () => {
    const wsA = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-a-interleave'),
      forgetOwnedDataRequest: vi.fn(),
    };
    const wsB = {
      ...makeWs(),
      fsListDir: vi.fn(() => 'req-b-interleave'),
      forgetOwnedDataRequest: vi.fn(),
    };

    function InterleaveHarness({ target }: { target: 'a' | 'b' }) {
      const activeWs = target === 'a' ? wsA : wsB;
      const activeServerId = target === 'a' ? 'srv-a' : 'srv-b';
      useLayoutEffect(() => {
        if (target === 'b') {
          // Fires after B render commits and BEFORE A's useEffect cleanup runs
          wsA.emit({
            type: 'fs.ls_response',
            requestId: 'req-a-interleave',
            status: 'ok',
            entries: [{ name: 'wu_lun', isDir: true }],
          });
        }
      }, [target]);
      return (
        <NewSessionDialog
          serverId={activeServerId}
          ws={activeWs as any}
          onClose={vi.fn()}
          onSessionStarted={vi.fn()}
          isProviderConnected={() => false}
        />
      );
    }

    const rendered = render(<InterleaveHarness target="a" />);
    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    fireEvent.input(projectInput, { target: { value: '无论' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
    expect(wsA.sendSessionCommand).not.toHaveBeenCalled();

    // Switch to B; useLayoutEffect delivers A's fs.ls_response while B is committed
    rendered.rerender(<InterleaveHarness target="b" />);

    expect(wsA.sendSessionCommand).not.toHaveBeenCalled();
    expect(wsB.sendSessionCommand).not.toHaveBeenCalled();
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    // Session on B starts ONLY when user explicitly submits on B (and resolves with B's listing)
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(wsB.sendSessionCommand).not.toHaveBeenCalled();

    act(() => wsB.emit({
      type: 'fs.ls_response',
      requestId: 'req-b-interleave',
      status: 'ok',
      entries: [
        { name: 'wu_lun', isDir: true },
        { name: 'wu_lun_1', isDir: true },
      ],
    }));
    expect(wsA.sendSessionCommand).not.toHaveBeenCalled();
    expect(wsB.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(wsB.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: '无论',
      dir: '~/.imcodes/projects/wu_lun_2',
    }));
  });

  it('mounts safely without throwing when ws mock lacks onMessage and still auto-populates default dir', async () => {
    const partialWs = {
      connected: true,
      sendSessionCommand: vi.fn(),
    };
    render(<NewSessionDialog serverId="srv-partial" ws={partialWs as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    fireEvent.input(projectInput, { target: { value: '无论' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/wu_lun');

    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(partialWs.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: '无论',
      dir: '~/.imcodes/projects/wu_lun',
    }));
  });

  it('stops auto-updating dir once the user manually edits the dir input or picks via FileBrowser', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    fireEvent.input(projectInput, { target: { value: 'alpha' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/alpha');

    // Manual edit locks dir against future project name changes (even if cleared or edited):
    fireEvent.input(dirInput, { target: { value: '/custom/work' } });
    fireEvent.input(projectInput, { target: { value: 'beta' } });
    expect(dirInput.value).toBe('/custom/work');

    // Also test FileBrowser directory selection locks dir:
    cleanup();
    render(<NewSessionDialog ws={makeWs() as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.click(screen.getByTitle('browse'));
    fireEvent.click(screen.getByText('mock-select-dir'));
    const dirAfterBrowse = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;
    expect(dirAfterBrowse.value).toBe('/home/user/selected');
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'gamma' } });
    expect(dirAfterBrowse.value).toBe('/home/user/selected');
  });

  it('probes agent availability on mount, disables/greys uninstalled agents, falls back from unavailable default, and supports manual refresh', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    // Mount triggers initial non-forced detection:
    expect(ws.detectAgents).toHaveBeenCalledWith(false);
    const refreshBtn = screen.getByRole('button', { name: 'refresh_agents' }) as HTMLButtonElement;
    expect(refreshBtn.disabled).toBe(true);

    // Emit availability where default agy-sdk is NOT installed, while codex-sdk IS installed:
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: false, reason: 'agy CLI not found' },
        'codex-sdk': { installed: true },
        'claude-code-sdk': { installed: false, reason: 'claude not found' },
        'qoder-sdk': { installed: true },
      },
    }));

    await waitFor(() => {
      expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true');
    });

    const agyBtn = getAgentButton(AGY_SDK_PROVIDER_ID);
    expect(agyBtn.disabled).toBe(true);
    expect(agyBtn.classList.contains('is-unavailable')).toBe(true);
    expect(agyBtn.title).toBe('agent_not_installed_hint');

    // Clicking disabled/unavailable agent does not change active agent:
    fireEvent.click(agyBtn);
    expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true');

    // Refresh button is re-enabled and triggers forceRefresh: true when clicked:
    expect(refreshBtn.disabled).toBe(false);
    fireEvent.click(refreshBtn);
    expect(ws.detectAgents).toHaveBeenCalledWith(true);
    expect(refreshBtn.disabled).toBe(true);

    // Second availability response restores agy-sdk:
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true },
        'codex-sdk': { installed: true },
      },
    }));
    expect(refreshBtn.disabled).toBe(false);
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).disabled).toBe(false);
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).classList.contains('is-unavailable')).toBe(false);
  });

  it('stays fail-open on older daemons that do not respond to session.detect_agents', () => {
    vi.useFakeTimers();
    try {
      const ws = makeWs();
      render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

      expect(getAgentButton(AGY_SDK_PROVIDER_ID).disabled).toBe(false);
      expect(getAgentButton('codex-sdk').disabled).toBe(false);
      expect(getAgentButton('claude-code-sdk').disabled).toBe(false);

      // Even after refresh timeout expires without daemon response, refresh button recovers and cards remain enabled:
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      const refreshBtn = screen.getByRole('button', { name: 'refresh_agents' }) as HTMLButtonElement;
      expect(refreshBtn.disabled).toBe(false);
      expect(getAgentButton(AGY_SDK_PROVIDER_ID).disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-fallback picks only explicitly installed=true choices (skipping omitted entries) while keeping omitted entries clickable fail-open', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 2_000,
      agents: {
        // agy-sdk is unavailable, codex-sdk is omitted from the partial map, claude-code-sdk is explicitly true:
        [AGY_SDK_PROVIDER_ID]: { installed: false },
        'claude-code-sdk': { installed: true },
      },
    }));

    // Auto-fallback must select explicitly verified claude-code-sdk, NOT omitted codex-sdk:
    await waitFor(() => {
      expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true');
    });
    // Omitted entry remains clickable (fail-open):
    expect(getAgentButton('codex-sdk').disabled).toBe(false);

    // Older out-of-order checkedAt response must be ignored:
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 1_000,
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true },
        'claude-code-sdk': { installed: false },
      },
    }));
    expect(getAgentButton('claude-code-sdk').disabled).toBe(false);
  });

  it('never falls back to an incognito-incompatible agent when incognito mode is enabled', async () => {
    const ws = makeWs();
    (ws.getDaemonCapabilitySnapshot as any).mockReturnValue({
      daemonId: 'daemon-test',
      capabilities: ['git-remote-clone:v1', 'session.incognito:v1'],
      helloEpoch: 1,
      sentAt: Date.now(),
      observedAt: Date.now(),
    });
    const view = render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    // Enable incognito while agy-sdk is active:
    const incognitoCheckbox = view.container.querySelector('.incognito-create-option input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(incognitoCheckbox);
    expect(incognitoCheckbox.checked).toBe(true);

    // All incognito-compatible agents are unavailable, while CLI 'codex' (incognito-incompatible) is installed:
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 3_000,
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: false },
        'codex-sdk': { installed: false },
        'claude-code-sdk': { installed: false },
        'qoder-sdk': { installed: false },
        'copilot-sdk': { installed: false },
        'cursor-headless': { installed: false },
        'opencode-sdk': { installed: false },
        'grok-sdk': { installed: false },
        'kimi-sdk': { installed: false },
        'muse-code-sdk': { installed: false },
        [HERMES_AGENT_PROVIDER_ID]: { installed: false },
        'deepseek-harness': { installed: false },
        pi: { installed: false },
        'codebuddy-cn': { installed: false },
        'codebuddy-international': { installed: false },
        openclaw: { installed: false },
        'claude-code': { installed: false },
        codex: { installed: true },
        opencode: { installed: false },
      },
    }));

    // Must NOT fall back to disabled incognito-incompatible 'codex':
    await waitFor(() => {
      expect(getAgentButton('codex').getAttribute('aria-pressed')).toBe('false');
      expect(getAgentButton('codex').disabled).toBe(true);
    });
    const startBtn = view.container.querySelector('.dialog-footer .btn-primary') as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
  });

  it('disables Start and blocks handleStart when Custom provider SDK is enabled with an existing preset and all compatible SDKs are unavailable while agy-sdk is installed', async () => {
    const ws = makeWs();
    const view = render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    // Pre-populate a preset and select it:
    act(() => ws.emit({
      type: 'cc.presets_list',
      presets: [
        { name: 'custom-test-preset', authType: 'anthropic', baseUrl: 'https://example.invalid', token: 'sk-test', model: 'm1', contextWindow: 128000, customEnv: [] },
      ],
    }));

    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    fireEvent.input(projectInput, { target: { value: 'blocked-custom' } });

    // Availability map: agy-sdk is installed, while every CUSTOM_PROVIDER_SDK_AGENT_TYPES entry is false:
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 4_000,
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true },
        'claude-code-sdk': { installed: false },
        [CLAUDE_CODE_CLI_SDK_AGENT_TYPE]: { installed: false },
        'codex-sdk': { installed: false },
        'opencode-sdk': { installed: false },
        'deepseek-harness': { installed: false },
        pi: { installed: false },
        qwen: { installed: false },
      },
    }));

    await waitFor(() => {
      expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');
    });

    // Enable Custom provider SDK mode:
    const customCheckbox = screen.getByText('custom_provider_sdk').closest('label')?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(customCheckbox);

    // Custom mode stays checked (not cleared), agy-sdk is hidden, Start button MUST be disabled:
    expect(customCheckbox.checked).toBe(true);
    expect(view.container.querySelector(`[data-agent-type="${AGY_SDK_PROVIDER_ID}"]`)).toBeNull();
    const startBtn = view.container.querySelector('.dialog-footer .btn-primary') as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);

    // Even triggering Enter -> handleStart() must block submission without emitting session.start:
    fireEvent.keyDown(projectInput, { key: 'Enter' });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Toggling Custom provider SDK off restores agy-sdk and re-enables Start:
    fireEvent.click(customCheckbox);
    expect(customCheckbox.checked).toBe(false);
    expect(startBtn.disabled).toBe(false);
  });

  it.each([
    {
      name: 'prefers latest numeric Sol over older Sol and non-Sol default',
      models: [{ id: 'gpt-6-sol' }, { id: 'gpt-6.10-sol' }, { id: 'gpt-6.9-sol' }, { id: 'gpt-7-luna' }],
      defaultModel: 'gpt-6-sol',
      expected: 'gpt-6.10-sol',
      forbiddenOption: undefined as string | undefined,
    },
    {
      name: 'uses published older Sol without leaking static higher Sol',
      models: [{ id: 'gpt-6-sol' }, { id: 'gpt-5.6-sol' }],
      defaultModel: 'gpt-6-sol',
      expected: 'gpt-6-sol',
      forbiddenOption: 'gpt-6.2-sol',
    },
    {
      name: 'falls back to provider defaultModel when live catalog has no Sol',
      models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
      defaultModel: 'gpt-5.6',
      expected: 'gpt-5.6',
      forbiddenOption: 'gpt-6.2-sol',
    },
    {
      name: 'omits requestedModel when live catalog has no Sol and defaultModel is absent',
      models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
      defaultModel: undefined,
      expected: '',
      forbiddenOption: 'gpt-6.2-sol',
    },
    {
      name: 'omits requestedModel when live catalog has no Sol and defaultModel is not in catalog',
      models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
      defaultModel: 'nonexistent-default',
      expected: '',
      forbiddenOption: 'gpt-6.2-sol',
    },
  ])('codex-sdk adaptive default: $name', async ({ models, defaultModel, expected, forbiddenOption }) => {
    localStorage.setItem('imcodes-codex-model', 'gpt-6-sol');
    const ws = makeWs();
    render(<NewSessionDialog serverId="srv-adapt" ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'codex-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/codex-app' } });
    selectAgent('codex-sdk');

    await waitFor(() => expect(ws.send.mock.calls.some((call) => call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codex-sdk')).toBe(true));
    const req = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codex-sdk')?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: req?.requestId,
      models,
      ...(defaultModel ? { defaultModel } : {}),
    }));

    await waitFor(() => {
      const modelSelect = screen.getAllByRole('combobox')[1] as HTMLSelectElement;
      expect(modelSelect.value).toBe(expected);
    });
    if (forbiddenOption) {
      expect(screen.queryByRole('option', { name: forbiddenOption })).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    if (expected) {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
        agentType: 'codex-sdk',
        requestedModel: expected,
      }));
    } else {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
        agentType: 'codex-sdk',
      }));
      expect(ws.sendSessionCommand.mock.calls[0]?.[1]).not.toHaveProperty('requestedModel');
    }
  });

  it('codex-sdk preserves manual selection and third-party preset over late live catalog arrival and isolates nodes', async () => {
    // 1) Manual selection stays intact when a higher live Sol arrives later.
    const wsManual = makeWs();
    const first = render(<NewSessionDialog serverId="srv-manual" ws={wsManual as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'manual-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/manual-app' } });
    selectAgent('codex-sdk');
    await waitFor(() => expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('gpt-6.2-sol'));
    fireEvent.input(screen.getAllByRole('combobox')[1], { target: { value: 'gpt-6-sol' } });

    const manualReq = wsManual.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codex-sdk')?.[0];
    act(() => wsManual.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: manualReq?.requestId,
      models: [{ id: 'gpt-6.4-sol' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6-sol' }],
    }));
    expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('gpt-6-sol');
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(wsManual.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codex-sdk',
      requestedModel: 'gpt-6-sol',
    }));
    first.unmount();

    // 2) Third-party preset keeps its preset model when live catalog arrives; node B does not inherit node A catalog.
    const wsA = { ...makeWs(), getDaemonCapabilitySnapshot: vi.fn(() => ({ daemonId: 'daemon-a', capabilities: [], helloEpoch: 1, sentAt: 1, observedAt: 1 })) };
    const viewA = render(<NewSessionDialog serverId="srv-a" ws={wsA as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent('codex-sdk');
    const reqA = wsA.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codex-sdk')?.[0];
    act(() => wsA.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: reqA?.requestId,
      models: [{ id: 'gpt-6.8-sol' }, { id: 'gpt-6-sol' }],
    }));
    await waitFor(() => expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('gpt-6.8-sol'));
    viewA.unmount();

    const wsB = { ...makeWs(), connected: false, getDaemonCapabilitySnapshot: vi.fn(() => ({ daemonId: 'daemon-b', capabilities: [], helloEpoch: 1, sentAt: 1, observedAt: 1 })) };
    const viewB = render(<NewSessionDialog serverId="srv-b" ws={wsB as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent('codex-sdk');
    await waitFor(() => expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('gpt-6.2-sol'));
    expect(screen.queryByRole('option', { name: 'gpt-6.8-sol' })).toBeNull();
    viewB.unmount();

    // 3) Third-party preset on codex-sdk keeps preset model even when live catalog arrives; codex CLI sends no requestedModel.
    const wsPreset = makeWs();
    wsPreset.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [{
          name: 'MiniMax',
          env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
          availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
        }],
      });
      return () => {};
    });
    render(<NewSessionDialog serverId="srv-preset" ws={wsPreset as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'preset-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/preset-app' } });
    selectAgent('codex-sdk');
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options ?? []).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    fireEvent.input(presetSelect!, { target: { value: 'MiniMax' } });
    await waitFor(() => {
      const modelSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax-M2.7'));
      expect(modelSelect?.value).toBe('MiniMax-M2.7');
    });
    const presetReq = wsPreset.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codex-sdk' && call[0]?.ccPreset === 'MiniMax')?.[0];
    act(() => wsPreset.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      ccPreset: 'MiniMax',
      requestId: presetReq?.requestId,
      models: [{ id: 'gpt-6.4-sol' }],
    }));
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(wsPreset.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codex-sdk',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
    }));
  });

  it('does not let a cached vendor-only preset on the same node pollute a delayed non-preset codex-sdk dialog', async () => {
    // 1) Cache a vendor-only preset catalog on srv-same.
    const ws1 = makeWs();
    ws1.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [{
          name: 'MiniMax',
          env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
          availableModels: [{ id: 'MiniMax-M2.7' }],
        }],
      });
      return () => {};
    });
    const first = render(<NewSessionDialog serverId="srv-same" ws={ws1 as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    selectAgent('codex-sdk');
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options ?? []).some((option) => option.value === 'MiniMax'));
    fireEvent.input(presetSelect!, { target: { value: 'MiniMax' } });
    await waitFor(() => expect(ws1.send.mock.calls.some((c) => c[0]?.type === 'transport.list_models' && c[0]?.ccPreset === 'MiniMax')).toBe(true));
    const req1 = ws1.send.mock.calls.find((c) => c[0]?.type === 'transport.list_models' && c[0]?.ccPreset === 'MiniMax')?.[0];
    act(() => ws1.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      ccPreset: 'MiniMax',
      requestId: req1?.requestId,
      models: [{ id: 'MiniMax-M2.7' }],
      defaultModel: 'MiniMax-M2.7',
    }));
    first.unmount();

    // 2) Mount non-preset codex-sdk on the same node with delayed first-party reply: must use static gpt-6.2-sol, then upgrade on live reply.
    const ws2 = makeWs();
    render(<NewSessionDialog serverId="srv-same" ws={ws2 as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'first-party-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/first-party-app' } });
    selectAgent('codex-sdk');
    await waitFor(() => expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('gpt-6.2-sol'));
    expect(screen.queryByRole('option', { name: 'MiniMax-M2.7' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws2.sendSessionCommand).toHaveBeenLastCalledWith('start', expect.objectContaining({
      agentType: 'codex-sdk',
      requestedModel: 'gpt-6.2-sol',
    }));

    const req2 = ws2.send.mock.calls.find((c) => c[0]?.type === 'transport.list_models' && c[0]?.agentType === 'codex-sdk' && !c[0]?.ccPreset)?.[0];
    act(() => ws2.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: req2?.requestId,
      models: [{ id: 'gpt-6.5-sol' }, { id: 'gpt-6-sol' }],
    }));
    await waitFor(() => expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('gpt-6.5-sol'));
  });

  it('auto-populates readable underscore-only ASCII working directory without random suffixes and increments _1/_2 only on existing dirs while preserving sanitizeProjectName and manual dir lock', async () => {
    const ws = makeWs();
    render(<NewSessionDialog serverId="srv-cjk" ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;

    fireEvent.input(projectInput, { target: { value: '我的项目' } });
    const zhDir = dirInput.value;
    expect(zhDir).toBe('~/.imcodes/projects/wo_de_xiang_mu');

    fireEvent.input(projectInput, { target: { value: 'my-app' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/my_app');

    fireEvent.input(projectInput, { target: { value: '日本語テスト' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/ri_ben_yu_tesuto');

    // Empty/whitespace resets back to base projects dir.
    fireEvent.input(projectInput, { target: { value: '   ' } });
    expect(dirInput.value).toBe('~/.imcodes/projects/');

    // Submitting keeps raw project name; internal sanitizeProjectName stays untouched (uXXXX).
    fireEvent.input(projectInput, { target: { value: '我的项目' } });
    expect(dirInput.value).toBe(zhDir);
    expect(sanitizeProjectName('我的项目')).toBe('u6211_u7684_u9879_u76ee');
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: '我的项目',
      dir: zhDir,
    }));

    // Once directory is manually edited, further project name changes do not overwrite dir.
    fireEvent.input(dirInput, { target: { value: '/custom/work/path' } });
    fireEvent.input(projectInput, { target: { value: '另一个项目' } });
    expect(dirInput.value).toBe('/custom/work/path');
  });

  it('defaults to opus[1M] for claude-code-sdk without preset', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'test-cc' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'claude-code-sdk',
      requestedModel: 'opus[1M]',
    }));
  });

  it('defaults to opencode/big-pickle for opencode-sdk without preset', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('opencode-sdk');
    await waitFor(() => expect(getAgentButton('opencode-sdk').getAttribute('aria-pressed')).toBe('true'));
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'test-oc' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'opencode-sdk',
      requestedModel: 'opencode/big-pickle',
    }));
  });

  it('switching between claude-code-sdk and opencode-sdk updates defaults without residue, and preserves manual edits', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    const getModelSelect = () => {
      const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
      return selects.find((s) => Array.from(s.options).some((o) => o.value === 'opus[1M]'));
    };

    // 1. Select claude-code-sdk -> opus[1M]
    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(getModelSelect()?.value).toBe('opus[1M]'));

    // 2. Switch to opencode-sdk -> opencode/big-pickle
    selectAgent('opencode-sdk');
    await waitFor(() => expect(getAgentButton('opencode-sdk').getAttribute('aria-pressed')).toBe('true'));
    const ocInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
    expect(ocInput.value).toBe('opencode/big-pickle');

    // 3. Switch back to claude-code-sdk -> opus[1M]
    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(getModelSelect()?.value).toBe('opus[1M]'));

    // 4. Manually edit to sonnet -> preserved across async catalog messages
    const ccSelect2 = getModelSelect()!;
    fireEvent.input(ccSelect2, { target: { value: 'sonnet' } });
    expect(ccSelect2.value).toBe('sonnet');

    const request = ws.send.mock.calls
      .map((c: any) => c[0])
      .filter((msg: any) => msg?.type === 'transport.list_models' && msg?.agentType === 'claude-code-sdk')
      .at(-1);
    act(() => {
      ws.emit({
        type: 'transport.models_response',
        requestId: request?.requestId,
        agentType: 'claude-code-sdk',
        models: [
          { id: 'opus[1M]' },
          { id: 'sonnet' },
          { id: 'haiku' },
          { id: 'custom-claude-model' },
        ],
        defaultModel: 'opus[1M]',
      });
    });

    // Confirm that the async catalog response was actually consumed into the DOM
    await waitFor(() => {
      const currentSelect = getModelSelect()!;
      expect(Array.from(currentSelect.options).some((o) => o.value === 'custom-claude-model')).toBe(true);
    });

    // Verify user's manual selection was preserved
    expect(getModelSelect()?.value).toBe('sonnet');

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'manual-sonnet' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'claude-code-sdk',
      requestedModel: 'sonnet',
    }));
  });

  it('opencode-sdk falls back to transport defaultModel or first model when big-pickle is absent', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    selectAgent('opencode-sdk');
    await waitFor(() => expect(getAgentButton('opencode-sdk').getAttribute('aria-pressed')).toBe('true'));
    const ocInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
    expect(ocInput.value).toBe('opencode/big-pickle');

    await waitFor(() => {
      expect(ws.send.mock.calls.some((c: any) => c[0]?.type === 'transport.list_models' && c[0]?.agentType === 'opencode-sdk')).toBe(true);
    });
    const request = ws.send.mock.calls
      .map((c: any) => c[0])
      .filter((msg: any) => msg?.type === 'transport.list_models' && msg?.agentType === 'opencode-sdk')
      .at(-1);

    act(() => {
      ws.emit({
        type: 'transport.models_response',
        requestId: request?.requestId,
        agentType: 'opencode-sdk',
        models: [{ id: 'qwen2.5-coder:32b' }, { id: 'deepseek-coder-v2' }],
        defaultModel: 'qwen2.5-coder:32b',
      });
    });

    await waitFor(() => {
      const select = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((s) => s.tagName === 'SELECT' && Array.from(s.options).some((o) => o.value === 'qwen2.5-coder:32b'));
      expect(select?.value).toBe('qwen2.5-coder:32b');
    });
    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'test-fallback' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'opencode-sdk',
      requestedModel: 'qwen2.5-coder:32b',
    }));
  });

  it('Claude Code preset MiniMax does not block opencode/big-pickle when switching to opencode-sdk, and does not attach ccPreset to opencode payload', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    const listReqOc = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => {
      ws.emit({
        type: 'cc.presets.list_response',
        requestId: listReqOc.requestId,
        presets: [
          {
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
          },
        ],
      });
    });

    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));

    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options ?? []).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    fireEvent.input(presetSelect!, { target: { value: 'MiniMax' } });

    const getMiniMaxModelSelect = () => {
      const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
      return selects.find((s) => Array.from(s.options).some((o) => o.value === 'MiniMax-M2.7'));
    };
    await waitFor(() => expect(getMiniMaxModelSelect()?.value).toBe('MiniMax-M2.7'));

    // Switch to opencode-sdk: MiniMax preset in state must NOT block opencode/big-pickle
    selectAgent('opencode-sdk');
    await waitFor(() => expect(getAgentButton('opencode-sdk').getAttribute('aria-pressed')).toBe('true'));
    const ocInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
    expect(ocInput.value).toBe('opencode/big-pickle');

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'test-oc-preset' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'opencode-sdk',
      requestedModel: 'opencode/big-pickle',
    }));
    const ocPayload = ws.sendSessionCommand.mock.calls[0]?.[1];
    expect(ocPayload?.ccPreset).toBeUndefined();
  });

  it('restores MiniMax preset when switching from opencode-sdk back to claude-code-sdk', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    const listReqOc = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => {
      ws.emit({
        type: 'cc.presets.list_response',
        requestId: listReqOc.requestId,
        presets: [
          {
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
          },
        ],
      });
    });

    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));

    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options ?? []).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    fireEvent.input(presetSelect!, { target: { value: 'MiniMax' } });

    const getMiniMaxModelSelect = () => {
      const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
      return selects.find((s) => Array.from(s.options).some((o) => o.value === 'MiniMax-M2.7'));
    };
    await waitFor(() => expect(getMiniMaxModelSelect()?.value).toBe('MiniMax-M2.7'));

    // Switch to opencode-sdk
    selectAgent('opencode-sdk');
    await waitFor(() => expect(getAgentButton('opencode-sdk').getAttribute('aria-pressed')).toBe('true'));
    const ocInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
    expect(ocInput.value).toBe('opencode/big-pickle');

    // Switch back to claude-code-sdk: MiniMax preset is restored
    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(getMiniMaxModelSelect()?.value).toBe('MiniMax-M2.7'));

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'test-cc-restored' } });
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
    }));
  });

  it('passes serverId and sessionName context to saveSessionIdentityProfile when creating session with pending identity', async () => {
    const ws = makeWs();
    const onClose = vi.fn();
    const onSessionStarted = vi.fn();
    render(
      <NewSessionDialog
        serverId="srv-custom-1"
        ws={ws as any}
        onClose={onClose}
        onSessionStarted={onSessionStarted}
        isProviderConnected={() => false}
      />,
    );

    fireEvent.input(screen.getByPlaceholderText('my-project'), {
      target: { value: 'test-identity-project' },
    });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), {
      target: { value: '/tmp/test-identity-project' },
    });

    const identityTextarea = await screen.findByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(identityTextarea.disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'identityChooseFile' }));
    fireEvent.click(screen.getByText('mock-select-identity-file'));
    expect(identityTextarea.value).toBe('Identity loaded from a selected file.');

    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: 'test-identity-project',
    }));

    act(() => {
      ws.emit({
        type: 'session.event',
        event: 'started',
        session: 'deck_test_identity_project_brain',
        state: 'idle',
      });
    });

    await waitFor(() => {
      expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'session',
          scopeKey: 'srv-custom-1:deck_test_identity_project_brain',
          content: 'Identity loaded from a selected file.',
          sourceFile: '/home/user/agent-identity.md',
        }),
        {
          serverId: 'srv-custom-1',
          sessionName: 'deck_test_identity_project_brain',
        },
      );
      expect(onSessionStarted).toHaveBeenCalledWith('deck_test_identity_project_brain');
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it('hides CLI options permanently, defaults to codex-sdk from non-BYOK selections, allows switching other transport SDKs, and restores previous SDK on uncheck', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    // All 3 CLI choices start hidden and disabled
    for (const cliId of ['claude-code', 'codex', 'opencode']) {
      expect(getAgentButton(cliId).style.display).toBe('none');
      expect(getAgentButton(cliId).disabled).toBe(true);
    }

    // Start from agy-sdk, enable custom provider SDK -> snaps to codex-sdk and filters non-BYOK SDKs out
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');
    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true');
    });
    expect(document.querySelector(`[data-agent-type="${AGY_SDK_PROVIDER_ID}"]`)).toBeNull();
    expect(document.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="codex"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="opencode"]')).toBeNull();

    // Switching to another transport BYOK SDK stays selected without snapping back to codex-sdk
    selectAgent('claude-code-sdk');
    await waitFor(() => expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true'));
    selectAgent('kimi-sdk');
    await waitFor(() => expect(getAgentButton('kimi-sdk').getAttribute('aria-pressed')).toBe('true'));

    // Unchecking restores non-BYOK selection while keeping CLI choices hidden & disabled
    fireEvent.click(toggle);
    await waitFor(() => expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true'));
    for (const cliId of ['claude-code', 'codex', 'opencode']) {
      expect(getAgentButton(cliId).style.display).toBe('none');
      expect(getAgentButton(cliId).disabled).toBe(true);
    }

    // Also snaps openclaw -> codex-sdk when re-enabled
    selectAgent('openclaw');
    fireEvent.click(toggle);
    await waitFor(() => expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true'));
    expect(document.querySelector('[data-agent-type="openclaw"]')).toBeNull();
  });

  it('falls back to installed transport BYOK SDK (never CLI) when codex-sdk is uninstalled', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 5_000,
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true },
        'codex-sdk': { installed: false },
        'claude-code-sdk': { installed: true },
        'claude-code': { installed: true },
        codex: { installed: true },
      },
    }));

    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(getAgentButton('claude-code-sdk').getAttribute('aria-pressed')).toBe('true');
    });
    expect(document.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="codex"]')).toBeNull();
  });

  it('warns and blocks codex/codex-sdk when an OpenAI Compatible (wireApi=chat) preset is selected while allowing openai_responses', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);
    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.list_response',
      requestId: listReq.requestId,
      presets: [
        {
          name: 'ChatPreset',
          authType: 'openai',
          wireApi: 'chat',
          env: { OPENAI_BASE_URL: 'https://chat.example.com/v1', OPENAI_MODEL: 'deepseek-chat' },
        },
        {
          name: 'RespPreset',
          authType: 'openai',
          wireApi: 'responses',
          env: { OPENAI_BASE_URL: 'https://resp.example.com/v1', OPENAI_MODEL: 'gpt-5.4' },
        },
      ],
    }));

    const selectAgent = (type: string) => {
      fireEvent.click(document.querySelector(`[data-agent-type="${type}"]`) as HTMLButtonElement);
    };

    selectAgent('codex-sdk');
    await waitFor(() => expect(screen.getByText('ChatPreset (deepseek-chat)')).toBeDefined());
    const presetSelect = (screen.getByText('ChatPreset (deepseek-chat)').closest('select')) as HTMLSelectElement;
    fireEvent.input(presetSelect, { target: { value: 'ChatPreset' } });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('codexChatIncompatible');
    });
    const startBtn = screen.getByRole('button', { name: 'start' }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);

    // Switching to OpenAI Responses preset clears incompatibility notice & re-enables start
    fireEvent.input(presetSelect, { target: { value: 'RespPreset' } });
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
    expect((screen.getByRole('button', { name: 'start' }) as HTMLButtonElement).disabled).toBe(false);

    // Also blocks process codex with ChatPreset, while allowing claude-code-sdk with ChatPreset
    fireEvent.input(presetSelect, { target: { value: 'ChatPreset' } });
    selectAgent('codex');
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('codexChatIncompatible');
      expect((screen.getByRole('button', { name: 'start' }) as HTMLButtonElement).disabled).toBe(true);
    });

    selectAgent('claude-code-sdk');
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect((screen.getByRole('button', { name: 'start' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('waits for wsConnected before probing shells, agents, and openclaw sessions and preserves sessions on transient reconnect', async () => {
    const ws = Object.assign(makeWs(), { connected: false });
    const { rerender } = render(
      <NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />,
    );

    expect(ws.subSessionDetectShells).not.toHaveBeenCalled();
    expect(ws.detectAgents).not.toHaveBeenCalled();

    // Switch to openclaw bind mode while still offline -> should not emit openclaw.list_sessions
    selectAgent('openclaw');
    const modeSelect = screen.getByDisplayValue('newSession') as HTMLSelectElement;
    modeSelect.value = 'bind';
    fireEvent(modeSelect, new Event('change', { bubbles: true }));
    expect(await screen.findByText('noSessions')).toBeDefined();
    expect(ws.send.mock.calls.some((c: any[]) => c[0]?.type === 'openclaw.list_sessions')).toBe(false);

    // Connect WS -> re-runs shell detection, agent availability detection, and openclaw.list_sessions
    ws.connected = true;
    rerender(
      <NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />,
    );

    await waitFor(() => {
      expect(ws.subSessionDetectShells).toHaveBeenCalledTimes(1);
      expect(ws.detectAgents).toHaveBeenCalledWith(false);
      expect(ws.send.mock.calls.filter((c: any[]) => c[0]?.type === 'openclaw.list_sessions')).toHaveLength(1);
    });

    // Populate openclaw sessions, then briefly disconnect and reconnect -> populated options stay intact
    act(() => ws.emit({
      type: 'openclaw.sessions_response',
      sessions: [{ id: 'oc-live-1', label: 'OC Live 1' }],
    }));
    expect(await screen.findByRole('option', { name: 'OC Live 1' })).toBeDefined();

    ws.connected = false;
    rerender(
      <NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />,
    );
    expect(screen.getByRole('option', { name: 'OC Live 1' })).toBeDefined();

    ws.connected = true;
    rerender(
      <NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />,
    );
    expect(screen.getByRole('option', { name: 'OC Live 1' })).toBeDefined();
    expect(ws.subSessionDetectShells).toHaveBeenCalledTimes(2);
    expect(ws.send.mock.calls.filter((c: any[]) => c[0]?.type === 'openclaw.list_sessions')).toHaveLength(2);
  });

  it('supports one-click install with progress, failure retry, and immediate unlock without selecting or closing the dialog', async () => {
    const ws = makeWs();
    const onClose = vi.fn();
    const onSessionStarted = vi.fn();
    render(<NewSessionDialog ws={ws as any} onClose={onClose} onSessionStarted={onSessionStarted} isProviderConnected={() => false} />);

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true, installable: false },
        'qoder-sdk': { installed: false, installable: true },
        'kimi-sdk': { installed: false, installable: false },
        'claude-code': { installed: false, installable: true },
        qwen: { installed: false, installable: true },
      },
    }));

    const installBtn = await screen.findByTestId('session-agent-install-qoder-sdk') as HTMLButtonElement;
    expect(installBtn.disabled).toBe(false);
    // Non-installable & hidden choices do not render install buttons
    expect(screen.queryByTestId('session-agent-install-kimi-sdk')).toBeNull();
    expect(screen.queryByTestId('session-agent-install-claude-code')).toBeNull();
    expect(screen.queryByTestId('session-agent-install-qwen')).toBeNull();
    // Uninstalled qoder-sdk card stays disabled until installed
    expect(getAgentButton('qoder-sdk').disabled).toBe(true);

    // Clicking Install triggers installAgent('qoder-sdk') without selecting or submitting/closing dialog
    fireEvent.click(installBtn);
    expect(ws.installAgent).toHaveBeenCalledWith('qoder-sdk');
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSessionStarted).not.toHaveBeenCalled();

    // Live percentage progress renders cleanly
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'qoder-sdk',
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.INSTALLING,
      percent: 45,
      updatedAt: Date.now() + 10,
    }));
    const progressEl = await screen.findByTestId('session-agent-install-progress-qoder-sdk');
    expect(progressEl.textContent).toContain('45%');

    // Failure surfaces Retry button + error title
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'qoder-sdk',
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
      error: 'network_timeout',
      updatedAt: Date.now() + 20,
    }));
    const retryBtn = await screen.findByTestId('session-agent-install-qoder-sdk') as HTMLButtonElement;
    expect(retryBtn.textContent).toBe('installRetry');
    expect(retryBtn.title).toContain('network_timeout');

    // Completing install enables qoder-sdk immediately and clears the install button
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now() + 30,
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true, installable: false },
        'qoder-sdk': { installed: true, installable: true },
      },
    }));
    await waitFor(() => {
      expect(screen.queryByTestId('session-agent-install-qoder-sdk')).toBeNull();
      expect(getAgentButton('qoder-sdk').disabled).toBe(false);
    });
    selectAgent('qoder-sdk');
    expect(getAgentButton('qoder-sdk').getAttribute('aria-pressed')).toBe('true');
  });

  it('falls back from missing default agent to next visible installed SDK and never picks hidden CLI or qwen', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: false, installable: true },
        'claude-code-sdk': { installed: false, installable: true },
        'codex-sdk': { installed: true },
        'claude-code': { installed: true },
        codex: { installed: true },
        opencode: { installed: true },
        qwen: { installed: true },
      },
    }));

    await waitFor(() => {
      expect(getAgentButton('codex-sdk').getAttribute('aria-pressed')).toBe('true');
    });
    expect(getAgentButton('claude-code').getAttribute('aria-pressed')).toBe('false');
    expect(getAgentButton('qwen').getAttribute('aria-pressed')).toBe('false');
  });

  it('activating Install or Retry via keyboard Enter never submits NewSessionDialog even when project, dir, and default SDK are ready', async () => {
    const ws = makeWs();
    const onClose = vi.fn();
    const onSessionStarted = vi.fn();
    render(
      <NewSessionDialog
        ws={ws as any}
        onClose={onClose}
        onSessionStarted={onSessionStarted}
        isProviderConnected={() => false}
      />,
    );

    const projectInput = screen.getByPlaceholderText('my-project') as HTMLInputElement;
    const dirInput = screen.getByPlaceholderText('~/.imcodes/projects/my-project') as HTMLInputElement;
    fireEvent.input(projectInput, { target: { value: 'valid-proj' } });
    fireEvent.input(dirInput, { target: { value: '/work/valid-proj' } });

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: true, installable: false },
        'qoder-sdk': { installed: false, installable: true },
      },
    }));

    const installBtn = await screen.findByTestId('session-agent-install-qoder-sdk') as HTMLButtonElement;
    const keyDownEvt = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    installBtn.dispatchEvent(keyDownEvt);
    fireEvent.click(installBtn);

    expect(ws.installAgent).toHaveBeenCalledTimes(1);
    expect(ws.installAgent).toHaveBeenCalledWith('qoder-sdk');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');

    // Transition to Retry and activate Retry via Enter as well
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'qoder-sdk',
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
      error: 'network_timeout',
      updatedAt: Date.now() + 20,
    }));
    const retryBtn = await screen.findByTestId('session-agent-install-qoder-sdk') as HTMLButtonElement;
    expect(retryBtn.classList.contains('is-retry')).toBe(true);
    retryBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    fireEvent.click(retryBtn);

    expect(ws.installAgent).toHaveBeenCalledTimes(2);
    expect(ws.installAgent).toHaveBeenLastCalledWith('qoder-sdk');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(getAgentButton(AGY_SDK_PROVIDER_ID).getAttribute('aria-pressed')).toBe('true');

    // Counterexample: Enter inside text input still submits the form
    fireEvent.keyDown(projectInput, { key: 'Enter', bubbles: true });
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      project: 'valid-proj',
      dir: '/work/valid-proj',
      agentType: AGY_SDK_PROVIDER_ID,
    }));
  });

  it('displays codebuddy-cn free/credit model descriptions cleanly while submitting the raw model id', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'cb-app' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/cb-app' } });
    selectAgent('codebuddy-cn');

    const request = await waitFor(() => {
      const match = ws.send.mock.calls.find((call) => (
        call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codebuddy-cn'
      ))?.[0];
      expect(match).toBeDefined();
      return match;
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codebuddy-cn',
      requestId: request?.requestId,
      models: [
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', free: true },
      ],
      defaultModel: 'hy4flash-free',
    }));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'hy4flash-free (x0.00 credits)' })).toBeDefined();
      expect(screen.getByRole('option', { name: 'hy4std (x0.29 credits)' })).toBeDefined();
    });
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    expect(selects[0].value).toBe('hy4flash-free');
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codebuddy-cn',
      requestedModel: 'hy4flash-free',
    }));
  });

  it('uses authoritative live catalog for codebuddy-cn when hy4flash-free is absent instead of keeping stale static options', async () => {
    const ws = makeWs();
    render(<NewSessionDialog ws={ws as any} onClose={vi.fn()} onSessionStarted={vi.fn()} isProviderConnected={() => false} />);

    fireEvent.input(screen.getByPlaceholderText('my-project'), { target: { value: 'cb-live-only' } });
    fireEvent.input(screen.getByPlaceholderText('~/.imcodes/projects/my-project'), { target: { value: '~/projects/cb-live-only' } });
    selectAgent('codebuddy-cn');

    const request = await waitFor(() => {
      const match = ws.send.mock.calls.find((call) => (
        call[0]?.type === 'transport.list_models' && call[0]?.agentType === 'codebuddy-cn'
      ))?.[0];
      expect(match).toBeDefined();
      return match;
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codebuddy-cn',
      requestId: request?.requestId,
      models: [{ id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' }],
      defaultModel: 'hy4std',
    }));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'hy4std (x0.29 credits)' })).toBeDefined();
      expect(screen.queryByRole('option', { name: /hy4flash-free/ })).toBeNull();
    });
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    expect(selects[0].value).toBe('hy4std');
    fireEvent.click(screen.getByRole('button', { name: /start/i }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('start', expect.objectContaining({
      agentType: 'codebuddy-cn',
      requestedModel: 'hy4std',
    }));
  });
});
