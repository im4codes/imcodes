/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/preact';
import { CODEX_MODEL_IDS, selectLatestCodexSolModel } from '../../../src/shared/models/options.js';
import { AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';
import { loadAgyModelPreference } from '../../src/agy-model-preference.js';
import { __clearTransportModelCacheForTests } from '../../src/hooks/useTransportModels.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../../shared/hermes-agent.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '../../../shared/agent-types.js';
import { AGENT_AVAILABILITY_MSG, AGENT_INSTALL_STAGE, AGENT_INSTALL_STATUS } from '../../../shared/agent-availability.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'session.agentGroup.transport_sdk') return 'SDK';
      if (key === 'session.agentGroup.cli_process') return 'CLI';
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
  }),
}));

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

import { StartSubSessionDialog, resolveDefaultSubSessionType } from '../../src/components/StartSubSessionDialog.js';

const makeWs = () => {
  const handlers = new Set<(msg: unknown) => void>();
  return {
    connected: true,
    send: vi.fn(),
    onMessage: vi.fn((handler: (msg: unknown) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    emit: (msg: unknown) => {
      handlers.forEach((h) => h(msg));
    },
    subSessionDetectShells: vi.fn(),
    detectAgents: vi.fn(),
    installAgent: vi.fn(),
  };
};

describe('StartSubSessionDialog', () => {
  afterEach(() => {
    localStorage.clear();
    __clearTransportModelCacheForTests();
    cleanup();
  });

  it('shows Claude, Codex, Qoder, OpenCode, Grok, Hermes, DeepSeek Harness, and Pi options', () => {
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /claude_code_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /codex_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /qoder_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /opencode_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /grok_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /agy_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /hermes_agent/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /deepseek_harness/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^pi$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /cc_cli_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini cli/i })).toBeNull();
  });

  it.each([
    { allowedAgentTypes: undefined },
    { allowedAgentTypes: [CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'gemini-sdk', 'gemini', 'claude-code-sdk', 'claude-code', 'codex', 'opencode', 'shell'] },
  ])('never restores unavailable CC CLI SDK, Gemini SDK, Gemini CLI, or hidden CLI modes via an allow-list (%j)', async ({ allowedAgentTypes }) => {
    const onStart = vi.fn();
    const { container } = render(
      <StartSubSessionDialog ws={makeWs() as any} defaultCwd="/tmp" allowedAgentTypes={allowedAgentTypes}
        isProviderConnected={() => false} getRemoteSessions={() => []} refreshSessions={vi.fn()}
        onStart={onStart} onClose={vi.fn()} />,
    );
    expect(screen.queryByRole('button', { name: /cc_cli_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini cli/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /claude_code_cli/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /codex_cli/i })).toBeNull();
    for (const hiddenType of [CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'gemini-sdk', 'gemini', 'claude-code', 'codex', 'opencode']) {
      const unavailable = container.querySelector<HTMLButtonElement>(`[data-agent-type="${hiddenType}"]`);
      if (unavailable) {
        expect(unavailable.style.display).toBe('none');
        expect(unavailable.disabled).toBe(true);
        fireEvent.click(unavailable);
      }
    }
    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    await waitFor(() => expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('claude-code-sdk'));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.anything());
    fireEvent.click(screen.getByRole('button', { name: /shell/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('shell', '/bin/bash', '/tmp', undefined, undefined);
  });

  it.each([
    [CLAUDE_CODE_CLI_SDK_AGENT_TYPE],
    ['gemini-sdk'],
    ['gemini'],
    ['gemini-sdk', 'gemini'],
  ])('cannot launch when the only allowed types are unavailable (%j)', (...allowedAgentTypes) => {
    const onStart = vi.fn();
    render(<StartSubSessionDialog ws={makeWs() as any} defaultCwd="/tmp"
      allowedAgentTypes={allowedAgentTypes} isProviderConnected={() => false}
      getRemoteSessions={() => []} refreshSessions={vi.fn()} onStart={onStart} onClose={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /cc_cli_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /gemini cli/i })).toBeNull();
    const launch = screen.getByRole('button', { name: /launch/i }) as HTMLButtonElement;
    expect(launch.disabled).toBe(true);
    fireEvent.click(launch);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('defaults to agy-sdk and renders transport/process groups separately', () => {
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const activeBtn = container.querySelector('.session-agent-card.active') as HTMLButtonElement | null;
    expect(activeBtn?.getAttribute('data-agent-type')).toBe(AGY_SDK_PROVIDER_ID);
    expect(activeBtn?.textContent).toMatch(/agy_sdk/i);

    const groupTitles = Array.from(container.querySelectorAll('.session-agent-group-title')).map((el) => el.textContent?.trim());
    expect(groupTitles).toEqual(['SDK', 'CLI']);

    const groups = Array.from(container.querySelectorAll('.session-agent-group'));
    expect(groups).toHaveLength(2);
    expect(groups[0].textContent).toMatch(/claude_code_sdk/i);
    expect(groups[0].textContent).toMatch(/codex_sdk/i);
    expect(groups[0].textContent).toMatch(/qoder_sdk/i);
    expect(groups[0].textContent).toMatch(/copilot_sdk/i);
    expect(groups[0].textContent).toMatch(/cursor_headless/i);
    const cliVisibleIds = Array.from(groups[1].querySelectorAll<HTMLButtonElement>('button[data-agent-type]'))
      .filter((btn) => btn.style.display !== 'none')
      .map((btn) => btn.getAttribute('data-agent-type'));
    expect(cliVisibleIds).toEqual(['shell', 'script']);
    for (const cliId of ['claude-code', 'codex', 'opencode']) {
      const cliBtn = groups[1].querySelector<HTMLButtonElement>(`button[data-agent-type="${cliId}"]`)!;
      expect(cliBtn.style.display).toBe('none');
      expect(cliBtn.disabled).toBe(true);
    }
    expect(screen.queryByText('qwen_provider_hint')).toBeNull();
  });

  it('can reuse the launcher for a supervision pool without exposing unsupported session types', () => {
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        allowedAgentTypes={['claude-code-sdk', 'codex-sdk', 'qwen', 'openclaw']}
        overlayClassName="session-settings-child-overlay"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(container.querySelector('.session-settings-child-overlay')).toBeTruthy();
    expect(screen.getByRole('button', { name: /claude_code_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /codex_sdk/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^qwen$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^openclaw$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /qoder_sdk/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /codex_cli/i })).toBeNull();
  });

  it('defaults level to high for supported transports', () => {
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    expect(selects[0].value).toBe('high');
  });

  it('passes thinking level for codex-sdk sub-sessions', () => {
    const onStart = vi.fn();
    const expectedFallback = selectLatestCodexSolModel(CODEX_MODEL_IDS)!;
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, {
      requestedModel: expectedFallback,
      thinking: 'high',
    });
  });

  it('locks sub-session cwd to the current directory', () => {
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp/current"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const cwdInput = screen.getByPlaceholderText('subsessionWorkingDirectoryPlaceholder') as HTMLInputElement;
    expect(cwdInput.value).toBe('/tmp/current');
    expect(cwdInput.disabled).toBe(true);
    expect(screen.queryByTitle('Browse')).toBeNull();
    expect(screen.queryByPlaceholderText('git_remote_url_placeholder')).toBeNull();
  });

  it('passes requestedModel for codex-sdk sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const modelSelect = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
    fireEvent.input(modelSelect, { target: { value: 'gpt-5.5' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'gpt-5.5',
      thinking: 'high',
    });
  });

  it('replaces the Claude default with the latest Codex Sol default when switching to codex-sdk', async () => {
    const onStart = vi.fn();
    const expectedFallback = selectLatestCodexSolModel(CODEX_MODEL_IDS)!;
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const modelSelect = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
    await waitFor(() => expect(modelSelect.value).toBe(expectedFallback));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, {
      requestedModel: expectedFallback,
      thinking: 'high',
    });
  });

  it('starts qoder-sdk sub-sessions without proof-gated model or thinking extras', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /qoder_sdk/i }));
    expect(screen.queryByText('thinking')).toBeNull();
    expect(screen.queryByText('model')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('qoder-sdk', undefined, '/tmp', undefined, undefined);
  });

  it('passes a provider-qualified model for OpenCode SDK sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /opencode_sdk/i }));
    fireEvent.input(screen.getByPlaceholderText('selectModel'), { target: { value: 'anthropic/claude-sonnet-4-5' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('opencode-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'anthropic/claude-sonnet-4-5',
    });
  });

  it('clicking the backdrop does not call onClose', () => {
    const onClose = vi.fn();
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={onClose}
      />,
    );

    const backdrop = container.querySelector('.dialog-overlay') as HTMLElement | null;
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop!, { target: backdrop });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('selects a CC SDK model from one preset for a sub-session', async () => {
    const onStart = vi.fn();
    const handlers = new Set<(msg: unknown) => void>();
    const ws = {
      ...makeWs(),
      connected: true,
      onMessage: vi.fn((handler: (msg: unknown) => void) => {
        handlers.add(handler);
        handler({
          type: 'cc.presets.list_response',
          presets: [{
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
          }],
        });
        return () => handlers.delete(handler);
      }),
    };

    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    // Third-party CC presets run via the CC SDK transport.
    expect(screen.getByText('api_provider')).toBeDefined();

    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax'));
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
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith(
      'claude-code-sdk', undefined, '/tmp', undefined,
      expect.objectContaining({ ccPreset: 'MiniMax', requestedModel: 'MiniMax-M3' }),
    );
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.list_models',
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
    }));
  });

  it('shows the qwen provider-specific hint for qwen sub-sessions', async () => {
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // qwen's card is intentionally hidden (display: none) from the default
    // picker now -- still a real, clickable DOM node. getByRole's `name`
    // match can't find it even with `hidden: true`: accessible-name
    // computation excludes text from display:none descendants regardless of
    // that option, which only bypasses the "is this role excluded" gate, not
    // name computation. A plain attribute query sidesteps that entirely,
    // without changing what the test actually verifies.
    fireEvent.click(document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement);

    await waitFor(() => expect(screen.getByText('qwen_provider_selected_hint')).toBeDefined());
  });

  it('shows CC preset controls and passes preset for qwen sub-sessions', async () => {
    const onStart = vi.fn();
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

    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    // qwen's card is intentionally hidden (display: none) from the default
    // picker now -- still a real, clickable DOM node. getByRole's `name`
    // match can't find it even with `hidden: true`: accessible-name
    // computation excludes text from display:none descendants regardless of
    // that option, which only bypasses the "is this role excluded" gate, not
    // name computation. A plain attribute query sidesteps that entirely,
    // without changing what the test actually verifies.
    fireEvent.click(document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());
    expect(screen.getByText('qwen_provider_selected_hint')).toBeDefined();
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    presetSelect!.value = 'MiniMax';
    fireEvent.input(presetSelect!, { target: { value: presetSelect!.value } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('qwen', undefined, '/tmp', undefined, {
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
      thinking: 'high',
    });
  });

  it('custom provider SDK allows selecting dsh from the SDK-compatible types and passes the selected preset', async () => {
    const onStart = vi.fn();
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

    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText(/custom_provider_sdk/i));

    await waitFor(() => expect(screen.getByRole('button', { name: /codex_sdk/i }).className).toContain('active'));
    // Non-supported and CLI process types (e.g., gemini-sdk, claude-code, codex) are filtered out.
    expect(screen.queryByRole('button', { name: /gemini_sdk/i })).toBeNull();
    expect(document.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="codex"]')).toBeNull();
    expect(screen.getByRole('button', { name: /claude_code_sdk/i })).toBeDefined();
    // dsh (deepseek-harness) is now a visible, selectable button when custom provider SDK is on.
    const dshBtn = screen.getByRole('button', { name: /deepseek_harness/i }) as HTMLButtonElement;
    expect(dshBtn.disabled).toBe(false);
    expect(screen.getByText('custom_provider_preset')).toBeDefined();

    // Select dsh and launch the sub-session; the preset should still be passed through.
    fireEvent.click(dshBtn);
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('deepseek-harness', undefined, '/tmp', undefined, expect.objectContaining({
      ccPreset: 'MiniMax',
    }));
  });

  it('opens third-party API selection from an incompatible sub-session agent and keeps the switch mounted', async () => {
    const onStart = vi.fn();
    const ws = makeWs();
    ws.onMessage.mockImplementation((handler: (msg: unknown) => void) => {
      handler({
        type: 'cc.presets.list_response',
        presets: [
          { name: 'Provider A', env: { ANTHROPIC_MODEL: 'a-model' }, defaultModel: 'a-model' },
          { name: 'Provider B', env: { ANTHROPIC_MODEL: 'b-model' }, defaultModel: 'b-model' },
        ],
      });
      return () => {};
    });

    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);

    const presetSelect = await waitFor(() => {
      const candidate = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((select) => Array.from(select.options).some((option) => option.value === 'Provider B'));
      expect(candidate).toBeDefined();
      expect((screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement).checked).toBe(true);
      return candidate!;
    });
    fireEvent.input(presetSelect, { target: { value: 'Provider B' } });
    fireEvent.click(screen.getByRole('button', { name: /^pi$/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('pi', undefined, '/tmp', undefined, expect.objectContaining({
      ccPreset: 'Provider B',
      requestedModel: 'b-model',
    }));
  });

  it('shows a toast when qwen sub-session preset JSON is copied to the clipboard', async () => {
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
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
        onToast={onToast}
      />,
    );

    // qwen's card is intentionally hidden (display: none) from the default
    // picker now -- still a real, clickable DOM node. getByRole's `name`
    // match can't find it even with `hidden: true`: accessible-name
    // computation excludes text from display:none descendants regardless of
    // that option, which only bypasses the "is this role excluded" gate, not
    // name computation. A plain attribute query sidesteps that entirely,
    // without changing what the test actually verifies.
    fireEvent.click(document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());

    fireEvent.click(screen.getByRole('button', { name: /api_provider_add_edit/i }));
    fireEvent.click(screen.getByRole('button', { name: 'api_provider_export_json' }));

    await waitFor(() => {
      expect(clipboardWriteText).toHaveBeenCalledOnce();
    });
    expect(JSON.parse(clipboardWriteText.mock.calls[0][0])).toMatchObject({ name: 'MiniMax' });
    expect(onToast).toHaveBeenCalledWith('api_provider_export_success');
  });

  it('prefills default qwen preset values instead of leaving placeholders only', async () => {
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // qwen's card is intentionally hidden (display: none) from the default
    // picker now -- still a real, clickable DOM node. getByRole's `name`
    // match can't find it even with `hidden: true`: accessible-name
    // computation excludes text from display:none descendants regardless of
    // that option, which only bypasses the "is this role excluded" gate, not
    // name computation. A plain attribute query sidesteps that entirely,
    // without changing what the test actually verifies.
    fireEvent.click(document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /api_provider_add_edit/i }));

    expect(screen.getByDisplayValue('https://api.minimax.io/anthropic')).toBeDefined();
    expect(screen.getByDisplayValue('MiniMax-M2.7')).toBeDefined();
    expect(screen.getByDisplayValue('API_TIMEOUT_MS')).toBeDefined();
    expect(screen.getByDisplayValue('3000000')).toBeDefined();
    expect(screen.getByDisplayValue('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')).toBeDefined();
  });

  it('saves OpenAI compatible preset when selected in subsession preset editor', async () => {
    const ws = makeWs();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const subListReq1 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    ws.emit({ type: 'cc.presets.list_response', requestId: subListReq1.requestId, presets: [] });

    fireEvent.click(document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByText('compatible_api_via_qwen')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /api_provider_add_edit/i }));

    const openaiRadio = screen.getByLabelText(/protocolOpenAi/i);
    fireEvent.click(openaiRadio);

    expect((screen.getByDisplayValue('https://api.minimax.chat/v1') as HTMLInputElement)).toBeDefined();
    expect((screen.getByDisplayValue('MiniMax-Text-01') as HTMLInputElement)).toBeDefined();

    fireEvent.input(screen.getByPlaceholderText('namePlaceholder'), { target: { value: 'OpenAI-Sub' } });
    fireEvent.click(screen.getByRole('button', { name: 'saveButton' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'cc.presets.save',
      requestId: expect.any(String),
      presets: [
        expect.objectContaining({
          name: 'OpenAI-Sub',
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

  it('keeps selected PresetB or Default when PresetA discovery completes asynchronously in sub-session dialog', async () => {
    const ws = makeWs();
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );
    const subListReq2 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    ws.emit({
      type: 'cc.presets.list_response',
      requestId: subListReq2.requestId,
      version: 'v1',
      presets: [
        { name: 'PresetA', env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' }, defaultModel: 'a1', availableModels: [{ id: 'a1' }] },
        { name: 'PresetB', env: { ANTHROPIC_BASE_URL: 'https://b.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'b1' }, defaultModel: 'b1', availableModels: [{ id: 'b1' }] },
      ],
    });

    fireEvent.click(document.querySelector('[data-agent-type="claude-code-sdk"]') as HTMLButtonElement);
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((s) => Array.from(s.options).some((o) => o.value === 'PresetB'))!;
    fireEvent.input(presetSelect, { target: { value: 'PresetB' } });

    fireEvent.click(screen.getByRole('button', { name: /api_provider_add_edit/i }));
    const editBtnA = document.querySelector('[data-cc-preset-row="PresetA"] button') as HTMLButtonElement;
    fireEvent.click(editBtnA);
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));

    const saveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    ws.emit({ type: 'cc.presets.save_response', requestId: saveCall.requestId, ok: true, version: 'v2', presets: saveCall.presets });

    await waitFor(() => {
      expect(ws.send.mock.calls.some((call: any[]) => call[0]?.type === 'cc.presets.discover_models')).toBe(true);
    });
    const discoverCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];
    ws.emit({
      type: 'cc.presets.discover_models_response',
      requestId: discoverCall.requestId,
      ok: true,
      presetName: 'PresetA',
      preset: {
        name: 'PresetA',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a2' },
        defaultModel: 'a2',
        availableModels: [{ id: 'a1' }, { id: 'a2' }],
      },
    });

    await waitFor(() => {
      expect(presetSelect.value).toBe('PresetB');
    });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      ccPreset: 'PresetB',
      requestedModel: 'b1',
    }));
  });

  it('preserves switched PresetB across async Save/Delete and explicit model choice during Discovery in sub-session dialog', async () => {
    const ws = makeWs();
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );
    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    ws.emit({
      type: 'cc.presets.list_response',
      requestId: listReq.requestId,
      version: 'v1',
      presets: [
        { name: 'PresetA', env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'a1' }, defaultModel: 'a1', availableModels: [{ id: 'a1' }, { id: 'a2' }] },
        { name: 'PresetB', env: { ANTHROPIC_BASE_URL: 'https://b.test', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'b1' }, defaultModel: 'b1', availableModels: [{ id: 'b1' }] },
      ],
    });

    fireEvent.click(document.querySelector('[data-agent-type="claude-code-sdk"]') as HTMLButtonElement);
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((s) => Array.from(s.options).some((o) => o.value === 'PresetB'))!;

    fireEvent.click(screen.getByRole('button', { name: /api_provider_add_edit/i }));
    fireEvent.input(screen.getByPlaceholderText('namePlaceholder'), { target: { value: 'PresetNew' } });
    fireEvent.input(screen.getByPlaceholderText('apiKeyPlaceholder'), { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: 'saveButton' }));
    const saveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];

    fireEvent.input(presetSelect, { target: { value: 'PresetB' } });
    await act(async () => {
      ws.emit({ type: 'cc.presets.save_response', requestId: saveCall.requestId, ok: true, version: 'v2', presets: saveCall.presets });
    });
    expect(presetSelect.value).toBe('PresetB');

    const newRowButtons = document.querySelectorAll('[data-cc-preset-row="PresetNew"] button');
    fireEvent.click(newRowButtons[newRowButtons.length - 1]);
    const deleteCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    await act(async () => {
      ws.emit({ type: 'cc.presets.save_response', requestId: deleteCall.requestId, ok: true, version: 'v3', presets: deleteCall.presets });
    });
    expect(presetSelect.value).toBe('PresetB');

    // Explicit model choice during PresetA discovery must not be overwritten by response
    fireEvent.input(presetSelect, { target: { value: 'PresetA' } });
    const editBtnA = document.querySelector('[data-cc-preset-row="PresetA"] button') as HTMLButtonElement;
    fireEvent.click(editBtnA);
    fireEvent.click(screen.getByRole('button', { name: 'discoverModels' }));
    const discSaveCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.save').at(-1)![0];
    ws.emit({ type: 'cc.presets.save_response', requestId: discSaveCall.requestId, ok: true, version: 'v4', presets: discSaveCall.presets });
    await waitFor(() => {
      expect(ws.send.mock.calls.some((call: any[]) => call[0]?.type === 'cc.presets.discover_models')).toBe(true);
    });
    const discCall = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.discover_models').at(-1)![0];
    const modelSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .filter((s) => Array.from(s.options).some((o) => o.value === 'a2'))
      .at(-1)!;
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
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      ccPreset: 'PresetA',
      requestedModel: 'a2',
    }));
  });

  it('passes thinking level for qwen sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    // qwen's card is intentionally hidden (display: none) from the default
    // picker now -- still a real, clickable DOM node. getByRole's `name`
    // match can't find it even with `hidden: true`: accessible-name
    // computation excludes text from display:none descendants regardless of
    // that option, which only bypasses the "is this role excluded" gate, not
    // name computation. A plain attribute query sidesteps that entirely,
    // without changing what the test actually verifies.
    fireEvent.click(document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement);
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.input(selects[0], { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('qwen', undefined, '/tmp', undefined, { thinking: 'high' });
  });

  it('omits launchCount for the default quantity of one, keeping a single launch unchanged', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith(AGY_SDK_PROVIDER_ID, undefined, '/tmp', undefined, {
      requestedModel: AGY_DEFAULT_MODEL_ID,
    });
    const extra = onStart.mock.calls[0]?.[4] as Record<string, unknown> | undefined;
    expect(extra).not.toHaveProperty('launchCount');
  });

  it('passes launchCount when a quantity greater than one is requested', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    fireEvent.input(screen.getByLabelText('launch_count'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith('claude-code-sdk', undefined, '/tmp', undefined,
      expect.objectContaining({ launchCount: 3 }));
  });

  it('clamps an out-of-range quantity into [1, MAX] instead of trusting raw input', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    fireEvent.input(screen.getByLabelText('launch_count'), { target: { value: '999' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('claude-code-sdk', undefined, '/tmp', undefined,
      expect.objectContaining({ launchCount: 20 }));
  });

  it('passes requestedModel for copilot-sdk sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /copilot_sdk/i }));
    const modelSelect = document.getElementById('sub-session-model-copilot-sdk') as HTMLSelectElement;
    fireEvent.input(modelSelect, { target: { value: 'gpt-5.4-mini' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('copilot-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'gpt-5.4-mini',
      thinking: 'high',
    });
  });

  it('passes requestedModel for kimi-sdk sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /kimi_sdk/i }));
    fireEvent.input(screen.getByPlaceholderText('selectModel'), { target: { value: 'moonshot-v1-auto,thinking' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('kimi-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'moonshot-v1-auto,thinking',
    });
  });

  it('defaults to opus[1M] for claude-code-sdk and big-pickle for opencode-sdk, preserving manual edits across models_response', async () => {
    const onStart = vi.fn();
    const ws = makeWs();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
        allowedAgentTypes={['claude-code-sdk', 'opencode-sdk']}
      />,
    );

    // 1. claude-code-sdk clicked -> defaults to opus[1M]
    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      requestedModel: 'opus[1M]',
    }));

    // 2. opencode-sdk clicked -> defaults to opencode/big-pickle
    fireEvent.click(screen.getByRole('button', { name: /opencode_sdk/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('opencode-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      requestedModel: 'opencode/big-pickle',
    }));

    // 3. Switch back to claude-code-sdk -> back to opus[1M] without cross contamination
    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      requestedModel: 'opus[1M]',
    }));

    // 4. Manually edit model to sonnet -> preserved across async catalog response
    const modelSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((s) => Array.from(s.options).some((o) => o.value === 'opus[1M]'))!;
    fireEvent.input(modelSelect, { target: { value: 'sonnet' } });
    expect(modelSelect.value).toBe('sonnet');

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
          { id: 'custom-claude-sub-model' },
        ],
        defaultModel: 'opus[1M]',
      });
    });

    await waitFor(() => {
      expect(Array.from(modelSelect.options).some((o) => o.value === 'custom-claude-sub-model')).toBe(true);
    });
    expect(modelSelect.value).toBe('sonnet');

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      requestedModel: 'sonnet',
    }));
  });

  it('opencode-sdk sub-session falls back to transport defaultModel or first model when big-pickle is absent', async () => {
    const onStart = vi.fn();
    const ws = makeWs();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
        allowedAgentTypes={['claude-code-sdk', 'opencode-sdk']}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /opencode_sdk/i }));
    const ocInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
    expect(ocInput.value).toBe('opencode/big-pickle');

    const request = ws.send.mock.calls.find(([msg]: any) => msg?.type === 'transport.list_models' && msg?.agentType === 'opencode-sdk')?.[0];
    act(() => {
      ws.emit({
        type: 'transport.models_response',
        requestId: request?.requestId,
        agentType: 'opencode-sdk',
        models: [{ id: 'qwen2.5-coder:32b' }, { id: 'deepseek-coder-v2' }],
        defaultModel: 'qwen2.5-coder:32b',
      });
    });

    await waitFor(() => expect((document.getElementById('sub-session-model-opencode-sdk') as HTMLSelectElement)?.value).toBe('qwen2.5-coder:32b'));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('opencode-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      requestedModel: 'qwen2.5-coder:32b',
    }));
  });

  it('Claude Code preset MiniMax carries onto opencode-sdk, stays excluded from non-preset SDKs, and restores on switch back', async () => {
    const onStart = vi.fn();
    const ws = makeWs();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
        allowedAgentTypes={['claude-code-sdk', 'opencode-sdk', 'copilot-sdk']}
      />,
    );

    const subListReq3 = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => {
      ws.emit({
        type: 'cc.presets.list_response',
        requestId: subListReq3.requestId,
        presets: [{
          name: 'MiniMax',
          env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
          availableModels: [{ id: 'MiniMax-M2.7' }],
        }],
      });
    });

    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax'))!;
    expect(presetSelect).toBeDefined();
    fireEvent.input(presetSelect, { target: { value: 'MiniMax' } });

    const getMiniMaxModelSelect = () => {
      const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
      return selects.find((s) => Array.from(s.options).some((o) => o.value === 'MiniMax-M2.7'));
    };
    await waitFor(() => expect(getMiniMaxModelSelect()?.value).toBe('MiniMax-M2.7'));

    // Switch to opencode-sdk -> MiniMax preset applies to BYOK-capable opencode-sdk
    fireEvent.click(screen.getByRole('button', { name: /opencode_sdk/i }));
    await waitFor(() => expect(getMiniMaxModelSelect()?.value).toBe('MiniMax-M2.7'));

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('opencode-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
    }));

    // Switch to non-preset copilot-sdk -> no ccPreset attached
    fireEvent.click(screen.getByRole('button', { name: /copilot/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('copilot-sdk', undefined, '/tmp', undefined, expect.any(Object));
    const copilotPayload = onStart.mock.calls.at(-1)?.[4];
    expect(copilotPayload?.ccPreset).toBeUndefined();

    // Switch back to claude-code-sdk -> MiniMax preset restored
    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    await waitFor(() => expect(getMiniMaxModelSelect()?.value).toBe('MiniMax-M2.7'));

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenLastCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
    }));
  });

  it('passes requestedModel for Hermes ACP sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /hermes_agent/i }));
    fireEvent.input(screen.getByPlaceholderText('selectModel'), { target: { value: 'nous-free' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith(HERMES_AGENT_PROVIDER_ID, undefined, '/tmp', undefined, {
      requestedModel: 'nous-free',
    });
  });

  it('passes requestedModel for deepseek-harness sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /deepseek_harness/i }));
    // The daemon catalogue for `dsh` is always empty, so the picker is free text.
    fireEvent.input(screen.getByPlaceholderText('selectModel'), { target: { value: 'deepseek-reasoner' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('deepseek-harness', undefined, '/tmp', undefined, {
      requestedModel: 'deepseek-reasoner',
    });
  });

  it('passes a dynamically selected model for grok-sdk sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /grok_sdk/i }));
    fireEvent.input(screen.getByPlaceholderText('selectModel'), { target: { value: 'grok-build' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('grok-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'grok-build',
    });
  });

  it('preserves whitespace-padded custom model and selects default on whitespace-only input when late live catalog arrives (grok-sdk regression)', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const ws = {
      ...makeWs(),
      connected: true,
      onMessage: (cb: (message: unknown) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      },
    };
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /grok_sdk/i }));
    // Before catalog loads, grok-sdk renders text input ModelCombobox
    const comboboxInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
    expect(comboboxInput).not.toBeNull();
    fireEvent.input(comboboxInput, { target: { value: '  custom-grok  ' } });

    // Late live catalog arrives
    const req = ws.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === 'grok-sdk')?.[0];
    act(() => handlers.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'grok-sdk',
      requestId: req?.requestId,
      models: [{ id: 'grok-default' }, { id: 'grok-second' }],
      defaultModel: 'grok-default',
    })));

    // Dialog transitions to native <select>, matching trimmed custom option without blank display
    const select = document.getElementById('sub-session-model-grok-sdk') as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.tagName).toBe('SELECT');
    expect(select.value).toBe('custom-grok');
    expect(select.selectedIndex).toBeGreaterThanOrEqual(0);

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenCalledWith('grok-sdk', undefined, '/tmp', undefined, expect.objectContaining({
      requestedModel: 'custom-grok',
    }));

    // Counterexample: whitespace-only input selects default model option
    fireEvent.input(select, { target: { value: '' } });
    expect(select.value).toBe('');
    const defaultOption = Array.from(select.options).find((o) => o.value === '');
    expect(defaultOption).toBeDefined();
  });

  it('shows Antigravity sub-session options while disconnected', async () => {
    render(<StartSubSessionDialog ws={Object.assign(makeWs(), { connected: false }) as any} defaultCwd="/tmp" isProviderConnected={() => false} getRemoteSessions={() => []} refreshSessions={vi.fn()} onStart={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /agy_sdk/i }));
    const select = document.getElementById('sub-session-model-agy-sdk') as HTMLSelectElement;
    await waitFor(() => expect(screen.getByRole('option', { name: 'gemini-helium-high' })).toBeDefined());
    expect(select.value).toBe('gemini-helium-high');
  });

  it('replaces Antigravity sub-session fallback options with the refreshed catalog', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const ws = { ...makeWs(), connected: true, onMessage: (cb: (message: unknown) => void) => { handlers.add(cb); return () => handlers.delete(cb); } };
    render(<StartSubSessionDialog ws={ws as any} defaultCwd="/tmp" isProviderConnected={() => false} getRemoteSessions={() => []} refreshSessions={vi.fn()} onStart={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /agy_sdk/i }));
    const request = ws.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === AGY_SDK_PROVIDER_ID)?.[0];
    expect(request).toBeDefined();
    act(() => handlers.forEach(cb => cb({ type: 'transport.models_response', agentType: AGY_SDK_PROVIDER_ID, requestId: request.requestId, models: [{ id: 'gemini-3.8-flash-high' }, { id: 'new-live-model' }], defaultModel: 'gemini-3.8-flash-high' })));
    const select = document.getElementById('sub-session-model-agy-sdk') as HTMLSelectElement;
    await waitFor(() => expect(screen.getByRole('option', { name: 'new-live-model' })).toBeDefined());
    expect(screen.queryByRole('option', { name: 'gemini-4-argon-medium' })).toBeNull();
  });

  it('passes a dynamically selected model for agy-sdk sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /agy_sdk/i }));
    const select = document.getElementById('sub-session-model-agy-sdk') as HTMLSelectElement;
    fireEvent.input(select, { target: { value: 'gemini-4-carbon-medium' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith(AGY_SDK_PROVIDER_ID, undefined, '/tmp', undefined, {
      requestedModel: 'gemini-4-carbon-medium',
    });
  });

  it('passes requestedModel for cursor-headless sub-sessions', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /cursor_headless/i }));
    const select = document.getElementById('sub-session-model-cursor-headless') as HTMLSelectElement;
    fireEvent.input(select, { target: { value: 'composer-2.5-fast' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));

    expect(onStart).toHaveBeenCalledWith('cursor-headless', undefined, '/tmp', undefined, {
      requestedModel: 'composer-2.5-fast',
    });
  });

  it('defaults agy-sdk sub-sessions to gemini-helium-high over upstream carbon-medium and remembers user-selected AGY models on reopen', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const ws1 = {
      ...makeWs(),
      connected: true,
      onMessage: (cb: (message: unknown) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      },
    };
    const onStart1 = vi.fn();
    const first = render(
      <StartSubSessionDialog
        ws={ws1 as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart1}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /agy_sdk/i }));
    const req1 = ws1.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === AGY_SDK_PROVIDER_ID)?.[0];
    act(() => handlers.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: req1?.requestId,
      models: [
        { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { id: AGY_DEFAULT_MODEL_ID, name: 'Gemini Helium (High)' },
        { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      ],
      defaultModel: 'gemini-4-carbon-medium',
      isAuthenticated: true,
    })));

    const input1 = document.getElementById('sub-session-model-agy-sdk') as HTMLSelectElement;
    await waitFor(() => expect(input1.value).toBe(AGY_DEFAULT_MODEL_ID));

    fireEvent.input(input1, { target: { value: 'claude-opus-5-5-high' } });
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart1).toHaveBeenCalledWith(AGY_SDK_PROVIDER_ID, undefined, '/tmp', undefined, {
      requestedModel: 'claude-opus-5-5-high',
    });
    expect(loadAgyModelPreference()).toBe('claude-opus-5-5-high');

    first.unmount();

    // Reopening StartSubSessionDialog pre-fills the remembered claude-opus-5-5-high model:
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /agy_sdk/i }));
    const input2 = document.getElementById('sub-session-model-agy-sdk') as HTMLSelectElement;
    await waitFor(() => expect(input2.value).toBe('claude-opus-5-5-high'));
  });

  it('defaults to agy-sdk and launches immediately with the default AGY model', () => {
    const onStart = vi.fn();
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    const activeBtn = container.querySelector('.session-agent-card.active') as HTMLButtonElement | null;
    expect(activeBtn?.getAttribute('data-agent-type')).toBe(AGY_SDK_PROVIDER_ID);

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenCalledWith(AGY_SDK_PROVIDER_ID, undefined, '/tmp', undefined, {
      requestedModel: AGY_DEFAULT_MODEL_ID,
    });
  });

  it('falls back to the first selectable allowed agent type when allowedAgentTypes excludes agy-sdk', () => {
    const onStart = vi.fn();
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        allowedAgentTypes={['codex-sdk', 'claude-code-sdk']}
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    const activeBtn = container.querySelector('.session-agent-card.active') as HTMLButtonElement | null;
    expect(activeBtn?.getAttribute('data-agent-type')).toBe('codex-sdk');
  });

  it('toggles customProviderSdk on (switches to codex-sdk) and off (restores agy-sdk)', () => {
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const activeBtn1 = container.querySelector('.session-agent-card.active') as HTMLButtonElement | null;
    expect(activeBtn1?.getAttribute('data-agent-type')).toBe(AGY_SDK_PROVIDER_ID);

    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    const activeBtn2 = container.querySelector('.session-agent-card.active') as HTMLButtonElement | null;
    expect(activeBtn2?.getAttribute('data-agent-type')).toBe('codex-sdk');

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    const activeBtn3 = container.querySelector('.session-agent-card.active') as HTMLButtonElement | null;
    expect(activeBtn3?.getAttribute('data-agent-type')).toBe(AGY_SDK_PROVIDER_ID);
  });

  it.each([
    {
      name: 'upgrades fallback to latest numeric Sol on late live catalog arrival',
      models: [{ id: 'gpt-6-sol' }, { id: 'gpt-6.10-sol' }, { id: 'gpt-6.9-sol' }, { id: 'gpt-7-luna' }],
      defaultModel: 'gpt-6-sol',
      expected: 'gpt-6.10-sol',
    },
    {
      name: 'uses older published Sol without leaking static higher Sol',
      models: [{ id: 'gpt-6-sol' }, { id: 'gpt-5.6-sol' }],
      defaultModel: 'gpt-6-sol',
      expected: 'gpt-6-sol',
    },
    {
      name: 'falls back to provider defaultModel when no Sol exists in live catalog',
      models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
      defaultModel: 'gpt-5.6',
      expected: 'gpt-5.6',
    },
    {
      name: 'omits requestedModel when no Sol exists and defaultModel is absent',
      models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
      defaultModel: undefined,
      expected: '',
    },
    {
      name: 'omits requestedModel when no Sol exists and defaultModel is not in catalog',
      models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
      defaultModel: 'nonexistent-default',
      expected: '',
    },
  ])('codex-sdk sub-session adaptive default: $name', async ({ models, defaultModel, expected }) => {
    localStorage.setItem('imcodes-codex-model', 'gpt-6-sol');
    const handlers = new Set<(message: unknown) => void>();
    const ws = {
      ...makeWs(),
      connected: true,
      onMessage: (cb: (message: unknown) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      },
    };
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const modelSelect = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
    await waitFor(() => expect(modelSelect.value).toBe('gpt-6.2-sol'));

    const req = ws.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === 'codex-sdk')?.[0];
    act(() => handlers.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: req?.requestId,
      models,
      ...(defaultModel ? { defaultModel } : {}),
    })));

    await waitFor(() => expect(modelSelect.value).toBe(expected));
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    if (expected) {
      expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, {
        requestedModel: expected,
        thinking: 'high',
      });
    } else {
      expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, {
        thinking: 'high',
      });
    }
  });

  it('codex-sdk sub-session keeps manual model selection and third-party preset when late live catalog arrives', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const ws = {
      ...makeWs(),
      connected: true,
      onMessage: (cb: (message: unknown) => void) => {
        handlers.add(cb);
        if (!cb.toString().includes('transport.models_response')) {
          cb({
            type: 'cc.presets.list_response',
            presets: [{
              name: 'MiniMax',
              env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
              availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
            }],
          });
        }
        return () => handlers.delete(cb);
      },
    };
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const modelSelect = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
    await waitFor(() => expect(modelSelect.value).toBe('gpt-6.2-sol'));

    fireEvent.input(modelSelect, { target: { value: 'gpt-5.6' } });
    const req = ws.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === 'codex-sdk')?.[0];
    act(() => handlers.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: req?.requestId,
      models: [{ id: 'gpt-6.4-sol' }, { id: 'gpt-6-sol' }],
    })));

    expect(modelSelect.value).toBe('gpt-5.6');
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'gpt-5.6',
      thinking: 'high',
    });

    // Switching to a third-party preset keeps the preset model rather than overriding with Sol.
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax'));
    expect(presetSelect).toBeDefined();
    fireEvent.input(presetSelect!, { target: { value: 'MiniMax' } });
    await waitFor(() => {
      const presetModelSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax-M2.7'));
      expect(presetModelSelect?.value).toBe('MiniMax-M2.7');
    });
  });

  it('does not let a cached vendor-only preset on the same node pollute a delayed non-preset codex-sdk sub-session dialog', async () => {
    const handlers1 = new Set<(message: unknown) => void>();
    const ws1 = {
      ...makeWs(),
      connected: true,
      onMessage: (cb: (message: unknown) => void) => {
        handlers1.add(cb);
        cb({
          type: 'cc.presets.list_response',
          presets: [{
            name: 'MiniMax',
            env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
            availableModels: [{ id: 'MiniMax-M2.7' }],
          }],
        });
        return () => handlers1.delete(cb);
      },
    };
    const first = render(
      <StartSubSessionDialog
        ws={ws1 as any}
        serverId="srv-sub-same"
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
      .find((select) => Array.from(select.options).some((option) => option.value === 'MiniMax'));
    fireEvent.input(presetSelect!, { target: { value: 'MiniMax' } });
    await waitFor(() => expect(ws1.send.mock.calls.some(([msg]) => msg.type === 'transport.list_models' && msg.ccPreset === 'MiniMax')).toBe(true));
    const req1 = ws1.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.ccPreset === 'MiniMax')?.[0];
    act(() => handlers1.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      ccPreset: 'MiniMax',
      requestId: req1?.requestId,
      models: [{ id: 'MiniMax-M2.7' }],
      defaultModel: 'MiniMax-M2.7',
    })));
    first.unmount();

    const handlers2 = new Set<(message: unknown) => void>();
    const ws2 = {
      ...makeWs(),
      connected: true,
      onMessage: (cb: (message: unknown) => void) => {
        handlers2.add(cb);
        return () => handlers2.delete(cb);
      },
    };
    const onStart2 = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws2 as any}
        serverId="srv-sub-same"
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart2}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
    const modelSelect = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
    await waitFor(() => expect(modelSelect.value).toBe('gpt-6.2-sol'));

    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart2).toHaveBeenLastCalledWith('codex-sdk', undefined, '/tmp', undefined, {
      requestedModel: 'gpt-6.2-sol',
      thinking: 'high',
    });

    const req2 = ws2.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === 'codex-sdk' && !msg.ccPreset)?.[0];
    act(() => handlers2.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: req2?.requestId,
      models: [{ id: 'gpt-6.5-sol' }, { id: 'gpt-6-sol' }],
    })));
    await waitFor(() => expect(modelSelect.value).toBe('gpt-6.5-sol'));
  });

  describe('model dropdown mobile UX regression tests', () => {
    it('renders a native <select> dropdown (no text input) for codex-sdk when suggestions exist', () => {
      const onStart = vi.fn();
      render(
        <StartSubSessionDialog
          ws={makeWs() as any}
          defaultCwd="/tmp"
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={onStart}
          onClose={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
      const modelSelect = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
      expect(modelSelect).not.toBeNull();
      expect(modelSelect.tagName).toBe('SELECT');
      expect(screen.queryByPlaceholderText('selectModel')).toBeNull();

      // Verify suggested options are present
      const optionValues = Array.from(modelSelect.options).map((o) => o.value);
      expect(optionValues).toContain('gpt-6.2-sol');

      // Change selection cleanly
      fireEvent.input(modelSelect, { target: { value: 'gpt-5.5' } });
      fireEvent.click(screen.getByRole('button', { name: /launch/i }));
      expect(onStart).toHaveBeenCalledWith('codex-sdk', undefined, '/tmp', undefined, expect.objectContaining({
        requestedModel: 'gpt-5.5',
      }));
    });

    it('renders a native <select> dropdown for agy-sdk when suggestions exist', () => {
      render(
        <StartSubSessionDialog
          ws={Object.assign(makeWs(), { connected: false }) as any}
          defaultCwd="/tmp"
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /agy_sdk/i }));
      const select = document.getElementById('sub-session-model-agy-sdk') as HTMLSelectElement;
      expect(select).not.toBeNull();
      expect(select.tagName).toBe('SELECT');
      expect(screen.queryByPlaceholderText('selectModel')).toBeNull();
      expect(select.value).toBe(AGY_DEFAULT_MODEL_ID);
    });

    it('falls back to ModelCombobox text input when modelSuggestions is empty', () => {
      const onStart = vi.fn();
      render(
        <StartSubSessionDialog
          ws={makeWs() as any}
          defaultCwd="/tmp"
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={onStart}
          onClose={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /deepseek_harness/i }));
      // deepseek-harness has empty model suggestions, so it renders ModelCombobox input
      const comboboxInput = screen.getByPlaceholderText('selectModel') as HTMLInputElement;
      expect(comboboxInput).not.toBeNull();
      expect(comboboxInput.tagName).toBe('INPUT');
      expect(document.querySelector('select#sub-session-model-deepseek-harness')).toBeNull();

      fireEvent.input(comboboxInput, { target: { value: 'deepseek-reasoner' } });
      fireEvent.click(screen.getByRole('button', { name: /launch/i }));
      expect(onStart).toHaveBeenCalledWith('deepseek-harness', undefined, '/tmp', undefined, expect.objectContaining({
        requestedModel: 'deepseek-reasoner',
      }));
    });

    it('renders default model option when requestedModel is empty and preserves custom out-of-list model', async () => {
      const handlers = new Set<(message: unknown) => void>();
      const ws = {
        ...makeWs(),
        connected: true,
        onMessage: (cb: (message: unknown) => void) => {
          handlers.add(cb);
          return () => handlers.delete(cb);
        },
      };
      render(
        <StartSubSessionDialog
          ws={ws as any}
          defaultCwd="/tmp"
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /codex_sdk/i }));
      const req = ws.send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === 'codex-sdk')?.[0];
      // Deliver catalog without Sol models so requestedModel resolves to ''
      act(() => handlers.forEach((cb) => cb({
        type: 'transport.models_response',
        agentType: 'codex-sdk',
        requestId: req?.requestId,
        models: [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6' }],
        defaultModel: undefined,
      })));

      const select = document.getElementById('sub-session-model-codex-sdk') as HTMLSelectElement;
      expect(select.value).toBe('');
      const defaultOption = Array.from(select.options).find((o) => o.value === '');
      expect(defaultOption).toBeDefined();

      // CC preset with an unlisted custom model renders as an option in select
      const subListReq = ws.send.mock.calls.find(([msg]) => msg?.type === 'cc.presets.list')?.[0];
      act(() => {
        handlers.forEach((cb) => cb({
          type: 'cc.presets.list_response',
          requestId: subListReq?.requestId,
          presets: [{
            name: 'CustomPreset',
            env: { ANTHROPIC_MODEL: 'custom-unlisted-model' },
            availableModels: [],
          }],
        }));
      });

      fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
      const presetSelect = (screen.getAllByRole('combobox') as HTMLSelectElement[])
        .find((s) => Array.from(s.options).some((o) => o.value === 'CustomPreset'));
      expect(presetSelect).toBeDefined();
      fireEvent.input(presetSelect!, { target: { value: 'CustomPreset' } });

      await waitFor(() => {
        const ccSelect = document.getElementById('sub-session-model-claude-code-sdk') as HTMLSelectElement;
        expect(ccSelect?.value).toBe('custom-unlisted-model');
        const customOption = Array.from(ccSelect.options).find((o) => o.value === 'custom-unlisted-model');
        expect(customOption).toBeDefined();
      });
    });
  });
});

