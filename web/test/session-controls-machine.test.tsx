/**
 * @vitest-environment jsdom
 *
 * Inline `^` controlled-node autocomplete in SessionControls: verifies group
 * filter tabs, ArrowLeft/ArrowRight group cycling, mousedown preventBlur,
 * highlight reset + search filtering within the active group, and shared
 * browser-local memory reuse (`imcodes.web.machine-group.v1`).
 */
import { render, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineListItem } from '../src/api/machines.js';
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

const ungroupedMachines: MachineListItem[] = [
  { serverId: 'srv-1', nodeId: '1000000001', refName: 'win-box', displayName: 'Win Box', os: 'windows', online: true, execEnabled: true },
  { serverId: 'srv-2', nodeId: '1000000002', refName: 'mac-mini', displayName: 'Mac Mini', os: 'darwin', online: false, execEnabled: true },
];

const groupedMachines: MachineListItem[] = [
  { serverId: 'srv-mine', nodeId: '1000000001', refName: 'mine-box', displayName: 'Mine Box', os: 'darwin', online: true, execEnabled: true, accessRole: 'owner' },
  { serverId: 'srv-ops-1', nodeId: '1000000002', refName: 'ops-alpha', displayName: 'Ops Alpha', os: 'linux', online: true, execEnabled: true, accessRole: 'viewer', teamIds: ['ops'], teamNames: ['Ops Team'] },
  { serverId: 'srv-ops-2', nodeId: '1000000003', refName: 'ops-beta', displayName: 'Ops Beta', os: 'linux', online: false, execEnabled: true, accessRole: 'viewer', teamIds: ['ops'], teamNames: ['Ops Team'] },
  { serverId: 'srv-lab', nodeId: '1000000004', refName: 'lab-box', displayName: 'Lab Box', os: 'linux', online: true, execEnabled: true, accessRole: 'viewer', teamIds: ['lab'], teamNames: ['Lab Team'] },
];

let activeMachines: MachineListItem[] = groupedMachines;
let activeMachinesLoaded = true;

vi.mock('../src/hooks/useMachines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/hooks/useMachines.js')>();
  return {
    ...orig,
    useMachines: (query?: string) => ({
      machines: activeMachines,
      filtered: orig.filterMachines(activeMachines, query),
      loaded: activeMachinesLoaded,
      loading: false,
      error: null,
      stale: false,
      refetch: vi.fn(),
    }),
  };
});

import { SessionControls } from '../src/components/SessionControls.js';
import { loadMachineGroup, saveMachineGroup } from '../src/machine-grouping.js';

const quickData: UseQuickDataResult = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(), addCommand: vi.fn(), addPhrase: vi.fn(),
  removeCommand: vi.fn(), removePhrase: vi.fn(), removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(), clearHistory: vi.fn(), clearSessionHistory: vi.fn(),
};

function renderControls(overrides?: {
  activeSession?: Record<string, unknown>;
  serverId?: string;
  serverName?: string;
}) {
  const onSend = vi.fn();
  const ws = {
    connected: true,
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    send: vi.fn(),
    sendInput: vi.fn(),
    onMessage: vi.fn(() => () => {}),
  } as any;
  const activeSession = {
    name: 'deck_app_brain',
    project: 'app',
    role: 'brain',
    agentType: 'claude-code',
    state: 'idle',
    projectDir: '/work/app',
    ...(overrides?.activeSession ?? {}),
  };
  const utils = render(
    <SessionControls
      ws={ws}
      connected={true}
      activeSession={activeSession as any}
      quickData={quickData}
      serverId={overrides?.serverId ?? 'srv1'}
      serverName={overrides?.serverName}
      sessions={[]}
      subSessions={[]}
      onSend={onSend}
    />,
  );
  const editor = utils.container.querySelector('[role="textbox"]') as HTMLElement;
  return { ...utils, ws, editor, onSend };
}

function typeInto(editor: HTMLElement, text: string) {
  editor.textContent = text;
  fireEvent.input(editor);
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  activeMachines = groupedMachines;
  activeMachinesLoaded = true;
  delete (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
  vi.clearAllMocks();
});

