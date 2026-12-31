/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { CONTROLLED_NODE_ID_MAX, CONTROLLED_NODE_ID_MIN } from '@shared/controlled-node-identity.js';
import { shouldHealImeOnInputEvent, shouldHealImeOnKeyDownEvent } from '../../src/ime-keyboard.js';

let mockTranslateOverride: ((key: string) => string) | null = null;
let mockLanguage = 'en';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (mockTranslateOverride) return mockTranslateOverride(key);
      if (key === 'quick_input.title') return 'Quick input';
      if (key === 'session.send_placeholder') return `Send to ${String(opts?.name ?? 'session')}…`;
      if (key === 'session.send_placeholder_desktop_upload') return String(opts?.placeholder ?? '');
      if (key === 'openspec.changes_title') return 'OpenSpec changes';
      if (key === 'session.composer_resize_top_edge_aria') return 'Resize message input from top edge';
      if (key === 'session.message_input_aria') return 'Message input';
      if (key === 'session.send_placeholder_desktop_shortcuts') return `${String(opts?.placeholder ?? '')}\n/ ! @ ; ^ % shortcuts`;
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
    i18n: { get language() { return mockLanguage; } },
  }),
}));

vi.mock('../../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

vi.mock('../../src/components/AtPicker.js', () => ({
  AtPicker: (props: {
    visible?: boolean;
    query?: string;
    onSelectFile?: (path: string) => void;
    onSelectAgent?: (session: string, mode: string) => void;
    onSelectAllConfig?: (config: unknown, rounds: number, modeOverride: string) => void;
    onSelectAlias?: (name: string) => void;
    onSelectMachine?: (nodeId: string, displayName: string) => void;
    onSelectSkill?: (skill: { name: string; source?: string }) => void;
    onSelectDelegateAgent?: (session: string) => void;
    onClose?: () => void;
  }) => (props.visible
    ? h('div', { class: 'at-picker', 'data-testid': 'mock-at-picker', 'data-mock-at-query': props.query ?? '' },
      h('button', { type: 'button', 'data-mock-at-file': 'src/app.ts', onClick: () => props.onSelectFile?.('src/app.ts') }, 'file'),
      h('button', { type: 'button', 'data-mock-at-agent': 'deck_w1', onClick: () => props.onSelectAgent?.('deck_w1', 'audit') }, 'agent'),
      h('button', { type: 'button', 'data-mock-at-all': 'config', onClick: () => props.onSelectAllConfig?.({}, 2, 'audit') }, 'all'),
      h('button', { type: 'button', 'data-mock-at-alias': 'deploy-key', onClick: () => props.onSelectAlias?.('deploy-key') }, 'alias'),
      h('button', { type: 'button', 'data-mock-at-machine': '1000000001', onClick: () => props.onSelectMachine?.('1000000001', 'Online Node') }, 'machine'),
      h('button', { type: 'button', 'data-mock-at-server': 'srv_peer', onClick: () => props.onSelectServer?.({ serverId: 'srv_peer', name: 'Peer Box', online: true }) }, 'server'),
      h('button', { type: 'button', 'data-mock-at-skill': 'review', onClick: () => props.onSelectSkill?.({ name: 'review' }) }, 'skill'),
      h('button', { type: 'button', 'data-mock-at-delegate': 'deck_w2', onClick: () => props.onSelectDelegateAgent?.('deck_w2') }, 'delegate'),
      h('button', { type: 'button', 'data-mock-at-close': 'true', onClick: () => props.onClose?.() }, 'close'),
    )
    : null),
}));

vi.mock('../../src/hooks/useAliases.js', () => ({
  useAliases: (query = '') => {
    const aliases = [{ name: 'deploy-key', description: 'Deploy secret', value: 'secret-val', createdAt: 1, updatedAt: 1 }];
    const q = query.trim().toLowerCase();
    return {
      aliases,
      filtered: q ? aliases.filter((a) => a.name.toLowerCase().includes(q) || (a.description ?? '').toLowerCase().includes(q)) : aliases,
      loaded: true,
      loading: false,
      error: null,
      stale: false,
      refetch: vi.fn(),
      create: vi.fn(),
      remove: vi.fn(),
    };
  },
}));

vi.mock('../../src/components/P2pConfigPanel.js', () => ({
  P2pConfigPanel: () => null,
}));

vi.mock('../../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { presets: [], custom: [] } }),
}));

vi.mock('../../src/hooks/useSwipeBack.js', () => ({
  useSwipeBack: () => ({ current: null }),
}));

vi.mock('../../src/hooks/useMachines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/hooks/useMachines.js')>();
  const machines = [
    { serverId: 'srv-online', nodeId: CONTROLLED_NODE_ID_MIN, refName: 'online-node', displayName: 'Online Node', os: 'windows', online: true, execEnabled: true },
    ...Array.from({ length: 10 }, (_, index) => ({
      serverId: `srv-long-${index + 1}`,
      nodeId: String(1_000_000_100 + index),
      refName: `long-node-${index + 1}`,
      displayName: `Long Node ${index + 1}`,
      os: 'linux',
      online: true,
      execEnabled: true,
    })),
    { serverId: 'srv-offline', nodeId: CONTROLLED_NODE_ID_MAX, refName: '', displayName: 'Offline Node', os: 'windows', online: false, execEnabled: true },
  ];
  const refetch = vi.fn(async () => machines);
  return {
    ...orig,
    useMachines: (query = '') => ({
      machines,
      filtered: orig.filterMachines(machines, query),
      loaded: true,
      loading: false,
      error: null,
      stale: false,
      refetch,
    }),
  };
});

vi.mock('../../src/api.js', () => ({
  uploadFile: vi.fn(),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: vi.fn().mockResolvedValue({}),
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  onUserPrefChanged: vi.fn(() => () => {}),
  listCloudDocsApi: vi.fn().mockResolvedValue({ docs: [] }),
  apiFetch: vi.fn().mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } }),
}));

import { SessionControls, matchInlineAliasTrigger, matchInlineSkillTrigger, readComposerElementText } from '../../src/components/SessionControls.js';
import type { SessionInfo } from '../../src/types.js';

const makeSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  name: 'deck_main',
  project: 'main',
  role: 'main',
  agentType: 'claude-code-sdk',
  state: 'idle',
  runtimeType: 'transport',
  projectDir: '/tmp/project',
  ...overrides,
});

const makeQuickData = () => ({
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
});