describe('resolveDefaultSubSessionType', () => {
  it('returns agy-sdk when allowedAgentTypes is undefined or empty', () => {
    expect(resolveDefaultSubSessionType(undefined)).toBe(AGY_SDK_PROVIDER_ID);
    expect(resolveDefaultSubSessionType([])).toBe(AGY_SDK_PROVIDER_ID);
  });

  it('returns agy-sdk when allowedAgentTypes includes agy-sdk', () => {
    expect(resolveDefaultSubSessionType(['claude-code-sdk', AGY_SDK_PROVIDER_ID, 'codex-sdk'])).toBe(AGY_SDK_PROVIDER_ID);
  });

  it('returns first selectable non-hidden allowed agent type when agy-sdk is not included', () => {
    expect(resolveDefaultSubSessionType(['claude-code-sdk', 'codex-sdk'])).toBe('claude-code-sdk');
    expect(resolveDefaultSubSessionType(['gemini', 'gemini-sdk', 'codex-sdk'])).toBe('codex-sdk');
    expect(resolveDefaultSubSessionType(['claude-code', 'claude-code-sdk'])).toBe('claude-code-sdk');
    expect(resolveDefaultSubSessionType(['codex', 'opencode', 'shell'])).toBe('shell');
  });

  it('returns agy-sdk when all allowed types are unselectable or hidden CLI process modes', () => {
    expect(resolveDefaultSubSessionType(['gemini', 'gemini-sdk'])).toBe(AGY_SDK_PROVIDER_ID);
    expect(resolveDefaultSubSessionType(['claude-code', 'codex', 'opencode'])).toBe(AGY_SDK_PROVIDER_ID);
  });
});