describe('SessionControls — inline ^ machine group tabs, arrow switching & memory', () => {
  it('omits group tabs and does not hijack ArrowLeft/ArrowRight when no team groups exist', async () => {
    activeMachines = ungroupedMachines;
    const { container, editor } = renderControls();
    typeInto(editor, '^');
    const picker = await waitFor(() => container.querySelector('.controls-machine-picker') as HTMLElement);
    expect(picker.querySelector('.controlled-nodes-group-filter')).toBeNull();
    expect(picker.textContent).toContain('Win Box');
    expect(picker.textContent).toContain('Mac Mini');

    const left = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
    editor.dispatchEvent(left);
    expect(left.defaultPrevented).toBe(false);
  });

  it('shows shared group tabs with counts, cycles groups via ArrowLeft/ArrowRight, resets highlight, and inserts from active group', async () => {
    const { container, editor } = renderControls();
    typeInto(editor, '^');
    const picker = await waitFor(() => container.querySelector('.controls-machine-picker') as HTMLElement);
    expect(picker.querySelector('[data-testid="controls-machine-group-direct"]')?.textContent).toContain('1');
    expect(picker.querySelector('[data-testid="controls-machine-group-ops"]')?.textContent).toContain('2');
    expect(picker.querySelector('[data-testid="controls-machine-group-lab"]')?.textContent).toContain('1');
    expect(picker.querySelector('[data-testid="controls-machine-group-all"]')?.textContent).toContain('4');

    // Default direct group only displays Mine Box.
    expect(picker.textContent).toContain('Mine Box');
    expect(picker.textContent).not.toContain('Ops Alpha');

    // Switch to Ops Team with ArrowRight -> Ops Alpha & Ops Beta appear, persisted to storage.
    fireEvent.keyDown(editor, { key: 'ArrowRight' });
    await waitFor(() => expect(picker.textContent).toContain('Ops Alpha'));
    expect(picker.textContent).toContain('Ops Beta');
    expect(loadMachineGroup()).toBe('ops');

    // Move highlight down to Ops Beta, then ArrowRight to Lab Team: highlight must reset to 0 (Lab Box).
    fireEvent.keyDown(editor, { key: 'ArrowDown' });
    await waitFor(() => {
      const hl = picker.querySelector('[data-hl="true"]');
      expect(hl?.textContent).toContain('Ops Beta');
    });
    fireEvent.keyDown(editor, { key: 'ArrowRight' });
    await waitFor(() => {
      const hl = picker.querySelector('[data-hl="true"]');
      expect(hl?.textContent).toContain('Lab Box');
    });

    // ArrowLeft back to Ops Team, ArrowDown to Ops Beta, Enter inserts Ops Beta marker.
    fireEvent.keyDown(editor, { key: 'ArrowLeft' });
    await waitFor(() => expect(picker.textContent).toContain('Ops Alpha'));
    fireEvent.keyDown(editor, { key: 'ArrowDown' });
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.textContent).toContain('^^(1000000003)-(Ops Beta)');
  });

  it('prevents blur on chip mousedown, filters within chosen group, and ignores Tab/Enter when empty', async () => {
    const { container, editor } = renderControls();
    editor.focus();
    typeInto(editor, '^');
    const picker = await waitFor(() => container.querySelector('.controls-machine-picker') as HTMLElement);
    const opsChip = picker.querySelector('[data-testid="controls-machine-group-ops"]') as HTMLElement;

    const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    opsChip.dispatchEvent(md);
    expect(md.defaultPrevented).toBe(true);

    fireEvent.click(opsChip);
    await waitFor(() => expect(picker.textContent).toContain('Ops Alpha'));
    expect(container.querySelector('.controls-machine-picker')).not.toBeNull();

    // Query for Lab Box while inside Ops Team -> empty state; Tab inserts nothing.
    typeInto(editor, '^lab');
    await waitFor(() => expect(picker.textContent).toContain('machine.no_results'));
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(editor.textContent).toBe('^lab');

    // Switch to Lab Team -> Lab Box appears and Tab inserts its canonical reference.
    fireEvent.keyDown(editor, { key: 'ArrowRight' });
    await waitFor(() => expect(picker.textContent).toContain('Lab Box'));
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(editor.textContent).toContain('^^(1000000004)-(Lab Box)');
  });

  it('reuses remembered group on reopen and falls back to direct without overwriting missing stored group', async () => {
    saveMachineGroup('lab');
    const { container, editor } = renderControls();
    typeInto(editor, '^');
    await waitFor(() => expect(container.querySelector('.controls-machine-picker')?.textContent).toContain('Lab Box'));

    // Close picker via Escape, simulate external update from QuickInputPanel/AtPicker, reopen.
    fireEvent.keyDown(editor, { key: 'Escape' });
    saveMachineGroup('ops');
    typeInto(editor, '^');
    await waitFor(() => expect(container.querySelector('.controls-machine-picker')?.textContent).toContain('Ops Alpha'));

    // Close and set a group not present in current list -> fallback to direct while preserving storage.
    fireEvent.keyDown(editor, { key: 'Escape' });
    saveMachineGroup('team-missing');
    typeInto(editor, '^');
    await waitFor(() => {
      const text = container.querySelector('.controls-machine-picker')?.textContent ?? '';
      expect(text).toContain('Mine Box');
      expect(text).not.toContain('Ops Alpha');
    });
    expect(loadMachineGroup()).toBe('team-missing');
  });
});

