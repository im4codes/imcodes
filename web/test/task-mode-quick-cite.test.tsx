/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasEntry } from '@shared/alias-types.js';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_TICKET_PATH,
  type GlobalTaskServerFrame,
} from '@shared/global-task-mode.js';
import type { MachineListItem } from '../src/api/machines.js';
import { clearApiKey, configure as configureApi, configureApiKey } from '../src/api.js';
import { ControlledNodeMachineMenu } from '../src/components/ControlledNodeMachineMenu.js';
import { GlobalTaskModeView } from '../src/components/GlobalTaskModeView.js';
import { insertCitationIntoTextarea } from '../src/components/TaskModeQuickCiteBar.js';
import {
  clearGlobalTaskModeSessionState,
  GlobalTaskModeStore,
} from '../src/global-task-mode-store.js';
import { __resetAliasesForTests } from '../src/hooks/useAliases.js';
import { __resetMachinesForTests } from '../src/hooks/useMachines.js';
import {
  buildAliasDirectLink,
  buildControlledNodeDirectLink,
  tryBuildAliasDirectLink,
  tryBuildControlledNodeDirectLink,
} from '../src/util/direct-link.js';

vi.mock('../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, fallbackOrOpts?: string | Record<string, unknown>) =>
      typeof fallbackOrOpts === 'string' ? fallbackOrOpts : k,
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
  }),
}));

let mockAliases: AliasEntry[] = [];
let mockMachines: MachineListItem[] = [];
let aliasFetchShouldFail = false;

vi.mock('../src/api/aliases.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/api/aliases.js')>();
  return {
    ...orig,
    listAliases: async () => {
      if (aliasFetchShouldFail) throw new Error('alias fetch failed');
      return [...mockAliases];
    },
  };
});

vi.mock('../src/api/machines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/api/machines.js')>();
  return {
    ...orig,
    listControllableMachines: async () => [...mockMachines],
  };
});

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  private listeners = new Map<string, Set<(ev: any) => void>>();
  constructor() {
    MockWebSocket.instances.push(this);
  }
  addEventListener(type: string, fn: (ev: any) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: any) => void) { this.listeners.get(type)?.delete(fn); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  simulateOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.emit('open', {});
  }
  simulateMessage(frame: GlobalTaskServerFrame) {
    this.emit('message', { data: JSON.stringify(frame) });
  }
  private emit(type: string, ev: any) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
}

const NODE_A: MachineListItem = {
  serverId: 'srv-node-1',
  nodeId: '8435862698',
  refName: 'linping-node',
  displayName: 'Linping Node',
  online: true,
  execEnabled: true,
  lastHeartbeatAt: 1700000000000,
  updatedAt: 1700000000000,
  os: 'windows',
};

const NODE_OFFLINE: MachineListItem = {
  serverId: 'srv-node-2',
  nodeId: '1234567890',
  refName: 'backup-box',
  displayName: 'Backup Box',
  online: false,
  execEnabled: true,
  lastHeartbeatAt: 1700000000000,
  updatedAt: 1700000000000,
  os: 'linux',
};

const ALIAS_SECRET: AliasEntry = {
  name: 'prod-ssh',
  value: 'super-secret-password-999',
  description: 'Prod bastion login',
  tags: ['ops'],
  createdAt: '',
  updatedAt: '',
  source: 'web',
};

