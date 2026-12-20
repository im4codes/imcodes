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

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en', changeLanguage: vi.fn() } }),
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
      refetch: vi.fn(async () => activeServers),
    }),
  };
});

vi.mock('../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { presets: [], custom: [] } }),
}));

import { AtPicker } from '../src/components/AtPicker.js';
import { ChatMarkdown } from '../src/components/ChatMarkdown.js';
import { SessionControls } from '../src/components/SessionControls.js';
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
      expect(editor.textContent).toContain('::(srv_mini)-(mini)');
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
});

describe('ChatMarkdown — .chat-server-ref-chip rendering', () => {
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
