/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_MSG,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
} from '@shared/machine-terminal.js';
import type { MachineListItem } from '../../src/api/machines.js';
import type { WsClient } from '../../src/ws-client.js';

const getExpectedUserIdMock = vi.fn(() => 'usr-primary-99');
const listControllableMachinesMock = vi.fn(async () => [] as MachineListItem[]);
const capturedTerminalProps = new Map<string, any>();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) =>
      typeof opts === 'string'
        ? opts
        : (opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key),
  }),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    getExpectedUserId: () => getExpectedUserIdMock(),
  };
});

vi.mock('../../src/api/machines.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api/machines.js')>();
  return {
    ...actual,
    listControllableMachines: (...args: unknown[]) => listControllableMachinesMock(...(args as [])),
  };
});

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: (props: any) => {
    capturedTerminalProps.set(props.sessionName, props);
    return (
      <div
        data-testid="mock-mt-term"
        data-session-name={props.sessionName}
        data-desktop-paste={String(Boolean(props.desktopPasteShortcut))}
      />
    );
  },
}));

import { MachineTerminalStandalone } from '../../src/components/MachineTerminalStandalone.js';
import { MachineTerminalSession } from '../../src/components/MachineTerminalPanel.js';
import {
  readMachineTerminalRecoveryClue,
  writeMachineTerminalRecoveryClue,
} from '../../src/controlled-node-terminal.js';

function makeMachine(serverId: string, opts: Partial<MachineListItem> = {}): MachineListItem {
  return {
    serverId,
    nodeId: `node-${serverId}`,
    displayName: `Host ${serverId}`,
    online: true,
    os: 'linux',
    arch: 'x64',
    capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    execEnabled: true,
    ...opts,
  } as MachineListItem;
}

function makeFakeWs() {
  const eventListeners = new Map<string, Set<(msg: any) => void>>();
  const sessionListeners = new Set<(msg: any) => void>();
  const ws = {
    connected: true,
    connect: vi.fn(() => { ws.connected = true; }),
    disconnect: vi.fn(() => { ws.connected = false; }),
    openMachineTerminal: vi.fn(() => true),
    attachMachineTerminal: vi.fn(() => true),
    sendMachineTerminalInput: vi.fn(),
    sendMachineTerminalResize: vi.fn(),
    closeMachineTerminal: vi.fn(() => true),
    onMachineTerminalEvent: vi.fn((tid: string, fn: (msg: any) => void) => {
      let set = eventListeners.get(tid);
      if (!set) { set = new Set(); eventListeners.set(tid, set); }
      set.add(fn);
      return () => { set?.delete(fn); };
    }),
    onSessionMessage: vi.fn((_scope: string, fn: (msg: any) => void) => {
      sessionListeners.add(fn);
      return () => { sessionListeners.delete(fn); };
    }),
    emit(tid: string, msg: any) {
      for (const fn of eventListeners.get(tid) ?? []) fn(msg);
    },
  };
  return ws;
}