describe('StartSubSessionDialog shell and script choices', () => {
  afterEach(() => {
    localStorage.clear();
    __clearTransportModelCacheForTests();
    cleanup();
  });

  it('keeps shell and script choices visible and selectable alongside LLM choices', () => {
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    for (const id of ['shell', 'script']) {
      const btn = document.querySelector(`button[data-agent-type="${id}"]`) as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
      expect(btn!.style.display).not.toBe('none');
    }
    const shellBtn = document.querySelector('button[data-agent-type="shell"]') as HTMLButtonElement;
    fireEvent.click(shellBtn);
    fireEvent.click(screen.getByRole('button', { name: /launch/i }));
    expect(onStart).toHaveBeenCalledWith('shell', '/bin/bash', '/tmp', undefined, undefined);
  });

  it('hides CLI options, defaults to codex-sdk from shell CLI selection, allows other transport SDKs, respects allowedAgentTypes, and restores shell on uncheck', () => {
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    for (const hiddenCli of ['claude-code', 'codex', 'opencode']) {
      const btn = document.querySelector(`button[data-agent-type="${hiddenCli}"]`) as HTMLButtonElement;
      expect(btn.style.display).toBe('none');
      expect(btn.disabled).toBe(true);
    }

    const shellBtn = document.querySelector('button[data-agent-type="shell"]') as HTMLButtonElement;
    expect(shellBtn).not.toBeNull();
    expect(shellBtn.style.display).not.toBe('none');
    fireEvent.click(shellBtn);
    expect(shellBtn.className).toContain('active');

    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    fireEvent.click(toggle);

    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('codex-sdk');
    expect(document.querySelector('[data-agent-type="shell"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="codex"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="opencode"]')).toBeNull();
    const hiddenQwenBtn = document.querySelector('[data-agent-type="qwen"]') as HTMLButtonElement | null;
    expect(hiddenQwenBtn).not.toBeNull();
    expect(hiddenQwenBtn!.style.display).toBe('none');

    // Switching to another transport BYOK SDK stays selected without snapping back
    fireEvent.click(screen.getByRole('button', { name: /claude_code_sdk/i }));
    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('claude-code-sdk');
    fireEvent.click(screen.getByRole('button', { name: /kimi_sdk/i }));
    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('kimi-sdk');

    // Unchecking restores visible shell/script CLI options and prior shell type (while keeping the 3 CLI agent modes hidden)
    fireEvent.click(toggle);
    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('shell');
    expect((document.querySelector('button[data-agent-type="script"]') as HTMLButtonElement).style.display).not.toBe('none');
    expect((document.querySelector('button[data-agent-type="claude-code"]') as HTMLButtonElement).style.display).toBe('none');
  });

  it('falls back to allowed transport BYOK SDK (never CLI) when allowedAgentTypes excludes codex-sdk', () => {
    const { container } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        allowedAgentTypes={['claude-code', 'codex', 'claude-code-sdk']}
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const toggle = screen.getByLabelText(/custom_provider_sdk/i) as HTMLInputElement;
    fireEvent.click(toggle);
    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('claude-code-sdk');
    expect(document.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(document.querySelector('[data-agent-type="codex"]')).toBeNull();
  });

  it('warns and disables Launch on codex/codex-sdk sub-session when selected preset uses wireApi=chat', async () => {
    const ws = makeWs();
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === 'cc.presets.list').at(-1)![0];
    act(() => ws.emit({
      type: 'cc.presets.list_response',
      requestId: listReq.requestId,
      presets: [
        {
          name: 'ChatSubPreset',
          authType: 'openai',
          wireApi: 'chat',
          env: { OPENAI_BASE_URL: 'https://chat.example.com/v1', OPENAI_MODEL: 'deepseek-chat' },
        },
        {
          name: 'RespSubPreset',
          authType: 'openai',
          wireApi: 'responses',
          env: { OPENAI_BASE_URL: 'https://resp.example.com/v1', OPENAI_MODEL: 'gpt-5.4' },
        },
      ],
    }));

    fireEvent.click(document.querySelector('[data-agent-type="codex-sdk"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByText('ChatSubPreset (deepseek-chat)')).toBeDefined());
    const presetSelect = screen.getByText('ChatSubPreset (deepseek-chat)').closest('select') as HTMLSelectElement;
    fireEvent.input(presetSelect, { target: { value: 'ChatSubPreset' } });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('codexChatIncompatible');
    });
    const launchBtn = screen.getByRole('button', { name: 'Launch' }) as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(true);
    fireEvent.click(launchBtn);
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.input(presetSelect, { target: { value: 'RespSubPreset' } });
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
    expect((screen.getByRole('button', { name: 'Launch' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('copies trimmed locked working directory via reusable copy button and resets after 1500ms', async () => {
    const clipboardModule = await import('../../src/util/clipboard.js');
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const copySpy = vi.spyOn(clipboardModule, 'copyToClipboard');
    vi.useFakeTimers();
    try {
      render(
        <StartSubSessionDialog
          ws={makeWs() as any}
          defaultCwd="  /Users/k/subproject  "
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      const copyBtn = screen.getByTestId('subsession-working-dir-copy') as HTMLButtonElement;
      expect(copyBtn.type).toBe('button');
      expect(copyBtn.disabled).toBe(false);
      expect(copyBtn.textContent).toContain('copy');
      expect(copyBtn.closest('.input-with-browse')?.querySelector('input')?.disabled).toBe(true);

      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });

      expect(copySpy).toHaveBeenCalledWith('/Users/k/subproject', expect.any(Function));
      expect(writeText).toHaveBeenCalledWith('/Users/k/subproject');
      expect(copyBtn.textContent).toContain('copied');

      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(copyBtn.textContent).toContain('copy');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('disables locked working directory copy button when defaultCwd is empty or whitespace-only', async () => {
    const clipboardModule = await import('../../src/util/clipboard.js');
    const copySpy = vi.spyOn(clipboardModule, 'copyToClipboard');
    try {
      const { rerender } = render(
        <StartSubSessionDialog
          ws={makeWs() as any}
          defaultCwd=""
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      let copyBtn = screen.getByTestId('subsession-working-dir-copy') as HTMLButtonElement;
      expect(copyBtn.disabled).toBe(true);
      fireEvent.click(copyBtn);
      expect(copySpy).not.toHaveBeenCalled();

      rerender(
        <StartSubSessionDialog
          ws={makeWs() as any}
          defaultCwd="   "
          isProviderConnected={() => false}
          getRemoteSessions={() => []}
          refreshSessions={vi.fn()}
          onStart={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      copyBtn = screen.getByTestId('subsession-working-dir-copy') as HTMLButtonElement;
      expect(copyBtn.disabled).toBe(true);
      fireEvent.click(copyBtn);
      expect(copySpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('supports one-click install, progress, failure retry, refresh, and availability fallback in sub-session dialog', async () => {
    const ws = makeWs();
    const onStart = vi.fn();
    const onClose = vi.fn();
    const { container } = render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={onClose}
      />,
    );

    expect(ws.detectAgents).toHaveBeenCalledWith(false);
    const refreshBtn = container.querySelector('.session-agent-refresh-btn') as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();
    // Refresh stays disabled while initial detect is in flight
    expect(refreshBtn!.disabled).toBe(true);

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: false, installable: true },
        'claude-code-sdk': { installed: false, installable: true },
        'codex-sdk': { installed: true },
        'kimi-sdk': { installed: false, installable: false },
        'claude-code': { installed: false, installable: true },
        qwen: { installed: true },
        shell: { installed: true },
      },
    }));

    // Falls back away from missing agy-sdk to codex-sdk (never hidden CLI or qwen) and re-enables refresh
    await waitFor(() => {
      expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('codex-sdk');
      expect(refreshBtn!.disabled).toBe(false);
    });
    fireEvent.click(refreshBtn!);
    expect(ws.detectAgents).toHaveBeenCalledWith(true);

    const installBtn = await screen.findByTestId('subsession-agent-install-claude-code-sdk') as HTMLButtonElement;
    expect(installBtn.disabled).toBe(false);
    expect(screen.queryByTestId('subsession-agent-install-kimi-sdk')).toBeNull();
    expect(screen.queryByTestId('subsession-agent-install-claude-code')).toBeNull();

    // Clicking install calls installAgent('claude-code-sdk') without selecting or launching
    fireEvent.click(installBtn);
    expect(ws.installAgent).toHaveBeenCalledWith('claude-code-sdk');
    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('codex-sdk');
    expect(onStart).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Progress -> failure -> retry -> installed
    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'claude-code-sdk',
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.INSTALLING,
      percent: 70,
      updatedAt: Date.now() + 10,
    }));
    expect((await screen.findByTestId('subsession-agent-install-progress-claude-code-sdk')).textContent).toContain('70%');

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'claude-code-sdk',
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
      error: 'permission_denied',
      updatedAt: Date.now() + 20,
    }));
    const retryBtn = await screen.findByTestId('subsession-agent-install-claude-code-sdk') as HTMLButtonElement;
    expect(retryBtn.textContent).toBe('installRetry');

    act(() => ws.emit({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now() + 30,
      agents: {
        [AGY_SDK_PROVIDER_ID]: { installed: false, installable: true },
        'claude-code-sdk': { installed: true, installable: true },
        'codex-sdk': { installed: true },
      },
    }));
    await waitFor(() => {
      expect(screen.queryByTestId('subsession-agent-install-claude-code-sdk')).toBeNull();
      const btn = container.querySelector('button[data-agent-type="claude-code-sdk"]') as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
  });

  it('blocks launch and suppresses dependent controls when allowedAgentTypes contains only hidden CLI process modes, and skips hidden leading CLI when an SDK is also allowed', () => {
    const onStart = vi.fn();
    const { container, rerender } = render(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        allowedAgentTypes={['claude-code', 'codex', 'opencode']}
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    const launchBtn = screen.getByRole('button', { name: /launch/i }) as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(true);
    expect(container.querySelectorAll('.session-agent-card')).toHaveLength(0);
    expect(container.querySelector('.session-agent-card.active')).toBeNull();
    expect(screen.queryByText(/api_provider/i)).toBeNull();
    expect(screen.queryByText(/thinking/i)).toBeNull();
    expect(screen.queryByText(/recommendation/i)).toBeNull();
    fireEvent.click(launchBtn);
    expect(onStart).not.toHaveBeenCalled();

    // When hidden CLI appears first alongside a usable SDK, default snaps to the usable SDK cleanly
    rerender(
      <StartSubSessionDialog
        ws={makeWs() as any}
        defaultCwd="/tmp"
        allowedAgentTypes={['claude-code', 'codex', 'claude-code-sdk']}
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-agent-type="claude-code"]')).toBeNull();
    expect(container.querySelector('[data-agent-type="codex"]')).toBeNull();
    expect(container.querySelector('.session-agent-card.active')?.getAttribute('data-agent-type')).toBe('claude-code-sdk');
    const enabledLaunch = screen.getByRole('button', { name: /launch/i }) as HTMLButtonElement;
    expect(enabledLaunch.disabled).toBe(false);
    fireEvent.click(enabledLaunch);
    expect(onStart).toHaveBeenCalledWith('claude-code-sdk', undefined, '/tmp', undefined, expect.anything());
  });

  it('shows codebuddy-cn default hy4flash-free and credit descriptions in sub-session dialog', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const send = vi.fn();
    const ws = {
      send,
      connected: true,
      subSessionDetectShells: vi.fn(),
      onMessage: (cb: (message: unknown) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      },
    };
    const onStart = vi.fn();
    render(
      <StartSubSessionDialog
        ws={ws as any}
        defaultCwd="/tmp"
        allowedAgentTypes={['codebuddy-cn']}
        isProviderConnected={() => false}
        getRemoteSessions={() => []}
        refreshSessions={vi.fn()}
        onStart={onStart}
        onClose={vi.fn()}
      />,
    );

    const req = await waitFor(() => {
      const match = send.mock.calls.find(([msg]) => msg.type === 'transport.list_models' && msg.agentType === 'codebuddy-cn')?.[0];
      expect(match).toBeDefined();
      return match;
    });

    act(() => handlers.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'codebuddy-cn',
      requestId: req?.requestId,
      models: [
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', free: true },
      ],
      defaultModel: 'hy4flash-free',
    })));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'hy4flash-free (x0.00 credits)' })).toBeDefined();
    });
    const select = document.getElementById('sub-session-model-codebuddy-cn') as HTMLSelectElement;
    expect(select.value).toBe('hy4flash-free');

    // When live catalog omits hy4flash-free, live catalog replaces static fallback and selects hy4std
    act(() => handlers.forEach((cb) => cb({
      type: 'transport.models_response',
      agentType: 'codebuddy-cn',
      requestId: req?.requestId,
      models: [{ id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' }],
      defaultModel: 'hy4std',
    })));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'hy4std (x0.29 credits)' })).toBeDefined();
      expect(screen.queryByRole('option', { name: /hy4flash-free/ })).toBeNull();
    });
    expect(select.value).toBe('hy4std');
  });
});