describe('Task Mode & Workspace quick-cite + direct links', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    clearGlobalTaskModeSessionState();
    __resetAliasesForTests();
    __resetMachinesForTests();
    mockAliases = [ALIAS_SECRET];
    mockMachines = [NODE_A, NODE_OFFLINE];
    aliasFetchShouldFail = false;
    MockWebSocket.instances = [];

    configureApi('http://localhost:3000');
    configureApiKey('test-key');

    fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'tkt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    cleanup();
    clearApiKey();
    clearGlobalTaskModeSessionState();
    __resetAliasesForTests();
    __resetMachinesForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds canonical Universal Links compatible with native-deep-link without throwing on non-canonical ids or exposing alias secrets', () => {
    const rdUrl = buildControlledNodeDirectLink('8435862698', 'remote-desktop', 'https://app.im.codes');
    expect(rdUrl).toBe('https://app.im.codes/open?action=remote-desktop&target=8435862698');
    expect(new URL(rdUrl).searchParams.get('action')).toBe('remote-desktop');
    expect(new URL(rdUrl).searchParams.get('target')).toBe('8435862698');

    const citeNodeUrl = buildControlledNodeDirectLink('8435862698', 'cite', 'https://app.im.codes');
    expect(citeNodeUrl).toBe('https://app.im.codes/open?action=session&quoteNode=8435862698');
    expect(new URL(citeNodeUrl).searchParams.get('action')).toBe('session');
    expect(new URL(citeNodeUrl).searchParams.get('quoteNode')).toBe('8435862698');

    const citeAliasUrl = buildAliasDirectLink('prod-ssh', 'https://app.im.codes');
    expect(citeAliasUrl).toBe('https://app.im.codes/open?action=session&quoteAlias=prod-ssh');
    expect(citeAliasUrl).not.toContain('super-secret-password-999');
    expect(new URL(citeAliasUrl).searchParams.get('action')).toBe('session');
    expect(new URL(citeAliasUrl).searchParams.get('quoteAlias')).toBe('prod-ssh');

    expect(tryBuildControlledNodeDirectLink('node-1', 'remote-desktop', 'https://app.im.codes')).toBeNull();
    expect(tryBuildControlledNodeDirectLink(null, 'cite', 'https://app.im.codes')).toBeNull();
    expect(tryBuildControlledNodeDirectLink(undefined, 'remote-desktop', 'https://app.im.codes')).toBeNull();
    expect(() => buildControlledNodeDirectLink('node-1', 'remote-desktop')).toThrow(/Invalid controlled node id/);
    expect(tryBuildAliasDirectLink('bad space', 'https://app.im.codes')).toBeNull();
    expect(tryBuildAliasDirectLink('', 'https://app.im.codes')).toBeNull();
    expect(() => buildAliasDirectLink('bad space')).toThrow(/Invalid alias name/);
  });

  it('inserts citation markers cleanly at textarea caret preserving surrounding text', () => {
    const ta = document.createElement('textarea');
    ta.value = 'Check server now';
    ta.selectionStart = 12;
    ta.selectionEnd = 12;
    const res = insertCitationIntoTextarea(ta, ta.value, '^^(8435862698)-(Linping Node)');
    expect(res.nextText).toBe('Check server ^^(8435862698)-(Linping Node) now');
    expect(res.nextCaret).toBe('Check server ^^(8435862698)-(Linping Node)'.length);
  });

  it('sendGlobalBrainMessage resolves aliases & machines on raw user body BEFORE taskTitle wrapping and keeps marker-free sends untouched', async () => {
    const store = new GlobalTaskModeStore();
    await store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_brain',
      text: 'Run diag on ^^(8435862698)-(Linping Node) using ;;(prod-ssh)',
      taskTitle: 'Inspect ;;(prod-ssh) in title',
      locale: 'en-US',
      aliases: [ALIAS_SECRET],
      machines: [NODE_A],
    });

    // Only markers in user body resolve; taskTitle wrapper must NOT leak into extra if omitted from body
    const sendCall1 = fetchSpy.mock.calls.find(([u]) => String(u).includes('/api/server/srv-1/session/send'));
    expect(sendCall1).toBeTruthy();
    const body1 = JSON.parse(String((sendCall1![1] as RequestInit).body));
    expect(body1.sessionName).toBe('deck_brain');
    expect(body1.text).toContain('Run diag on ^^(8435862698)-(Linping Node) using ;;(prod-ssh)');
    expect(body1.text).not.toContain('super-secret-password-999');
    expect(body1.resolvedAliases).toEqual({ 'prod-ssh': 'super-secret-password-999' });
    expect(body1.resolvedAliasNotes).toEqual({ 'prod-ssh': 'Prod bastion login' });
    expect(body1.resolvedMachines).toEqual({ '8435862698': 'srv-node-1' });
    expect(body1.deliveryMode).toBe('append');

    // Now verify taskTitle-only marker is NOT resolved when user body is marker-free
    fetchSpy.mockClear();
    await store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_brain',
      text: 'Plain status update',
      taskTitle: 'Fix ;;(prod-ssh) on ^^(8435862698)',
      locale: 'en-US',
      aliases: [ALIAS_SECRET],
      machines: [NODE_A],
    });
    const sendCall2 = fetchSpy.mock.calls.find(([u]) => String(u).includes('/api/server/srv-1/session/send'));
    const body2 = JSON.parse(String((sendCall2![1] as RequestInit).body));
    expect(Object.keys(body2).sort()).toEqual(['commandId', 'deliveryMode', 'sessionName', 'text']);
    expect(body2.resolvedAliases).toBeUndefined();
    expect(body2.resolvedMachines).toBeUndefined();
  });

  async function mountTaskModeWithSnapshot(tasks: GlobalTaskServerFrame['type'] extends never ? never : Array<any>) {
    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1));
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 1700000000000,
        servers: [{ id: 'srv-1', name: 'Build Srv', online: true }],
        brains: [{
          serverId: 'srv-1',
          serverName: 'Build Srv',
          serverOnline: true,
          sessionName: 'deck_brain',
          label: 'Brain',
          state: 'idle',
          agentType: 'claude-code',
          projectName: 'imcodes',
        }],
        tasks,
      });
    });
  }

  it('supports inserting Controlled Nodes and Aliases at caret in both Task Mode composers without leaking secrets', async () => {
    await mountTaskModeWithSnapshot([{
      serverId: 'srv-1',
      serverName: 'Build Srv',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_brain',
      brainLabel: 'Brain',
      taskId: 'tsk_1',
      title: 'Task ;;(prod-ssh) check',
      status: 'working',
      flags: [],
      round: 1,
      checklist: { total: 0, implemented: 0, audited: 0 },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      isTerminal: false,
      needsAttention: false,
    }]);

    // 1. Open Reply/Dispatch composer on task card
    fireEvent.click(await screen.findByTestId('task-mode-reply-tsk_1'));
    const replyInput = await screen.findByTestId('task-mode-composer-input') as HTMLTextAreaElement;

    // Insert Controlled Node
    fireEvent.click(screen.getByTestId('task-mode-composer-cite-machine-toggle'));
    const nodeBtn = await screen.findByTestId('task-mode-composer-cite-machine-srv-node-1');
    fireEvent.click(nodeBtn);
    expect(replyInput.value).toContain('^^(8435862698)-(Linping Node)');

    // Open Alias picker: must NEVER expose raw secret value in DOM!
    fireEvent.click(screen.getByTestId('task-mode-composer-cite-alias-toggle'));
    const aliasPanel = await screen.findByTestId('task-mode-composer-cite-alias-panel');
    expect(aliasPanel.innerHTML).not.toContain('super-secret-password-999');
    fireEvent.click(screen.getByTestId('task-mode-composer-cite-alias-prod-ssh'));
    expect(replyInput.value).toContain(';;(prod-ssh)');
    expect(replyInput.value).not.toContain('super-secret-password-999');

    // Sending must NOT have auto-triggered on insert; send manually now
    expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/session/send'))).toHaveLength(0);
    fireEvent.click(screen.getByTestId('task-mode-composer-send-btn'));

    await waitFor(() => {
      const sendCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('/api/server/srv-1/session/send'));
      expect(sendCall).toBeTruthy();
      const sent = JSON.parse(String((sendCall![1] as RequestInit).body));
      expect(sent.resolvedAliases).toEqual({ 'prod-ssh': 'super-secret-password-999' });
      expect(sent.resolvedMachines).toEqual({ '8435862698': 'srv-node-1' });
    });

    // 2. Open + Add / Dispatch modal and verify same citation insertion & send resolution
    fetchSpy.mockClear();
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const addInput = await screen.findByTestId('task-mode-add-input') as HTMLTextAreaElement;

    fireEvent.click(screen.getByTestId('task-mode-add-cite-machine-toggle'));
    // Test search filter
    const searchEl = await screen.findByTestId('task-mode-add-cite-search');
    fireEvent.input(searchEl, { target: { value: 'backup' } });
    expect(screen.queryByTestId('task-mode-add-cite-machine-srv-node-1')).toBeNull();
    // Offline node still cites cleanly!
    fireEvent.click(screen.getByTestId('task-mode-add-cite-machine-srv-node-2'));
    expect(addInput.value).toContain('^^(1234567890)-(Backup Box)');

    fireEvent.click(screen.getByTestId('task-mode-add-submit-btn'));
    await waitFor(() => {
      const sendCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('/api/server/srv-1/session/send'));
      expect(sendCall).toBeTruthy();
      const sent = JSON.parse(String((sendCall![1] as RequestInit).body));
      expect(sent.resolvedMachines).toEqual({ '1234567890': 'srv-node-2' });
    });
  });

  it('blocks Task Mode send fail-closed when alias list is unavailable and shows concise empty states when lists are empty', async () => {
    mockAliases = [];
    mockMachines = [];
    await mountTaskModeWithSnapshot([]);
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));

    fireEvent.click(screen.getByTestId('task-mode-add-cite-machine-toggle'));
    expect((await screen.findByTestId('task-mode-add-cite-empty')).textContent).toBeTruthy();

    fireEvent.click(screen.getByTestId('task-mode-add-cite-alias-toggle'));
    expect((await screen.findByTestId('task-mode-add-cite-empty')).textContent).toBeTruthy();

    // Fail-closed alias guard when aliases fail to load
    aliasFetchShouldFail = true;
    __resetAliasesForTests();
    cleanup();
    clearGlobalTaskModeSessionState();
    MockWebSocket.instances = [];
    await mountTaskModeWithSnapshot([]);
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const addInput = await screen.findByTestId('task-mode-add-input') as HTMLTextAreaElement;
    fireEvent.input(addInput, { target: { value: 'Use ;;(prod-ssh) please' } });
    fireEvent.click(screen.getByTestId('task-mode-add-submit-btn'));

    await waitFor(() => {
      expect(screen.getByText(/Aliases are still loading|alias\.error\.list_unavailable/)).toBeTruthy();
    });
    expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/session/send'))).toHaveLength(0);
  });

  it('exposes cite & copy-direct-link buttons on ControlledNodeMachineMenu while preserving row-to-window adjacency', async () => {
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const onClose = vi.fn();
    const onSelect = vi.fn();
    const onOpenInWindow = vi.fn();
    const onCiteMachine = vi.fn();
    const onCopyDirectLink = vi.fn();

    render(
      <ControlledNodeMachineMenu
        anchorRef={{ current: anchor }}
        open
        onClose={onClose}
        onSelect={onSelect}
        onOpenInWindow={onOpenInWindow}
        onCiteMachine={onCiteMachine}
        onCopyDirectLink={onCopyDirectLink}
      />,
    );

    const windowBtns = await screen.findAllByRole('menuitem', { name: 'remote_desktop.open_new_window' });
    expect(windowBtns[0].previousElementSibling?.classList.contains('controlled-node-quick-row')).toBe(true);

    // Online-only default shows only NODE_A; switching to All reveals NODE_OFFLINE for citing.
    expect(screen.getAllByRole('menuitem', { name: 'Cite node' })).toHaveLength(1);
    fireEvent.click(screen.getByTestId('controlled-node-quick-status-all'));

    const citeBtns = screen.getAllByRole('menuitem', { name: 'Cite node' });
    expect(citeBtns).toHaveLength(2);
    // Offline node with valid nodeId CAN still be cited
    fireEvent.click(citeBtns[1]);
    expect(onCiteMachine).toHaveBeenCalledWith(NODE_OFFLINE);
    expect(onClose).toHaveBeenCalled();

    const expectedUrl = `${window.location.origin}/open?action=remote-desktop&target=8435862698`;
    const copyLinkBtns = screen.getAllByRole('menuitem', { name: 'Copy direct link' });
    fireEvent.click(copyLinkBtns[0]);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expectedUrl);
      expect(onCopyDirectLink).toHaveBeenCalledWith(NODE_A, expectedUrl);
    });
  });

  it('safely renders ControlledNodeMachineMenu and TaskModeQuickCiteBar when a machine carries a non-canonical nodeId', async () => {
    const LEGACY_NODE: MachineListItem = {
      serverId: 'srv-legacy',
      name: 'Legacy Node',
      online: true,
      nodeId: 'node-1',
    };
    mockMachines = [LEGACY_NODE, NODE_A];

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const onSelect = vi.fn();
    const onOpenInWindow = vi.fn();
    const onCiteMachine = vi.fn();
    const onCopyDirectLink = vi.fn();

    render(
      <ControlledNodeMachineMenu
        anchorRef={{ current: anchor }}
        open
        onClose={vi.fn()}
        onSelect={onSelect}
        onOpenInWindow={onOpenInWindow}
        onCiteMachine={onCiteMachine}
        onCopyDirectLink={onCopyDirectLink}
      />,
    );

    const citeBtns = await screen.findAllByRole('menuitem', { name: 'Cite node' });
    const copyLinkBtns = screen.getAllByRole('menuitem', { name: 'Copy direct link' });
    expect(citeBtns[0].getAttribute('aria-disabled')).toBe('true');
    expect(copyLinkBtns[0].getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(citeBtns[0]);
    fireEvent.click(copyLinkBtns[0]);
    expect(onCiteMachine).not.toHaveBeenCalled();
    expect(onCopyDirectLink).not.toHaveBeenCalled();

    // TaskModeQuickCiteBar in GlobalTaskModeView also skips crashing on non-canonical nodeId
    cleanup();
    clearGlobalTaskModeSessionState();
    __resetMachinesForTests();
    MockWebSocket.instances = [];
    await mountTaskModeWithSnapshot([]);
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    fireEvent.click(screen.getByTestId('task-mode-add-cite-machine-toggle'));

    const validBtn = await screen.findByTestId('task-mode-add-cite-machine-srv-node-1') as HTMLButtonElement;
    const legacyBtn = screen.getByTestId('task-mode-add-cite-machine-srv-legacy') as HTMLButtonElement;
    expect(validBtn.disabled).toBe(false);
    expect(legacyBtn.disabled).toBe(true);
    expect(screen.getByTestId('task-mode-add-cite-machine-link-srv-node-1')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-add-cite-machine-link-srv-legacy')).toBeNull();
  });
});