describe('Target Machine button & pinned entries', () => {
  it('renders right next to stop on transport sessions, locks per-session selection without modifying composer text, sends/resets targetMachine, and hides on shell/script', async () => {
    activeMachines = groupedMachines;
    const { container, rerender, ws, editor } = renderControls({
      activeSession: { runtimeType: 'transport' },
      serverId: 'srv-host-1',
      serverName: 'Host One',
    });

    const shortcutsRow = container.querySelector('.shortcuts-row')!;
    const stopBtn = shortcutsRow.querySelector('.shortcut-btn-stop')!;
    const targetWrap = shortcutsRow.querySelector('.shortcuts-target-machine')!;
    expect(stopBtn.nextElementSibling).toBe(targetWrap);

    editor.textContent = 'before lock';
    fireEvent.input(editor);

    const targetBtn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
    fireEvent.click(targetBtn);

    const menu = await waitFor(() => {
      const el = document.body.querySelector('[data-testid="target-machine-menu"]');
      expect(el).not.toBeNull();
      return el!;
    });

    const labRow = Array.from(menu.querySelectorAll('.target-machine-row')).find((r) => r.textContent?.includes('Mine Box')) as HTMLButtonElement;
    expect(labRow).toBeTruthy();
    fireEvent.click(labRow);

    expect(targetBtn.className).toContain('is-locked');
    expect(targetBtn.textContent).toContain('Mine Box');
    expect(editor.textContent).toBe('before lock');

    // Sending includes targetMachine in session.send payload.
    editor.textContent = 'check screen';
    fireEvent.input(editor);
    const sendBtn = container.querySelector('.controls-composer-trailing-actions .btn-primary, .btn-send') as HTMLButtonElement | null;
    if (sendBtn) {
      fireEvent.click(sendBtn);
    } else {
      fireEvent.keyDown(editor, { key: 'Enter' });
    }
    await waitFor(() => expect(ws.sendSessionCommandUrgent).toHaveBeenCalled());
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
      'send',
      expect.objectContaining({
        text: 'check screen',
        targetMachine: { nodeId: '1000000001', displayName: 'Mine Box' },
      }),
    );

    // Switching to another session does not leak the lock, and switching back restores it.
    rerender(
      <SessionControls
        ws={ws}
        connected={true}
        activeSession={{ name: 'deck_app_w1', project: 'app', role: 'w1', agentType: 'codex', runtimeType: 'transport', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-host-1"
        serverName="Host One"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    expect((container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement).className).not.toContain('is-locked');

    rerender(
      <SessionControls
        ws={ws}
        connected={true}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', runtimeType: 'transport', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-host-1"
        serverName="Host One"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    expect((container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement).className).toContain('is-locked');

    // Reset button clears targetMachine.
    fireEvent.click(container.querySelector('[data-testid="target-machine-reset"]') as HTMLButtonElement);
    expect((container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement).className).not.toContain('is-locked');

    ws.sendSessionCommandUrgent.mockClear();
    editor.textContent = 'back to default';
    fireEvent.input(editor);
    if (sendBtn) fireEvent.click(sendBtn);
    else fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(() => expect(ws.sendSessionCommandUrgent).toHaveBeenCalled());
    expect(ws.sendSessionCommandUrgent.mock.calls[0]![1]).not.toHaveProperty('targetMachine');

    // Shell session never attaches targetMachine even if rendered cleanly.
    rerender(
      <SessionControls
        ws={ws}
        activeSession={{ name: 'deck_sub_sh1', project: 'app', role: 'w1', agentType: 'shell', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-host-1"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    expect(container.querySelector('[data-testid="target-machine-btn"]')).toBeNull();
  });

  it('auto-resets locked targetMachine when that machine disappears after list loads', async () => {
    activeMachines = groupedMachines;
    const { container, rerender, ws } = renderControls({ serverId: 'srv-host-1' });
    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement);
    const menu = await waitFor(() => {
      const el = document.body.querySelector('[data-testid="target-machine-menu"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const labRow = Array.from(menu.querySelectorAll('.target-machine-row')).find((r) => r.textContent?.includes('Mine Box')) as HTMLButtonElement;
    expect(labRow).toBeTruthy();
    fireEvent.click(labRow);
    expect((container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement).className).toContain('is-locked');

    activeMachines = groupedMachines.filter((m) => m.nodeId !== '1000000001');
    activeMachinesLoaded = true;
    rerender(
      <SessionControls
        ws={ws}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-host-1"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect((container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement).className).not.toContain('is-locked');
    });
  });

  it('triggers PC App localNode one-click install and locks newly installed nodeId, while pure daemon Agent Node inserts plain label in ^', async () => {
    activeMachines = groupedMachines;
    const installThisComputer = vi.fn(async () => {
      activeMachines = [
        ...groupedMachines,
        { serverId: 'srv-local', nodeId: '5555555555', refName: 'this-pc', displayName: 'This Desktop', os: 'linux', online: true, execEnabled: true },
      ];
      return { ok: true as const, nodeId: '5555555555', localBoundServerId: null };
    });
    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus: async () => ({
          currentOrigin: 'https://im.example',
          nodeId: null,
          identityServerOrigin: null,
          boundToDifferentServer: false,
          localBoundServerId: null,
          canInstallThisComputer: true,
          installing: false,
        }),
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const { container, editor } = renderControls({ serverId: 'srv-pure-daemon', serverName: 'Cloud Daemon' });
    await waitFor(() => expect(container.querySelector('[data-testid="target-machine-btn"]')).not.toBeNull());

    // Open Target Machine menu and click This Computer (needs install).
    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement);
    const thisRow = await waitFor(() => {
      const el = document.body.querySelector('[data-testid="target-machine-pinned-this_computer"]') as HTMLButtonElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(thisRow);

    await waitFor(() => expect(installThisComputer).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const btn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
      expect(btn.className).toContain('is-locked');
    });

    // Clicking pure-daemon Agent Node in `^` picker inserts plain text without forcing install.
    execCommandMock.mockClear();
    editor.focus();
    typeInto(editor, '^');
    const agentPinned = await waitFor(() => {
      const agentBtn = container.querySelector('[data-testid="controls-machine-pinned-agent_node"]');
      expect(agentBtn).toBeTruthy();
      return agentBtn!;
    });
    fireEvent.mouseDown(agentPinned);
    expect(execCommandMock).toHaveBeenCalledWith('insertText', false, 'target_machine.agent_host_insert');
  });
});
