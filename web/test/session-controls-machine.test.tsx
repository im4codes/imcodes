/**
 * @vitest-environment jsdom
 *
 * Inline `^` controlled-node autocomplete in SessionControls: verifies group
 * filter tabs, ArrowLeft/ArrowRight group cycling, mousedown preventBlur,
 * highlight reset + search filtering within the active group, and shared
 * browser-local memory reuse (`imcodes.web.machine-group.v1`).
 */
import { act, render, cleanup, fireEvent, waitFor } from '@testing-library/preact';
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
let refetchMachinesSpy = vi.fn(async () => activeMachines);
const refetchMachines = () => refetchMachinesSpy();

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
      refetch: refetchMachines,
    }),
  };
});

import { SessionControls, computeTargetMachineDropdownStyle, readComposerElementText } from '../src/components/SessionControls.js';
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
  compact?: boolean;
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
      compact={overrides?.compact}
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
  if (vi.isFakeTimers()) {
    // Drain pending jsdom rAF (~16.7ms) / Preact fallback (~35ms) while fake timers are still active
    // so jsdom's animation-frame refcount returns to 0 before restoring real timers.
    vi.advanceTimersByTime(50);
    vi.useRealTimers();
  }
  localStorage.clear();
  sessionStorage.clear();
  activeMachines = groupedMachines;
  activeMachinesLoaded = true;
  refetchMachinesSpy = vi.fn(async () => activeMachines);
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
    expect(readComposerElementText(editor)).toContain('^^(1000000003)-(Ops Beta)');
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

    // Query for Lab Box while inside Ops Team still surfaces Lab Box from another group with badge!
    typeInto(editor, '^lab');
    await waitFor(() => expect(picker.textContent).toContain('Lab Box'));
    expect(picker.querySelector('[data-testid="controls-machine-other-group-srv-lab"]')?.textContent).toBe('Lab Team');

    // Non-matching query shows empty state; Tab inserts nothing.
    typeInto(editor, '^zzz-missing');
    await waitFor(() => expect(picker.textContent).toContain('machine.no_results'));
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(editor.textContent).toBe('^zzz-missing');

    // Query matching across Ops + Lab shows Ops Alpha first (unbadged) and Lab Box second (badged).
    typeInto(editor, '^a');
    await waitFor(() => expect(picker.textContent).toContain('Ops Alpha'));
    expect(picker.querySelector('[data-testid="controls-machine-other-group-srv-ops-1"]')).toBeNull();
    expect(picker.querySelector('[data-testid="controls-machine-other-group-srv-ops-2"]')).toBeNull();
    expect(picker.querySelector('[data-testid="controls-machine-other-group-srv-lab"]')?.textContent).toBe('Lab Team');

    // Filtering and changing tabs stay within the same opening.
    expect(refetchMachinesSpy).toHaveBeenCalledTimes(1);
    // Switch to Lab Team with ^lab -> Lab Box appears unbadged and Tab inserts its canonical reference.
    typeInto(editor, '^lab');
    fireEvent.keyDown(editor, { key: 'ArrowRight' });
    await waitFor(() => expect(picker.textContent).toContain('Lab Box'));
    expect(picker.querySelector('[data-testid="controls-machine-other-group-srv-lab"]')).toBeNull();
    expect(refetchMachinesSpy).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(readComposerElementText(editor)).toContain('^^(1000000004)-(Lab Box)');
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

    // Shell session also renders Stop + Target Machine adjacent, while sending raw stays free of targetMachine/resolvedMachines.
    rerender(
      <SessionControls
        ws={ws}
        connected={true}
        activeSession={{ name: 'deck_sub_sh1', project: 'app', role: 'w1', agentType: 'shell', runtimeType: 'process', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-host-1"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    const shStop = container.querySelector('.shortcut-btn-stop') as HTMLButtonElement;
    const shTargetWrap = container.querySelector('.shortcuts-target-machine')!;
    expect(shStop).toBeTruthy();
    expect(shStop.nextElementSibling).toBe(shTargetWrap);

    ws.sendSessionCommandUrgent.mockClear();
    editor.textContent = 'echo ^^([1000000001])';
    fireEvent.input(editor);
    fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(() => expect(ws.sendSessionCommandUrgent).toHaveBeenCalled());
    const shPayload = ws.sendSessionCommandUrgent.mock.calls[0]![1];
    expect(shPayload.text).toBe('echo ^^([1000000001])');
    expect(shPayload).not.toHaveProperty('targetMachine');
    expect(shPayload).not.toHaveProperty('resolvedMachines');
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

  it('renders Target Machine directly right of Stop across transport, terminal full, terminal compact, shell, and script, while keeping raw sends clean', async () => {
    activeMachines = groupedMachines;

    // 1. Transport
    const tr = renderControls({
      activeSession: { name: 'deck_app_tr', runtimeType: 'transport', agentType: 'claude-code' },
    });
    const trStop = tr.container.querySelector('.shortcuts-transport .shortcut-btn-stop')!;
    const trTarget = tr.container.querySelector('.shortcuts-transport .shortcuts-target-machine')!;
    expect(trStop).toBeTruthy();
    expect(trStop.nextElementSibling).toBe(trTarget);
    cleanup();

    // 2. Terminal full (process claude-code -> Esc on Stop)
    const fullTerm = renderControls({
      activeSession: { name: 'deck_app_term', runtimeType: 'process', agentType: 'claude-code' },
    });
    const fullStop = fullTerm.container.querySelector('.shortcuts .shortcut-btn-stop') as HTMLButtonElement;
    const fullTarget = fullTerm.container.querySelector('.shortcuts .shortcuts-target-machine')!;
    expect(fullStop).toBeTruthy();
    expect(fullStop.nextElementSibling).toBe(fullTarget);
    fireEvent.click(fullStop);
    expect(fullTerm.ws.sendInput).toHaveBeenCalledWith('deck_app_term', '\x1b');
    cleanup();

    // 3. Terminal compact (no .shortcuts bar, Stop + Target Machine adjacent in .shortcuts-terminal-stop-group)
    const compactTerm = renderControls({
      compact: true,
      activeSession: { name: 'deck_app_term_compact', runtimeType: 'process', agentType: 'codex' },
    });
    expect(compactTerm.container.querySelector('.shortcuts')).toBeNull();
    const compactStop = compactTerm.container.querySelector('.shortcuts-terminal-stop-group .shortcut-btn-stop') as HTMLButtonElement;
    const compactTarget = compactTerm.container.querySelector('.shortcuts-terminal-stop-group .shortcuts-target-machine')!;
    expect(compactStop).toBeTruthy();
    expect(compactStop.nextElementSibling).toBe(compactTarget);
    fireEvent.click(compactStop);
    expect(compactTerm.ws.sendInput).toHaveBeenCalledWith('deck_app_term_compact', '\x03');
    cleanup();

    // 4. Raw shell & script: Stop + Target Machine visible & adjacent, Ctrl+C on Stop, sends stay raw without targetMachine.
    for (const agentType of ['shell', 'script'] as const) {
      const rawView = renderControls({
        activeSession: { name: `deck_app_${agentType}`, runtimeType: 'process', agentType },
      });
      const rawStop = rawView.container.querySelector('.shortcuts .shortcut-btn-stop') as HTMLButtonElement;
      const rawTarget = rawView.container.querySelector('.shortcuts .shortcuts-target-machine')!;
      expect(rawStop).toBeTruthy();
      expect(rawStop.nextElementSibling).toBe(rawTarget);
      fireEvent.click(rawStop);
      expect(rawView.ws.sendInput).toHaveBeenCalledWith(`deck_app_${agentType}`, '\x03');

      rawView.editor.textContent = `raw cmd ^^(${groupedMachines[0].nodeId})`;
      fireEvent.input(rawView.editor);
      fireEvent.keyDown(rawView.editor, { key: 'Enter' });
      await waitFor(() => expect(rawView.ws.sendSessionCommandUrgent).toHaveBeenCalled());
      const payload = rawView.ws.sendSessionCommandUrgent.mock.calls[0]![1];
      expect(payload.text).toBe(`raw cmd ^^(${groupedMachines[0].nodeId})`);
      expect(payload).not.toHaveProperty('targetMachine');
      expect(payload).not.toHaveProperty('resolvedMachines');
      cleanup();
    }
  });

  it('traverses pinned ^ rows via ArrowDown/ArrowUp/Enter and preserves both Agent Host insert and Enable Control on merged row', async () => {
    activeMachines = ungroupedMachines;
    const installThisComputer = vi.fn(async () => ({ ok: false as const, errorCode: 'mint_failed' as const }));
    const getStatus = vi.fn(async () => ({
      currentOrigin: 'https://im.example',
      nodeId: null,
      identityServerOrigin: null,
      boundToDifferentServer: false,
      localBoundServerId: 'srv-agent-host',
      canInstallThisComputer: true,
      installing: false,
    }));
    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus,
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const { container, editor } = renderControls({ serverId: 'srv-agent-host', serverName: 'Agent Host Box' });
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    editor.focus();
    typeInto(editor, '^');
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));

    const mergedRow = await waitFor(() => {
      const el = container.querySelector('[data-testid="controls-machine-pinned-this_computer_agent_node"]');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(mergedRow.getAttribute('data-hl')).toBe('true');

    // Explicit Enable control button on merged row works independently without inserting Agent Host label.
    const enableBtn = mergedRow.querySelector('[data-testid="controls-machine-enable-this-computer"]') as HTMLButtonElement;
    expect(enableBtn).toBeTruthy();
    fireEvent.mouseDown(enableBtn);
    await waitFor(() => expect(installThisComputer).toHaveBeenCalledTimes(1));
    expect(execCommandMock).not.toHaveBeenCalled();

    // Pressing ArrowDown moves highlight from pinned merged row into visibleMachines[0]; ArrowUp returns to pinned row; Enter inserts Agent Host label.
    fireEvent.keyDown(editor, { key: 'ArrowDown' });
    await waitFor(() => {
      const firstVisible = container.querySelector('[data-machine-node-id="1000000001"]');
      expect(firstVisible?.getAttribute('data-hl')).toBe('true');
    });
    fireEvent.keyDown(editor, { key: 'ArrowUp' });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="controls-machine-pinned-this_computer_agent_node"]')?.getAttribute('data-hl')).toBe('true');
    });
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(execCommandMock).toHaveBeenCalledWith('insertText', false, 'target_machine.agent_host_insert');
  });

  it('waits for post-install node online === true before auto-locking, cancels on session switch, and surfaces timeout error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let machineList: MachineListItem[] = [
      { serverId: 'srv-self', nodeId: '1000000099', refName: 'this-pc', displayName: 'This PC Ready', os: 'darwin', online: false, execEnabled: true },
    ];
    activeMachines = machineList;
    refetchMachinesSpy = vi.fn(async () => machineList);

    const installThisComputer = vi.fn(async () => ({ ok: true as const, nodeId: '1000000099', localBoundServerId: 'srv-self' }));
    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus: vi.fn(async () => ({
          currentOrigin: 'https://im.example',
          nodeId: null,
          identityServerOrigin: null,
          boundToDifferentServer: false,
          localBoundServerId: 'srv-agent-other',
          canInstallThisComputer: true,
          installing: false,
        })),
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const { container, rerender } = renderControls({
      activeSession: { name: 'deck_app_s1', runtimeType: 'transport', agentType: 'claude-code' },
      serverId: 'srv-1',
      serverName: 'Remote Agent',
    });

    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    const enablePinned = await waitFor(() => {
      const btn = document.querySelector('[data-testid="target-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(enablePinned);

    // Must NOT lock while online === false; shows waiting_online state.
    await waitFor(() => {
      expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).not.toContain('This PC Ready');

    // Bring node online and advance poll tick -> auto-locks cleanly.
    machineList = [
      { serverId: 'srv-self', nodeId: '1000000099', refName: 'this-pc', displayName: 'This PC Ready', os: 'darwin', online: true, execEnabled: true },
    ];
    activeMachines = machineList;
    await vi.advanceTimersByTimeAsync(1300);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).toContain('This PC Ready');
    });

    // Session switch during waiting cancels auto-lock so new session stays on Agent.
    machineList = [
      { serverId: 'srv-self', nodeId: '1000000099', refName: 'this-pc', displayName: 'This PC Ready', os: 'darwin', online: false, execEnabled: true },
    ];
    activeMachines = machineList;
    rerender(
      <SessionControls
        ws={{ connected: true, sendSessionCommand: vi.fn(), sendSessionCommandUrgent: vi.fn(), send: vi.fn(), sendInput: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        connected={true}
        activeSession={{ name: 'deck_app_s2', project: 'app', role: 'w1', agentType: 'claude-code', runtimeType: 'transport', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-1"
        serverName="Remote Agent"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    fireEvent.click(document.querySelector('[data-testid="target-machine-pinned-this_computer"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });
    rerender(
      <SessionControls
        ws={{ connected: true, sendSessionCommand: vi.fn(), sendSessionCommandUrgent: vi.fn(), send: vi.fn(), sendInput: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        connected={true}
        activeSession={{ name: 'deck_app_s3', project: 'app', role: 'w2', agentType: 'claude-code', runtimeType: 'transport', state: 'idle', projectDir: '/work/app' } as any}
        quickData={quickData}
        serverId="srv-1"
        serverName="Remote Agent"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );
    machineList = [
      { serverId: 'srv-self', nodeId: '1000000099', refName: 'this-pc', displayName: 'This PC Ready', os: 'darwin', online: true, execEnabled: true },
    ];
    activeMachines = machineList;
    await vi.advanceTimersByTimeAsync(1300);
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).not.toContain('This PC Ready');

    // Staying on s3 while node never comes online triggers timeout feedback after 45s.
    machineList = [
      { serverId: 'srv-self', nodeId: '1000000099', refName: 'this-pc', displayName: 'This PC Ready', os: 'darwin', online: false, execEnabled: true },
    ];
    activeMachines = machineList;
    if (!document.querySelector('[data-testid="target-machine-menu"]')) {
      fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    }
    const retryEnableBtn = await waitFor(() => {
      const btn = document.querySelector('[data-testid="target-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(retryEnableBtn);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });
    await vi.advanceTimersByTimeAsync(46_000);
    await waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('target_machine.error.online_timeout');
    });
  });

  it('does not overwrite manual target selection when an in-flight installThisComputer or refetchMachines resolves late in the same session', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolveInstall!: (v: { ok: true; nodeId: string; localBoundServerId: string }) => void;
    const installThisComputer = vi.fn(() => new Promise<{ ok: true; nodeId: string; localBoundServerId: string }>((resolve) => {
      resolveInstall = resolve;
    }));
    const selfOnlineMachine: MachineListItem = {
      serverId: 'srv-self',
      nodeId: '1000000099',
      refName: 'this-pc',
      displayName: 'Late Local PC',
      os: 'darwin',
      online: true,
      execEnabled: true,
    };
    activeMachines = [...groupedMachines, selfOnlineMachine];
    refetchMachinesSpy = vi.fn(async () => activeMachines);

    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus: vi.fn(async () => ({
          currentOrigin: 'https://im.example',
          nodeId: null,
          identityServerOrigin: null,
          boundToDifferentServer: false,
          localBoundServerId: 'srv-agent-other',
          canInstallThisComputer: true,
          installing: false,
        })),
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const { container } = renderControls({
      activeSession: { name: 'deck_race', runtimeType: 'transport', agentType: 'claude-code' },
      serverId: 'srv-1',
      serverName: 'Remote Agent',
    });

    // Case A: Install is in-flight -> user manually picks Mine Box -> install resolves late -> Mine Box stays locked.
    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    fireEvent.click(await waitFor(() => {
      const btn = document.querySelector('[data-testid="target-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    }));
    expect(installThisComputer).toHaveBeenCalledTimes(1);

    const mineRow = Array.from(document.querySelectorAll('.target-machine-row')).find((el) => el.textContent?.includes('Mine Box')) as HTMLButtonElement;
    expect(mineRow).toBeTruthy();
    fireEvent.click(mineRow);
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).toContain('Mine Box');

    resolveInstall({ ok: true, nodeId: '1000000099', localBoundServerId: 'srv-self' });
    await Promise.resolve();
    await Promise.resolve();
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).toContain('Mine Box');
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).not.toContain('Late Local PC');
    expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeNull();

    // Case B: Online poll has an in-flight refetchMachines -> user manually resets to Agent (or selects another node) -> late online result is ignored.
    const offlineSelf: MachineListItem = { ...selfOnlineMachine, online: false };
    activeMachines = [...groupedMachines, offlineSelf];
    let resolveLatePoll!: (list: MachineListItem[]) => void;
    let pollCount = 0;
    refetchMachinesSpy = vi.fn(() => {
      pollCount += 1;
      if (pollCount <= 2) return Promise.resolve(activeMachines);
      return new Promise<MachineListItem[]>((resolve) => {
        resolveLatePoll = resolve;
      });
    });

    installThisComputer.mockImplementationOnce(async () => ({ ok: true as const, nodeId: '1000000099', localBoundServerId: 'srv-self' }));
    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    fireEvent.click(await waitFor(() => {
      const btn = document.querySelector('[data-testid="target-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    }));
    await waitFor(() => {
      expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });

    // Advance 1200ms so the interval dispatches an in-flight refetchMachines (poll #3).
    await vi.advanceTimersByTimeAsync(1300);
    expect(pollCount).toBeGreaterThanOrEqual(3);

    // User manually picks Mine Box while poll #3 is still in flight.
    const mineRow2 = Array.from(document.querySelectorAll('.target-machine-row')).find((el) => el.textContent?.includes('Mine Box')) as HTMLButtonElement;
    fireEvent.click(mineRow2);
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).toContain('Mine Box');

    // Late poll resolves with Late Local PC online -> must NOT overwrite Mine Box.
    resolveLatePoll([...groupedMachines, selfOnlineMachine]);
    await Promise.resolve();
    await Promise.resolve();
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).toContain('Mine Box');
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).not.toContain('Late Local PC');
  });

  it('does not reset or starve the 1200ms pending local-node online poll on unrelated re-renders', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const offlineSelf: MachineListItem = {
      serverId: 'srv-self',
      nodeId: '1000000099',
      refName: 'this-pc',
      displayName: 'Late Local PC',
      os: 'darwin',
      online: false,
      execEnabled: true,
    };
    activeMachines = [...groupedMachines, offlineSelf];
    refetchMachinesSpy = vi.fn(async () => activeMachines);

    const installThisComputer = vi.fn(async () => ({ ok: true as const, nodeId: '1000000099', localBoundServerId: 'srv-self' }));
    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus: vi.fn(async () => ({
          currentOrigin: 'https://im.example',
          nodeId: null,
          identityServerOrigin: null,
          boundToDifferentServer: false,
          localBoundServerId: 'srv-agent-other',
          canInstallThisComputer: true,
          installing: false,
        })),
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const { container, rerender, ws, onSend } = renderControls({
      activeSession: { name: 'deck_nostarve', runtimeType: 'transport', agentType: 'claude-code' },
      serverId: 'srv-1',
      serverName: 'Remote Agent',
    });

    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    fireEvent.click(await waitFor(() => {
      const btn = document.querySelector('[data-testid="target-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    }));
    await waitFor(() => {
      expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });

    const baselinePolls = refetchMachinesSpy.mock.calls.length;
    const activeSession = {
      name: 'deck_nostarve',
      project: 'app',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
      projectDir: '/work/app',
      runtimeType: 'transport',
    };
    // Trigger unrelated re-renders (new t identity + new machineAll array reference) every 500ms.
    for (let step = 0; step < 3; step += 1) {
      await vi.advanceTimersByTimeAsync(500);
      activeMachines = [...activeMachines];
      await act(async () => {
        rerender(
          <SessionControls
            ws={ws}
            connected={true}
            activeSession={activeSession as any}
            quickData={quickData}
            serverId="srv-1"
            serverName="Remote Agent"
            sessions={[]}
            subSessions={[]}
            onSend={onSend}
          />,
        );
      });
    }
    // After 1500ms total, the 1200ms poll interval must have fired despite the 500ms re-renders.
    expect(refetchMachinesSpy.mock.calls.length).toBeGreaterThanOrEqual(baselinePolls + 1);
  });

  it('does not insert a machine into a new draft when inline ^ picker is closed with Escape, trigger disappears, or draft is sent while activation is pending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const selfOnlineMachine: MachineListItem = {
      serverId: 'srv-self',
      nodeId: '1000000099',
      refName: 'this-pc',
      displayName: 'Late Local PC',
      os: 'darwin',
      online: true,
      execEnabled: true,
    };
    let resolveInstall!: (v: { ok: true; nodeId: string; localBoundServerId: string }) => void;
    const installThisComputer = vi.fn(() => new Promise<{ ok: true; nodeId: string; localBoundServerId: string }>((resolve) => {
      resolveInstall = resolve;
    }));
    let installedState = false;
    let onLocalNodeChanged: ((next: {
      currentOrigin: string;
      nodeId: string | null;
      identityServerOrigin: string | null;
      boundToDifferentServer: boolean;
      localBoundServerId: string | null;
      canInstallThisComputer: boolean;
      installing: boolean;
    }) => void) | null = null;
    const makeLocalStatus = (installed: boolean) => ({
      currentOrigin: 'https://im.example',
      nodeId: installed ? '1000000099' : null,
      identityServerOrigin: installed ? 'https://im.example' : null,
      boundToDifferentServer: false,
      localBoundServerId: 'srv-agent-other',
      canInstallThisComputer: !installed,
      installing: false,
    });
    const getStatus = vi.fn(async () => makeLocalStatus(installedState));
    activeMachines = [...groupedMachines, selfOnlineMachine];
    refetchMachinesSpy = vi.fn(async () => activeMachines);

    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus,
        installThisComputer,
        onChanged: (cb: NonNullable<typeof onLocalNodeChanged>) => {
          onLocalNodeChanged = cb;
          return () => {
            if (onLocalNodeChanged === cb) onLocalNodeChanged = null;
          };
        },
      },
    };

    const { container, editor, ws } = renderControls({
      activeSession: { name: 'deck_inline_cancel', runtimeType: 'transport', agentType: 'claude-code' },
      serverId: 'srv-1',
      serverName: 'Remote Agent',
    });
    await waitFor(() => expect(getStatus).toHaveBeenCalled());
    await Promise.resolve();

    const resetUninstalled = async () => {
      installedState = false;
      onLocalNodeChanged?.(makeLocalStatus(false));
      await Promise.resolve();
      await Promise.resolve();
    };

    // Case A: Escape closes inline ^ picker while installThisComputer is in flight, then user types a new draft.
    execCommandMock.mockClear();
    editor.focus();
    typeInto(editor, 'old ^');
    const enableA = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controls-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.mouseDown(enableA);
    expect(installThisComputer).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(container.querySelector('.controls-machine-picker')).toBeNull();

    typeInto(editor, 'new draft');
    expect(editor.textContent).toBe('new draft');

    installedState = true;
    resolveInstall({ ok: true, nodeId: '1000000099', localBoundServerId: 'srv-self' });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(editor.textContent).toBe('new draft');
    // System install completion still refreshed status & machine inventory without touching the draft.
    expect(getStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(refetchMachinesSpy).toHaveBeenCalled();

    // Case A2: Even if user re-opens a fresh ^ after Escape before install resolves, cancelled inline activation cannot hijack the new ^ draft.
    await resetUninstalled();
    activeMachines = [...groupedMachines];
    typeInto(editor, '');
    typeInto(editor, 'draft1 ^');
    const enableA2 = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controls-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.mouseDown(enableA2);
    expect(installThisComputer).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(editor, { key: 'Escape' });
    typeInto(editor, 'draft2 ^');
    expect(container.querySelector('.controls-machine-picker')).toBeTruthy();

    activeMachines = [...groupedMachines, selfOnlineMachine];
    installedState = true;
    resolveInstall({ ok: true, nodeId: '1000000099', localBoundServerId: 'srv-self' });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(editor.textContent).toBe('draft2 ^');

    // Case B: While waiting online (online === false -> waiting_online), backspacing removes ^ -> new draft ^ stays clean when node later comes online.
    await resetUninstalled();
    const offlineSelf: MachineListItem = { ...selfOnlineMachine, online: false };
    activeMachines = [...groupedMachines, offlineSelf];
    refetchMachinesSpy = vi.fn(async () => activeMachines);
    installThisComputer.mockImplementationOnce(async () => {
      installedState = true;
      return { ok: true as const, nodeId: '1000000099', localBoundServerId: 'srv-self' };
    });

    typeInto(editor, '');
    typeInto(editor, 'check ^');
    const enableB = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controls-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.mouseDown(enableB);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });

    // User erases ^ trigger, then starts another ^ draft.
    typeInto(editor, 'check ');
    expect(container.querySelector('.controls-machine-picker')).toBeNull();
    typeInto(editor, 'fresh ^');

    activeMachines = [...groupedMachines, selfOnlineMachine];
    await vi.advanceTimersByTimeAsync(1300);
    await Promise.resolve();
    await Promise.resolve();
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(editor.textContent).toBe('fresh ^');

    // Case C: Sending the draft clears pending inline intent while install is in flight.
    await resetUninstalled();
    activeMachines = [...groupedMachines, selfOnlineMachine];
    installThisComputer.mockImplementationOnce(() => new Promise<{ ok: true; nodeId: string; localBoundServerId: string }>((resolve) => {
      resolveInstall = resolve;
    }));
    typeInto(editor, '');
    typeInto(editor, 'send me ^');
    const enableC = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controls-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.mouseDown(enableC);
    const sendBtn = container.querySelector('.controls > .btn-primary, .controls-composer-trailing-actions .btn-primary, .btn-send') as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(ws.sendSessionCommandUrgent).toHaveBeenCalled());
    typeInto(editor, 'after send ^');
    installedState = true;
    resolveInstall({ ok: true, nodeId: '1000000099', localBoundServerId: 'srv-self' });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(editor.textContent).toBe('after send ^');

    // Case D: Target Machine menu enable preserves waiting_online and auto-lock across composer edits/Escape.
    await resetUninstalled();
    activeMachines = [...groupedMachines, offlineSelf];
    installThisComputer.mockImplementationOnce(async () => {
      installedState = true;
      return { ok: true as const, nodeId: '1000000099', localBoundServerId: 'srv-self' };
    });
    fireEvent.click(container.querySelector('[data-testid="target-machine-btn"]')!);
    const targetEnable = await waitFor(() => {
      const el = document.querySelector('[data-testid="target-machine-pinned-this_computer"]');
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(targetEnable);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });

    // Edit & Escape in composer while Target Machine activation is waiting -> Target Machine still auto-locks on online!
    typeInto(editor, 'composer edit while target waiting');
    fireEvent.keyDown(editor, { key: 'Escape' });
    activeMachines = [...groupedMachines, selfOnlineMachine];
    await vi.advanceTimersByTimeAsync(1300);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).toContain('Late Local PC');
    });
    expect(execCommandMock).not.toHaveBeenCalled();
  });

  it('inserts newly enabled local machine into the active ^ draft when the original ^ trigger remains intact', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const selfOnlineMachine: MachineListItem = {
      serverId: 'srv-self',
      nodeId: '1000000099',
      refName: 'this-pc',
      displayName: 'Late Local PC',
      os: 'darwin',
      online: true,
      execEnabled: true,
    };
    const selfOfflineMachine: MachineListItem = { ...selfOnlineMachine, online: false };
    let resolveInstall!: (v: { ok: true; nodeId: string; localBoundServerId: string }) => void;
    const installThisComputer = vi.fn(() => new Promise<{ ok: true; nodeId: string; localBoundServerId: string }>((resolve) => {
      resolveInstall = resolve;
    }));
    activeMachines = [...groupedMachines, selfOfflineMachine];
    refetchMachinesSpy = vi.fn(async () => activeMachines);

    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus: vi.fn(async () => ({
          currentOrigin: 'https://im.example',
          nodeId: null,
          identityServerOrigin: null,
          boundToDifferentServer: false,
          localBoundServerId: 'srv-agent-other',
          canInstallThisComputer: true,
          installing: false,
        })),
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const { container, editor } = renderControls({
      activeSession: { name: 'deck_inline_positive', runtimeType: 'transport', agentType: 'claude-code' },
      serverId: 'srv-1',
      serverName: 'Remote Agent',
    });

    execCommandMock.mockClear();
    editor.focus();
    typeInto(editor, 'deploy on ^th');
    const enableBtn = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controls-machine-pinned-this_computer"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.mouseDown(enableBtn);
    resolveInstall({ ok: true, nodeId: '1000000099', localBoundServerId: 'srv-self' });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="target-machine-waiting-online"]')).toBeTruthy();
    });

    // Bring node online while original `deploy on ^th` trigger is still open -> inserts into that draft cleanly.
    activeMachines = [...groupedMachines, selfOnlineMachine];
    await vi.advanceTimersByTimeAsync(1300);
    await waitFor(() => {
      expect(execCommandMock).toHaveBeenCalledWith('insertText', false, '^^(1000000099)-(Late Local PC)');
    });
    expect(container.querySelector('.controls-machine-picker')).toBeNull();
    // Target Machine selector itself stays on Agent (not locked).
    expect(container.querySelector('[data-testid="target-machine-btn"]')?.textContent).not.toContain('Late Local PC');
  });

  it('gives desktop target-machine-dropdown taller responsive maxHeight and balanced width while clamping short and mobile viewports', async () => {
    const desktopStandard = computeTargetMachineDropdownStyle(
      { left: 180, right: 290, top: 890, bottom: 922 },
      1280,
      960,
    );
    expect(desktopStandard.width).toBe(400);
    expect(desktopStandard.maxHeight).toBe(691);
    expect(Number(desktopStandard.maxHeight)).toBeGreaterThan(500);
    expect(desktopStandard.bottom).toBe(76);

    const desktopLarge = computeTargetMachineDropdownStyle(
      { left: 1100, right: 1220, top: 1130, bottom: 1162 },
      1920,
      1200,
    );
    expect(desktopLarge.width).toBe(400);
    expect(desktopLarge.maxHeight).toBe(760);
    expect(desktopLarge.left).toBe(1100);

    const desktopRightEdge = computeTargetMachineDropdownStyle(
      { left: 1100, right: 1260, top: 890, bottom: 922 },
      1280,
      960,
    );
    expect(desktopRightEdge.left).toBe(860);
    expect(Number(desktopRightEdge.left) + Number(desktopRightEdge.width)).toBeLessThanOrEqual(1280 - 8);

    // Short desktop viewport: anchor near bottom uses 520 cap within spaceAbove (618).
    const shortBottom = computeTargetMachineDropdownStyle(
      { left: 100, right: 220, top: 630, bottom: 662 },
      1280,
      700,
    );
    expect(shortBottom.maxHeight).toBe(520);

    // Short desktop viewport: anchor near middle clamps strictly to spaceAbove (328) without overflowing top.
    const shortMiddle = computeTargetMachineDropdownStyle(
      { left: 100, right: 220, top: 340, bottom: 372 },
      1280,
      700,
    );
    expect(shortMiddle.maxHeight).toBe(328);
    expect(700 - Number(shortMiddle.bottom) - Number(shortMiddle.maxHeight)).toBeGreaterThanOrEqual(6);

    // Short desktop viewport: anchor near top opens below within spaceBelow without overflowing bottom.
    const shortTop = computeTargetMachineDropdownStyle(
      { left: 100, right: 220, top: 30, bottom: 62 },
      1280,
      700,
    );
    expect(shortTop.top).toBe(68);
    expect(shortTop.maxHeight).toBe(520);
    expect(Number(shortTop.top) + Number(shortTop.maxHeight)).toBeLessThanOrEqual(700);

    // Mobile <= 640px keeps compact width and height strictly clamped.
    const mobileStandard = computeTargetMachineDropdownStyle(
      { left: 12, right: 110, top: 770, bottom: 802 },
      390,
      844,
    );
    expect(mobileStandard.width).toBe(340);
    expect(Number(mobileStandard.width)).toBeLessThanOrEqual(390 - 16);
    expect(mobileStandard.maxHeight).toBe(420);

    const mobileNarrowAbove = computeTargetMachineDropdownStyle(
      { left: 20, right: 120, top: 280, bottom: 312 },
      320,
      560,
    );
    expect(mobileNarrowAbove.width).toBe(304);
    expect(mobileNarrowAbove.left).toBe(8);
    expect(mobileNarrowAbove.maxHeight).toBe(268);

    const mobileNarrowBelow = computeTargetMachineDropdownStyle(
      { left: 20, right: 120, top: 260, bottom: 292 },
      320,
      560,
    );
    expect(mobileNarrowBelow.width).toBe(304);
    expect(mobileNarrowBelow.left).toBe(8);
    expect(mobileNarrowBelow.maxHeight).toBe(256);

    // End-to-end DOM check: rendered target-machine-menu applies tall desktop style via window/anchor geometry.
    const prevWidth = window.innerWidth;
    const prevHeight = window.innerHeight;
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true, writable: true });
      Object.defineProperty(window, 'innerHeight', { value: 960, configurable: true, writable: true });
      const { container } = renderControls({ serverId: 'srv-host-1' });
      const targetBtn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
      vi.spyOn(targetBtn, 'getBoundingClientRect').mockReturnValue({
        left: 200,
        right: 320,
        top: 890,
        bottom: 922,
        width: 120,
        height: 32,
        x: 200,
        y: 890,
        toJSON: () => ({}),
      } as DOMRect);

      fireEvent.click(targetBtn);
      const menu = await waitFor(() => {
        const el = document.body.querySelector('[data-testid="target-machine-menu"]') as HTMLElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(menu.style.width).toBe('400px');
      expect(menu.style.maxHeight).toBe('691px');
      expect(menu.style.bottom).toBe('76px');
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: prevWidth, configurable: true, writable: true });
      Object.defineProperty(window, 'innerHeight', { value: prevHeight, configurable: true, writable: true });
    }
  });

  async function openTargetMachineMenu(targetBtn: HTMLButtonElement): Promise<HTMLElement> {
    const addDocListenerSpy = vi.spyOn(document, 'addEventListener');
    try {
      await act(async () => {
        fireEvent.click(targetBtn);
      });
      const menuEl = await waitFor(() => {
        const el = document.body.querySelector('[data-testid="target-machine-menu"]') as HTMLElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      // Confirm Preact's after-paint useEffect has registered the document dismiss/Escape listeners.
      await waitFor(() => {
        const registered = new Set(addDocListenerSpy.mock.calls.map(([type]) => type));
        expect(registered.has('pointerdown')).toBe(true);
        expect(registered.has('touchstart')).toBe(true);
        expect(registered.has('mousedown')).toBe(true);
        expect(registered.has('keydown')).toBe(true);
      });
      return menuEl;
    } finally {
      addDocListenerSpy.mockRestore();
    }
  }

  it('dismisses target-machine-menu when clicking or tapping outside while keeping inside taps and button toggle intact', async () => {
    activeMachines = groupedMachines;
    const { container } = renderControls({ serverId: 'srv-host-1' });
    const targetBtn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
    expect(targetBtn).not.toBeNull();

    const outsideBlank = document.createElement('div');
    document.body.appendChild(outsideBlank);
    try {
      const openMenu = () => openTargetMachineMenu(targetBtn);

      // 1. Tapping inside header and group tabs keeps the menu open.
      let menu = await openMenu();
      const header = menu.querySelector('.target-machine-menu-header') as HTMLElement;
      fireEvent(header, new Event('pointerdown', { bubbles: true }));
      fireEvent.mouseDown(header);
      fireEvent.touchStart(header);
      fireEvent.click(header);
      expect(document.body.querySelector('[data-testid="target-machine-menu"]')).not.toBeNull();

      const opsTab = menu.querySelector('[data-testid="target-machine-group-ops"]') as HTMLButtonElement;
      expect(opsTab).not.toBeNull();
      fireEvent(opsTab, new Event('pointerdown', { bubbles: true }));
      fireEvent.mouseDown(opsTab);
      fireEvent.click(opsTab);
      expect(document.body.querySelector('[data-testid="target-machine-menu"]')).not.toBeNull();

      // 2. Outside pointerdown (desktop) closes immediately.
      fireEvent(outsideBlank, new Event('pointerdown', { bubbles: true }));
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());

      // 3. Re-open and verify touchStart on document.body (mobile blank area) closes immediately.
      await openMenu();
      fireEvent.touchStart(document.body);
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());

      // 4. Re-open and verify mouseDown outside closes immediately.
      await openMenu();
      fireEvent.mouseDown(outsideBlank);
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());

      // 5. Clicking trigger button while open does NOT close-then-reopen (no flicker); single toggle closes it cleanly.
      await openMenu();
      fireEvent(targetBtn, new Event('pointerdown', { bubbles: true }));
      fireEvent.mouseDown(targetBtn);
      expect(document.body.querySelector('[data-testid="target-machine-menu"]')).not.toBeNull();
      fireEvent.click(targetBtn);
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());

      // 6. Escape continues to close and return focus to trigger button.
      menu = await openMenu();
      expect(menu).not.toBeNull();
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());
      expect(document.activeElement).toBe(targetBtn);
    } finally {
      outsideBlank.remove();
    }
  });

  it('queues a pending frame under fake timers before afterEach teardown without wedging later menus', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderControls({ serverId: 'srv-host-1' });
    window.requestAnimationFrame(() => {});
  });

  it('keeps target-machine-menu outside dismiss, inside taps, and rAF responsive after fake-timer teardown', async () => {
    const rafStatus = await Promise.race([
      new Promise<'fired'>((resolve) => window.requestAnimationFrame(() => resolve('fired'))),
      new Promise<'wedged'>((resolve) => setTimeout(() => resolve('wedged'), 250)),
    ]);
    expect(rafStatus).toBe('fired');

    activeMachines = groupedMachines;
    const { container } = renderControls({ serverId: 'srv-host-1' });
    const targetBtn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
    expect(targetBtn).not.toBeNull();

    const outsideBlank = document.createElement('div');
    document.body.appendChild(outsideBlank);
    try {
      const menu = await openTargetMachineMenu(targetBtn);
      const header = menu.querySelector('.target-machine-menu-header') as HTMLElement;
      fireEvent(header, new Event('pointerdown', { bubbles: true }));
      expect(document.body.querySelector('[data-testid="target-machine-menu"]')).not.toBeNull();

      fireEvent(outsideBlank, new Event('pointerdown', { bubbles: true }));
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());

      await openTargetMachineMenu(targetBtn);
      fireEvent.touchStart(document.body);
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());

      await openTargetMachineMenu(targetBtn);
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(document.body.querySelector('[data-testid="target-machine-menu"]')).toBeNull());
      expect(document.activeElement).toBe(targetBtn);
    } finally {
      outsideBlank.remove();
    }
  });

  it('displays single-line remark subtitles and filters inline ^ picker by remark', async () => {
    activeMachines = [
      {
        serverId: 'srv-rem-a',
        nodeId: '1000000101',
        refName: 'build-a',
        displayName: 'Build Alpha',
        remark: '北京测试GPU机器',
        os: 'linux',
        online: true,
        execEnabled: true,
      },
      {
        serverId: 'srv-rem-b',
        nodeId: '1000000102',
        refName: 'win-b',
        displayName: 'Win Beta',
        remark: 'Windows桌面环境',
        os: 'windows',
        online: true,
        execEnabled: true,
      },
    ];
    const { container, editor } = renderControls({ serverId: 'srv-host-1' });

    // Target Machine dropdown shows single-line remark subtitle with title.
    const targetBtn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
    const menu = await openTargetMachineMenu(targetBtn);
    const remarkSub = menu.querySelector('.target-machine-row-remark') as HTMLElement | null;
    expect(remarkSub).not.toBeNull();
    expect(remarkSub!.textContent).toBe('北京测试GPU机器');
    expect(remarkSub!.getAttribute('title')).toBe('北京测试GPU机器');
    expect(remarkSub!.classList.contains('server-remark-subtitle')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });

    // Inline ^ picker filters by remark and still inserts unchanged ^^() marker.
    editor.focus();
    typeInto(editor, 'run on ^北京测试');

    await waitFor(() => {
      const picker = container.querySelector('.controls-machine-picker') as HTMLElement | null;
      expect(picker).not.toBeNull();
      const rows = picker!.querySelectorAll('[data-machine-node-id]');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.getAttribute('data-machine-node-id')).toBe('1000000101');
      const inlineRemark = rows[0]!.querySelector('.server-remark-subtitle') as HTMLElement | null;
      expect(inlineRemark?.textContent).toBe('北京测试GPU机器');
      expect(inlineRemark?.style.whiteSpace).toBe('nowrap');
      expect(inlineRemark?.style.textOverflow).toBe('ellipsis');
      expect(inlineRemark?.style.overflow).toBe('hidden');
    });

    fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(() => {
      expect(readComposerElementText(editor)).toContain('^^(1000000101)-(Build Alpha)');
    });
  });

  it('unlocks This Computer cross-server rebind in Target Machine dropdown and inline ^ picker after explicit confirmation', async () => {
    const installThisComputer = vi.fn(async () => ({
      ok: true as const,
      nodeId: '1000000099',
      localBoundServerId: 'srv-self',
    }));
    const getStatus = vi.fn(async () => ({
      currentOrigin: 'https://im.example',
      nodeId: null,
      identityServerOrigin: 'https://old.example',
      boundToDifferentServer: true,
      localBoundServerId: null,
      canInstallThisComputer: true,
      installing: false,
    }));
    const selfOnlineMachine: MachineListItem = {
      serverId: 'srv-self',
      nodeId: '1000000099',
      refName: 'this-pc',
      displayName: 'Rebound PC',
      os: 'win32',
      online: true,
      execEnabled: true,
    };
    activeMachines = [...groupedMachines, selfOnlineMachine];
    refetchMachinesSpy = vi.fn(async () => activeMachines);

    (window as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localNode: {
        getStatus,
        installThisComputer,
        onChanged: () => () => {},
      },
    };

    const originalConfirm = window.confirm;
    const confirmMock = vi.fn()
      .mockReturnValueOnce(false) // Cancel first dropdown click
      .mockReturnValueOnce(true)  // Confirm second dropdown click
      .mockReturnValueOnce(true); // Confirm inline ^ click
    window.confirm = confirmMock;

    try {
      const { container, editor } = renderControls({
        activeSession: { name: 'deck_rebind_test', runtimeType: 'transport', agentType: 'claude-code' },
        serverId: 'srv-1',
        serverName: 'Remote Agent',
      });
      await waitFor(() => expect(getStatus).toHaveBeenCalled());

      const targetBtn = container.querySelector('[data-testid="target-machine-btn"]') as HTMLButtonElement;
      const menu = await openTargetMachineMenu(targetBtn);
      const pinnedBtn = menu.querySelector('[data-testid="target-machine-pinned-this_computer"]') as HTMLButtonElement;
      expect(pinnedBtn).toBeTruthy();
      expect(pinnedBtn.disabled).toBe(false);
      expect(pinnedBtn.textContent).toContain('target_machine.different_server');
      expect(pinnedBtn.textContent).toContain('target_machine.rebind_this_computer_cta');

      // Cancelling confirmation leaves installThisComputer untouched
      fireEvent.click(pinnedBtn);
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(confirmMock.mock.calls[0]?.[0]).toBe('target_machine.rebind_confirm');
      expect(installThisComputer).not.toHaveBeenCalled();

      // Confirming invokes elevated installThisComputer
      fireEvent.click(pinnedBtn);
      await waitFor(() => {
        expect(installThisComputer).toHaveBeenCalledTimes(1);
      });
      fireEvent.keyDown(document, { key: 'Escape' });

      // Inline ^ picker also exposes clickable rebind row
      editor.focus();
      typeInto(editor, 'run ^');
      const inlineBtn = await waitFor(() => {
        const el = container.querySelector('[data-testid="controls-machine-pinned-this_computer"]');
        expect(el).toBeTruthy();
        return el!;
      });
      expect(inlineBtn.textContent).toContain('target_machine.different_server');
      expect(inlineBtn.textContent).toContain('target_machine.rebind_this_computer_cta');
      fireEvent.mouseDown(inlineBtn);
      await waitFor(() => {
        expect(installThisComputer).toHaveBeenCalledTimes(2);
      });
    } finally {
      window.confirm = originalConfirm;
    }
  });
});