describe('Batch 6 — MachineTerminalStandalone & MachineTerminalPanel regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTerminalProps.clear();
    localStorage.clear();
    sessionStorage.clear();
    getExpectedUserIdMock.mockReturnValue('usr-primary-99');
  });

  afterEach(() => {
    cleanup();
  });

  it('MT-P1-1: MachineTerminalStandalone scopes recovery clue under primary getExpectedUserId(), not companion accountUserId', async () => {
    const companionMachine = makeMachine('srv-comp', { accountUserId: 'usr-comp-77' });
    listControllableMachinesMock.mockResolvedValueOnce([companionMachine]);

    // Seed clue under main App's scope (primary:companion = usr-primary-99:usr-comp-77)
    writeMachineTerminalRecoveryClue('standalone', {
      terminalId: 'mt_clue_expected',
      sessionId: 'trm_saved_1',
      shell: 'zsh',
      serverId: 'srv-comp',
      accountScope: 'usr-primary-99:usr-comp-77',
    } as any);

    const clue = readMachineTerminalRecoveryClue({
      recoveryKey: 'standalone',
      serverId: 'srv-comp',
      accountScope: 'usr-primary-99:usr-comp-77',
      shell: 'zsh',
    });
    expect(clue?.terminalId).toBe('mt_clue_expected');

    render(
      <MachineTerminalStandalone
        serverId="srv-comp"
        initialShell="zsh"
        accountUserId="usr-comp-77"
      />,
    );

    await waitFor(() => expect(screen.getByTestId('machine-terminal-standalone')).toBeTruthy());
    expect(getExpectedUserIdMock).toHaveBeenCalled();
  });

  it('MT-P1-3: flipping reattachCapable false -> true re-derives terminalId jointly with initialClue', async () => {
    writeMachineTerminalRecoveryClue('tab-1', {
      terminalId: 'mt_saved_clue',
      sessionId: 'trm_old_session',
      shell: 'default',
      serverId: 'srv-reattach',
      accountScope: 'primary',
    } as any);

    const ws1 = makeFakeWs();
    const wsFactory = vi.fn(() => ws1 as unknown as WsClient);

    const nonReattach = makeMachine('srv-reattach', {
      capabilities: [MACHINE_TERMINAL_CAPABILITY],
    });
    const view = render(
      <MachineTerminalSession
        machine={nonReattach}
        shell="default"
        isActive={true}
        isMobile={false}
        recoveryKey="tab-1"
        authUserId={null}
        wsFactory={wsFactory}
        onShellChange={vi.fn()}
      />,
    );

    const initialSessionName = view.container.querySelector('[data-testid="mock-mt-term"]')?.getAttribute('data-session-name');
    expect(initialSessionName).not.toContain('mt_saved_clue');

    const reattachable = makeMachine('srv-reattach', {
      capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    });
    view.rerender(
      <MachineTerminalSession
        machine={reattachable}
        shell="default"
        isActive={true}
        isMobile={false}
        recoveryKey="tab-1"
        authUserId={null}
        wsFactory={wsFactory}
        onShellChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      const updatedSessionName = view.container.querySelector('[data-testid="mock-mt-term"]')?.getAttribute('data-session-name');
      expect(updatedSessionName).toBe('machine:srv-reattach:mt_saved_clue');
    });
  });

  it('MT-P1-4: clicking Reconnect while opening on a resumable node preserves clue and attaches instead of orphaning', async () => {
    writeMachineTerminalRecoveryClue('tab-2', {
      terminalId: 'mt_inflight_1',
      sessionId: 'trm_inflight_1',
      shell: 'default',
      serverId: 'srv-flight',
      accountScope: 'primary',
    } as any);

    const ws = makeFakeWs();
    const view = render(
      <MachineTerminalSession
        machine={makeMachine('srv-flight', {
          capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
        })}
        shell="default"
        isActive={true}
        isMobile={false}
        recoveryKey="tab-2"
        authUserId={null}
        wsFactory={() => ws as unknown as WsClient}
        onShellChange={vi.fn()}
      />,
    );

    // Wait for initial attach call
    const sessionKey = view.container.querySelector('[data-testid="mock-mt-term"]')?.getAttribute('data-session-name')!;
    act(() => {
      capturedTerminalProps.get(sessionKey)?.transport?.onReady?.({ cols: 80, rows: 24 });
    });

    const reconnectBtn = screen.getByTestId('machine-terminal-reconnect-btn');
    fireEvent.click(reconnectBtn);

    const clueAfter = readMachineTerminalRecoveryClue({
      recoveryKey: 'tab-2',
      serverId: 'srv-flight',
      accountScope: 'primary',
      shell: 'default',
    });
    expect(clueAfter?.terminalId).toBe('mt_inflight_1');
    expect(ws.closeMachineTerminal).not.toHaveBeenCalled();
  });

  it('MT-P2-1: non-resumable pagehide with persisted=true skips close; persisted=false sends single window_closed without duplicate panel_closed', () => {
    const ws = makeFakeWs();
    const { container, unmount } = render(
      <MachineTerminalSession
        machine={makeMachine('srv-legacy', {
          capabilities: [MACHINE_TERMINAL_CAPABILITY],
        })}
        shell="default"
        isActive={true}
        isMobile={false}
        recoveryKey="tab-legacy"
        authUserId={null}
        wsFactory={() => ws as unknown as WsClient}
        onShellChange={vi.fn()}
      />,
    );

    const sessionKey = container.querySelector('[data-testid="mock-mt-term"]')?.getAttribute('data-session-name')!;
    const tid = sessionKey.split(':').pop()!;
    act(() => {
      capturedTerminalProps.get(sessionKey)?.transport?.onReady?.({ cols: 80, rows: 24 });
      ws.emit(tid, { type: MACHINE_TERMINAL_MSG.OPENED, terminalId: tid, shell: 'bash', cols: 80, rows: 24, resumable: false });
    });

    // REWORK P0-6: Real browser sequence: beforeunload -> pagehide(persisted=true) -> pageshow must NOT close PTY
    act(() => { window.dispatchEvent(new Event('beforeunload')); });
    const bfEvent = new Event('pagehide');
    Object.defineProperty(bfEvent, 'persisted', { value: true });
    act(() => { window.dispatchEvent(bfEvent); });
    act(() => { window.dispatchEvent(new Event('pageshow')); });
    expect(ws.closeMachineTerminal).not.toHaveBeenCalled();

    // Real unload: beforeunload -> pagehide(persisted=false) -> unmount sends window_closed exactly once
    act(() => { window.dispatchEvent(new Event('beforeunload')); });
    const unloadEvent = new Event('pagehide');
    Object.defineProperty(unloadEvent, 'persisted', { value: false });
    act(() => { window.dispatchEvent(unloadEvent); });
    unmount();

    expect(ws.closeMachineTerminal).toHaveBeenCalledTimes(1);
    expect(ws.closeMachineTerminal).toHaveBeenCalledWith(tid, 'window_closed');
  });

  it('MT-P2-2 & MT-P2-4: passes desktopPasteShortcut={!isMobile && !readOnly} and gates requestSnapshot on isActive', () => {
    const ws = makeFakeWs();
    const wsFactory = () => ws as unknown as WsClient;
    const machine = makeMachine('srv-snap');
    const view = render(
      <MachineTerminalSession
        machine={machine}
        shell="default"
        isActive={false}
        isMobile={false}
        recoveryKey="tab-snap"
        authUserId={null}
        wsFactory={wsFactory}
        onShellChange={vi.fn()}
      />,
    );

    const sessionKey = view.container.querySelector('[data-testid="mock-mt-term"]')?.getAttribute('data-session-name')!;
    const tid = sessionKey.split(':').pop()!;
    act(() => {
      capturedTerminalProps.get(sessionKey)?.transport?.onReady?.({ cols: 80, rows: 24 });
      ws.emit(tid, { type: MACHINE_TERMINAL_MSG.OPENED, terminalId: tid, shell: 'bash', cols: 80, rows: 24, resumable: true, sessionId: 's1' });
    });

    // Hidden tab: requestSnapshot must be suppressed
    ws.attachMachineTerminal.mockClear();
    act(() => {
      capturedTerminalProps.get(sessionKey)?.transport?.requestSnapshot?.();
    });
    expect(ws.attachMachineTerminal).not.toHaveBeenCalled();

    // Become active: desktopPasteShortcut is true when open & desktop, and requestSnapshot fires
    view.rerender(
      <MachineTerminalSession
        machine={machine}
        shell="default"
        isActive={true}
        isMobile={false}
        recoveryKey="tab-snap"
        authUserId={null}
        wsFactory={wsFactory}
        onShellChange={vi.fn()}
      />,
    );
    expect(view.container.querySelector('[data-testid="mock-mt-term"]')?.getAttribute('data-desktop-paste')).toBe('true');
    act(() => {
      capturedTerminalProps.get(sessionKey)?.transport?.requestSnapshot?.();
    });
    expect(ws.attachMachineTerminal).toHaveBeenCalledTimes(1);
  });
});