describe('SessionControls quick input integration', () => {
  beforeEach(() => {
    sessionStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('opens the real quick input panel from the composer trigger', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;

    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    fireEvent.click(screen.getByTitle('Quick input'));

    expect(document.querySelector('.qp')).toBeTruthy();
  });

  it('shows shortcut triggers on the second desktop placeholder line', () => {
    render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    expect(screen.getByRole('textbox').getAttribute('data-placeholder'))
      .toContain('\n/ ! @ ; ^ % shortcuts');
  });

  it('preserves visual newlines from the composer when sending and recording history', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const quickData = makeQuickData();

    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    input.innerHTML = 'first line<div>second line</div>';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));

    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_main',
      text: 'first line\nsecond line',
    }));
    expect(quickData.recordHistory).toHaveBeenCalledWith('first line\nsecond line', 'deck_main');
  });

  it('preserves multiline quick history through arrow restore and quick panel selection', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const multiline = 'restore alpha\nrestore beta';
    const quickData = {
      ...makeQuickData(),
      data: {
        history: [],
        sessionHistory: { deck_main: [multiline] },
        commands: [],
        phrases: [],
      },
    };

    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(ws.sendSessionCommand).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: multiline,
    }));

    fireEvent.click(screen.getByTitle('Quick input'));
    const historyText = screen.getByText((_, element) => element?.classList.contains('qp-item-text') === true);
    fireEvent.click(historyText.closest('.qp-item')!);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(ws.sendSessionCommand).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: multiline,
    }));
  });

  it('opens slash suggestions, filters provider and user commands, and fills the selected command', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const quickData = {
      ...makeQuickData(),
      data: {
        history: [],
        sessionHistory: {},
        commands: ['/code-review'],
        phrases: [],
      },
    };

    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ agentType: 'codex-sdk' })}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    input.textContent = '/';
    fireEvent.input(input);
    expect(container.querySelector('[data-slash-command="/stop"]')).toBeTruthy();
    expect(container.querySelector('[data-slash-command="/fast on"]')).toBeTruthy();
    expect(container.querySelector('[data-slash-command="/code-review"]')).toBeTruthy();

    // Built-in commands show inline i18n descriptions and title tooltips without shrinking <code>;
    // custom commands omit the description span.
    for (const [cmd, expectedLeaf] of [
      ['/stop', 'stop'],
      ['/clear', 'clear'],
      ['/handoff', 'handoff'],
      ['/model', 'model'],
    ] as const) {
      const option = container.querySelector(`[data-slash-command="${cmd}"]`) as HTMLElement | null;
      expect(option).toBeTruthy();
      expect(option!.getAttribute('title')).toBe(expectedLeaf);
      const code = option!.querySelector('code') as HTMLElement | null;
      expect(code?.style.flexShrink).toBe('0');
      const desc = option!.querySelector('.controls-slash-command-desc');
      expect(desc?.textContent).toBe(expectedLeaf);
    }
    const customOption = container.querySelector('[data-slash-command="/code-review"]') as HTMLElement | null;
    expect(customOption?.querySelector('.controls-slash-command-desc')).toBeNull();
    expect(customOption?.getAttribute('title')).toBeNull();

    // Selecting a built-in command inserts only the raw command text, never the description.
    fireEvent.click(container.querySelector('[data-slash-command="/handoff"]')!);
    expect(input.textContent).toBe('/handoff');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    input.textContent = '/co';
    fireEvent.input(input);
    expect(container.querySelector('[data-slash-command="/compact"]')).toBeTruthy();
    expect(container.querySelector('[data-slash-command="/code-review"]')).toBeTruthy();
    expect(container.querySelector('[data-slash-command="/fast on"]')).toBeNull();

    fireEvent.click(container.querySelector('[data-slash-command="/code-review"]')!);
    expect(input.textContent).toBe('/code-review');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('accepts the highlighted slash command with Enter without sending it immediately', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;

    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ agentType: 'codex-sdk' })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    input.textContent = '/fa';
    fireEvent.input(input);
    expect(container.querySelector('[data-slash-command="/fast on"]')?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.textContent).toBe('/fast on');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('opens supported models as a second level after selecting /model', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ agentType: 'claude-code-sdk' })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.textContent = '/mo';
    fireEvent.input(input);
    fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);

    expect(input.textContent).toBe('/model ');
    expect(container.querySelector('[data-model-command="sonnet"]')).toBeTruthy();
    expect(container.querySelector('[data-model-command="opus[1M]"]')).toBeTruthy();

    fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
    expect(input.textContent).toBe('/model opus[1M]');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('allows an offline controlled node to be selected from the inline caret picker', () => {
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.textContent = '^offline';
    fireEvent.input(input);
    input.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const offline = container.querySelector(`[data-machine-node-id="${CONTROLLED_NODE_ID_MAX}"]`) as HTMLElement;
    expect(offline).toBeTruthy();
    expect(offline.getAttribute('data-machine-node-id')).toBe(CONTROLLED_NODE_ID_MAX);
    expect(offline.getAttribute('data-machine-node-id')).not.toBe('srv-offline');
    expect(container.querySelector('[data-machine-ref]')).toBeNull();
    expect(offline.getAttribute('data-machine-online')).toBe('false');
    expect(offline.getAttribute('aria-disabled')).toBeNull();
    fireEvent.mouseDown(offline);
    expect(container.querySelector('.controls-machine-picker')).toBeNull();
  });

  it('filters built-in and user quick phrases from a leading hash', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const quickData = {
      ...makeQuickData(),
      data: {
        history: [],
        sessionHistory: {},
        commands: [],
        phrases: ['CI failed, fix custom', 'custom release checklist'],
      },
    };

    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    input.textContent = '#ci';
    fireEvent.input(input);
    expect(container.querySelector('[data-quick-phrase="CI failed, fix"]')).toBeTruthy();
    expect(container.querySelector('[data-quick-phrase="CI failed, fix custom"]')).toBeTruthy();
    expect(container.querySelector('[data-quick-phrase="custom release checklist"]')).toBeNull();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.textContent).toBe('CI failed, fix custom');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    input.textContent = '!err';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('keeps a long # phrase list keyboard selection visible and wraps both directions', async () => {
    const quickData = {
      ...makeQuickData(),
      data: {
        history: [],
        sessionHistory: {},
        commands: [],
        phrases: Array.from({ length: 12 }, (_, index) => `zz phrase ${index + 1}`),
      },
    };
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.textContent = '#zz';
    fireEvent.input(input);

    const target = container.querySelector<HTMLElement>('[data-quick-phrase="zz phrase 9"]')!;
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;
    for (let index = 0; index < 8; index += 1) fireEvent.keyDown(input, { key: 'ArrowDown' });

    await waitFor(() => expect(target.getAttribute('aria-selected')).toBe('true'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    fireEvent.keyDown(input, { key: 'Home' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(container.querySelector('[data-quick-phrase="zz phrase 12"]')?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(container.querySelector('[data-quick-phrase="zz phrase 1"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps a long ^ machine list keyboard selection visible and wraps both directions', async () => {
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.textContent = '^';
    fireEvent.input(input);

    const pinnedAgent = container.querySelector('[data-testid="controls-machine-pinned-agent_node"]');
    expect(pinnedAgent?.getAttribute('aria-selected')).toBe('true');

    const target = container.querySelector<HTMLElement>('[data-machine-node-id="1000000107"]')!;
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;
    // Index 0 is the pinned agent_node row, so 9 ArrowDown steps reach index 9 (1000000107).
    for (let index = 0; index < 9; index += 1) fireEvent.keyDown(input, { key: 'ArrowDown' });

    await waitFor(() => expect(target.getAttribute('aria-selected')).toBe('true'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    fireEvent.keyDown(input, { key: 'Home' });
    expect(pinnedAgent?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(container.querySelector(`[data-machine-node-id="${CONTROLLED_NODE_ID_MAX}"]`)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(pinnedAgent?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(container.querySelector(`[data-machine-node-id="${CONTROLLED_NODE_ID_MIN}"]`)?.getAttribute('aria-selected')).toBe('true');
  });

  it('does not open command or phrase suggestions when the trigger is not the first character', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      sendInput: vi.fn(),
      subSessionSetModel: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');

    input.textContent = 'text /co';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    input.textContent = 'text #err';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('does not treat attachment references or unmatched hashes as quick phrases', () => {
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');

    for (const text of [
      '#1',
      '#1:',
      '#1:(/home/ai/.imcodes/uploads/image.png)',
      '#12:(C:\\Users\\me\\image.png)',
      '#phrase-that-does-not-exist',
    ]) {
      input.textContent = text;
      fireEvent.input(input);
      expect(container.querySelector('.controls-slash-picker')).toBeNull();
    }
  });

  it('opens quick phrases only for active user input, not prefill or paste, and reopens on the next typed edit', async () => {
    const quickData = {
      ...makeQuickData(),
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['error recovery'] },
    };
    const applied = vi.fn();
    const props = {
      ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
      activeSession: makeSession(),
      quickData,
      sessions: [],
      subSessions: [],
      serverId: 'srv-1',
      onPendingPrefillApplied: applied,
    };
    const { container, rerender } = render(<SessionControls {...props} />);
    const input = screen.getByRole('textbox');

    input.textContent = '#er';
    fireEvent.input(input);
    expect(container.querySelector('[data-quick-phrase="error recovery"]')).toBeTruthy();

    rerender(<SessionControls {...props} pendingPrefillText="r" />);
    await waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
    expect(input.textContent).toBe('#err');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    input.textContent = '';
    document.execCommand = vi.fn(() => true);
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        getData: (type: string) => type === 'text/plain' ? '#err' : '',
      },
    });
    input.textContent = '#err';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    input.textContent = '#erro';
    fireEvent.input(input);
    expect(container.querySelector('[data-quick-phrase="error recovery"]')).toBeTruthy();
  });

  it('keeps IME-owned hashes closed until composition commits, then preserves keyboard selection', () => {
    const quickData = {
      ...makeQuickData(),
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['修复错误'] },
    };
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.focus();
    input.textContent = '#修';
    fireEvent.compositionStart(input);
    fireEvent.input(input, { isComposing: true });
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    fireEvent.compositionEnd(input);
    fireEvent.input(input, { isComposing: false });
    expect(container.querySelector('[data-quick-phrase="修复错误"]')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.textContent).toBe('修复错误');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('closes a matching phrase panel when appendToInput inserts a programmatic reference', async () => {
    let emitMessage: ((message: any) => void) | undefined;
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      fsListDir: vi.fn(() => 'openspec-request'),
      onMessage: vi.fn((callback: (message: any) => void) => {
        emitMessage = callback;
        return () => {};
      }),
    } as any;
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ agentType: 'codex', projectDir: '/repo' })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.textContent = '#ci';
    fireEvent.input(input);
    expect(container.querySelector('[data-quick-phrase="CI failed, fix"]')).toBeTruthy();

    fireEvent.click(screen.getByTitle('OpenSpec changes'));
    emitMessage?.({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'attachment-fix', path: '/repo/openspec/changes/attachment-fix', isDir: true, hidden: false },
      ],
    });
    const changeButton = await screen.findByRole('button', { name: 'attachment-fix' });
    expect(container.querySelector('[data-quick-phrase="CI failed, fix"]')).toBeTruthy();

    fireEvent.click(changeButton);
    expect(input.textContent).toBe('#ci @openspec/changes/attachment-fix');
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('closes quick phrase suggestions on blur and active-session changes', () => {
    const props = {
      ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
      quickData: makeQuickData(),
      sessions: [],
      subSessions: [],
      serverId: 'srv-1',
    };
    const { container, rerender } = render(
      <SessionControls {...props} activeSession={makeSession()} />,
    );
    const input = screen.getByRole('textbox');
    input.focus();
    input.textContent = '#ci';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeTruthy();
    fireEvent.blur(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    fireEvent.focus(input);
    input.textContent = '#ci';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeTruthy();
    rerender(<SessionControls {...props} activeSession={makeSession({ name: 'deck_other' })} />);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('closes quick phrase suggestions on Escape and explicit send', () => {
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');

    input.textContent = '#ci';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    input.textContent = '#ci';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('uses the same attachment guard and compact no-match behavior on mobile', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');

    input.textContent = '#12:(/home/ai/.imcodes/uploads/mobile.png)';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();

    input.textContent = '#ci';
    fireEvent.input(input);
    expect(container.querySelector('[data-quick-phrase="CI failed, fix"]')).toBeTruthy();

    input.textContent = '#no-mobile-match';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });

  it('closes an open quick phrase list when repeated attachment badges are removed', async () => {
    sessionStorage.setItem('rcc_draft_attachments_srv-1:session:deck_main', JSON.stringify([
      { path: '/tmp/first/same.png', name: 'same.png', seq: 1, id: 'first.png', serverId: 'srv-1' },
      { path: '/tmp/second/same.png', name: 'same.png', seq: 2, id: 'second.png', serverId: 'srv-1' },
    ]));
    const { container } = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await waitFor(() => expect(container.querySelectorAll('[data-attachment-seq]')).toHaveLength(2));
    const input = screen.getByRole('textbox');
    input.textContent = '#ci';
    fireEvent.input(input);
    expect(container.querySelector('.controls-slash-picker')).toBeTruthy();

    fireEvent.click(container.querySelector('[data-attachment-seq="1"] .attachment-badge-remove')!);
    await waitFor(() => expect(container.querySelectorAll('[data-attachment-seq]')).toHaveLength(1));
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
  });
});

it('hydrates percent task status badges from an already-published snapshot and clears them on server switch', () => {
  const snapshot = { serverId: 'srv-1', authoritative: true, tasks: [
    { taskId: 'working', title: 'Working task', pair: { status: 'working' } },
    { taskId: 'paused', title: 'Paused task', pair: { status: 'working', scheduling: { epoch: 1, manual: true, dependsOn: [], since: 1, writer: 'brain' } } },
    { taskId: 'dependency', title: 'Dependency task', pair: { status: 'working', scheduling: { epoch: 1, manual: false, dependsOn: ['other'], since: 1, writer: 'brain' } } },
    { taskId: 'decision', title: 'Decision task', pair: { status: 'awaiting_brain_decision' } },
  ] };
  (window as any).__imcodesTaskPairSnapshot = snapshot;
  const props = { ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
    activeSession: makeSession(), quickData: makeQuickData(), sessions: [], subSessions: [], serverId: 'srv-1' };
  try {
    const view = render(<SessionControls {...props} />);
    const input = screen.getByRole('textbox'); input.textContent = '%'; fireEvent.input(input);
    expect(Array.from(view.container.querySelectorAll('[data-task-pair-status]')).map((node) => node.getAttribute('data-task-pair-status')))
      .toEqual(['working', 'paused', 'waiting_dependencies', 'awaiting_brain_decision']);
    view.rerender(<SessionControls {...props} serverId="srv-2" />);
    input.textContent = '%'; fireEvent.input(input);
    expect(view.container.querySelector('[data-task-pair-status]')).toBeNull();
  } finally { delete (window as any).__imcodesTaskPairSnapshot; }
});

it('puts each percent picker status before its title without changing reference insertion', () => {
  cleanup();
  (window as any).__imcodesTaskPairSnapshot = { serverId: 'srv-1', authoritative: true, tasks: [
    { taskId: 'left-status', title: 'Long task title with punctuation!', pair: { status: 'working' } },
  ] };
  try {
    const view = render(<SessionControls ws={{ connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
      activeSession={makeSession()} quickData={makeQuickData()} sessions={[]} subSessions={[]} serverId="srv-1" />);
    const input = screen.getByRole('textbox'); input.textContent = '%'; fireEvent.input(input);
    const option = view.container.querySelector('[data-task-pair-id="left-status"]')!;
    expect(option.firstElementChild?.classList.contains('controls-task-pair-status-badge')).toBe(true);
    expect(option.children[1]?.classList.contains('controls-task-pair-title')).toBe(true);
    expect(option.firstElementChild?.getAttribute('title')).toBe('working');
    fireEvent.mouseDown(option.firstElementChild!);
    expect(input.textContent).toBe('%Long task title with punctuation! ');
    expect(view.container.querySelector('.controls-task-pair-picker')).toBeNull();
  } finally { cleanup(); delete (window as any).__imcodesTaskPairSnapshot; }
});

describe('inline ^ controlled-node paste filtering', () => {
  afterEach(() => {
    cleanup();
  });

  const makePasteEvent = (plainText: string, files: File[] = []) => ({
    clipboardData: {
      files,
      getData: (type: string) => (type === 'text/plain' ? plainText : ''),
    },
  });

  it('filters .controls-machine-picker when pasting search text or nodeId with outer whitespace while ^ picker is open (both execCommand and fallback)', () => {
    const props = {
      ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
      activeSession: makeSession(),
      quickData: makeQuickData(),
      sessions: [],
      subSessions: [],
      serverId: 'srv-1',
    };

    // 1. Fallback insertion path (execCommand returns false) with trailing newline & spaces
    const origExecCommand = (document as any).execCommand;
    try {
      (document as any).execCommand = vi.fn(() => false);
      const view1 = render(<SessionControls {...props} />);
      const input1 = screen.getByRole('textbox');
      input1.textContent = '^';
      fireEvent.input(input1);
      expect(view1.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent.paste(input1, makePasteEvent(` ${CONTROLLED_NODE_ID_MAX}\n`));
      expect(input1.textContent).toBe(`^${CONTROLLED_NODE_ID_MAX}`);
      expect(view1.container.querySelector('.controls-machine-picker')).toBeTruthy();
      const filteredRows1 = Array.from(view1.container.querySelectorAll('[data-machine-node-id]'))
        .map((el) => el.getAttribute('data-machine-node-id'));
      expect(filteredRows1).toEqual([CONTROLLED_NODE_ID_MAX]);
      cleanup();

      // 2. Native execCommand('insertText') + input event path
      const view2 = render(<SessionControls {...props} />);
      const input2 = screen.getByRole('textbox');
      (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
        if (commandId !== 'insertText') return false;
        input2.textContent = `${input2.textContent ?? ''}${value ?? ''}`;
        fireEvent.input(input2);
        return true;
      });
      input2.textContent = 'run ^';
      fireEvent.input(input2);
      expect(view2.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent.paste(input2, makePasteEvent(' offline\r\n'));
      expect(input2.textContent).toBe('run ^offline');
      expect(view2.container.querySelector('.controls-machine-picker')).toBeTruthy();
      const filteredRows2 = Array.from(view2.container.querySelectorAll('[data-machine-node-id]'))
        .map((el) => el.getAttribute('data-machine-node-id'));
      expect(filteredRows2).toEqual([CONTROLLED_NODE_ID_MAX]);
    } finally {
      (document as any).execCommand = origExecCommand;
    }
  });

  it('does not open .controls-machine-picker when pasting text containing ^ while picker is closed', () => {
    const origExecCommand = (document as any).execCommand;
    const view = render(
      <SessionControls
        ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
      if (commandId !== 'insertText') return false;
      input.textContent = `${input.textContent ?? ''}${value ?? ''}`;
      fireEvent.input(input);
      return true;
    });
    try {
      input.textContent = 'run ';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();

      fireEvent.paste(input, makePasteEvent('^offline'));
      expect(input.textContent).toBe('run ^offline');
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();
    } finally {
      (document as any).execCommand = origExecCommand;
    }
  });

  it('dismisses open .controls-machine-picker when pasting RemoteDesktop citations, multi-word prose, or files', () => {
    const origExecCommand = (document as any).execCommand;
    const props = {
      ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
      activeSession: makeSession(),
      quickData: makeQuickData(),
      sessions: [],
      subSessions: [],
      serverId: 'srv-1',
    };

    try {
      (document as any).execCommand = vi.fn(() => false);

      // 1. Pasting [RemoteDesktop: ...] citation converts to ^^(id)-(name) and dismisses picker
      const view1 = render(<SessionControls {...props} />);
      const input1 = screen.getByRole('textbox');
      input1.textContent = '^';
      fireEvent.input(input1);
      expect(view1.container.querySelector('.controls-machine-picker')).toBeTruthy();
      fireEvent.paste(input1, makePasteEvent('[RemoteDesktop: Foo | id=1234567890]'));
      expect(view1.container.querySelector('.controls-machine-picker')).toBeNull();
      cleanup();

      // 2. Pasting multi-word prose dismisses picker
      const view2 = render(<SessionControls {...props} />);
      const input2 = screen.getByRole('textbox');
      input2.textContent = '^';
      fireEvent.input(input2);
      expect(view2.container.querySelector('.controls-machine-picker')).toBeTruthy();
      fireEvent.paste(input2, makePasteEvent('hello world'));
      expect(view2.container.querySelector('.controls-machine-picker')).toBeNull();
      cleanup();

      // 3. Pasting a file dismisses picker without leaving a stale popup open
      const view3 = render(<SessionControls {...props} />);
      const input3 = screen.getByRole('textbox');
      input3.textContent = '^';
      fireEvent.input(input3);
      expect(view3.container.querySelector('.controls-machine-picker')).toBeTruthy();
      const imgFile = new File(['png'], 'shot.png', { type: 'image/png' });
      fireEvent.paste(input3, makePasteEvent('', [imgFile]));
      expect(view3.container.querySelector('.controls-machine-picker')).toBeNull();
    } finally {
      (document as any).execCommand = origExecCommand;
    }
  });

  it('dismisses open .controls-machine-picker and preserves raw bytes when pasting prose ending with ^query across both paths', () => {
    const origExecCommand = (document as any).execCommand;
    const props = {
      ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
      activeSession: makeSession(),
      quickData: makeQuickData(),
      sessions: [],
      subSessions: [],
      serverId: 'srv-1',
    };

    try {
      // 1. execCommand('insertText') + input: multi-word & multi-line ending in ^offline must dismiss
      const insertedPayloads: string[] = [];
      (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
        if (commandId !== 'insertText') return false;
        insertedPayloads.push(value ?? '');
        const active = document.querySelector('[role="textbox"]')!;
        active.textContent = `${active.textContent ?? ''}${value ?? ''}`;
        fireEvent.input(active);
        return true;
      });

      const view1 = render(<SessionControls {...props} />);
      const input1 = screen.getByRole('textbox');
      input1.textContent = '^';
      fireEvent.input(input1);
      expect(view1.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent.paste(input1, makePasteEvent(' hello ^offline '));
      expect(insertedPayloads.at(-1)).toBe(' hello ^offline ');
      expect(input1.textContent).toBe('^ hello ^offline ');
      expect(view1.container.querySelector('.controls-machine-picker')).toBeNull();
      cleanup();

      const view2 = render(<SessionControls {...props} />);
      const input2 = screen.getByRole('textbox');
      input2.textContent = '^';
      fireEvent.input(input2);
      expect(view2.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent.paste(input2, makePasteEvent('hello\n^offline'));
      expect(insertedPayloads.at(-1)).toBe('hello\n^offline');
      expect(input2.textContent).toBe('^hello\n^offline');
      expect(view2.container.querySelector('.controls-machine-picker')).toBeNull();
      cleanup();

      // 2. Fallback (!inserted) path: multi-word & multi-line ending in ^offline must dismiss
      (document as any).execCommand = vi.fn(() => false);
      const view3 = render(<SessionControls {...props} />);
      const input3 = screen.getByRole('textbox');
      input3.textContent = '^';
      fireEvent.input(input3);
      expect(view3.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent.paste(input3, makePasteEvent(' hello ^offline '));
      expect(input3.textContent).toBe('^ hello ^offline ');
      expect(view3.container.querySelector('.controls-machine-picker')).toBeNull();
      cleanup();

      const view4 = render(<SessionControls {...props} />);
      const input4 = screen.getByRole('textbox');
      input4.textContent = '^';
      fireEvent.input(input4);
      expect(view4.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent.paste(input4, makePasteEvent('hello\n^offline'));
      expect(view4.container.querySelector('.controls-machine-picker')).toBeNull();
    } finally {
      (document as any).execCommand = origExecCommand;
    }
  });

  it('preserves raw paste bytes and suppresses machine trigger during active IME composition even when ^ picker is open', () => {
    const origExecCommand = (document as any).execCommand;
    const props = {
      ws: { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any,
      activeSession: makeSession(),
      quickData: makeQuickData(),
      sessions: [],
      subSessions: [],
      serverId: 'srv-1',
    };

    try {
      // 1. execCommand('insertText') + input while IME composing
      const insertedPayloads: string[] = [];
      const view1 = render(<SessionControls {...props} />);
      const input1 = screen.getByRole('textbox');
      (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
        if (commandId !== 'insertText') return false;
        insertedPayloads.push(value ?? '');
        input1.textContent = `${input1.textContent ?? ''}${value ?? ''}`;
        fireEvent.input(input1);
        return true;
      });
      input1.textContent = '^';
      fireEvent.input(input1);
      expect(view1.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent(input1, new CompositionEvent('compositionstart', { bubbles: true }));
      fireEvent.paste(input1, makePasteEvent(' offline '));
      expect(insertedPayloads.at(-1)).toBe(' offline ');
      expect(input1.textContent).toBe('^ offline ');
      expect(view1.container.querySelector('.controls-machine-picker')).toBeNull();
      cleanup();

      // 2. Fallback (!inserted) path while IME composing
      (document as any).execCommand = vi.fn(() => false);
      const view2 = render(<SessionControls {...props} />);
      const input2 = screen.getByRole('textbox');
      input2.textContent = '^';
      fireEvent.input(input2);
      expect(view2.container.querySelector('.controls-machine-picker')).toBeTruthy();

      fireEvent(input2, new CompositionEvent('compositionstart', { bubbles: true }));
      fireEvent.paste(input2, makePasteEvent(' offline '));
      expect(input2.textContent).toBe('^ offline ');
      expect(view2.container.querySelector('.controls-machine-picker')).toBeNull();
    } finally {
      (document as any).execCommand = origExecCommand;
    }
  });

  it('opens .controls-machine-picker for fullwidth ＾, CJK-adjacent ^/＾, and ……, inserts ^^ marker, and suppresses closed-picker paste', () => {
    const origExecCommand = (document as any).execCommand;
    try {
      const view = render(
        <SessionControls
          ws={{ connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const input = screen.getByRole('textbox');
      (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
        if (commandId !== 'insertText') return false;
        input.textContent = `${input.textContent ?? ''}${value ?? ''}`;
        return true;
      });

      // Fullwidth `＾` after CJK text opens picker and inserts `^^(...)` preserving prefix
      input.textContent = '看看＾off';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeTruthy();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(readComposerElementText(input)).toBe(`看看^^(${CONTROLLED_NODE_ID_MAX})-(Offline Node)`);
      expect(input.querySelector('.composer-token-chip.chat-remote-desktop-chip')).toBeTruthy();
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();

      // CJK-adjacent ASCII `^` opens picker
      input.textContent = '看看^';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeTruthy();

      // Prose ellipsis `等等……` and mid-word `foo^bar` close/do not trigger picker
      input.textContent = '等等……';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();

      input.textContent = 'foo^bar';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();

      // Explicit `……` after whitespace opens picker
      input.textContent = '查看 ……';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeTruthy();

      // Pasting `＾offline` or `……offline` while closed keeps picker closed
      input.textContent = 'run ';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();
      fireEvent.paste(input, makePasteEvent('＾offline'));
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();
      fireEvent.paste(input, makePasteEvent('……offline'));
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();
    } finally {
      (document as any).execCommand = origExecCommand;
    }
  });

  it('recovers ^, ＾, ;, and Enter after interrupted IME composition via blur or session switch, while preserving trusted IME heal rules', async () => {
    // 1. Verify trusted vs synthetic IME self-heal predicates
    expect(shouldHealImeOnInputEvent({ isTrusted: true, isComposing: false, inputType: 'insertText' })).toBe(true);
    expect(shouldHealImeOnInputEvent({ isTrusted: true, isComposing: false, inputType: 'deleteContentBackward' })).toBe(true);
    expect(shouldHealImeOnInputEvent({ isTrusted: true, isComposing: false, inputType: 'insertCompositionText' })).toBe(false);
    expect(shouldHealImeOnInputEvent({ isTrusted: true, isComposing: true, inputType: 'insertCompositionText' })).toBe(false);
    expect(shouldHealImeOnInputEvent({ isTrusted: false, isComposing: false, inputType: 'insertText' })).toBe(false);

    expect(shouldHealImeOnKeyDownEvent({ isTrusted: true, isComposing: false, key: 'Enter', keyCode: 13 })).toBe(true);
    expect(shouldHealImeOnKeyDownEvent({ isTrusted: true, isComposing: true, key: 'Enter', keyCode: 13 })).toBe(false);
    expect(shouldHealImeOnKeyDownEvent({ isTrusted: true, isComposing: false, key: 'Process', keyCode: 229 })).toBe(false);
    expect(shouldHealImeOnKeyDownEvent({ isTrusted: false, isComposing: false, key: 'Enter', keyCode: 13 })).toBe(false);

    // 2. Component recovery after blur and session switch without compositionend
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const quickData = makeQuickData();
    const view = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ name: 'sess-1' })}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');

    // Interrupt composition with blur
    fireEvent(input, new CompositionEvent('compositionstart', { bubbles: true }));
    input.textContent = '^';
    fireEvent.input(input, { isComposing: true });
    expect(view.container.querySelector('.controls-machine-picker')).toBeNull();

    fireEvent.blur(input);
    input.textContent = '^';
    fireEvent.input(input);
    expect(view.container.querySelector('.controls-machine-picker')).toBeTruthy();

    // `;` alias trigger also recovers
    input.textContent = ';';
    fireEvent.input(input);
    expect(view.container.querySelector('.controls-alias-picker')).toBeTruthy();

    // Interrupt composition with session switch
    fireEvent(input, new CompositionEvent('compositionstart', { bubbles: true }));
    input.textContent = '＾';
    fireEvent.input(input, { isComposing: true });
    expect(view.container.querySelector('.controls-machine-picker')).toBeNull();

    view.rerender(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ name: 'sess-2' })}
        quickData={quickData}
        sessions={[]}
        subSessions={[]}
        serverId="srv-2"
      />,
    );
    await waitFor(() => {
      input.textContent = '＾';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-machine-picker')).toBeTruthy();
    });

    // 3. InputEvent.isComposing === true MUST suppress ^ / ＾ / ; / ； / ＠＠ even when imeComposingRef is false (no compositionstart)
    input.textContent = '';
    fireEvent.input(input);
    expect(view.container.querySelector('.controls-machine-picker')).toBeNull();
    expect(view.container.querySelector('.controls-alias-picker')).toBeNull();

    for (const draft of ['^', '＾', ';', '；']) {
      input.textContent = draft;
      fireEvent.input(input, { isComposing: true });
      expect(view.container.querySelector('.controls-machine-picker')).toBeNull();
      expect(view.container.querySelector('.controls-alias-picker')).toBeNull();
    }

    input.textContent = 'topic ＠＠';
    fireEvent.input(input, { isComposing: true });
    expect(input.textContent).toBe('topic ＠＠');
    expect(view.container.querySelector('[data-testid="p2p-dropdown-rounds"]')).toBeNull();
  });

  it('supports fullwidth triggers (；, ％, ＄, ／, ＃, ＠, ＠＠) and strips/replaces them cleanly without false positives', async () => {
    // 1. Helper guards for ; / ； and $ / ＄
    expect(matchInlineAliasTrigger('；')).toBe('');
    expect(matchInlineAliasTrigger('run ；dep')).toBe('dep');
    expect(matchInlineAliasTrigger('你好；')).toBeNull();
    expect(matchInlineAliasTrigger('；；')).toBeNull();
    expect(matchInlineAliasTrigger(';；')).toBeNull();
    expect(matchInlineAliasTrigger('；;')).toBeNull();

    expect(matchInlineSkillTrigger('＄skill')).toBe('skill');
    expect(matchInlineSkillTrigger('run ＄my-skill')).toBe('my-skill');
    expect(matchInlineSkillTrigger('＄')).toBeNull();
    expect(matchInlineSkillTrigger('＄100')).toBeNull();
    expect(matchInlineSkillTrigger('＄＄skill')).toBeNull();
    expect(matchInlineSkillTrigger('$＄skill')).toBeNull();
    expect(matchInlineSkillTrigger('＄$skill')).toBeNull();

    // 2. Component verification for ；, ％, ／, ／model, ＃, ＠, ＠＠
    (window as any).__imcodesTaskPairSnapshot = {
      authoritative: true,
      tasks: [{ taskId: 't_fw', title: 'Fullwidth task', pair: { status: 'working' } }],
    };
    const origExecCommand = (document as any).execCommand;
    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const view = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const input = screen.getByRole('textbox');
      (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
        if (commandId !== 'insertText') return false;
        input.textContent = `${input.textContent ?? ''}${value ?? ''}`;
        return true;
      });

      // Fullwidth `／` opens slash command picker & `/model` drill-down
      input.textContent = '／mo';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-slash-picker')).toBeTruthy();
      fireEvent.click(view.container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('/model ');
      expect(view.container.querySelector('[data-model-command="sonnet"]')).toBeTruthy();

      // Fullwidth `／model ` also triggers model picker directly
      input.textContent = '／model so';
      fireEvent.input(input);
      expect(view.container.querySelector('[data-model-command="sonnet"]')).toBeTruthy();

      // Fullwidth `＃` opens quick phrases, while `＃1:` stays ignored
      input.textContent = '＃ci';
      fireEvent.input(input);
      expect(view.container.querySelector('[data-quick-phrase="CI failed, fix"]')).toBeTruthy();
      input.textContent = '＃1:';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-slash-picker')).toBeNull();

      // Fullwidth `；` opens alias picker (while `你好；` and `；；` stay closed)
      input.textContent = '你好；';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-alias-picker')).toBeNull();

      input.textContent = 'run ；dep';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-alias-picker')).toBeTruthy();

      // Fullwidth `％` opens task-pair picker and inserts `%Fullwidth task `
      input.textContent = 'check ％Full';
      fireEvent.input(input);
      expect(view.container.querySelector('.controls-task-pair-picker')).toBeTruthy();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input.textContent).toBe('check %Fullwidth task ');

      // Fullwidth `＠＠` strips `＠＠` and opens Team P2P modal
      input.textContent = 'discuss ＠＠';
      fireEvent.input(input);
      expect(input.textContent).toBe('discuss ');
      expect(view.container.querySelector('[data-testid="p2p-dropdown-rounds"]')).toBeTruthy();
    } finally {
      (document as any).execCommand = origExecCommand;
      delete (window as any).__imcodesTaskPairSnapshot;
    }
  });

  it('loads skills per server/session without stale leftovers and inserts disambiguated skill marker from QuickInputPanel without clearing draft', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    let resolveSrv1Delayed: ((val: unknown) => void) | null = null;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills') && url.includes('serverId=srv-1')) {
        return new Promise((resolve) => { resolveSrv1Delayed = resolve; });
      }
      if (url.includes('/api/agent-skills') && url.includes('serverId=srv-2')) {
        return Promise.resolve({
          skills: [
            { name: 'deploy', description: 'Proj deploy', source: 'project/deploy', layer: 'project' },
            { name: 'deploy', description: 'User deploy', source: 'user/deploy', layer: 'user' },
          ],
        });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });

    const origExecCommand = (document as any).execCommand;
    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), sendInput: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const quickData = makeQuickData();
      const view = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession({ name: 'sess-1', projectDir: '/repo-1' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      // Switch to srv-2 before srv-1 resolves; resolve delayed srv-1 AFTER srv-2 and assert srv-1 is ignored
      view.rerender(
        <SessionControls
          ws={ws}
          activeSession={makeSession({ name: 'sess-2', projectDir: '/repo-2' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-2"
        />,
      );

      resolveSrv1Delayed?.({ skills: [{ name: 'stale-srv1-skill', description: 'Old server' }] });

      const input = screen.getByRole('textbox');
      input.textContent = 'existing draft';
      fireEvent.input(input);
      (document as any).execCommand = vi.fn((commandId: string, _showUI?: boolean, value?: string) => {
        if (commandId !== 'insertText') return false;
        input.textContent = `${input.textContent ?? ''}${value ?? ''}`;
        return true;
      });

      fireEvent.click(screen.getByTitle('Quick input'));
      fireEvent.click(document.body.querySelector('[data-testid="qp-tab-skills"]')!);

      await waitFor(() => {
        expect(document.body.querySelectorAll('.qp-skill-item-btn')).toHaveLength(2);
      });
      expect(document.body.textContent).not.toContain('stale-srv1-skill');

      // Click second duplicate-name skill -> mounts chip above input without polluting composer text, closes panel
      const skillButtons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn'));
      fireEvent.click(skillButtons[1]);

      expect(input.textContent).toBe('existing draft');
      expect(document.querySelector('.qp')).toBeNull();
      const mountedChip = screen.getByTestId('composer-mounted-skill-deploy');
      expect(mountedChip.getAttribute('data-skill-marker')).toBe('$$(deploy@user/deploy)');
      expect(screen.getByTestId('quick-skills-count').textContent).toBe('1');

      // Also verify `$de` autocomplete keeps inline disambiguated marker insertion
      input.textContent = 'run $de';
      fireEvent.input(input);
      const skillOpts = document.body.querySelectorAll('[data-skill-name="deploy"]');
      expect(skillOpts).toHaveLength(2);
      fireEvent.click(skillOpts[0]);
      expect(readComposerElementText(input)).toBe('run $$(deploy@project/deploy) ');
      expect(input.querySelector('.composer-token-chip.chat-skill-chip')).toBeTruthy();
    } finally {
      (document as any).execCommand = origExecCommand;
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    }
  });

  it('drops previous context skills on the very first render when switching projectDir while Skills tab is already open and target fetch is pending', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    const projectAResolvers: Array<(val: unknown) => void> = [];
    let resolveProjectB: ((val: unknown) => void) | null = null;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills') && url.includes('projectDir=%2Frepo-a')) {
        return new Promise((resolve) => { projectAResolvers.push(resolve); });
      }
      if (url.includes('/api/agent-skills') && url.includes('projectDir=%2Frepo-b')) {
        return new Promise((resolve) => { resolveProjectB = resolve; });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), sendInput: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const quickData = makeQuickData();
      const view = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession({ name: 'sess-shared', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      // Load repo-a skills and leave Skills tab open
      fireEvent.click(screen.getByTitle('Quick input'));
      fireEvent.click(document.body.querySelector('[data-testid="qp-tab-skills"]')!);

      for (const resolve of projectAResolvers) {
        resolve({
          skills: [{ name: 'skill-only-in-repo-a', description: 'Repo A skill', source: 'repo-a/skill' }],
        });
      }
      await waitFor(() => {
        expect(document.body.querySelector('[data-testid="qp-skill-item-skill-only-in-repo-a"]')).toBeTruthy();
      });

      // Trigger an in-flight refresh for /repo-a before switching to /repo-b so we can also prove late settlement is ignored
      const preSwitchCount = projectAResolvers.length;
      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-refresh"]')!);
      expect(projectAResolvers.length).toBeGreaterThan(preSwitchCount);

      // Switch projectDir in-place to /repo-b while B is STILL pending -> first commit must NOT show A's skill
      view.rerender(
        <SessionControls
          ws={ws}
          activeSession={makeSession({ name: 'sess-shared', projectDir: '/repo-b' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      expect(document.body.querySelector('[data-testid="qp-skill-item-skill-only-in-repo-a"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="qp-skill-loading"]')).toBeTruthy();

      // Now settle B and verify out-of-order late A response cannot overwrite B
      resolveProjectB?.({
        skills: [{ name: 'skill-only-in-repo-b', description: 'Repo B skill', source: 'repo-b/skill' }],
      });
      await waitFor(() => {
        expect(document.body.querySelector('[data-testid="qp-skill-item-skill-only-in-repo-b"]')).toBeTruthy();
      });
      for (const resolve of projectAResolvers) {
        resolve({
          skills: [{ name: 'skill-only-in-repo-a', description: 'Late Repo A skill', source: 'repo-a/skill' }],
        });
      }
      await Promise.resolve();
      expect(document.body.querySelector('[data-testid="qp-skill-item-skill-only-in-repo-a"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="qp-skill-item-skill-only-in-repo-b"]')).toBeTruthy();
    } finally {
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    }
  });

  it('opens QuickInputPanel directly on skills tab from toolbar button, switches from quick to skills without closing, and toggles closed on skills tab', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills')) {
        return Promise.resolve({
          skills: [{ name: 'audit-pr', description: 'Review PR', source: 'team/audit-pr', layer: 'project' }],
        });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), sendInput: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={makeSession({ name: 'sess-skills-nav', projectDir: '/repo-nav' })}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      // 1. ⚡ opens 'quick' tab
      fireEvent.click(screen.getByTitle('Quick input'));
      expect(document.querySelector('.qp')).toBeTruthy();
      expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeNull();

      // 2. Clicking quick-skills-btn while open on 'quick' (mousedown + click) switches to 'skills' without closing
      const skillsBtn = screen.getByTestId('quick-skills-btn');
      fireEvent.mouseDown(skillsBtn);
      fireEvent.click(skillsBtn);
      await waitFor(() => {
        expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeTruthy();
      });
      expect(skillsBtn.classList.contains('is-active')).toBe(true);

      // 3. Clicking quick-skills-btn again while already on 'skills' closes the panel
      fireEvent.mouseDown(skillsBtn);
      fireEvent.click(skillsBtn);
      expect(document.querySelector('.qp')).toBeNull();
      expect(skillsBtn.classList.contains('is-active')).toBe(false);

      // 4. Clicking quick-skills-btn from closed opens straight on 'skills' tab; clicking ⚡ switches back to 'quick'
      fireEvent.click(skillsBtn);
      expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeTruthy();
      fireEvent.click(screen.getByTitle('Quick input'));
      expect(document.querySelector('.qp')).toBeTruthy();
      expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeNull();
    } finally {
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    }
  });

  it('mounts deduplicated skill chips, supports removal, sends canonical markers without duplicating inline markers, isolates per-session/server drafts, and clears on successful send', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills')) {
        return Promise.resolve({
          skills: [
            { name: 'deploy', description: 'Project deploy', source: 'project/deploy', layer: 'project' },
            { name: 'deploy', description: 'User deploy', source: 'user/deploy', layer: 'user' },
            { name: 'review', description: 'Code review', source: 'team/review', layer: 'project' },
          ],
        });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });

    try {
      const ws = {
        connected: true,
        send: vi.fn(),
        sendSessionCommand: vi.fn(),
        sendSessionCommandUrgent: vi.fn(),
        sendInput: vi.fn(),
        onMessage: vi.fn(() => () => {}),
      } as any;
      const onSend = vi.fn();
      const quickData = makeQuickData();
      const view = render(
        <SessionControls
          ws={ws}
          connected
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-a', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-a"
        />,
      );

      // Mount first 'deploy' (project)
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      await waitFor(() => expect(document.body.querySelectorAll('.qp-skill-item-btn')).toHaveLength(3));
      fireEvent.click(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn')[0]!);

      // Clicking the same skill again deduplicates by full marker
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      expect(document.body.querySelectorAll('.qp-skill-item-btn')[0]!.closest('.qp-skill-item')?.classList.contains('is-mounted')).toBe(true);
      fireEvent.click(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn')[0]!);
      expect(screen.getAllByTestId('composer-mounted-skill-deploy')).toHaveLength(1);

      // Mount second same-name 'deploy' (user) and 'review'
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn')[1]!);
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn')[2]!);

      expect(screen.getAllByTestId('composer-mounted-skill-deploy')).toHaveLength(2);
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(screen.getByTestId('quick-skills-count').textContent).toBe('3');
      // Duplicate-name mounted chips show disambiguated source label
      const deployChips = screen.getAllByTestId('composer-mounted-skill-deploy');
      expect(deployChips[0]!.textContent).toContain('deploy (project/deploy)');
      expect(deployChips[1]!.textContent).toContain('deploy (user/deploy)');

      // Unmount 'review' chip via remove button
      fireEvent.click(screen.getByTestId('composer-mounted-skill-remove-review'));
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
      expect(screen.getByTestId('quick-skills-count').textContent).toBe('2');

      // Switch to sess-b on same server -> zero bleed on first render, empty mounted chips
      view.rerender(
        <SessionControls
          ws={ws}
          connected
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-b', projectDir: '/repo-b' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-a"
        />,
      );
      expect(screen.queryByTestId('composer-mounted-skills')).toBeNull();
      expect(screen.queryByTestId('quick-skills-count')).toBeNull();

      // Switch to same session name on DIFFERENT server (srv-b) -> also isolated!
      view.rerender(
        <SessionControls
          ws={ws}
          connected
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-a', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-b"
        />,
      );
      expect(screen.queryByTestId('composer-mounted-skills')).toBeNull();

      // Switch back to (srv-a, sess-a) -> sessionStorage draft restores the 2 deploy chips!
      view.rerender(
        <SessionControls
          ws={ws}
          connected
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-a', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-a"
        />,
      );
      await waitFor(() => {
        expect(screen.getAllByTestId('composer-mounted-skill-deploy')).toHaveLength(2);
      });

      // Hand-typing one identical marker in body should NOT emit it twice on send
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'check $$(deploy@project/deploy) now';
      fireEvent.input(input);

      // Disconnected state with serverId keeps Send enabled for reconnect-outbox queueing and retains mounted chips on submit
      view.rerender(
        <SessionControls
          ws={ws}
          connected={false}
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-a', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-a"
        />,
      );
      const disconnectedSendBtn = document.querySelector('button.btn.btn-primary') as HTMLButtonElement;
      expect(disconnectedSendBtn.disabled).toBe(false);
      expect(screen.getAllByTestId('composer-mounted-skill-deploy')).toHaveLength(2);
      expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();

      // Truly unreachable target (no ws and no serverId) disables Send and refuses submit while preserving draft text (and srv-a chips restore when switching back).
      view.rerender(
        <SessionControls
          ws={null}
          connected={false}
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-a', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
        />,
      );
      const unreachableInput = screen.getByRole('textbox') as HTMLDivElement;
      unreachableInput.textContent = 'unreachable draft';
      fireEvent.input(unreachableInput);
      const unreachableSendBtn = document.querySelector('button.btn.btn-primary') as HTMLButtonElement;
      expect(unreachableSendBtn.disabled).toBe(true);
      fireEvent.keyDown(unreachableInput, { key: 'Enter', shiftKey: false });
      expect(onSend).not.toHaveBeenCalled();
      expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('unreachable draft');

      // Reconnect, trigger send-time rejection while an upload is in flight, verify chips stay intact on Enter rejection
      let resolveUpload: ((val: { attachment: { daemonPath: string } }) => void) | null = null;
      vi.mocked(apiMod.uploadFile).mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }));
      view.rerender(
        <SessionControls
          ws={ws}
          connected
          onSend={onSend}
          activeSession={makeSession({ name: 'sess-a', projectDir: '/repo-a' })}
          quickData={quickData}
          sessions={[]}
          subSessions={[]}
          serverId="srv-a"
        />,
      );
      const liveInput = screen.getByRole('textbox') as HTMLDivElement;
      liveInput.textContent = 'check $$(deploy@project/deploy) now';
      fireEvent.input(liveInput);
      const pendingFile = new File(['abc'], 'wait.txt', { type: 'text/plain' });
      fireEvent.drop(liveInput, { dataTransfer: { files: [pendingFile], types: ['Files'], dropEffect: 'copy' } });
      await waitFor(() => expect(vi.mocked(apiMod.uploadFile)).toHaveBeenCalledTimes(1));

      fireEvent.keyDown(liveInput, { key: 'Enter' });
      expect(screen.getAllByTestId('composer-mounted-skill-deploy')).toHaveLength(2);
      expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();

      // Finish upload (proving attachment + mounted skill coexistence) and send: prepends attachment + non-duplicated mounted markers and clears chips + storage
      resolveUpload?.({ attachment: { daemonPath: '/tmp/wait.txt' } });
      await waitFor(() => {
        expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('wait.txt');
        expect((document.querySelector('button.btn.btn-primary') as HTMLButtonElement).disabled).toBe(false);
      });
      const sendBtn = document.querySelector('button.btn.btn-primary') as HTMLButtonElement;
      fireEvent.click(sendBtn);
      const sentPayload = ws.sendSessionCommandUrgent.mock.calls.at(-1)?.[1] as { text?: string } | undefined;
      expect(sentPayload?.text).toBe('#1:(/tmp/wait.txt) $$(deploy@user/deploy) check $$(deploy@project/deploy) now');
      expect(screen.queryByTestId('composer-mounted-skills')).toBeNull();
      expect(screen.queryByTestId('quick-skills-count')).toBeNull();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-a:session:sess-a')).toBeNull();
    } finally {
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    }
  });

  it('hides quick-skills-btn on shell sessions and disables it for read-only shared viewers', () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), sendInput: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const view = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'shell-1', agentType: 'shell', runtimeType: 'process' })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    expect(screen.queryByTestId('quick-skills-btn')).toBeNull();

    view.rerender(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({
          name: 'viewer-1',
          agentType: 'claude-code-sdk',
          runtimeType: 'transport',
          sharedState: { effectiveRole: 'viewer', status: 'active' } as any,
        })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const skillsBtn = screen.getByTestId('quick-skills-btn') as HTMLButtonElement;
    expect(skillsBtn.disabled).toBe(true);
  });

  it('deduplicates unique bare $$(review) against mounted $$(review@team/review) while preserving ambiguous duplicate-name mounts and slash control commands', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills')) {
        return Promise.resolve({
          skills: [
            { name: 'review', description: 'Unique review', source: 'team/review', layer: 'project' },
            { name: 'deploy', description: 'Proj deploy', source: 'project/deploy', layer: 'project' },
            { name: 'deploy', description: 'User deploy', source: 'user/deploy', layer: 'user' },
          ],
        });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });

    try {
      const ws = {
        connected: true,
        send: vi.fn(),
        sendSessionCommand: vi.fn(),
        sendSessionCommandUrgent: vi.fn(),
        sendInput: vi.fn(),
        onMessage: vi.fn(() => () => {}),
      } as any;
      render(
        <SessionControls
          ws={ws}
          connected
          activeSession={makeSession({ name: 'sess-dedup', agentType: 'qwen', projectDir: '/repo-dedup', state: 'running' })}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-dedup"
        />,
      );

      // Mount unique 'review' and 'deploy (project/deploy)'
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      await waitFor(() => expect(document.body.querySelectorAll('.qp-skill-item-btn')).toHaveLength(3));
      fireEvent.click(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn')[0]!);
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn')[1]!);

      // 1. `/stop` dispatches urgent cancel (NOT send) and keeps unconsumed mounted skills in state + storage
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '/stop';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({ sessionName: 'sess-dedup' }));
      expect(ws.sendSessionCommandUrgent.mock.calls.some(([cmd]) => cmd === 'send')).toBe(false);
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(screen.getByTestId('composer-mounted-skill-deploy')).toBeTruthy();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-dedup:session:sess-dedup')).toBeTruthy();

      // 2. `/compact` sends verbatim `/compact` (never prefixed with mounted skills) and preserves unconsumed chips
      ws.sendSessionCommandUrgent.mockClear();
      input.textContent = '/compact';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({ text: '/compact' }));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(screen.getByTestId('composer-mounted-skill-deploy')).toBeTruthy();

      // 3. Hand-typing bare `$$(review)` deduplicates `$$(review@team/review)`, while ambiguous bare `$$(deploy)` does NOT drop `$$(deploy@project/deploy)`
      ws.sendSessionCommandUrgent.mockClear();
      input.textContent = '$$(review) $$(deploy) please';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      const sentText = (ws.sendSessionCommandUrgent.mock.calls.at(-1)?.[1] as { text?: string } | undefined)?.text;
      expect(sentText).toBe('$$(deploy@project/deploy) $$(review) $$(deploy) please');
      expect(screen.queryByTestId('composer-mounted-skills')).toBeNull();
    } finally {
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    }
  });
});

