/**
 * @vitest-environment jsdom
 *
 * Tests the `@` picker "Servers" category, SessionControls insertion +
 * `resolvedServers` send attach/omit, and ChatMarkdown `.chat-server-ref-chip`
 * rendering alongside Markdown and other inline reference markers.
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollabServerOption } from '../src/hooks/useCollabServers.js';
import type { UseQuickDataResult } from '../src/components/QuickInputPanel.js';

if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: () => {}, writable: true, configurable: true });
}
const execCommandMock = vi.fn((cmd: string, _showUi?: boolean, val?: string) => {
  if (cmd === 'insertText' && typeof val === 'string' && document.activeElement) {
    document.activeElement.textContent = (document.activeElement.textContent ?? '') + val;
    return true;
  }
  return false;
});
if (typeof document !== 'undefined') {
  Object.defineProperty(document, 'execCommand', { value: execCommandMock, writable: true, configurable: true });
}

const mockTranslations: Record<string, string> = {
  'common.copy': '复制',
  'common.copied': '已复制！',
};
let useLocalizedCopyLabels = false;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string) => (useLocalizedCopyLabels ? (mockTranslations[k] ?? k) : k),
    i18n: { language: useLocalizedCopyLabels ? 'zh-CN' : 'en', changeLanguage: vi.fn() },
  }),
}));

const serverListFixture: CollabServerOption[] = [
  {
    serverId: 'srv_k1',
    name: 'k1-srv',
    online: true,
    remark: 'Primary Linux',
    status: 'online',
    lastHeartbeatAt: Date.now(),
  },
  {
    serverId: 'srv_mini',
    name: 'mini',
    online: true,
    remark: 'macOS build',
    status: 'online',
    lastHeartbeatAt: Date.now(),
  },
  {
    serverId: 'srv_off',
    name: 'cold-box',
    online: false,
    remark: 'Backup DC',
    status: 'offline',
    lastHeartbeatAt: null,
  },
];

let activeServers: CollabServerOption[] = serverListFixture;

const refetchServersMock = vi.fn(async () => activeServers);

vi.mock('../src/hooks/useCollabServers.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/hooks/useCollabServers.js')>();
  return {
    ...orig,
    useCollabServers: (query?: string) => ({
      servers: activeServers,
      filtered: orig.filterCollabServers(activeServers, query),
      loaded: true,
      loading: false,
      error: null,
      stale: false,
      refetch: refetchServersMock,
    }),
  };
});

vi.mock('../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { presets: [], custom: [] } }),
}));

import { AtPicker } from '../src/components/AtPicker.js';
import { ChatMarkdown } from '../src/components/ChatMarkdown.js';
import { SessionControls, readComposerElementText } from '../src/components/SessionControls.js';
import { splitTextWithCloudDocsAndUrls } from '../src/chat-path-actions.js';
import { filterCollabServers } from '../src/hooks/useCollabServers.js';
import { buildServerSendExtra } from '../src/util/server-send.js';
import { SERVER_SEND_FIELD } from '@shared/server-reference.js';

const quickData: UseQuickDataResult = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(), addCommand: vi.fn(), addPhrase: vi.fn(),
  removeCommand: vi.fn(), removePhrase: vi.fn(), removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(), clearHistory: vi.fn(), clearSessionHistory: vi.fn(),
};

afterEach(() => {
  cleanup();
  activeServers = serverListFixture;
  useLocalizedCopyLabels = false;
  localStorage.clear();
  vi.clearAllMocks();
});

function findChooserRow(container: HTMLElement, descKey: string): HTMLElement {
  const matches = Array.from(container.querySelectorAll('div')).filter((d) => d.textContent?.includes(descKey)) as HTMLElement[];
  const leaf = matches.find((d) => !matches.some((other) => other !== d && d.contains(other)));
  if (!leaf) throw new Error(`chooser row not found: ${descKey}`);
  return leaf;
}

function basePickerProps(over: Record<string, unknown> = {}) {
  return {
    query: '',
    sessions: [],
    rootSession: 'deck_app_brain',
    wsClient: { connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) },
    projectDir: '/work/app',
    serverId: 'srv_k1',
    onSelectFile: vi.fn(),
    onSelectAgent: vi.fn(),
    onSelectDelegateAgent: vi.fn(),
    onSelectAlias: vi.fn(),
    onSelectMachine: vi.fn(),
    onSelectServer: vi.fn(),
    onClose: vi.fn(),
    visible: true,
    ...over,
  } as any;
}

describe('AtPicker — servers category', () => {
  it('filters by name, remark, serverId, and pasted ::() marker', () => {
    expect(filterCollabServers(serverListFixture, 'mini').map((s) => s.serverId)).toEqual(['srv_mini']);
    expect(filterCollabServers(serverListFixture, 'backup').map((s) => s.serverId)).toEqual(['srv_off']);
    expect(filterCollabServers(serverListFixture, 'srv_k1').map((s) => s.serverId)).toEqual(['srv_k1']);
    expect(filterCollabServers(serverListFixture, '::(srv_mini)-(mini)').map((s) => s.serverId)).toEqual(['srv_mini']);
  });

  it('lists servers with current badge, offline hint, remark, and supports click + keyboard + Escape', async () => {
    const onSelectServer = vi.fn();
    const onStageChange = vi.fn();
    const { container } = render(<AtPicker {...basePickerProps({ onSelectServer, onStageChange })} />);
    expect(container.textContent).toContain('server_ref.category');

    fireEvent.click(findChooserRow(container, 'server_ref.category_desc'));
    await waitFor(() => {
      expect(container.querySelector('[data-testid="at-picker-server-srv_k1"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="at-picker-server-current-srv_k1"]')).not.toBeNull();
    expect(container.textContent).toContain('Primary Linux');
    expect(container.textContent).toContain('server_ref.offline_hint');

    fireEvent.click(container.querySelector('[data-testid="at-picker-server-srv_off"]') as HTMLElement);
    expect(onSelectServer).toHaveBeenCalledWith(serverListFixture[2]);

    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onSelectServer).toHaveBeenLastCalledWith(serverListFixture[1]);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(container.textContent).toContain('server_ref.category_desc');
    });
  });
});

describe('SessionControls — server marker insertion & resolvedServers send extra', () => {
  function renderControls() {
    const onSend = vi.fn();
    const ws = {
      connected: true,
      sendSessionCommand: vi.fn(),
      sendSessionCommandUrgent: vi.fn(),
      send: vi.fn(),
      sendInput: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const utils = render(
      <SessionControls
        ws={ws}
        connected={true}
        activeSession={{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          agentType: 'claude-code-sdk',
          state: 'idle',
          projectDir: '/work/app',
        } as any}
        quickData={quickData}
        serverId="srv_k1"
        sessions={[]}
        subSessions={[]}
        onSend={onSend}
      />,
    );
    const editor = utils.container.querySelector('[role="textbox"]') as HTMLElement;
    return { ...utils, editor, onSend, ws };
  }

  it('inserts ::(id)-(name) via @ -> Servers and attaches resolvedServers only when present', async () => {
    const { container, editor, ws } = renderControls();

    // Open @ picker and pick Servers -> mini.
    editor.textContent = '@';
    fireEvent.input(editor);
    await waitFor(() => expect(container.textContent).toContain('server_ref.category_desc'));
    fireEvent.click(findChooserRow(container, 'server_ref.category_desc'));
    await waitFor(() => expect(container.querySelector('[data-testid="at-picker-server-srv_mini"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-testid="at-picker-server-srv_mini"]') as HTMLElement);

    await waitFor(() => {
      expect(readComposerElementText(editor)).toContain('::(srv_mini)-(mini)');
    });

    // Wait past the 150ms `atJustClosedRef` guard before pressing Enter to send.
    await new Promise((resolve) => setTimeout(resolve, 180));
    await act(async () => {
      fireEvent.keyDown(editor, { key: 'Enter' });
    });
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledTimes(1);
    const [firstType, firstPayload] = ws.sendSessionCommandUrgent.mock.calls[0]!;
    expect(firstType).toBe('send');
    expect(firstPayload?.text).toContain('::(srv_mini)-(mini)');
    expect(firstPayload?.[SERVER_SEND_FIELD]).toEqual({
      srv_mini: { name: 'mini', online: true, remark: 'macOS build' },
    });

    // Ordinary message omits resolvedServers completely.
    ws.sendSessionCommandUrgent.mockClear();
    editor.textContent = 'hello plain message';
    fireEvent.input(editor);
    await act(async () => {
      fireEvent.keyDown(editor, { key: 'Enter' });
    });
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledTimes(1);
    const [, secondPayload] = ws.sendSessionCommandUrgent.mock.calls[0]!;
    expect(secondPayload?.[SERVER_SEND_FIELD]).toBeUndefined();
    expect(SERVER_SEND_FIELD in (secondPayload ?? {})).toBe(false);

    // Helper contract: omits field when no markers match, attaches when matched.
    expect(buildServerSendExtra('plain text', serverListFixture)).toEqual({});
    expect(buildServerSendExtra('ping ::(srv_off)', serverListFixture)).toEqual({
      [SERVER_SEND_FIELD]: {
        srv_off: { name: 'cold-box', online: false, remark: 'Backup DC' },
      },
    });
  });

  it('supports multi-word remark search, pasted spaced marker, replacement, and Backspace behavior in SessionControls', async () => {
    const { container, editor } = renderControls();

    editor.textContent = '@';
    fireEvent.input(editor);
    await waitFor(() => expect(container.textContent).toContain('server_ref.category_desc'));
    fireEvent.click(findChooserRow(container, 'server_ref.category_desc'));
    await waitFor(() => expect(container.querySelector('[data-testid="at-picker-server-srv_k1"]')).not.toBeNull());
    expect(refetchServersMock).toHaveBeenCalledTimes(1);

    // Empty-query Backspace returns to chooser and prevents default deletion.
    const emptyBs = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    document.dispatchEvent(emptyBs);
    expect(emptyBs.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.textContent).toContain('server_ref.category_desc'));

    // Re-enter Servers, search multi-word remark.
    fireEvent.click(findChooserRow(container, 'server_ref.category_desc'));
    await waitFor(() => expect(container.querySelector('[data-testid="at-picker-server-srv_k1"]')).not.toBeNull());
    editor.textContent = '@Primary Linux';
    fireEvent.input(editor);
    await waitFor(() => {
      const options = container.querySelectorAll('[data-testid^="at-picker-server-srv_"]');
      expect(options).toHaveLength(1);
      expect(options[0]!.getAttribute('data-testid')).toBe('at-picker-server-srv_k1');
    });

    // Non-empty query Backspace is NOT intercepted.
    const nonEmptyBs = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    document.dispatchEvent(nonEmptyBs);
    expect(nonEmptyBs.defaultPrevented).toBe(false);

    // Pasted marker with spaces and nested parens keeps picker open and selects cleanly.
    editor.textContent = '@::(srv_mini)-(mini (prod))';
    fireEvent.input(editor);
    await waitFor(() => {
      const options = container.querySelectorAll('[data-testid^="at-picker-server-srv_"]');
      expect(options).toHaveLength(1);
      expect(options[0]!.getAttribute('data-testid')).toBe('at-picker-server-srv_mini');
    });
    fireEvent.click(container.querySelector('[data-testid="at-picker-server-srv_mini"]') as HTMLElement);
    await waitFor(() => {
      expect(readComposerElementText(editor)).toBe('::(srv_mini)-(mini) ');
    });
  });

  it('syncs server query and replace range when real paste falls back to manual insertion (execCommand returns false)', async () => {
    const { container, editor } = renderControls();

    // Open @ picker and enter Servers category.
    editor.textContent = '@';
    fireEvent.input(editor);
    await waitFor(() => expect(container.textContent).toContain('server_ref.category_desc'));
    fireEvent.click(findChooserRow(container, 'server_ref.category_desc'));
    await waitFor(() => expect(container.querySelector('[data-testid="at-picker-server-srv_k1"]')).not.toBeNull());

    // Simulate manual paste fallback where document.execCommand('insertText') returns false.
    editor.focus();
    window.getSelection()!.collapse(editor.firstChild!, 1);
    execCommandMock.mockReturnValueOnce(false);
    fireEvent.paste(editor, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? '::(srv_mini)-(mini (prod))' : ''),
      },
    });

    await waitFor(() => {
      const options = container.querySelectorAll('[data-testid^="at-picker-server-srv_"]');
      expect(options).toHaveLength(1);
      expect(options[0]!.getAttribute('data-testid')).toBe('at-picker-server-srv_mini');
    });

    // Clicking the matched server must replace the full pasted span cleanly.
    fireEvent.click(container.querySelector('[data-testid="at-picker-server-srv_mini"]') as HTMLElement);
    await waitFor(() => {
      expect(readComposerElementText(editor)).toBe('::(srv_mini)-(mini) ');
    });
  });

  it('preserves trailing text on mid-sentence manual paste for both full markers and short queries', async () => {
    // Case A: paste full spaced marker at `@` in the middle of a sentence.
    const first = renderControls();
    first.editor.textContent = 'Please @ 检查日志';
    first.editor.focus();
    const selA = window.getSelection()!;
    selA.collapse(first.editor.firstChild!, 8);
    fireEvent.input(first.editor);
    await waitFor(() => expect(first.container.textContent).toContain('server_ref.category_desc'));
    fireEvent.click(findChooserRow(first.container, 'server_ref.category_desc'));
    await waitFor(() => expect(first.container.querySelector('[data-testid="at-picker-server-srv_k1"]')).not.toBeNull());

    first.editor.focus();
    selA.collapse(first.editor.firstChild!, 8);
    execCommandMock.mockReturnValueOnce(false);
    fireEvent.paste(first.editor, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? '::(srv_mini)-(mini (prod))' : ''),
      },
    });

    await waitFor(() => {
      const options = first.container.querySelectorAll('[data-testid^="at-picker-server-srv_"]');
      expect(options).toHaveLength(1);
      expect(options[0]!.getAttribute('data-testid')).toBe('at-picker-server-srv_mini');
    });
    expect(readComposerElementText(first.editor)).toBe('Please @::(srv_mini)-(mini (prod)) 检查日志');
    fireEvent.click(first.container.querySelector('[data-testid="at-picker-server-srv_mini"]') as HTMLElement);
    await waitFor(() => {
      expect(readComposerElementText(first.editor)).toContain('Please ::(srv_mini)-(mini)');
      expect(readComposerElementText(first.editor)).toContain('检查日志');
    });
    cleanup();

    // Case B: paste short fragment "OS" after "Please @ mac" before trailing text.
    const second = renderControls();
    second.editor.textContent = 'Please @ mac 检查日志';
    second.editor.focus();
    const selB = window.getSelection()!;
    selB.collapse(second.editor.firstChild!, 8);
    fireEvent.input(second.editor);
    await waitFor(() => expect(second.container.textContent).toContain('server_ref.category_desc'));
    fireEvent.click(findChooserRow(second.container, 'server_ref.category_desc'));
    await waitFor(() => expect(second.container.querySelector('[data-testid="at-picker-server-srv_k1"]')).not.toBeNull());

    second.editor.textContent = 'Please @ mac 检查日志';
    second.editor.focus();
    selB.collapse(second.editor.firstChild!, 12);
    fireEvent.input(second.editor);
    await waitFor(() => expect(second.container.querySelector('[data-testid="at-picker-server-srv_mini"]')).not.toBeNull());

    execCommandMock.mockReturnValueOnce(false);
    fireEvent.paste(second.editor, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? 'OS' : ''),
      },
    });
    await waitFor(() => {
      const options = second.container.querySelectorAll('[data-testid^="at-picker-server-srv_"]');
      expect(options).toHaveLength(1);
      expect(options[0]!.getAttribute('data-testid')).toBe('at-picker-server-srv_mini');
    });
    expect(readComposerElementText(second.editor)).toBe('Please @ macOS 检查日志');
    fireEvent.click(second.container.querySelector('[data-testid="at-picker-server-srv_mini"]') as HTMLElement);
    await waitFor(() => {
      expect(readComposerElementText(second.editor)).toContain('Please ::(srv_mini)-(mini)');
      expect(readComposerElementText(second.editor)).toContain('检查日志');
    });
  });
});

describe('ChatMarkdown — .chat-server-ref-chip rendering', () => {
  it('renders multi-pipe server names inside Markdown tables without dropping label or adjacent columns', () => {
    const md = [
      '| Server | Status |',
      '| --- | --- |',
      '| ::(srv)-(prod|cn|gz) | next |',
    ].join('\n');
    const { container } = render(<ChatMarkdown text={md} />);
    const cells = Array.from(container.querySelectorAll('tbody td'));
    expect(cells).toHaveLength(2);
    const chip = cells[0]!.querySelector('[data-testid="chat-server-ref-chip"]') as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain('prod|cn|gz');
    expect(chip!.getAttribute('data-copy-text')).toBe('::(srv)-(prod|cn|gz)');
    expect(cells[1]!.textContent?.trim()).toBe('next');
  });

  it('uses localized common.copy/common.copied fallback tooltips when labels are omitted', () => {
    useLocalizedCopyLabels = true;
    const nodes = splitTextWithCloudDocsAndUrls('Check ::(srv_mini)-(mini)', {
      renderPlainText: (chunk) => [<span>{chunk}</span>],
    });
    const { container } = render(<div>{nodes}</div>);
    const chip = container.querySelector('[data-testid="chat-server-ref-chip"]') as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    expect(chip!.getAttribute('title')).toContain('复制');
    expect(chip!.getAttribute('title')).not.toContain('Copy');
  });
  it('renders annotated and bare server chips alongside markdown, machine, alias, and skill markers', () => {
    const text = 'Ping **::(srv_mini)-(mini)** and ::(srv_off) plus ^^(1000000001)-(win) ;;(deploy) $$(review)';
    const { container } = render(<ChatMarkdown text={text} />);
    const chips = Array.from(container.querySelectorAll('[data-testid="chat-server-ref-chip"]')) as HTMLButtonElement[];
    expect(chips).toHaveLength(2);
    expect(chips[0]!.className).toContain('chat-server-ref-chip');
    expect(chips[0]!.getAttribute('data-server-id')).toBe('srv_mini');
    expect(chips[0]!.textContent).toContain('mini');
    expect(chips[0]!.getAttribute('data-copy-text')).toBe('::(srv_mini)-(mini)');

    expect(chips[1]!.getAttribute('data-server-id')).toBe('srv_off');
    expect(chips[1]!.textContent).toContain('srv_off');
    expect(chips[1]!.getAttribute('data-copy-text')).toBe('::(srv_off)');

    // Coexists cleanly with skill chip and markdown bold.
    expect(container.querySelector('strong')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-skill-chip"]')).not.toBeNull();
  });

  it('leaves malformed tokens, URLs, and std::vector literal', () => {
    const { container } = render(<ChatMarkdown text="bad ::(has space) ::(unclosed https://example.com std::vector" />);
    expect(container.querySelectorAll('[data-testid="chat-server-ref-chip"]')).toHaveLength(0);
    expect(container.textContent).toContain('::(has space)');
    expect(container.textContent).toContain('::(unclosed');
    expect(container.textContent).toContain('https://example.com');
    expect(container.textContent).toContain('std::vector');
  });
});