describe('mobile composer focus dual-row quick triggers', () => {
  const prevWidth = window.innerWidth;

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    delete (window as any).__imcodesTaskPairSnapshot;
  });

  const withPhrases = (phrases: string[]) => {
    const base = makeQuickData();
    return { ...base, data: { ...base.data, phrases } };
  };

  it('expands to dual-row on focus, renders literal @/; and SVG icons for all supported triggers, toggles cleanly, and collapses on empty blur', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (window as any).__imcodesTaskPairSnapshot = {
      serverId: 'srv-mobile-qt',
      authoritative: true,
      tasks: [{ taskId: 'tsk-1', title: 'Fix mobile bar', pair: { status: 'working' } }],
    };
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container, unmount } = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'sess-mobile-qt', agentType: 'codex-sdk', projectDir: '/repo' })}
        quickData={withPhrases(['check errors', 'write tests'])}
        sessions={[]}
        subSessions={[]}
        serverId="srv-mobile-qt"
      />,
    );
    try {
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // 1. Unfocused empty mobile composer stays single-row with no quick-trigger bar.
    expect(container.querySelector('.controls-mobile-dual-row')).toBeNull();
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer-quick-triggers')).toBeNull();

    // 2. Focusing immediately activates dual-row (without promoting to multiline) and renders all 5 triggers (no duplicate alias/skill/machine buttons).
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    expect(container.querySelector('.controls-mobile-dual-row')).toBeTruthy();
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    const toolbar = container.querySelector('.controls-composer-quick-triggers')!;
    expect(toolbar).toBeTruthy();
    expect(container.querySelector('.controls-composer-trailing-actions')).toBeTruthy();

    const triggerKeys = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('[data-quick-trigger]'))
      .map((btn) => btn.getAttribute('data-quick-trigger'));
    expect(triggerKeys).toEqual(['at', 'phrase', 'cloud_doc', 'task_pair', 'command']);
    expect(toolbar.querySelector('[data-quick-trigger="alias"]')).toBeNull();
    expect(toolbar.querySelector('[data-quick-trigger="skill"]')).toBeNull();
    expect(toolbar.querySelector('[data-quick-trigger="machine"]')).toBeNull();
    expect(screen.getByTestId('quick-skills-btn')).toBeTruthy();

    const atBtn = toolbar.querySelector<HTMLButtonElement>('[data-quick-trigger="at"]')!;
    const cloudDocBtn = toolbar.querySelector<HTMLButtonElement>('[data-quick-trigger="cloud_doc"]')!;
    const taskPairBtn = toolbar.querySelector<HTMLButtonElement>('[data-quick-trigger="task_pair"]')!;
    const phraseBtn = toolbar.querySelector<HTMLButtonElement>('[data-quick-trigger="phrase"]')!;
    const commandBtn = toolbar.querySelector<HTMLButtonElement>('[data-quick-trigger="command"]')!;

    // @ is a literal glyph; the rest render inline SVG icons with aria-label & title.
    expect(atBtn.textContent).toBe('@');
    expect(atBtn.querySelector('svg')).toBeNull();
    for (const btn of [cloudDocBtn, taskPairBtn, phraseBtn, commandBtn]) {
      expect(btn.querySelector('svg')).toBeTruthy();
      expect(btn.getAttribute('aria-label')).toBeTruthy();
      expect(btn.getAttribute('title')).toBeTruthy();
    }

    // 3. mousedown prevents blur; clicking each trigger opens its real dropdown, toggles closed cleanly, and switches cleanly.
    const prevent = (btn: HTMLButtonElement) => {
      const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      btn.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);
      fireEvent.click(btn);
    };

    prevent(atBtn);
    expect(container.querySelector('.at-picker')).toBeTruthy();
    expect(atBtn.getAttribute('aria-pressed')).toBe('true');
    expect(input.textContent).toBe('@');
    prevent(atBtn);
    expect(container.querySelector('.at-picker')).toBeNull();
    expect(input.textContent).toBe('');

    prevent(cloudDocBtn);
    expect(container.querySelector('.controls-cloud-doc-picker')).toBeTruthy();
    expect(input.textContent).toBe('&');
    prevent(taskPairBtn);
    expect(container.querySelector('.controls-cloud-doc-picker')).toBeNull();
    expect(container.querySelector('.controls-task-pair-picker')).toBeTruthy();
    expect(input.textContent).toBe('%');
    prevent(phraseBtn);
    expect(container.querySelector('.controls-task-pair-picker')).toBeNull();
    expect(container.querySelector('.controls-slash-picker')).toBeTruthy();
    expect(container.querySelector('[data-quick-phrase="CI failed, fix"]')).toBeTruthy();
    expect(input.textContent).toBe('#');
    prevent(commandBtn);
    expect(container.querySelector('[data-slash-command="/compact"]')).toBeTruthy();
    expect(input.textContent).toBe('/');
    prevent(commandBtn);
    expect(container.querySelector('.controls-slash-picker')).toBeNull();
    expect(input.textContent).toBe('');

    // 4. Selecting from % task-pair picker preserves preceding text with a separating space (and toggling off restores original text).
    input.textContent = 'Check this';
    const checkRange = document.createRange();
    checkRange.setStart(input.firstChild as Text, input.textContent.length);
    checkRange.collapse(true);
    const checkSel = window.getSelection()!;
    checkSel.removeAllRanges();
    checkSel.addRange(checkRange);
    fireEvent.input(input);
    prevent(taskPairBtn);
    expect(input.textContent).toBe('Check this %');
    prevent(taskPairBtn);
    expect(input.textContent).toBe('Check this');
    prevent(taskPairBtn);
    expect(input.textContent).toBe('Check this %');
    const taskOpt = container.querySelector('[data-task-pair-id="tsk-1"]')!;
    fireEvent.mouseDown(taskOpt);
    expect(input.textContent).toBe('Check this %Fix mobile bar ');

    // 5. Keeping an inline picker open preserves dual-row on blur; genuine empty blur collapses cleanly.
    input.textContent = '';
    fireEvent.input(input);
    prevent(cloudDocBtn);
    fireEvent(input, new FocusEvent('focusout', { bubbles: true }));
    expect(container.querySelector('.controls-mobile-dual-row')).toBeTruthy();
    prevent(cloudDocBtn);
    fireEvent(input, new FocusEvent('focusout', { bubbles: true }));
    expect(container.querySelector('.controls-mobile-dual-row')).toBeNull();
    expect(container.querySelector('.controls-composer-quick-triggers')).toBeNull();
    } finally {
      unmount();
    }
  });

  it('inserts all 5 button-opened triggers at caret or selected range, keeps /model intermediate draft intact, protects $100/emails, and preserves desktop typed @', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    const listCloudDocsMock = vi.mocked(apiMod.listCloudDocsApi);
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills')) {
        return Promise.resolve({
          skills: [{ name: 'review', description: 'Code review', source: 'project' }],
        });
      }
      if (url === '/api/server') {
        return Promise.resolve({
          servers: [{ id: 'srv_peer', name: 'Peer Box', status: 'online', lastHeartbeatAt: Date.now() }],
        });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });
    listCloudDocsMock.mockResolvedValue({
      docs: [{ id: 'cdoc_123', name: 'Spec.md', updatedAt: 100 }],
    } as any);

    const origExecCommand = document.execCommand;
    (document as any).execCommand = vi.fn(() => false);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (window as any).__imcodesTaskPairSnapshot = {
      serverId: 'srv-mobile-caret',
      authoritative: true,
      tasks: [{ taskId: 'tsk-caret', title: 'Fix mobile bar', pair: { status: 'working' } }],
    };

    const setDraftAndCaret = (el: HTMLDivElement, text: string, start: number, end = start) => {
      el.textContent = text;
      const node = el.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      // Do NOT fire input after setting selection — we want to simulate cursor move in existing draft.
    };
    const readCaret = (el: HTMLDivElement) => {
      const sel = window.getSelection()!;
      const r = sel.getRangeAt(0);
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      const holder = document.createElement('div');
      holder.appendChild(pre.cloneContents());
      return readComposerElementText(holder, { preserveEditingLines: true }).length;
    };
    const clickTrigger = (toolbar: Element, key: string) => {
      const btn = toolbar.querySelector<HTMLButtonElement>(`[data-quick-trigger="${key}"]`)!;
      const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      btn.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);
      fireEvent.click(btn);
      return btn;
    };

    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container, unmount } = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'sess-mobile-caret', agentType: 'claude-code-sdk', projectDir: '/repo' })}
        quickData={withPhrases(['check errors'])}
        sessions={[]}
        subSessions={[]}
        serverId="srv-mobile-caret"
      />,
    );
    try {
      const input = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
      const toolbar = container.querySelector('.controls-composer-quick-triggers')!;

      // Load skills (via upper Skills toolbar button) & Cloud Docs once before parameterized checks.
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      await waitFor(() => expect(document.body.querySelector('.qp-skill-item-btn')).toBeTruthy());
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      clickTrigger(toolbar, 'cloud_doc');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_123"]')).toBeTruthy());
      clickTrigger(toolbar, 'cloud_doc');

      // Parameterized middle-of-draft insertion across all 5 triggers (plus @ sub-callbacks).
      const cases: Array<{
        name: string;
        trigger: string;
        select: () => void | Promise<void>;
        expected: string;
        expectedCaret: number;
      }> = [
        {
          name: '@ file',
          trigger: 'at',
          select: () => fireEvent.click(container.querySelector('[data-mock-at-file="src/app.ts"]')!),
          expected: 'Before @src/app.ts After',
          expectedCaret: 'Before @src/app.ts '.length,
        },
        {
          name: '@ agent',
          trigger: 'at',
          select: () => fireEvent.click(container.querySelector('[data-mock-at-agent="deck_w1"]')!),
          expected: 'Before @@deck_w1(audit) After',
          expectedCaret: 'Before @@deck_w1(audit) '.length,
        },
        {
          name: '@ alias',
          trigger: 'at',
          select: () => fireEvent.click(container.querySelector('[data-mock-at-alias="deploy-key"]')!),
          expected: 'Before ;;(deploy-key) After',
          expectedCaret: 'Before ;;(deploy-key) '.length,
        },
        {
          name: '@ machine',
          trigger: 'at',
          select: () => fireEvent.click(container.querySelector('[data-mock-at-machine="1000000001"]')!),
          expected: 'Before ^^(1000000001)-(Online Node) After',
          expectedCaret: 'Before ^^(1000000001)-(Online Node) '.length,
        },
        {
          name: '@ server',
          trigger: 'at',
          select: () => fireEvent.click(container.querySelector('[data-mock-at-server="srv_peer"]')!),
          expected: 'Before ::(srv_peer)-(Peer Box) After',
          expectedCaret: 'Before ::(srv_peer)-(Peer Box) '.length,
        },
        {
          name: '@ skill',
          trigger: 'at',
          select: () => fireEvent.click(container.querySelector('[data-mock-at-skill="review"]')!),
          expected: 'Before $$(review) After',
          expectedCaret: 'Before $$(review) '.length,
        },
        {
          name: '& cloud doc',
          trigger: 'cloud_doc',
          select: async () => {
            await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_123"]')).toBeTruthy());
            fireEvent.mouseDown(container.querySelector('[data-cloud-doc-id="cdoc_123"]')!);
          },
          expected: 'Before [CloudDoc: Spec.md | id=cdoc_123] After',
          expectedCaret: 'Before [CloudDoc: Spec.md | id=cdoc_123] '.length,
        },
        {
          name: '% task pair',
          trigger: 'task_pair',
          select: () => fireEvent.mouseDown(container.querySelector('[data-task-pair-id="tsk-caret"]')!),
          expected: 'Before %Fix mobile bar After',
          expectedCaret: 'Before %Fix mobile bar '.length,
        },
        {
          name: '# phrase',
          trigger: 'phrase',
          select: () => fireEvent.click(container.querySelector('[data-quick-phrase="check errors"]')!),
          expected: 'Before check errors After',
          expectedCaret: 'Before check errors '.length,
        },
        {
          name: '/ command',
          trigger: 'command',
          select: () => fireEvent.click(container.querySelector('[data-slash-command="/compact"]')!),
          expected: 'Before /compact After',
          expectedCaret: 'Before /compact '.length,
        },
      ];

      for (const tc of cases) {
        setDraftAndCaret(input, 'Before After', 7);
        clickTrigger(toolbar, tc.trigger);
        await tc.select();
        expect(readComposerElementText(input), tc.name).toBe(tc.expected);
        expect(readCaret(input), `${tc.name} caret`).toBe(tc.expectedCaret);
      }

      // /model two-stage: intermediate selection inserts `/model `; cancel removes bare `/model `; final pick replaces cleanly at caret.
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before /After');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('Before /model After');
      expect(container.querySelector('[data-model-command="opus[1M]"]')).toBeTruthy();
      clickTrigger(toolbar, 'command'); // cancel
      expect(input.textContent).toBe('Before After');
      expect(container.querySelector('.controls-slash-picker')).toBeNull();

      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('Before /model opus[1M] After');
      expect(readCaret(input)).toBe('Before /model opus[1M] '.length);

      // Selected range replacement replaces ONLY the selected slice; empty toggle-off restores selected text.
      setDraftAndCaret(input, 'Before Mid After', 7, 10);
      clickTrigger(toolbar, 'phrase');
      expect(input.textContent).toBe('Before # After');
      clickTrigger(toolbar, 'phrase');
      expect(input.textContent).toBe('Before Mid After');
      setDraftAndCaret(input, 'Before Mid After', 7, 10);
      clickTrigger(toolbar, 'phrase');
      fireEvent.click(container.querySelector('[data-quick-phrase="check errors"]')!);
      expect(input.textContent).toBe('Before check errors After');

      // Inline `:` server picker inserts `::(<id>)-(<name>) ` and lands caret after the marker.
      setDraftAndCaret(input, 'Ping :pe', 8);
      fireEvent.input(input);
      await waitFor(() => expect(container.querySelector('.controls-server-picker [data-server-id="srv_peer"]')).toBeTruthy());
      fireEvent.mouseDown(container.querySelector('.controls-server-picker [data-server-id="srv_peer"]')!);
      expect(readComposerElementText(input)).toBe('Ping ::(srv_peer)-(Peer Box) ');
      expect(readCaret(input)).toBe('Ping ::(srv_peer)-(Peer Box) '.length);

      // Protects existing literal $100 when typing $re for skill autocomplete.
      setDraftAndCaret(input, 'Budget $100 $re', 15);
      fireEvent.input(input);
      await waitFor(() => expect(container.querySelector('[data-skill-name="review"]')).toBeTruthy());
      fireEvent.click(container.querySelector('[data-skill-name="review"]')!);
      expect(readComposerElementText(input)).toBe('Budget $100 $$(review@project) ');

      setDraftAndCaret(input, 'Mail user@example.com', 21);
      clickTrigger(toolbar, 'at');
      fireEvent.click(container.querySelector('[data-mock-at-file="src/app.ts"]')!);
      expect(input.textContent).toBe('Mail user@example.com @src/app.ts ');

      // Button-opened @ delegate agent keeps draft untouched (does not strip unrelated user@example.com).
      setDraftAndCaret(input, 'Mail user@example.com', 21);
      clickTrigger(toolbar, 'at');
      fireEvent.click(container.querySelector('[data-mock-at-delegate="deck_w2"]')!);
      expect(input.textContent).toBe('Mail user@example.com');

      // Multiline DOM blank line + selected range replacement preserves editing lines and exact caret.
      input.innerHTML = '<div>Before</div><div><br></div><div>Mid After</div>';
      const thirdLineText = input.childNodes[2].firstChild as Text;
      const mlRange = document.createRange();
      mlRange.setStart(thirdLineText, 0);
      mlRange.setEnd(thirdLineText, 3);
      const mlSel = window.getSelection()!;
      mlSel.removeAllRanges();
      mlSel.addRange(mlRange);
      clickTrigger(toolbar, 'phrase');
      fireEvent.click(container.querySelector('[data-quick-phrase="check errors"]')!);
      expect(readComposerElementText(input, { preserveEditingLines: true })).toBe('Before\n\ncheck errors After');
      expect(readCaret(input)).toBe('Before\n\ncheck errors'.length);

      // Trailing newline with caret on the new line keeps the newline instead of collapsing onto line 1.
      setDraftAndCaret(input, 'Before\n', 7);
      clickTrigger(toolbar, 'phrase');
      fireEvent.click(container.querySelector('[data-quick-phrase="check errors"]')!);
      expect(readComposerElementText(input, { preserveEditingLines: true })).toBe('Before\ncheck errors');
      expect(readCaret(input)).toBe('Before\ncheck errors'.length);

      // Trailing newline with no active selection uses preserveEditingLines fallbackEnd.
      input.textContent = 'Before\n';
      window.getSelection()?.removeAllRanges();
      clickTrigger(toolbar, 'phrase');
      fireEvent.click(container.querySelector('[data-quick-phrase="check errors"]')!);
      expect(readComposerElementText(input, { preserveEditingLines: true })).toBe('Before\ncheck errors');
      expect(readCaret(input)).toBe('Before\ncheck errors'.length);

      // Switching to mobileComposerExpanded wraps composer + pickers inside .controls-wrapper-mobile-expanded.
      Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
      Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
      input.textContent = 'Line 1\nLine 2\nLine 3';
      fireEvent.input(input);
      const expandBtn = container.querySelector<HTMLButtonElement>('.btn-input-expand-floating')!;
      expect(expandBtn).toBeTruthy();
      fireEvent.click(expandBtn);
      expect(container.querySelector('.controls-wrapper-mobile-expanded')).toBeTruthy();
      expect(container.querySelector('.controls-composer-mobile-expanded .controls-composer-quick-triggers')).toBeTruthy();
      input.innerHTML = '<div>Before</div><div><br></div><div>Mid After</div>';
      const expThird = input.childNodes[2].firstChild as Text;
      const expRange = document.createRange();
      expRange.setStart(expThird, 0);
      expRange.setEnd(expThird, 3);
      const expSel = window.getSelection()!;
      expSel.removeAllRanges();
      expSel.addRange(expRange);
      clickTrigger(container.querySelector('.controls-composer-quick-triggers')!, 'task_pair');
      const expandedPicker = container.querySelector('.controls-wrapper-mobile-expanded .controls .controls-task-pair-picker');
      expect(expandedPicker).toBeTruthy();
      fireEvent.mouseDown(expandedPicker!.querySelector('[data-task-pair-id="tsk-caret"]')!);
      expect(readComposerElementText(input, { preserveEditingLines: true })).toBe('Before\n\n%Fix mobile bar After');
      expect(readCaret(input)).toBe('Before\n\n%Fix mobile bar'.length);

      // Collapse and verify desktop/typed @ does NOT unconditionally insert a space before @path.
      fireEvent.click(container.querySelector('.controls-composer-backdrop')!);
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      input.textContent = 'foo@';
      fireEvent.input(input);
      expect(container.querySelector('.at-picker')).toBeTruthy();
      fireEvent.click(container.querySelector('[data-mock-at-file="src/app.ts"]')!);
      expect(input.textContent).toBe('foo@src/app.ts ');
    } finally {
      (document as any).execCommand = origExecCommand;
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
      listCloudDocsMock.mockResolvedValue({ docs: [] } as any);
      unmount();
    }
  });

  it('supports live typing search after clicking each of the 5 quick-trigger buttons on empty and mid-draft composers without breaking false-positive guards', async () => {
    const apiMod = await import('../../src/api.js');
    const listCloudDocsMock = vi.mocked(apiMod.listCloudDocsApi);
    listCloudDocsMock.mockResolvedValue({
      docs: [
        { id: 'cdoc_1', name: 'Spec.md', updatedAt: 200 },
        { id: 'cdoc_2', name: 'Notes.md', updatedAt: 100 },
      ],
    } as any);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (window as any).__imcodesTaskPairSnapshot = {
      serverId: 'srv-mobile-search',
      authoritative: true,
      tasks: [
        { taskId: 'tsk-a', title: 'Fix mobile bar', pair: { status: 'working' } },
        { taskId: 'tsk-b', title: 'Deploy server', pair: { status: 'working' } },
      ],
    };
    const setDraftAndCaret = (el: HTMLDivElement, text: string, start: number, end = start) => {
      el.textContent = text;
      const node = el.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    };
    const clickTrigger = (toolbar: Element, key: string) => {
      const btn = toolbar.querySelector<HTMLButtonElement>(`[data-quick-trigger="${key}"]`)!;
      fireEvent.click(btn);
      return btn;
    };
    const typeAfterCaret = (el: HTMLDivElement, typed: string) => {
      const sel = window.getSelection()!;
      const r = sel.getRangeAt(0);
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      const caret = pre.toString().length;
      const current = el.textContent ?? '';
      const next = `${current.slice(0, caret)}${typed}${current.slice(caret)}`;
      setDraftAndCaret(el, next, caret + typed.length);
      fireEvent.input(el);
    };

    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container, unmount } = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'sess-mobile-search', agentType: 'claude-code-sdk', projectDir: '/repo' })}
        quickData={withPhrases(['check errors', 'write tests'])}
        sessions={[]}
        subSessions={[]}
        serverId="srv-mobile-search"
      />,
    );
    try {
      const input = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
      const toolbar = container.querySelector('.controls-composer-quick-triggers')!;

      // 1. @ live search (empty & mid-draft)
      clickTrigger(toolbar, 'at');
      expect(input.textContent).toBe('@');
      expect(container.querySelector('[data-testid="mock-at-picker"]')).toBeTruthy();
      typeAfterCaret(input, 'app');
      expect(input.textContent).toBe('@app');
      expect(container.querySelector('[data-testid="mock-at-picker"]')?.getAttribute('data-mock-at-query')).toBe('app');
      // Toggle off after typing keeps user query intact instead of deleting only '@'
      clickTrigger(toolbar, 'at');
      expect(input.textContent).toBe('@app');

      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'at');
      expect(input.textContent).toBe('Before @After');
      typeAfterCaret(input, 'src');
      expect(container.querySelector('[data-testid="mock-at-picker"]')?.getAttribute('data-mock-at-query')).toBe('src');
      fireEvent.click(container.querySelector('[data-mock-at-file="src/app.ts"]')!);
      expect(input.textContent).toBe('Before @src/app.ts After');

      // 2. # phrase live search (mid-draft, non-matching backspaced, selection preserves surrounding text)
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'phrase');
      expect(input.textContent).toBe('Before #After');
      typeAfterCaret(input, 'write');
      expect(container.querySelector('[data-quick-phrase="write tests"]')).toBeTruthy();
      expect(container.querySelector('[data-quick-phrase="check errors"]')).toBeNull();
      fireEvent.click(container.querySelector('[data-quick-phrase="write tests"]')!);
      expect(input.textContent).toBe('Before write tests After');

      // Non-matching query keeps popup open with empty state so backspace recovers
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'phrase');
      typeAfterCaret(input, 'zzz');
      expect(container.querySelector('.controls-slash-picker')).toBeTruthy();
      setDraftAndCaret(input, 'Before #After', 8);
      fireEvent.input(input);
      expect(container.querySelector('[data-quick-phrase="check errors"]')).toBeTruthy();
      clickTrigger(toolbar, 'phrase');
      expect(input.textContent).toBe('Before After');

      // 3. & cloud doc live search (mid-draft)
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'cloud_doc');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_1"]')).toBeTruthy());
      typeAfterCaret(input, 'sp');
      await waitFor(() => {
        expect(container.querySelector('[data-cloud-doc-id="cdoc_1"]')).toBeTruthy();
        expect(container.querySelector('[data-cloud-doc-id="cdoc_2"]')).toBeNull();
      });
      fireEvent.mouseDown(container.querySelector('[data-cloud-doc-id="cdoc_1"]')!);
      expect(readComposerElementText(input)).toBe('Before [CloudDoc: Spec.md | id=cdoc_1] After');

      // 4. % task pair live search (mid-draft)
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'task_pair');
      typeAfterCaret(input, 'dep');
      expect(container.querySelector('[data-task-pair-id="tsk-b"]')).toBeTruthy();
      expect(container.querySelector('[data-task-pair-id="tsk-a"]')).toBeNull();
      fireEvent.mouseDown(container.querySelector('[data-task-pair-id="tsk-b"]')!);
      expect(input.textContent).toBe('Before %Deploy server After');

      // 5. / command live search (mid-draft)
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'command');
      typeAfterCaret(input, 'comp');
      expect(container.querySelector('[data-slash-command="/compact"]')).toBeTruthy();
      fireEvent.click(container.querySelector('[data-slash-command="/compact"]')!);
      expect(input.textContent).toBe('Before /compact After');

      // 6. Typed false-positive guards remain intact when no quick-trigger button was clicked.
      for (const sample of ['C#', 'foo/bar', '#1:(/path)', 'user@host', 'R&D', '&&']) {
        setDraftAndCaret(input, sample, sample.length);
        fireEvent.input(input);
        expect(container.querySelector('.at-picker'), sample).toBeNull();
        expect(container.querySelector('.controls-slash-picker'), sample).toBeNull();
        expect(container.querySelector('.controls-cloud-doc-picker'), sample).toBeNull();
        expect(container.querySelector('.controls-task-pair-picker'), sample).toBeNull();
      }
    } finally {
      listCloudDocsMock.mockResolvedValue({ docs: [] } as any);
      unmount();
    }
  });

  it('preserves trailing text on moved/lost caret, mid-draft typed /model, @@, ;, ^, $, suppresses char-by-char email @, and filters empty-composer clicks for all 5 buttons', async () => {
    const apiMod = await import('../../src/api.js');
    const apiFetchMock = vi.mocked(apiMod.apiFetch);
    const listCloudDocsMock = vi.mocked(apiMod.listCloudDocsApi);
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/agent-skills')) {
        return Promise.resolve({
          skills: [{ name: 'review', description: 'Code review', source: 'project' }],
        });
      }
      return Promise.resolve({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    });
    listCloudDocsMock.mockResolvedValue({
      docs: [
        { id: 'cdoc_1', name: 'Spec.md', updatedAt: 200 },
        { id: 'cdoc_2', name: 'Notes.md', updatedAt: 100 },
      ],
    } as any);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (window as any).__imcodesTaskPairSnapshot = {
      serverId: 'srv-round2',
      authoritative: true,
      tasks: [
        { taskId: 'tsk-a', title: 'Fix mobile bar', pair: { status: 'working' } },
        { taskId: 'tsk-b', title: 'Deploy server', pair: { status: 'working' } },
      ],
    };
    const setDraftAndCaret = (el: HTMLDivElement, text: string, start: number, end = start) => {
      el.textContent = text;
      const node = el.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    };
    const readCaret = (el: HTMLDivElement) => {
      const sel = window.getSelection()!;
      const r = sel.getRangeAt(0);
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      const holder = document.createElement('div');
      holder.appendChild(pre.cloneContents());
      return readComposerElementText(holder, { preserveEditingLines: true }).length;
    };
    const typeCharByChar = (el: HTMLDivElement, chars: string) => {
      for (const ch of chars) {
        const caret = readCaret(el);
        const current = el.textContent ?? '';
        const next = `${current.slice(0, caret)}${ch}${current.slice(caret)}`;
        setDraftAndCaret(el, next, caret + ch.length);
        fireEvent.input(el, { inputType: 'insertText', data: ch });
      }
    };
    const clickTrigger = (toolbar: Element, key: string) => {
      const btn = toolbar.querySelector<HTMLButtonElement>(`[data-quick-trigger="${key}"]`)!;
      fireEvent.click(btn);
      return btn;
    };
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const { container, unmount } = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'sess-round2', agentType: 'claude-code-sdk', projectDir: '/repo' })}
        quickData={withPhrases(['check errors', 'write tests'])}
        sessions={[]}
        subSessions={[]}
        serverId="srv-round2"
      />,
    );
    try {
      const input = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
      const toolbar = container.querySelector('.controls-composer-quick-triggers')!;

      // Load skills once so $re resolves synchronously below.
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      await waitFor(() => expect(document.body.querySelector('.qp-skill-item-btn')).toBeTruthy());
      fireEvent.click(screen.getByTestId('quick-skills-btn'));

      // P0 #1a: moved caret to end before selecting &sp preserves trailing " After".
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'cloud_doc');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_1"]')).toBeTruthy());
      typeCharByChar(input, 'sp');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_2"]')).toBeNull());
      setDraftAndCaret(input, input.textContent ?? '', (input.textContent ?? '').length);
      document.dispatchEvent(new Event('selectionchange'));
      fireEvent.mouseDown(container.querySelector('[data-cloud-doc-id="cdoc_1"]')!);
      expect(readComposerElementText(input)).toBe('Before [CloudDoc: Spec.md | id=cdoc_1] After');

      // P0 #1b: empty query switch after moving caret away cleans bare & cleanly.
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'cloud_doc');
      expect(input.textContent).toBe('Before &After');
      setDraftAndCaret(input, input.textContent ?? '', (input.textContent ?? '').length);
      document.dispatchEvent(new Event('selectionchange'));
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before After %');
      expect(input.textContent).not.toContain('&');
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before After');

      // P0 #1c: lost selection still replaces recorded range cleanly without overwriting draft.
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'cloud_doc');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_1"]')).toBeTruthy());
      typeCharByChar(input, 'sp');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_2"]')).toBeNull());
      window.getSelection()?.removeAllRanges();
      fireEvent.mouseDown(container.querySelector('[data-cloud-doc-id="cdoc_1"]')!);
      expect(readComposerElementText(input)).toBe('Before [CloudDoc: Spec.md | id=cdoc_1] After');

      // P0 #2: typed /model two-stage preserves suffix for both "/mo| After" and "/mo|After".
      setDraftAndCaret(input, '/mo After', 3);
      fireEvent.input(input);
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('/model After');
      expect(readCaret(input)).toBe('/model '.length);
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('/model opus[1M] After');
      expect(readCaret(input)).toBe('/model opus[1M]'.length);

      setDraftAndCaret(input, '/moAfter', 3);
      fireEvent.input(input);
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('/model After');
      expect(readCaret(input)).toBe('/model '.length);
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('/model opus[1M] After');
      expect(readCaret(input)).toBe('/model opus[1M] '.length);

      // P0 #3a: mid-draft typed @@ removes ONLY the @@ before caret and preserves suffix (including @@tail).
      setDraftAndCaret(input, 'Before  After @@tail', 7);
      typeCharByChar(input, '@@');
      expect(input.textContent).toBe('Before  After @@tail');
      expect(readCaret(input)).toBe(7);

      // P0 #3b: mid-draft typed ;dep replaces ONLY ;dep and preserves trailing ;tail.
      setDraftAndCaret(input, 'Before After ;tail', 7);
      typeCharByChar(input, ';dep');
      expect(container.querySelector('[data-alias-name="deploy-key"]')).toBeTruthy();
      fireEvent.mouseDown(container.querySelector('[data-alias-name="deploy-key"]')!);
      expect(readComposerElementText(input)).toBe('Before ;;(deploy-key) After ;tail');

      // P0 #3c: mid-draft typed ^off replaces ONLY ^off and preserves trailing ^tail.
      setDraftAndCaret(input, 'Before After ^tail', 7);
      typeCharByChar(input, '^off');
      expect(container.querySelector(`[data-machine-node-id="${CONTROLLED_NODE_ID_MAX}"]`)).toBeTruthy();
      fireEvent.mouseDown(container.querySelector(`[data-machine-node-id="${CONTROLLED_NODE_ID_MAX}"]`)!);
      expect(readComposerElementText(input)).toBe(`Before ^^(${CONTROLLED_NODE_ID_MAX})-(Offline Node) After ^tail`);

      // P0 #3d: mid-draft typed $re replaces ONLY $re and preserves trailing $tail.
      setDraftAndCaret(input, 'Before After $tail', 7);
      typeCharByChar(input, '$re');
      expect(container.querySelector('[data-skill-name="review"]')).toBeTruthy();
      fireEvent.click(container.querySelector('[data-skill-name="review"]')!);
      expect(readComposerElementText(input)).toBe('Before $$(review@project) After $tail');

      // P0 #4a: character-by-character typing email@host.com closes @ picker immediately after '@h'.
      setDraftAndCaret(input, ' ', 0);
      input.textContent = '';
      window.getSelection()?.removeAllRanges();
      setDraftAndCaret(input, 'x', 1);
      input.textContent = '';
      for (const ch of 'email@') {
        const current = input.textContent ?? '';
        setDraftAndCaret(input, `${current}${ch}`, current.length + 1);
        fireEvent.input(input, { inputType: 'insertText', data: ch });
      }
      expect(container.querySelector('[data-testid="mock-at-picker"]')).toBeTruthy();
      for (const ch of 'host.com') {
        typeCharByChar(input, ch);
        expect(container.querySelector('[data-testid="mock-at-picker"]'), `after ${ch}`).toBeNull();
      }

      // P0 #4b: empty-composer button click + char-by-char live filtering for the other 4 buttons.
      input.textContent = '';
      window.getSelection()?.removeAllRanges();
      clickTrigger(toolbar, 'phrase');
      expect(input.textContent).toBe('#');
      typeCharByChar(input, 'wr');
      expect(container.querySelector('[data-quick-phrase="write tests"]')).toBeTruthy();
      expect(container.querySelector('[data-quick-phrase="check errors"]')).toBeNull();
      clickTrigger(toolbar, 'phrase');

      input.textContent = '';
      window.getSelection()?.removeAllRanges();
      clickTrigger(toolbar, 'cloud_doc');
      await waitFor(() => expect(container.querySelector('[data-cloud-doc-id="cdoc_1"]')).toBeTruthy());
      expect(input.textContent).toBe('&');
      typeCharByChar(input, 'sp');
      await waitFor(() => {
        expect(container.querySelector('[data-cloud-doc-id="cdoc_1"]')).toBeTruthy();
        expect(container.querySelector('[data-cloud-doc-id="cdoc_2"]')).toBeNull();
      });
      clickTrigger(toolbar, 'cloud_doc');

      input.textContent = '';
      window.getSelection()?.removeAllRanges();
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('%');
      typeCharByChar(input, 'de');
      expect(container.querySelector('[data-task-pair-id="tsk-b"]')).toBeTruthy();
      expect(container.querySelector('[data-task-pair-id="tsk-a"]')).toBeNull();
      clickTrigger(toolbar, 'task_pair');

      input.textContent = '';
      window.getSelection()?.removeAllRanges();
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('/');
      typeCharByChar(input, 'co');
      expect(container.querySelector('[data-slash-command="/compact"]')).toBeTruthy();
      clickTrigger(toolbar, 'command');

      // Round 3 P0: /model stage transition, backspace to bare /, typed /model , and borrowed trailing spaces.
      // (a) Before |After -> / -> /model -> backspace to bare / -> toggle off (and switch button) restores Before After.
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('Before /model After');
      setDraftAndCaret(input, 'Before /After', 8);
      fireEvent.input(input, { inputType: 'deleteContentBackward' });
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before After');

      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      setDraftAndCaret(input, 'Before /After', 8);
      fireEvent.input(input, { inputType: 'deleteContentBackward' });
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before %After');
      expect(input.textContent).not.toContain('/');
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before After');

      // (b) Before |After -> / -> type "model " -> toggle off (and selected range restore) removes entire /model .
      setDraftAndCaret(input, 'Before After', 7);
      clickTrigger(toolbar, 'command');
      typeCharByChar(input, 'model ');
      expect(input.textContent).toBe('Before /model After');
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before After');

      setDraftAndCaret(input, 'Before Mid After', 7, 10);
      clickTrigger(toolbar, 'command');
      typeCharByChar(input, 'model ');
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before % After');
      expect(input.textContent).not.toContain('/model');
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before Mid After');

      // (c) Before |  After (two original spaces after caret) preserves both spaces on /model pick and cancel.
      setDraftAndCaret(input, 'Before   After', 7);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('Before /model  After');
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before   After');

      setDraftAndCaret(input, 'Before   After', 7);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('Before /model opus[1M]  After');
      expect(readCaret(input)).toBe('Before /model opus[1M]'.length);

      // Round 4 P0: borrowed /model separator ownership across button backspace, switch, and typed filtering.
      const backspaceOne = () => {
        const cur = input.textContent ?? '';
        const pos = readCaret(input) ?? cur.length;
        if (pos <= 0) return;
        const next = `${cur.slice(0, pos - 1)}${cur.slice(pos)}`;
        setDraftAndCaret(input, next, pos - 1);
        fireEvent.input(input, { inputType: 'deleteContentBackward' });
      };

      // (d) Button Before| After -> / -> /model -> backspace 6x to bare / -> toggle off & switch restore original space.
      setDraftAndCaret(input, 'Before After', 6);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('Before /model After');
      for (let i = 0; i < 6; i++) backspaceOne();
      expect(input.textContent).toBe('Before /After');
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before After');
      expect(readCaret(input)).toBe(6);

      setDraftAndCaret(input, 'Before After', 6);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      for (let i = 0; i < 6; i++) backspaceOne();
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before % After');
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before After');

      // (e) Button Before|  After (two spaces) -> / -> /model -> backspace 6x -> toggle off & switch preserve both spaces.
      setDraftAndCaret(input, 'Before  After', 6);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('Before /model  After');
      for (let i = 0; i < 6; i++) backspaceOne();
      expect(input.textContent).toBe('Before / After');
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before  After');

      setDraftAndCaret(input, 'Before  After', 6);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      for (let i = 0; i < 6; i++) backspaceOne();
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before %  After');
      clickTrigger(toolbar, 'task_pair');
      expect(input.textContent).toBe('Before  After');

      // (f) Button Before|  After -> / -> /model -> type filter "op" -> pick opus[1M] preserves both spaces & caret.
      setDraftAndCaret(input, 'Before  After', 6);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      typeCharByChar(input, 'op');
      expect(input.textContent).toBe('Before /model op After');
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('Before /model opus[1M]  After');
      expect(readCaret(input)).toBe('Before /model opus[1M]'.length);

      // (g) Typed /mo|  After -> /model -> type "op" -> pick opus[1M] preserves both spaces & caret before them.
      setDraftAndCaret(input, '/mo  After', 3);
      fireEvent.input(input);
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('/model  After');
      typeCharByChar(input, 'op');
      expect(input.textContent).toBe('/model op After');
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('/model opus[1M]  After');
      expect(readCaret(input)).toBe('/model opus[1M]'.length);

      // (h) Typed /mo| After -> /model -> type "op" -> pick opus[1M] preserves space & keeps caret at 15.
      setDraftAndCaret(input, '/mo After', 3);
      fireEvent.input(input);
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('/model After');
      typeCharByChar(input, 'op');
      expect(input.textContent).toBe('/model opAfter');
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('/model opus[1M] After');
      expect(readCaret(input)).toBe('/model opus[1M]'.length);

      // (i) Typed /mo| After -> /model -> backspace borrowed space -> re-type space -> filter "op" -> pick opus[1M].
      setDraftAndCaret(input, '/mo After', 3);
      fireEvent.input(input);
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      backspaceOne();
      expect(input.textContent).toBe('/modelAfter');
      typeCharByChar(input, ' op');
      expect(input.textContent).toBe('/model opAfter');
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('/model opus[1M] After');
      expect(readCaret(input)).toBe('/model opus[1M]'.length);

      // (j) Non-duplicate guard: caret moved left before intact original space, then backspaced to bare /.
      setDraftAndCaret(input, 'Before After', 6);
      clickTrigger(toolbar, 'command');
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      setDraftAndCaret(input, input.textContent ?? '', 'Before /model'.length);
      document.dispatchEvent(new Event('selectionchange'));
      typeCharByChar(input, 'x');
      for (let i = 0; i < 6; i++) backspaceOne();
      expect(input.textContent).toBe('Before / After');
      clickTrigger(toolbar, 'command');
      expect(input.textContent).toBe('Before After');

      // (k) Suffix mismatch drops stale borrow context without corrupting modified suffix.
      setDraftAndCaret(input, '/mo After', 3);
      fireEvent.input(input);
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      setDraftAndCaret(input, '/model Later', '/model '.length);
      fireEvent.input(input);
      typeCharByChar(input, 'op');
      fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
      expect(input.textContent).toBe('/model opus[1M] Later');
      expect(readCaret(input)).toBe('/model opus[1M] '.length);

      // Round 5 P0: re-selecting /model or another command after backspacing the borrowed separator.
      for (const spaces of [' ', '  ']) {
        const expectedOriginal = `Before${spaces}After`;
        const expectedModel = `Before /model${spaces}After`;
        const expectedSwitched = `Before %${spaces}After`;
        const expectedPickedModel = `Before /model opus[1M]${spaces}After`;
        const expectedCompact = `Before /compact${spaces}After`;

        // 1) Button: backspace borrowed space -> re-select /model (2 cycles) -> toggle off preserves exact spaces.
        setDraftAndCaret(input, expectedOriginal, 6);
        clickTrigger(toolbar, 'command');
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        expect(input.textContent).toBe(expectedModel);
        for (let cycle = 0; cycle < 2; cycle++) {
          backspaceOne();
          expect(input.textContent).toBe(`Before /model${spaces.slice(1)}After`);
          fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
          expect(input.textContent).toBe(expectedModel);
        }
        clickTrigger(toolbar, 'command');
        expect(input.textContent).toBe(expectedOriginal);
        expect(readCaret(input)).toBe(6);

        // 2) Button: backspace borrowed space -> re-select /model -> switch button & pick opus[1M].
        setDraftAndCaret(input, expectedOriginal, 6);
        clickTrigger(toolbar, 'command');
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        backspaceOne();
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        clickTrigger(toolbar, 'task_pair');
        expect(input.textContent).toBe(expectedSwitched);
        clickTrigger(toolbar, 'task_pair');
        expect(input.textContent).toBe(expectedOriginal);

        setDraftAndCaret(input, expectedOriginal, 6);
        clickTrigger(toolbar, 'command');
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        backspaceOne();
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
        expect(input.textContent).toBe(expectedPickedModel);
        expect(readCaret(input)).toBe('Before /model opus[1M]'.length);

        // 3) Button: backspace to bare / -> pick /compact restores exact spaces without duplication.
        setDraftAndCaret(input, expectedOriginal, 6);
        clickTrigger(toolbar, 'command');
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        for (let i = 0; i < 6; i++) backspaceOne();
        expect(input.textContent).toBe(`Before /${spaces.slice(1)}After`);
        fireEvent.click(container.querySelector('[data-slash-command="/compact"]')!);
        expect(input.textContent).toBe(expectedCompact);
        expect(readCaret(input)).toBe('Before /compact'.length);

        // 4) Typed: /mo|<spaces>After -> /model -> backspace -> re-select /model (2 cycles) -> pick opus[1M].
        setDraftAndCaret(input, `/mo${spaces}After`, 3);
        fireEvent.input(input);
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        for (let cycle = 0; cycle < 2; cycle++) {
          backspaceOne();
          expect(input.textContent).toBe(`/model${spaces.slice(1)}After`);
          fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
          expect(input.textContent).toBe(`/model${spaces}After`);
        }
        fireEvent.click(container.querySelector('[data-model-command="opus[1M]"]')!);
        expect(input.textContent).toBe(`/model opus[1M]${spaces}After`);
        expect(readCaret(input)).toBe('/model opus[1M]'.length);

        // 5) Typed: /mo|<spaces>After -> /model -> backspace to bare / -> pick /compact preserves exact spaces.
        setDraftAndCaret(input, `/mo${spaces}After`, 3);
        fireEvent.input(input);
        fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
        for (let i = 0; i < 6; i++) backspaceOne();
        expect(input.textContent).toBe(`/${spaces.slice(1)}After`);
        fireEvent.click(container.querySelector('[data-slash-command="/compact"]')!);
        expect(input.textContent).toBe(`/compact${spaces}After`);
        expect(readCaret(input)).toBe('/compact'.length);
      }
    } finally {
      apiFetchMock.mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
      listCloudDocsMock.mockResolvedValue({ docs: [] } as any);
      unmount();
    }
  });

  it('gates shell-unsupported triggers and keeps desktop untouched', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (window as any).__imcodesTaskPairSnapshot = {
      serverId: 'srv-shell-qt',
      authoritative: true,
      tasks: [{ taskId: 'tsk-s', title: 'Should hide', pair: { status: 'working' } }],
    };
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const shellView = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'sess-shell-qt', agentType: 'shell', projectDir: '/repo' })}
        quickData={withPhrases(['ls -la'])}
        sessions={[]}
        subSessions={[]}
        serverId="srv-shell-qt"
      />,
    );
    const shellInput = shellView.getByRole('textbox');
    fireEvent(shellInput, new FocusEvent('focusin', { bubbles: true }));
    const shellKeys = Array.from(shellView.container.querySelectorAll<HTMLButtonElement>('[data-quick-trigger]'))
      .map((btn) => btn.getAttribute('data-quick-trigger'));
    expect(shellKeys).toEqual(['at', 'phrase']);
    shellView.unmount();

    // Desktop never activates dual-row or renders the mobile quick-trigger bar.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const desktopView = render(
      <SessionControls
        ws={ws}
        connected
        activeSession={makeSession({ name: 'sess-desk-qt', agentType: 'codex-sdk', projectDir: '/repo' })}
        quickData={withPhrases(['check errors'])}
        sessions={[]}
        subSessions={[]}
        serverId="srv-shell-qt"
      />,
    );
    fireEvent(desktopView.getByRole('textbox'), new FocusEvent('focusin', { bubbles: true }));
    expect(desktopView.container.querySelector('.controls-mobile-dual-row')).toBeNull();
    expect(desktopView.container.querySelector('.controls-composer-quick-triggers')).toBeNull();
    desktopView.unmount();
  });

  it('supports zh-CN slash command search by label and bilingual # phrase completion', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const zhDict = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/i18n/locales/zh-CN.json'), 'utf8')) as Record<string, unknown>;
    mockLanguage = 'zh-CN';
    mockTranslateOverride = (key: string) => {
      const val = key.split('.').reduce<unknown>(
        (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
        zhDict,
      );
      return typeof val === 'string' ? val : key;
    };
    try {
      const ws = {
        connected: true,
        send: vi.fn(),
        sendSessionCommand: vi.fn(),
        onMessage: vi.fn(() => () => {}),
      } as any;
      const { container } = render(
        <SessionControls
          ws={ws}
          connected
          activeSession={makeSession({ agentType: 'codex-sdk', projectDir: '/repo' })}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-zh"
        />,
      );
      const input = screen.getByRole('textbox');

      // Slash command search by Chinese label inserts canonical English command.
      input.textContent = '/模型';
      fireEvent.input(input);
      expect(container.querySelector('[data-slash-command="/model"]')).toBeTruthy();
      fireEvent.click(container.querySelector('[data-slash-command="/model"]')!);
      expect(input.textContent).toBe('/model ');

      input.textContent = '/清空';
      fireEvent.input(input);
      expect(container.querySelector('[data-slash-command="/clear"]')).toBeTruthy();

      input.textContent = '/停止';
      fireEvent.input(input);
      expect(container.querySelector('[data-slash-command="/stop"]')).toBeTruthy();

      // # completion shows all 6 localized phrases in order with 好的 at index 1.
      input.textContent = '#';
      fireEvent.input(input);
      const allPhrases = Array.from(container.querySelectorAll('[data-quick-phrase]'))
        .map((el) => el.getAttribute('data-quick-phrase'));
      expect(allPhrases).toEqual([
        '继续',
        '好的',
        '修复',
        '拉取代码',
        '提交并推送',
        'CI 失败，修复一下',
      ]);

      // Bilingual filtering: English alias and Chinese text both match.
      input.textContent = '#ci';
      fireEvent.input(input);
      expect(container.querySelector('[data-quick-phrase="CI 失败，修复一下"]')).toBeTruthy();

      input.textContent = '#提交';
      fireEvent.input(input);
      expect(container.querySelector('[data-quick-phrase="提交并推送"]')).toBeTruthy();
      fireEvent.click(container.querySelector('[data-quick-phrase="提交并推送"]')!);
      expect(input.textContent).toBe('提交并推送');
    } finally {
      cleanup();
      mockTranslateOverride = null;
      mockLanguage = 'en';
    }
  });

  it('keeps /m Enter targeting /model picker in English and supports multi-word Spanish command labels', async () => {
    cleanup();
    const fs = await import('node:fs');
    const path = await import('node:path');
    const loadDict = (locale: string) => JSON.parse(
      fs.readFileSync(path.resolve(__dirname, `../../src/i18n/locales/${locale}.json`), 'utf8'),
    ) as Record<string, unknown>;
    const makeT = (dict: Record<string, unknown>) => (key: string) => {
      const val = key.split('.').reduce<unknown>(
        (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
        dict,
      );
      return typeof val === 'string' ? val : key;
    };
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    try {
      // Real English locale: /m -> Enter must pick /model (NOT /stop via description match) and enter model picker.
      mockLanguage = 'en';
      mockTranslateOverride = makeT(loadDict('en'));
      const enView = render(
        <SessionControls
          ws={ws}
          connected
          activeSession={makeSession({ agentType: 'codex-sdk', projectDir: '/repo' })}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-en-prefix"
        />,
      );
      const enInput = enView.container.querySelector('[role="textbox"]') as HTMLElement;
      enInput.textContent = '/m';
      fireEvent.input(enInput);
      const enOptions = Array.from(enView.container.querySelectorAll('[data-slash-command]'))
        .map((el) => el.getAttribute('data-slash-command'));
      expect(enOptions[0]).toBe('/model');
      expect(enOptions).toContain('/stop');
      fireEvent.keyDown(enInput, { key: 'Enter' });
      expect(enInput.textContent).toBe('/model ');
      enView.unmount();

      // Real Spanish locale: multi-word label /Rápido sí stays open across the space and inserts canonical /fast on.
      mockLanguage = 'es';
      mockTranslateOverride = makeT(loadDict('es'));
      const esView = render(
        <SessionControls
          ws={ws}
          connected
          activeSession={makeSession({ agentType: 'codex-sdk', projectDir: '/repo' })}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-es-label"
        />,
      );
      const esInput = esView.container.querySelector('[role="textbox"]') as HTMLElement;
      esInput.textContent = '/Rápido ';
      fireEvent.input(esInput);
      expect(esView.container.querySelector('[data-slash-command="/fast on"]')).toBeTruthy();

      esInput.textContent = '/Rápido sí';
      fireEvent.input(esInput);
      expect(Array.from(esView.container.querySelectorAll('[data-slash-command]')).map((el) => el.getAttribute('data-slash-command')))
        .toEqual(['/fast on']);
      fireEvent.keyDown(esInput, { key: 'Enter' });
      expect(esInput.textContent).toBe('/fast on');

      // Arbitrary command arguments still close the picker.
      esInput.textContent = '/stop arg';
      fireEvent.input(esInput);
      expect(esView.container.querySelector('.controls-slash-picker')).toBeNull();
      esView.unmount();
    } finally {
      cleanup();
      mockTranslateOverride = null;
      mockLanguage = 'en';
    }
  });
});
