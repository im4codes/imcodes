/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_MSG,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
  encodeMachineTerminalBytes,
  type MachineTerminalDaemonMessage,
} from '@shared/machine-terminal.js';
import type { MachineListItem } from '../../src/api/machines.js';
import type { TerminalTransport } from '../../src/components/TerminalView.js';
import {
  readMachineTerminalRecoveryClue,
  readPendingMachineTerminalCloses,
  resolveMachineTerminalAccountScope,
  writeMachineTerminalRecoveryClue,
} from '../../src/controlled-node-terminal.js';
import { clearPendingMachineTerminalCloseDeliverers } from '../../src/machine-terminal-close-deliverer.js';

let mockIsMobile = false;
let mockPopupResult: Window | null = {} as Window;
const capturedTransports: Array<{
  sessionName: string;
  transport?: TerminalTransport;
  mobileInput?: boolean;
  onMobileTap?: () => void;
  readOnly?: boolean;
  fitSpy?: ReturnType<typeof vi.fn>;
  focusSpy?: ReturnType<typeof vi.fn>;
}> = [];
const openedWindows: Array<{ serverId: string; shell?: string; accountUserId?: string | null }> = [];
const listControllableMachinesMock = vi.fn();

vi.mock('../../src/api/machines.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/api/machines.js')>(
    '../../src/api/machines.js',
  );
  return {
    ...actual,
    listControllableMachines: (...args: unknown[]) => listControllableMachinesMock(...args),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const raw = (opts?.defaultValue as string) ?? key;
      if (!opts) return raw;
      return raw.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(opts[name] ?? ''));
    },
  }),
}));

vi.mock('../../src/mobile-device.js', () => ({
  isMobileDevice: () => mockIsMobile,
  subscribeDeviceLayoutChange: () => () => {},
}));

vi.mock('../../src/machine-terminal-window.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/machine-terminal-window.js')>(
    '../../src/machine-terminal-window.js',
  );
  return {
    ...actual,
    openMachineTerminalWindow: (serverId: string, options?: { shell?: string; accountUserId?: string | null }) => {
      openedWindows.push({ serverId, shell: options?.shell, accountUserId: options?.accountUserId });
      return mockPopupResult;
    },
  };
});

vi.mock('../../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({
    title,
    children,
    onClose,
    onMinimize,
  }: {
    title: string;
    children: unknown;
    onClose: () => void;
    onMinimize?: (e: MouseEvent) => void;
  }) => (
    <div class="floating-panel" data-testid="floating-panel" data-title={title}>
      <button type="button" data-testid="floating-panel-minimize" onClick={onMinimize ?? onClose}>minimize</button>
      <button type="button" data-testid="floating-panel-close" onClick={onClose}>close</button>
      {children}
    </div>
  ),
}));

vi.mock('../../src/components/TerminalView.js', async () => {
  const hooks = await import('preact/hooks');
  return {
    TerminalView: (props: {
      sessionName: string;
      transport?: TerminalTransport;
      mobileInput?: boolean;
      onMobileTap?: () => void;
      readOnly?: boolean;
      onFocusFn?: (fn: () => void) => void;
      onFitFn?: (fn: () => void) => void;
    }) => {
      const receivedRef = hooks.useRef<string[]>([]);
      const [, setTick] = hooks.useState(0);
      const fitSpyRef = hooks.useRef<ReturnType<typeof vi.fn> | null>(null);
      const focusSpyRef = hooks.useRef<ReturnType<typeof vi.fn> | null>(null);
      if (!fitSpyRef.current) fitSpyRef.current = vi.fn();
      if (!focusSpyRef.current) focusSpyRef.current = vi.fn();
      capturedTransports.push({
        ...props,
        fitSpy: fitSpyRef.current,
        focusSpy: focusSpyRef.current,
      });
      hooks.useEffect(() => {
        props.onFocusFn?.(focusSpyRef.current!);
        props.onFitFn?.(fitSpyRef.current!);
        const unsub = props.transport?.onRawOutput((bytes) => {
          receivedRef.current.push(new TextDecoder().decode(bytes));
          setTick((n) => n + 1);
        });
        const unsubReplay = props.transport?.onRawReplay?.((bytes) => {
          receivedRef.current = [`[REPLAY]${new TextDecoder().decode(bytes)}`];
          setTick((n) => n + 1);
        });
        props.transport?.onReady?.({ cols: 110, rows: 32 });
        return () => {
          unsub?.();
          unsubReplay?.();
        };
      }, [props.sessionName]); // eslint-disable-line react-hooks/exhaustive-deps
      return (
        <div
          data-testid={`mock-terminal-view-${props.sessionName}`}
          data-mobile-input={String(Boolean(props.mobileInput))}
          data-has-mobile-tap={String(Boolean(props.onMobileTap))}
          data-readonly={String(Boolean(props.readOnly))}
          onClick={() => props.onMobileTap?.()}
        >
          {receivedRef.current.join('')}
        </div>
      );
    },
  };
});

import {
  MACHINE_TERMINAL_RECOVERY_STABLE_MS,
  MachineTerminalPanel,
  type MachineTerminalTab,
} from '../../src/components/MachineTerminalPanel.js';
import { RemoteDesktopMinimizedDock } from '../../src/components/RemoteDesktopMinimizedDock.js';
import { MachineTerminalStandalone } from '../../src/components/MachineTerminalStandalone.js';
import type { WsClient } from '../../src/ws-client.js';

function createFakeWs() {
  let connected = false;
  const eventHandlers = new Map<string, Set<(msg: MachineTerminalDaemonMessage) => void>>();
  const sessionHandlers = new Set<(msg: { type: string; event?: string; reason?: string }) => void>();

  const ws = {
    get connected() {
      return connected;
    },
    connect: vi.fn(() => {
      connected = true;
      for (const h of sessionHandlers) {
        h({ type: 'session.event', event: 'connected' });
      }
    }),
    disconnect: vi.fn(() => {
      connected = false;
    }),
    openMachineTerminal: vi.fn(() => connected),
    attachMachineTerminal: vi.fn(() => connected),
    sendMachineTerminalInput: vi.fn(() => connected),
    sendMachineTerminalResize: vi.fn(),
    closeMachineTerminal: vi.fn(() => connected),
    onMachineTerminalEvent: vi.fn((terminalId: string, handler: (msg: MachineTerminalDaemonMessage) => void) => {
      let set = eventHandlers.get(terminalId);
      if (!set) {
        set = new Set();
        eventHandlers.set(terminalId, set);
      }
      set.add(handler);
      return () => {
        eventHandlers.get(terminalId)?.delete(handler);
      };
    }),
    onSessionMessage: vi.fn((_session: string, handler: (msg: { type: string; event?: string; reason?: string }) => void) => {
      sessionHandlers.add(handler);
      return () => {
        sessionHandlers.delete(handler);
      };
    }),
    emitMachineEvent: (terminalId: string, msg: MachineTerminalDaemonMessage) => {
      for (const h of eventHandlers.get(terminalId) ?? []) h(msg);
    },
    emitSessionEvent: (msg: { type: string; event?: string; reason?: string }) => {
      for (const h of sessionHandlers) h(msg);
    },
  };
  return ws;
}

function makeMachine(serverId: string, displayName = 'Linux Build Box'): MachineListItem {
  return {
    serverId,
    displayName,
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: [MACHINE_TERMINAL_CAPABILITY],
    os: 'linux',
    lastSeen: null,
  };
}

describe('MachineTerminalPanel', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockIsMobile = false;
    mockPopupResult = {} as Window;
    capturedTransports.length = 0;
    openedWindows.length = 0;
    listControllableMachinesMock.mockReset();
  });

  afterEach(() => {
    clearPendingMachineTerminalCloseDeliverers();
    vi.useRealTimers();
    cleanup();
    document.getElementById('splash')?.remove();
    vi.restoreAllMocks();
  });

  it('opens PTY on connect, decodes output, handles exit/reconnect, shell switch, pop-out, and closes cleanly', async () => {
    const fakeWs = createFakeWs();
    const tabs: MachineTerminalTab[] = [
      { tabId: 'tab-1', machine: makeMachine('srv-linux'), shell: 'default' },
    ];
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onChangeShell = vi.fn();
    const onClosePanel = vi.fn();

    const { rerender, unmount } = render(
      <MachineTerminalPanel
        tabs={tabs}
        activeTabId="tab-1"
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onChangeShell={onChangeShell}
        onClosePanel={onClosePanel}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    const openCall = fakeWs.openMachineTerminal.mock.calls[0][0] as {
      terminalId: string;
      cols: number;
      rows: number;
      shell?: string;
    };
    expect(openCall.cols).toBe(110);
    expect(openCall.rows).toBe(32);
    expect(openCall.shell).toBe('default');

    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 4242,
      });
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OUTPUT,
        terminalId: openCall.terminalId,
        data: encodeMachineTerminalBytes('hello world\n'),
        seq: 1,
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/bash · PID 4242');
    });
    expect(screen.getByTestId(`mock-terminal-view-machine:srv-linux:${openCall.terminalId}`).textContent).toContain('hello world');
    expect(screen.queryByTestId('machine-terminal-quick-keys')).toBeNull();
    expect(screen.getByTestId(`mock-terminal-view-machine:srv-linux:${openCall.terminalId}`).getAttribute('data-has-mobile-tap')).toBe('false');

    // Input & resize flow through transport
    const latestTransport = capturedTransports[capturedTransports.length - 1]!.transport!;
    latestTransport.sendInput('ls -la\n');
    expect(fakeWs.sendMachineTerminalInput).toHaveBeenCalledWith(openCall.terminalId, 'ls -la\n');
    latestTransport.sendResize(132, 45);
    expect(fakeWs.sendMachineTerminalResize).toHaveBeenCalledWith(openCall.terminalId, 132, 45);

    // Pop-out opens standalone window & closes in-app tab
    fireEvent.click(screen.getByTestId('machine-terminal-popout-btn'));
    expect(openedWindows).toEqual([{ serverId: 'srv-linux', shell: 'default', accountUserId: null }]);
    expect(onCloseTab).toHaveBeenCalledWith('tab-1');

    // Exit switches view to readOnly with exit banner, then Reconnect opens a new terminalId
    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: openCall.terminalId,
        exitCode: 0,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-banner').textContent).toContain('Process exited with code 0.');
    });
    const lastCaptured = capturedTransports[capturedTransports.length - 1]!;
    expect(lastCaptured.readOnly).toBe(true);

    // Click Reconnect
    fireEvent.click(screen.getByTestId('machine-terminal-reconnect-btn'));
    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(2));
    const secondOpen = fakeWs.openMachineTerminal.mock.calls[1][0] as { terminalId: string };
    expect(secondOpen.terminalId).not.toBe(openCall.terminalId);
    expect(fakeWs.closeMachineTerminal).toHaveBeenCalledWith(openCall.terminalId, 'panel_closed');

    // Error state rendering
    act(() => {
      fakeWs.emitMachineEvent(secondOpen.terminalId, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: secondOpen.terminalId,
        code: MACHINE_TERMINAL_ERROR.BUSY,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-banner').textContent).toContain('Too many open terminal sessions');
    });

    // Shell change notifies parent, and rerender spawns fresh PTY cleanly
    fireEvent.change(screen.getByTestId('machine-terminal-shell-select'), { target: { value: 'zsh' } });
    expect(onChangeShell).toHaveBeenCalledWith('tab-1', 'zsh');
    rerender(
      <MachineTerminalPanel
        tabs={[{ ...tabs[0]!, shell: 'zsh' }]}
        activeTabId="tab-1"
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onChangeShell={onChangeShell}
        onClosePanel={onClosePanel}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(3));
    expect((fakeWs.openMachineTerminal.mock.calls[2][0] as { shell?: string }).shell).toBe('zsh');

    // Unmount closes PTY & disconnects WS
    unmount();
    expect(fakeWs.closeMachineTerminal).toHaveBeenCalled();
    expect(fakeWs.disconnect).toHaveBeenCalled();
  });

  it('renders mobile full-screen overlay with mobileInput and quick keys', async () => {
    mockIsMobile = true;
    const fakeWs = createFakeWs();
    const onClosePanel = vi.fn();

    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-m', machine: makeMachine('srv-win', 'Win Box'), shell: 'powershell' }]}
        activeTabId="tab-m"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={onClosePanel}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    const openCall = fakeWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string };
    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        shell: 'powershell',
        cols: 110,
        rows: 32,
      });
    });

    expect(screen.getByTestId('machine-terminal-mobile-overlay')).toBeTruthy();
    expect(screen.queryByTestId('machine-terminal-popout-btn')).toBeNull();
    const termView = screen.getByTestId(`mock-terminal-view-machine:srv-win:${openCall.terminalId}`);
    expect(termView.getAttribute('data-mobile-input')).toBe('false');
    expect(termView.getAttribute('data-has-mobile-tap')).toBe('true');

    const quickKeys = screen.getByTestId('machine-terminal-quick-keys');
    const pinnedActions = quickKeys.querySelector('.machine-terminal-quick-actions');
    const scrollKeys = quickKeys.querySelector('.machine-terminal-quick-keys-scroll');
    expect(pinnedActions).toBeTruthy();
    expect(scrollKeys).toBeTruthy();
    const pinnedBtns = Array.from(pinnedActions!.querySelectorAll('button'));
    expect(pinnedBtns[0]?.getAttribute('data-testid')).toBe('machine-terminal-virtual-keyboard-btn');
    expect(pinnedBtns[1]?.textContent).toBe('Paste');
    fireEvent.click(Array.from(quickKeys.querySelectorAll('button')).find((b) => b.textContent === 'Ctrl+C')!);
    expect(fakeWs.sendMachineTerminalInput).toHaveBeenCalledWith(openCall.terminalId, '\x03');

    fireEvent.click(screen.getByTestId('machine-terminal-mobile-close'));
    expect(onClosePanel).toHaveBeenCalled();
  });

  it('blocks input and buffers resize until OPENED, flushes latest resize on OPENED, and stops cleanly on stream truncation or auth failure', async () => {
    const fakeWs = createFakeWs();
    const onCloseTab = vi.fn();

    render(
      <MachineTerminalPanel
        tabs={[{
          tabId: 'tab-gate',
          machine: { ...makeMachine('srv-comp', 'Companion Box'), accountUserId: 'usr-comp-2' },
          shell: 'bash',
        }]}
        activeTabId="tab-gate"
        onSelectTab={vi.fn()}
        onCloseTab={onCloseTab}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    const openCall = fakeWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string };

    // Before OPENED: terminal is readOnly and sendInput is blocked
    const latestPreOpen = capturedTransports[capturedTransports.length - 1]!;
    expect(latestPreOpen.readOnly).toBe(true);
    latestPreOpen.transport!.sendInput('early-key\n');
    expect(fakeWs.sendMachineTerminalInput).not.toHaveBeenCalled();

    // Resize during authorizing is NOT sent prematurely
    latestPreOpen.transport!.sendResize(140, 44);
    expect(fakeWs.sendMachineTerminalResize).not.toHaveBeenCalled();

    // Once OPENED arrives with older dims (110x32), latest clamped dims (140x44) flush immediately and input unlocks
    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
      });
    });
    expect(fakeWs.sendMachineTerminalResize).toHaveBeenCalledWith(openCall.terminalId, 140, 44);
    await waitFor(() => {
      expect(capturedTransports[capturedTransports.length - 1]!.readOnly).toBe(false);
    });
    capturedTransports[capturedTransports.length - 1]!.transport!.sendInput('ready-cmd\n');
    expect(fakeWs.sendMachineTerminalInput).toHaveBeenCalledWith(openCall.terminalId, 'ready-cmd\n');

    // Blocked popup preserves running tab & PTY (no onCloseTab, no closeMachineTerminal)
    mockPopupResult = null;
    fireEvent.click(screen.getByTestId('machine-terminal-popout-btn'));
    expect(openedWindows).toEqual([{ serverId: 'srv-comp', shell: 'bash', accountUserId: 'usr-comp-2' }]);
    expect(onCloseTab).not.toHaveBeenCalled();
    expect(fakeWs.closeMachineTerminal).not.toHaveBeenCalled();

    // Stream truncation closes PTY synchronously and stops further output
    const staleGen1Transport = capturedTransports[capturedTransports.length - 1]!.transport!;
    act(() => {
      staleGen1Transport.onStreamTruncated?.('output_overflow');
    });
    expect(fakeWs.closeMachineTerminal).toHaveBeenCalledWith(openCall.terminalId, 'output_overflow');
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-banner')).toBeTruthy();
    });
    expect(capturedTransports[capturedTransports.length - 1]!.readOnly).toBe(true);

    // Reconnect after truncation starts a clean generation; stale gen1 callbacks are rejected
    fireEvent.click(screen.getByTestId('machine-terminal-reconnect-btn'));
    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(2));
    const gen2OpenCall = fakeWs.openMachineTerminal.mock.calls[1][0] as { terminalId: string };
    expect(gen2OpenCall.terminalId).not.toBe(openCall.terminalId);
    act(() => {
      fakeWs.emitMachineEvent(gen2OpenCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: gen2OpenCall.terminalId,
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
      });
    });
    await waitFor(() => {
      expect(capturedTransports[capturedTransports.length - 1]!.readOnly).toBe(false);
    });

    // Stale gen1 transport callbacks cannot input, resize, or truncate gen2
    fakeWs.sendMachineTerminalInput.mockClear();
    fakeWs.sendMachineTerminalResize.mockClear();
    fakeWs.closeMachineTerminal.mockClear();
    act(() => {
      staleGen1Transport.sendInput('stale-input');
      staleGen1Transport.sendResize(50, 10);
      staleGen1Transport.onStreamTruncated?.('stale_overflow');
    });
    expect(fakeWs.sendMachineTerminalInput).not.toHaveBeenCalled();
    expect(fakeWs.sendMachineTerminalResize).not.toHaveBeenCalled();
    expect(fakeWs.closeMachineTerminal).not.toHaveBeenCalled();
    expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/bash');

    // New generation remains writable and healthy
    act(() => {
      fakeWs.emitMachineEvent(gen2OpenCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OUTPUT,
        terminalId: gen2OpenCall.terminalId,
        data: encodeMachineTerminalBytes('gen2-ok'),
        seq: 1,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId(`mock-terminal-view-machine:srv-comp:${gen2OpenCall.terminalId}`).textContent).toContain('gen2-ok');
    });

    // Reconnect again and verify ws_auth_401 fails out of Connecting instead of hanging
    fireEvent.click(screen.getByTestId('machine-terminal-reconnect-btn'));
    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(3));
    act(() => {
      fakeWs.emitSessionEvent({ type: 'session.event', event: 'connect_error', reason: 'ws_auth_401' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Error');
    });
  });

  it('aborts startup cleanly on bounded timeout and keeps standalone MachineTerminalStandalone scoped to accountUserId', async () => {
    vi.useFakeTimers();
    const pendingWs = {
      connected: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
      openMachineTerminal: vi.fn(() => true),
      sendMachineTerminalInput: vi.fn(() => true),
      sendMachineTerminalResize: vi.fn(),
      closeMachineTerminal: vi.fn(() => true),
      onMachineTerminalEvent: vi.fn(() => () => {}),
      onSessionMessage: vi.fn(() => () => {}),
    };

    const { unmount } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-timeout', machine: makeMachine('srv-slow'), shell: 'default' }]}
        activeTabId="tab-timeout"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => pendingWs as unknown as WsClient}
      />,
    );

    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Connecting…');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_100);
    });
    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Error');
    expect(pendingWs.closeMachineTerminal).toHaveBeenCalled();
    unmount();

    vi.useRealTimers();

    // Standalone companion account keeps accountUserId scope end-to-end
    listControllableMachinesMock.mockResolvedValueOnce([
      { ...makeMachine('srv-comp-standalone', 'Companion Host'), accountUserId: 'usr-comp-77' },
    ]);
    render(
      <MachineTerminalStandalone
        serverId="srv-comp-standalone"
        initialShell="zsh"
        accountUserId="usr-comp-77"
      />,
    );
    await waitFor(() => expect(screen.getByTestId('machine-terminal-standalone')).toBeTruthy());
    expect(listControllableMachinesMock).toHaveBeenCalledWith({ accountUserId: 'usr-comp-77' });
    expect(screen.getByTestId('machine-terminal-standalone').textContent).toContain('Companion Host');

    cleanup();

    // Primary account lookup omits accountUserId
    listControllableMachinesMock.mockResolvedValueOnce([
      makeMachine('srv-primary-standalone', 'Primary Host'),
    ]);
    render(
      <MachineTerminalStandalone
        serverId="srv-primary-standalone"
        initialShell="default"
      />,
    );
    await waitFor(() => expect(screen.getByTestId('machine-terminal-standalone')).toBeTruthy());
    expect(listControllableMachinesMock).toHaveBeenLastCalledWith(undefined);
  });

  it('dismisses #splash immediately on MachineTerminalStandalone mount', async () => {
    const splash = document.createElement('div');
    splash.id = 'splash';
    splash.textContent = 'INITIALIZING';
    document.body.appendChild(splash);
    expect(document.getElementById('splash')).toBeTruthy();

    // Keep listControllableMachines pending to verify #splash is dismissed on first layout
    // before machine loading finishes (so loading/error UI is never covered by #splash).
    let resolveMachines: ((items: MachineListItem[]) => void) | null = null;
    listControllableMachinesMock.mockReturnValueOnce(
      new Promise<MachineListItem[]>((resolve) => {
        resolveMachines = resolve;
      }),
    );

    render(<MachineTerminalStandalone serverId="srv-splash" />);

    expect(document.getElementById('splash')).toBeNull();
    expect(screen.getByTestId('machine-terminal-standalone-loading')).toBeTruthy();

    await act(async () => {
      resolveMachines?.([makeMachine('srv-splash', 'Splash Check Host')]);
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-standalone')).toBeTruthy());
    expect(document.getElementById('splash')).toBeNull();
  });

  it('minimizes desktop terminal to a restorable dock chip while keeping PTY sessions alive and stacks alongside other minimized docks', async () => {
    const anchor = document.createElement('div');
    anchor.className = 'controlled-nodes-shortcut-group';
    anchor.getBoundingClientRect = () => ({
      x: 100,
      y: 10,
      left: 100,
      top: 10,
      right: 180,
      bottom: 34,
      width: 80,
      height: 24,
      toJSON: () => ({}),
    });
    document.body.appendChild(anchor);

    const fakeWs = createFakeWs();
    const wsFactory = () => fakeWs as unknown as WsClient;
    const tabs: MachineTerminalTab[] = [
      { tabId: 't-1', machine: makeMachine('srv-1', 'Alpha'), shell: 'default' },
      { tabId: 't-2', machine: makeMachine('srv-2', 'Beta'), shell: 'default' },
    ];
    const onClosePanel = vi.fn();
    const onMinimize = vi.fn();
    const onRestore = vi.fn();
    const onFocus = vi.fn();
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onChangeShell = vi.fn();

    try {
      // Render in the real app.tsx DOM order (MachineTerminalPanel BEFORE RemoteDesktopWorkspace):
      // remote desktop starts minimized (slot 0 -> 39px), then terminal minimizes AFTER it and takes slot 0 (39px),
      // pushing remote desktop down to slot 1 (67px) cleanly without overlap.
      const dummyOrigin = { current: null };
      const onRestoreRd = vi.fn();
      const view = render(
        <>
          <MachineTerminalPanel
            tabs={tabs}
            activeTabId="t-1"
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onChangeShell={onChangeShell}
            onClosePanel={onClosePanel}
            minimized={false}
            onMinimize={onMinimize}
            onRestore={onRestore}
            onFocus={onFocus}
            wsFactory={wsFactory}
          />
          <RemoteDesktopMinimizedDock
            originRef={dummyOrigin}
            label="Remote Desktop · 1"
            onRestore={onRestoreRd}
          />
        </>,
      );

      await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(2));

      const rdDock = () => Array.from(document.querySelectorAll('.remote-desktop-minimized-dock'))
        .find((el) => el.textContent === 'Remote Desktop · 1') as HTMLButtonElement;
      expect(parseFloat(rdDock().style.top)).toBe(39);

      fireEvent.click(screen.getByTestId('floating-panel-minimize'));
      expect(onMinimize).toHaveBeenCalledTimes(1);
      expect(onClosePanel).not.toHaveBeenCalled();
      expect(fakeWs.closeMachineTerminal).not.toHaveBeenCalled();

      view.rerender(
        <>
          <MachineTerminalPanel
            tabs={tabs}
            activeTabId="t-1"
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onChangeShell={onChangeShell}
            onClosePanel={onClosePanel}
            minimized={true}
            onMinimize={onMinimize}
            onRestore={onRestore}
            onFocus={onFocus}
            wsFactory={wsFactory}
          />
          <RemoteDesktopMinimizedDock
            originRef={dummyOrigin}
            label="Remote Desktop · 1"
            onRestore={onRestoreRd}
          />
        </>,
      );

      const shell = view.container.querySelector('.machine-terminal-floating-shell') as HTMLElement;
      expect(shell).toBeTruthy();
      expect(shell.style.display).toBe('none');
      expect(shell.getAttribute('aria-hidden')).toBe('true');
      expect(screen.getByTestId('machine-terminal-session-srv-1')).toBeTruthy();
      expect(screen.getByTestId('machine-terminal-session-srv-2')).toBeTruthy();
      expect(fakeWs.closeMachineTerminal).not.toHaveBeenCalled();

      const docks = Array.from(document.querySelectorAll('.remote-desktop-minimized-dock')) as HTMLButtonElement[];
      expect(docks).toHaveLength(2);
      const terminalDock = screen.getByRole('button', { name: 'Restore terminal (2)' }) as HTMLButtonElement;
      expect(terminalDock.textContent).toBe('Terminal · 2');
      // Terminal sits at slot 0 (39px), and pre-existing Remote Desktop restacked below it to slot 1 (67px)
      expect(parseFloat(terminalDock.style.top)).toBe(39);
      expect(parseFloat(rdDock().style.top)).toBe(67);

      fireEvent.click(rdDock());
      expect(onRestoreRd).toHaveBeenCalledTimes(1);
      fireEvent.click(terminalDock);
      expect(onRestore).toHaveBeenCalledTimes(1);
      expect(onFocus).toHaveBeenCalledTimes(1);

      // Restoring terminal closes the gap for Remote Desktop back to 39px
      view.rerender(
        <>
          <MachineTerminalPanel
            tabs={tabs}
            activeTabId="t-1"
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onChangeShell={onChangeShell}
            onClosePanel={onClosePanel}
            minimized={false}
            onMinimize={onMinimize}
            onRestore={onRestore}
            onFocus={onFocus}
            wsFactory={wsFactory}
          />
          <RemoteDesktopMinimizedDock
            originRef={dummyOrigin}
            label="Remote Desktop · 1"
            onRestore={onRestoreRd}
          />
        </>,
      );
      expect(parseFloat(rdDock().style.top)).toBe(39);

      // Mobile layout ignores minimized flag so mobile overlay stays visible without desktop dock
      mockIsMobile = true;
      view.rerender(
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="t-1"
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
          onChangeShell={onChangeShell}
          onClosePanel={onClosePanel}
          minimized={true}
          onMinimize={onMinimize}
          onRestore={onRestore}
          onFocus={onFocus}
          wsFactory={wsFactory}
        />,
      );
      expect(screen.getByTestId('machine-terminal-mobile-overlay')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Restore terminal (2)' })).toBeNull();
    } finally {
      anchor.remove();
    }
  });

  it('omits + button and single-tab desktop tabbar when onSelectMachine is omitted', () => {
    const fakeWs = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-compat', machine: makeMachine('srv-compat', 'Compat Host'), shell: 'default' }]}
        activeTabId="tab-compat"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    expect(screen.queryByTestId('machine-terminal-tabbar')).toBeNull();
    expect(screen.queryByTestId('machine-terminal-add')).toBeNull();
  });

  it('opens grouped ControlledNodeMachineMenu from +, disables ineligible nodes, selects eligible nodes, and closes cleanly', async () => {
    const fakeWs = createFakeWs();
    const onSelectMachine = vi.fn();

    const activeHost: MachineListItem = {
      ...makeMachine('srv-alpha', 'Alpha Node'),
      nodeId: 'cn_1111111111',
      teamIds: ['grp-prod'],
      teamNames: ['Prod'],
    };
    const eligibleOther: MachineListItem = {
      ...makeMachine('srv-beta', 'Beta Node'),
      nodeId: 'cn_2222222222',
      teamIds: ['grp-edge'],
      teamNames: ['Edge'],
    };
    const offlineHost: MachineListItem = {
      ...makeMachine('srv-offline', 'Offline Box'),
      nodeId: 'cn_3333333333',
      online: false,
      teamIds: ['grp-prod'],
      teamNames: ['Prod'],
    };
    const noCapHost: MachineListItem = {
      ...makeMachine('srv-nocap', 'Old Daemon Box'),
      nodeId: 'cn_4444444444',
      capabilities: [],
    };
    const viewerHost: MachineListItem = {
      ...makeMachine('srv-viewer', 'Viewer Box'),
      nodeId: 'cn_5555555555',
      accessRole: 'viewer',
    };

    listControllableMachinesMock.mockResolvedValue([
      activeHost,
      eligibleOther,
      offlineHost,
      noCapHost,
      viewerHost,
    ]);

    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-alpha', machine: activeHost, shell: 'default' }]}
        activeTabId="tab-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        onSelectMachine={onSelectMachine}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    // Tabbar renders even with a single tab when onSelectMachine is provided
    expect(screen.getByTestId('machine-terminal-tabbar')).toBeTruthy();
    const addBtn = screen.getByTestId('machine-terminal-add');
    expect(addBtn.getAttribute('aria-expanded')).toBe('false');

    // Clicking + opens ControlledNodeMachineMenu with groups and search
    fireEvent.click(addBtn);
    expect(addBtn.getAttribute('aria-expanded')).toBe('true');

    const menu = await screen.findByRole('menu');
    expect(menu.className).toContain('controlled-node-quick-menu');
    await waitFor(() => expect(screen.getByText('Beta Node')).toBeTruthy());

    // Group tabs & search exist inside the reused menu
    expect(screen.getByTestId('controlled-node-quick-group-grp-prod')).toBeTruthy();
    expect(screen.getByTestId('controlled-node-quick-group-grp-edge')).toBeTruthy();
    const searchInput = screen.getByPlaceholderText('controlled_nodes.search_placeholder');
    expect(searchInput).toBeTruthy();

    // Filter to Edge group and verify eligible selection
    fireEvent.click(screen.getByTestId('controlled-node-quick-group-grp-edge'));
    expect(screen.getByText('Beta Node')).toBeTruthy();
    expect(screen.queryByText('Offline Box')).toBeNull();

    // Search across groups under default Online filter hides Offline Box, while online ineligible rows are disabled with reason
    fireEvent.input(searchInput, { target: { value: 'Box' } });
    expect(screen.queryByText('Offline Box')).toBeNull();
    const noCapRow = screen.getByText('Old Daemon Box').closest('button[role="menuitem"]')!;
    const viewerRow = screen.getByText('Viewer Box').closest('button[role="menuitem"]')!;
    expect(noCapRow.getAttribute('aria-disabled')).toBe('true');
    expect(noCapRow.getAttribute('title')).toContain('machine.terminal.v1');
    expect(viewerRow.getAttribute('aria-disabled')).toBe('true');
    expect(viewerRow.getAttribute('title')).toContain('Viewers cannot open interactive terminals');

    // Switch status filter to All so Offline Box is listed and disabled with Offline reason
    fireEvent.click(screen.getByTestId('controlled-node-quick-status-all'));
    const offlineRow = screen.getByText('Offline Box').closest('button[role="menuitem"]')!;
    expect(offlineRow.getAttribute('aria-disabled')).toBe('true');
    expect(offlineRow.getAttribute('title')).toBe('Offline');

    // Clicking disabled rows does not fire onSelectMachine or close menu
    fireEvent.click(offlineRow);
    expect(onSelectMachine).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();

    // Clear search and select eligible Beta Node
    fireEvent.input(searchInput, { target: { value: '' } });
    const betaRow = screen.getByText('Beta Node').closest('button[role="menuitem"]')!;
    fireEvent.click(betaRow);
    expect(onSelectMachine).toHaveBeenCalledWith(eligibleOther);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(addBtn.getAttribute('aria-expanded')).toBe('false');

    // Desktop provides Open in window action in menu
    fireEvent.click(addBtn);
    await screen.findByRole('menu');
    const winButtons = screen.getAllByLabelText('remote_desktop.open_new_window');
    const betaWinBtn = winButtons.find((btn) => btn.getAttribute('aria-disabled') !== 'true')!;
    expect(betaWinBtn).toBeTruthy();
    fireEvent.click(betaWinBtn);
    expect(openedWindows).toContainEqual({ serverId: 'srv-beta', shell: undefined, accountUserId: null });
    expect(screen.queryByRole('menu')).toBeNull();

    // Open again and toggle close by clicking + again
    fireEvent.click(addBtn);
    await screen.findByRole('menu');
    fireEvent.click(addBtn);
    expect(screen.queryByRole('menu')).toBeNull();

    // Open again and close via Escape
    fireEvent.click(addBtn);
    await screen.findByRole('menu');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    // Open again and close via outside pointerdown
    fireEvent.click(addBtn);
    await screen.findByRole('menu');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders + alongside mobile close button and hides desktop pop-out action on mobile', async () => {
    mockIsMobile = true;
    const fakeWs = createFakeWs();
    const onSelectMachine = vi.fn();
    const mobileHost: MachineListItem = {
      ...makeMachine('srv-mob', 'Mobile Host'),
      nodeId: 'cn_6666666666',
    };
    listControllableMachinesMock.mockResolvedValue([mobileHost]);

    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-mob', machine: mobileHost, shell: 'default' }]}
        activeTabId="tab-mob"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        onSelectMachine={onSelectMachine}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    const overlay = screen.getByTestId('machine-terminal-mobile-overlay');
    expect(overlay).toBeTruthy();
    expect(screen.getByTestId('machine-terminal-add')).toBeTruthy();
    expect(screen.getByTestId('machine-terminal-mobile-close')).toBeTruthy();

    fireEvent.click(screen.getByTestId('machine-terminal-add'));
    await screen.findByRole('menu');
    expect(screen.queryByLabelText('remote_desktop.open_new_window')).toBeNull();
  });

  it('auto-reattaches resumable terminals across WS and daemon disconnects, preserves xterm, handles pagehide/reload clues, and isolates windows/accounts', async () => {
    window.name = '';
    window.sessionStorage.clear();
    const fakeWs = createFakeWs();
    const reattachMachine: MachineListItem = {
      ...makeMachine('srv-reattach', 'Reattach Box'),
      capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    };

    const { unmount } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-r1', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-r1"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => fakeWs as unknown as WsClient}
      />,
    );

    await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    const openCall = fakeWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string };
    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        sessionId: 'trm_persist_1',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 31337,
        resumable: true,
      });
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OUTPUT,
        terminalId: openCall.terminalId,
        data: encodeMachineTerminalBytes('first-line\n'),
        seq: 1,
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/bash · PID 31337');
    });

    // Browser pagehide (app background / reload) MUST NOT kill resumable PTY
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(fakeWs.closeMachineTerminal).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });

    // Browser WS disconnect -> status becomes reconnecting (NOT exited), xterm stays mounted
    act(() => {
      fakeWs.emitSessionEvent({ type: 'session.event', event: 'disconnected', reason: 'network_drop' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');
    });

    // Browser WS reconnects BEFORE daemon re-registers -> sends attach, gets TARGET_OFFLINE, stays reconnecting
    act(() => {
      fakeWs.connect();
    });
    await waitFor(() => expect(fakeWs.attachMachineTerminal).toHaveBeenCalledTimes(1));
    expect(fakeWs.attachMachineTerminal.mock.calls[0][0]).toMatchObject({
      terminalId: openCall.terminalId,
      sessionId: 'trm_persist_1',
      afterSeq: 1,
    });

    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: openCall.terminalId,
        code: MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
      });
    });
    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');

    // Daemon finishes re-registering (`daemon.reconnected`) -> automatically reattaches
    act(() => {
      fakeWs.emitSessionEvent({ type: 'daemon.reconnected' });
    });
    await waitFor(() => expect(fakeWs.attachMachineTerminal).toHaveBeenCalledTimes(2));

    act(() => {
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        sessionId: 'trm_persist_1',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 31337,
        resumable: true,
        resumed: true,
        replayMode: 'delta',
      });
      // Duplicate seq 1 must be ignored; seq 2 delivered cleanly
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OUTPUT,
        terminalId: openCall.terminalId,
        data: encodeMachineTerminalBytes('DUP_MUST_NOT_APPEAR'),
        seq: 1,
      });
      fakeWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OUTPUT,
        terminalId: openCall.terminalId,
        data: encodeMachineTerminalBytes('missed-while-offline\n'),
        seq: 2,
      });
    });
    const viewEl = screen.getByTestId(`mock-terminal-view-machine:srv-reattach:${openCall.terminalId}`);
    expect(viewEl.textContent).toContain('first-line');
    expect(viewEl.textContent).toContain('missed-while-offline');
    expect(viewEl.textContent).not.toContain('DUP_MUST_NOT_APPEAR');

    // Simulate actual page reload in SAME window & account: pagehide + unmount keeps sessionStorage clue
    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
    });
    unmount();
    expect(fakeWs.closeMachineTerminal).not.toHaveBeenCalled();

    const reloadWs = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-r1', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-r1"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => reloadWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(reloadWs.attachMachineTerminal).toHaveBeenCalledTimes(1));
    expect(reloadWs.openMachineTerminal).not.toHaveBeenCalled();
    expect(reloadWs.attachMachineTerminal.mock.calls[0][0]).toMatchObject({
      terminalId: openCall.terminalId,
      sessionId: 'trm_persist_1',
      afterSeq: 0,
    });

    // Snapshot reassembly across 2 chunks delivers to onRawReplay on reload
    act(() => {
      reloadWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        sessionId: 'trm_persist_1',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 31337,
        resumable: true,
        resumed: true,
        replayMode: 'snapshot',
        snapshotSeq: 4,
      });
      reloadWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.SNAPSHOT,
        terminalId: openCall.terminalId,
        seq: 4,
        chunkIndex: 0,
        totalChunks: 2,
        data: encodeMachineTerminalBytes('SNAP_A|'),
      });
      reloadWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.SNAPSHOT,
        terminalId: openCall.terminalId,
        seq: 4,
        chunkIndex: 1,
        totalChunks: 2,
        data: encodeMachineTerminalBytes('SNAP_B'),
      });
    });
    const reloadViewEl = screen.getByTestId(`mock-terminal-view-machine:srv-reattach:${openCall.terminalId}`);
    expect(reloadViewEl.textContent).toContain('[REPLAY]SNAP_A|SNAP_B');

    // Closing/unmounting reattachable panel (without pagehide) MUST detach cleanly without killing PTY,
    // keep the localStorage clue, and auto-reattach even after window.name reset or different tabId.
    const alphaScope = resolveMachineTerminalAccountScope(reattachMachine.accountUserId, 'usr-alpha');
    cleanup();
    expect(reloadWs.closeMachineTerminal).not.toHaveBeenCalled();
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach',
        accountScope: alphaScope,
        shell: 'default',
      })?.sessionId,
    ).toBe('trm_persist_1');

    // Reopen on fresh window & different tabId with same account -> auto-attaches to trm_persist_1
    window.name = '';
    const reopenWs = createFakeWs();
    const { rerender: rerenderReopen, unmount: unmountReopen } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-reopen-new', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-reopen-new"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => reopenWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(reopenWs.attachMachineTerminal).toHaveBeenCalledTimes(1));
    expect(reopenWs.openMachineTerminal).not.toHaveBeenCalled();
    expect(reopenWs.attachMachineTerminal.mock.calls[0][0]).toMatchObject({
      terminalId: openCall.terminalId,
      sessionId: 'trm_persist_1',
    });
    act(() => {
      reopenWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        sessionId: 'trm_persist_1',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 31337,
        resumable: true,
        resumed: true,
      });
    });

    // Switching shell to 'zsh' detaches 'default' without closing it and preserves 'default' clue
    rerenderReopen(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-reopen-new', machine: reattachMachine, shell: 'zsh' }]}
        activeTabId="tab-reopen-new"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => reopenWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(reopenWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    expect(reopenWs.closeMachineTerminal).not.toHaveBeenCalled();
    const zshOpenTid = (reopenWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;
    act(() => {
      reopenWs.emitMachineEvent(zshOpenTid, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: zshOpenTid,
        sessionId: 'trm_persist_zsh',
        shell: '/bin/zsh',
        cols: 110,
        rows: 32,
        pid: 31338,
        resumable: true,
      });
    });
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach',
        accountScope: alphaScope,
        shell: 'default',
      })?.sessionId,
    ).toBe('trm_persist_1');
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach',
        accountScope: alphaScope,
        shell: 'zsh',
      })?.sessionId,
    ).toBe('trm_persist_zsh');

    // Switch back to 'default' -> still reattaches 'trm_persist_1' without killing 'zsh'
    rerenderReopen(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-reopen-new', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-reopen-new"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => reopenWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(reopenWs.attachMachineTerminal).toHaveBeenCalledTimes(2));
    expect(reopenWs.closeMachineTerminal).not.toHaveBeenCalled();
    act(() => {
      reopenWs.emitMachineEvent(openCall.terminalId, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: openCall.terminalId,
        sessionId: 'trm_persist_1',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 31337,
        resumable: true,
        resumed: true,
      });
    });

    // Clicking "New session" button explicitly closes current PTY ('user_reset'),
    // clears 'default' clue (keeping 'zsh' untouched), and opens a brand new PTY.
    fireEvent.click(screen.getByTestId('machine-terminal-reset-btn'));
    await waitFor(() => expect(reopenWs.openMachineTerminal).toHaveBeenCalledTimes(2));
    expect(reopenWs.closeMachineTerminal).toHaveBeenCalledWith(openCall.terminalId, 'user_reset');
    const resetNewTid = (reopenWs.openMachineTerminal.mock.calls[1][0] as { terminalId: string }).terminalId;
    expect(resetNewTid).not.toBe(openCall.terminalId);
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach',
        accountScope: alphaScope,
        shell: 'default',
      }),
    ).toBeNull();
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach',
        accountScope: alphaScope,
        shell: 'zsh',
      })?.sessionId,
    ).toBe('trm_persist_zsh');
    unmountReopen();
    cleanup();

    // Different account must NOT pick up usr-alpha's reload clue; and legacy non-reattach node closes on unmount
    const otherAcctWs = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-r1', machine: reattachMachine, shell: 'zsh' }]}
        activeTabId="tab-r1"
        authUserId="usr-beta"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => otherAcctWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(otherAcctWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    expect(otherAcctWs.attachMachineTerminal).not.toHaveBeenCalled();
    cleanup();
    expect(otherAcctWs.closeMachineTerminal).not.toHaveBeenCalled();

    const legacyMachine = makeMachine('srv-legacy', 'Legacy Box');
    const legacyWs = createFakeWs();
    const { unmount: unmountLegacy } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-legacy', machine: legacyMachine, shell: 'default' }]}
        activeTabId="tab-legacy"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => legacyWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(legacyWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    const legacyTid = (legacyWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;
    unmountLegacy();
    expect(legacyWs.closeMachineTerminal).toHaveBeenCalledWith(legacyTid, 'panel_closed');

    // NOT_FOUND during initial attach clears stale clue and seamlessly opens a fresh PTY once;
    // a second NOT_FOUND falls through to Error state without infinite retry.
    const nfScope = resolveMachineTerminalAccountScope(reattachMachine.accountUserId, 'usr-alpha');
    writeMachineTerminalRecoveryClue('tab-nf', {
      terminalId: 'mt_expired_1',
      sessionId: 'trm_expired_1',
      shell: 'default',
      serverId: 'srv-reattach',
      accountScope: nfScope,
    });
    const nfWs = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-nf', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-nf"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => nfWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(nfWs.attachMachineTerminal).toHaveBeenCalledTimes(1));
    act(() => {
      nfWs.emitMachineEvent('mt_expired_1', {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: 'mt_expired_1',
        code: MACHINE_TERMINAL_ERROR.NOT_FOUND,
      });
    });
    await waitFor(() => expect(nfWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    expect(nfWs.closeMachineTerminal).not.toHaveBeenCalled();
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach',
        accountScope: nfScope,
        shell: 'default',
      }),
    ).toBeNull();
    const freshAfterNfTid = (nfWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;
    expect(freshAfterNfTid).not.toBe('mt_expired_1');

    act(() => {
      nfWs.emitMachineEvent(freshAfterNfTid, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: freshAfterNfTid,
        code: MACHINE_TERMINAL_ERROR.NOT_FOUND,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Error');
    });
    expect(nfWs.openMachineTerminal).toHaveBeenCalledTimes(1);
  });

  it('handles pre-OPENED disconnect, offline Reconnect click, legacy server downgrade, snapshot completion gate, backpressure retry, and offline explicit close persistence', async () => {
    window.name = '';
    window.sessionStorage.clear();
    const reattachMachine: MachineListItem = {
      ...makeMachine('srv-reattach-2', 'Reattach Box 2'),
      capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    };

    // 1. Pre-OPENED disconnect -> stays reconnecting; offline Reconnect click does NOT create new shell/generation; WS reconnect sends attach -> TARGET_OFFLINE -> daemon.reconnected -> OPENED -> offline explicit close persists & flushes
    const ws1 = createFakeWs();
    const { unmount: unmount1 } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-pending', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-pending"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => ws1 as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(ws1.openMachineTerminal).toHaveBeenCalledTimes(1));
    expect(ws1.openMachineTerminal.mock.calls[0][0]).toMatchObject({ resumable: true });
    const pendingTid = (ws1.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;

    // Disconnect BEFORE OPENED arrives
    act(() => {
      ws1.disconnect();
      ws1.emitSessionEvent({ type: 'session.event', event: 'disconnected', reason: 'drop_during_open' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');
    });

    // Clicking Reconnect while offline MUST NOT increment generation or call openMachineTerminal again; it wakes connect() -> sends ATTACH for original pendingTid!
    ws1.connect.mockImplementationOnce(() => {});
    act(() => {
      fireEvent.click(screen.getByTestId('machine-terminal-reconnect-btn'));
    });
    expect(ws1.openMachineTerminal).toHaveBeenCalledTimes(1);

    act(() => {
      ws1.connect();
    });
    await waitFor(() => expect(ws1.attachMachineTerminal).toHaveBeenCalledTimes(1));
    expect(ws1.attachMachineTerminal.mock.calls[0][0]).toMatchObject({ terminalId: pendingTid });

    // Early browser recovery gets TARGET_OFFLINE even before OPENED once completed -> stays reconnecting!
    act(() => {
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: pendingTid,
        code: MACHINE_TERMINAL_ERROR.TARGET_OFFLINE,
      });
    });
    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');

    // Daemon returns -> attach completes with snapshot -> stays Reconnecting… until ALL snapshot chunks arrive!
    act(() => {
      ws1.emitSessionEvent({ type: 'daemon.reconnected' });
    });
    await waitFor(() => expect(ws1.attachMachineTerminal).toHaveBeenCalledTimes(2));
    act(() => {
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: pendingTid,
        sessionId: 'trm_pending_ok',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 4242,
        resumable: true,
        resumed: true,
        replayMode: 'snapshot',
        snapshotSeq: 7,
      });
      // Only 1 of 2 chunks arrives -> MUST stay Reconnecting… (readOnly=true)
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.SNAPSHOT,
        terminalId: pendingTid,
        seq: 7,
        chunkIndex: 0,
        totalChunks: 2,
        data: encodeMachineTerminalBytes('PART1|'),
      });
    });
    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');
    expect(
      screen.getByTestId(`mock-terminal-view-machine:srv-reattach-2:${pendingTid}`).getAttribute('data-readonly'),
    ).toBe('true');

    // Backpressure interrupts snapshot mid-flight -> stays Reconnecting…, keeps session, retries with forceSnapshot!
    act(() => {
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: pendingTid,
        code: MACHINE_TERMINAL_ERROR.OUTPUT_BACKPRESSURE,
      });
    });
    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');
    act(() => {
      fireEvent.click(screen.getByTestId('machine-terminal-reconnect-btn'));
    });
    await waitFor(() => expect(ws1.attachMachineTerminal).toHaveBeenCalledTimes(3));
    expect(ws1.attachMachineTerminal.mock.calls[2][0]).toMatchObject({
      terminalId: pendingTid,
      sessionId: 'trm_pending_ok',
      forceSnapshot: true,
      afterSeq: 0,
    });

    act(() => {
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: pendingTid,
        sessionId: 'trm_pending_ok',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 4242,
        resumable: true,
        resumed: true,
        replayMode: 'snapshot',
        snapshotSeq: 7,
      });
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.SNAPSHOT,
        terminalId: pendingTid,
        seq: 7,
        chunkIndex: 0,
        totalChunks: 2,
        data: encodeMachineTerminalBytes('FULL_A|'),
      });
      ws1.emitMachineEvent(pendingTid, {
        type: MACHINE_TERMINAL_MSG.SNAPSHOT,
        terminalId: pendingTid,
        seq: 7,
        chunkIndex: 1,
        totalChunks: 2,
        data: encodeMachineTerminalBytes('FULL_B'),
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/bash · PID 4242');
    });
    const viewPending = screen.getByTestId(`mock-terminal-view-machine:srv-reattach-2:${pendingTid}`);
    expect(viewPending.getAttribute('data-readonly')).toBe('false');
    expect(viewPending.textContent).toContain('[REPLAY]FULL_A|FULL_B');

    // Explicit "New session" click while browser WS is offline -> records pending user_reset close and flushes CLOSE on next session mount;
    // unmounting the reattachable panel itself keeps session alive.
    act(() => {
      ws1.disconnect();
      ws1.connect.mockImplementation(() => {});
    });
    act(() => {
      fireEvent.click(screen.getByTestId('machine-terminal-reset-btn'));
    });
    unmount1();
    const wsAfterClose = createFakeWs();
    const { unmount: unmountAfterClose } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-pending-2', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-pending-2"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => wsAfterClose as unknown as WsClient}
      />,
    );
    await waitFor(() => {
      expect(wsAfterClose.closeMachineTerminal).toHaveBeenCalledWith('trm_pending_ok', 'user_reset');
    });
    unmountAfterClose();
    cleanup();

    // 2. Old server rejecting `OPEN { resumable: true }` with INVALID_REQUEST downgrades cleanly to legacy OPEN without resumable
    const oldServerWs = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-old-srv', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-old-srv"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => oldServerWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(oldServerWs.openMachineTerminal).toHaveBeenCalledTimes(1));
    const oldSrvTid = (oldServerWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;
    act(() => {
      oldServerWs.emitMachineEvent(oldSrvTid, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: oldSrvTid,
        code: MACHINE_TERMINAL_ERROR.INVALID_REQUEST,
        message: 'unexpected property in open',
      });
    });
    await waitFor(() => expect(oldServerWs.openMachineTerminal).toHaveBeenCalledTimes(2));
    expect((oldServerWs.openMachineTerminal.mock.calls[1][0] as { resumable?: boolean }).resumable).toBeUndefined();
    act(() => {
      oldServerWs.emitMachineEvent(oldSrvTid, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: oldSrvTid,
        shell: '/bin/sh',
        cols: 110,
        rows: 32,
        pid: 99,
      });
      oldServerWs.emitSessionEvent({ type: 'session.event', event: 'disconnected', reason: 'drop' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Session ended');
    });
    expect(oldServerWs.attachMachineTerminal).not.toHaveBeenCalled();
  });

  it('delivers persisted offline explicit close when network recovers without ever remounting MachineTerminalPanel', async () => {
    window.name = '';
    window.sessionStorage.clear();
    const reattachMachine: MachineListItem = {
      ...makeMachine('srv-unmount-deliver', 'Unmount Close Box'),
      capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    };

    const ws = createFakeWs();
    const { unmount } = render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'tab-offline-unmount', machine: reattachMachine, shell: 'default' }]}
        activeTabId="tab-offline-unmount"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => ws as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(ws.openMachineTerminal).toHaveBeenCalledTimes(1));
    const clientTid = (ws.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;

    act(() => {
      ws.emitMachineEvent(clientTid, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: clientTid,
        sessionId: 'trm_unmount_offline',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 7777,
        resumable: true,
        resumed: false,
      });
    });

    // Drop WS while offline, click explicit New session ("user_reset"), and unmount panel; never remount MachineTerminalPanel!
    const origConnect = ws.connect.getMockImplementation();
    act(() => {
      ws.disconnect();
      ws.connect.mockImplementation(() => {});
      ws.emitSessionEvent({ type: 'session.event', event: 'disconnected', reason: 'network_lost' });
    });
    act(() => {
      fireEvent.click(screen.getByTestId('machine-terminal-reset-btn'));
    });
    unmount();

    const accountScope = resolveMachineTerminalAccountScope(null, 'usr-alpha');
    expect(readPendingMachineTerminalCloses({
      serverId: 'srv-unmount-deliver',
      accountScope,
    })).toHaveLength(1);
    expect(ws.closeMachineTerminal).toHaveBeenCalledTimes(1); // called once on reset while offline -> returned false
    ws.closeMachineTerminal.mockClear();
    if (origConnect) {
      ws.connect.mockImplementation(origConnect);
    } else {
      ws.connect.mockRestore();
    }
    ws.connect.mockClear();
    ws.disconnect.mockClear();

    // Browser regains connectivity while terminal panel stays unmounted -> out-of-panel deliverer
    // reconnects, delivers CLOSE for the original daemon sessionId, clears storage, and tears down.
    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => {
      expect(ws.connect).toHaveBeenCalledTimes(1);
      expect(ws.closeMachineTerminal).toHaveBeenCalledWith('trm_unmount_offline', 'user_reset');
    });
    expect(readPendingMachineTerminalCloses({
      serverId: 'srv-unmount-deliver',
      accountScope,
    })).toEqual([]);
    expect(ws.disconnect).toHaveBeenCalledTimes(1);
  });

  it('auto-reopens a fresh PTY after OPENED->reconnect NOT_FOUND and resumable EXIT, and protects newer S2 clues from stale S1 NOT_FOUND across windows', async () => {
    const reattachMachine: MachineListItem = {
      ...makeMachine('srv-reattach-recover', 'Recover Box'),
      capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    };
    const scope = resolveMachineTerminalAccountScope(null, 'usr-alpha');

    // 1. OPENED(S1) -> disconnect -> reconnect ATTACH(S1) -> NOT_FOUND -> clears S1 and opens fresh S2 cleanly (no Error state)
    const ws1 = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'mterm:srv-reattach-recover', machine: reattachMachine, shell: 'default' }]}
        activeTabId="mterm:srv-reattach-recover"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => ws1 as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(ws1.openMachineTerminal).toHaveBeenCalledTimes(1));
    const tid1 = (ws1.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;

    act(() => {
      ws1.emitMachineEvent(tid1, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: tid1,
        sessionId: 'trm_s1_open',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 1001,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/bash · PID 1001'));

    act(() => {
      ws1.disconnect();
      ws1.emitSessionEvent({ type: 'session.event', event: 'disconnected', reason: 'host_reboot' });
    });
    expect(screen.getByTestId('machine-terminal-status').textContent).toBe('Reconnecting…');

    act(() => {
      ws1.connect();
    });
    await waitFor(() => expect(ws1.attachMachineTerminal).toHaveBeenCalledTimes(1));

    act(() => {
      ws1.emitMachineEvent(tid1, {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: tid1,
        code: MACHINE_TERMINAL_ERROR.NOT_FOUND,
      });
    });

    await waitFor(() => expect(ws1.openMachineTerminal).toHaveBeenCalledTimes(2));
    const tid2 = (ws1.openMachineTerminal.mock.calls[1][0] as { terminalId: string }).terminalId;
    expect(tid2).not.toBe(tid1);
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach-recover',
        accountScope: scope,
        shell: 'default',
      }),
    ).toBeNull();

    // 2. Receiving OPENED(S2) after recovery OPEN preserves openTried budget until stability;
    // immediate EXIT(S2) stops cleanly at Exited without triggering an infinite OPEN loop,
    // and explicit user Reconnect restores the budget and opens S3.
    act(() => {
      ws1.emitMachineEvent(tid2, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: tid2,
        sessionId: 'trm_s2_exit',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 1002,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('/bin/bash · PID 1002'));
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach-recover',
        accountScope: scope,
        shell: 'default',
      })?.sessionId,
    ).toBe('trm_s2_exit');

    act(() => {
      ws1.emitMachineEvent(tid2, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: tid2,
        exitCode: 0,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('Exited (0)'));
    expect(ws1.openMachineTerminal).toHaveBeenCalledTimes(2);
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach-recover',
        accountScope: scope,
        shell: 'default',
      }),
    ).toBeNull();

    // User clicks Reconnect -> budget restored, opens S3 cleanly
    fireEvent.click(screen.getByTestId('machine-terminal-reconnect-btn'));
    await waitFor(() => expect(ws1.openMachineTerminal).toHaveBeenCalledTimes(3));
    const tid3 = (ws1.openMachineTerminal.mock.calls[2][0] as { terminalId: string }).terminalId;
    expect(tid3).not.toBe(tid2);
    cleanup();

    // 3. Multi-window race counterexample: Window B starts with S1 and sends ATTACH(S1);
    // Window A overwrites shared clue with S2 before Window B's S1 NOT_FOUND arrives.
    // Window B MUST keep S2 in localStorage and attach to S2 instead of deleting S2 or calling OPEN.
    writeMachineTerminalRecoveryClue(undefined, {
      terminalId: 'mt_win_s1',
      sessionId: 'trm_win_s1',
      shell: 'default',
      serverId: 'srv-reattach-recover',
      accountScope: scope,
    });
    const winBWs = createFakeWs();
    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'mterm:srv-reattach-recover', machine: reattachMachine, shell: 'default' }]}
        activeTabId="mterm:srv-reattach-recover"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => winBWs as unknown as WsClient}
      />,
    );
    await waitFor(() => expect(winBWs.attachMachineTerminal).toHaveBeenCalledTimes(1));
    expect(winBWs.attachMachineTerminal.mock.calls[0][0]).toMatchObject({
      terminalId: 'mt_win_s1',
      sessionId: 'trm_win_s1',
    });

    // Window A resets and writes S2
    writeMachineTerminalRecoveryClue(undefined, {
      terminalId: 'mt_win_s2',
      sessionId: 'trm_win_s2',
      shell: 'default',
      serverId: 'srv-reattach-recover',
      accountScope: scope,
    });

    // Window B now receives stale NOT_FOUND for S1
    act(() => {
      winBWs.emitMachineEvent('mt_win_s1', {
        type: MACHINE_TERMINAL_MSG.ERROR,
        terminalId: 'mt_win_s1',
        code: MACHINE_TERMINAL_ERROR.NOT_FOUND,
      });
    });

    await waitFor(() => expect(winBWs.attachMachineTerminal).toHaveBeenCalledTimes(2));
    expect(winBWs.openMachineTerminal).not.toHaveBeenCalled();
    expect(winBWs.attachMachineTerminal.mock.calls[1][0]).toMatchObject({
      terminalId: 'mt_win_s2',
      sessionId: 'trm_win_s2',
    });
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach-recover',
        accountScope: scope,
        shell: 'default',
      })?.sessionId,
    ).toBe('trm_win_s2');
  });

  it('bounds immediate startup-exit loop across OPENED(S1)->EXIT->OPENED(S2)->EXIT and restores budget after stability window', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reattachMachine: MachineListItem = {
      ...makeMachine('srv-reattach-loop-guard', 'Loop Guard Box'),
      capabilities: [MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY],
    };
    const scope = resolveMachineTerminalAccountScope(null, 'usr-alpha');
    const ws = createFakeWs();

    render(
      <MachineTerminalPanel
        tabs={[{ tabId: 'mterm:srv-reattach-loop-guard', machine: reattachMachine, shell: 'default' }]}
        activeTabId="mterm:srv-reattach-loop-guard"
        authUserId="usr-alpha"
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onChangeShell={vi.fn()}
        onClosePanel={vi.fn()}
        wsFactory={() => ws as unknown as WsClient}
      />,
    );

    await waitFor(() => expect(ws.openMachineTerminal).toHaveBeenCalledTimes(1));
    const tid1 = (ws.openMachineTerminal.mock.calls[0][0] as { terminalId: string }).terminalId;

    // S1 opens then exits -> auto-opens S2 once
    act(() => {
      ws.emitMachineEvent(tid1, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: tid1,
        sessionId: 'trm_loop_s1',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 2001,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('PID 2001'));

    act(() => {
      ws.emitMachineEvent(tid1, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: tid1,
        exitCode: 1,
      });
    });
    await waitFor(() => expect(ws.openMachineTerminal).toHaveBeenCalledTimes(2));
    const tid2 = (ws.openMachineTerminal.mock.calls[1][0] as { terminalId: string }).terminalId;
    expect(tid2).not.toBe(tid1);

    // S2 sends OPENED then immediately EXIT (e.g. broken shell startup script) -> MUST NOT open a 3rd PTY
    act(() => {
      ws.emitMachineEvent(tid2, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: tid2,
        sessionId: 'trm_loop_s2',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 2002,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('PID 2002'));

    act(() => {
      ws.emitMachineEvent(tid2, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: tid2,
        exitCode: 1,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('Exited (1)'));
    expect(ws.openMachineTerminal).toHaveBeenCalledTimes(2);
    expect(
      readMachineTerminalRecoveryClue({
        serverId: 'srv-reattach-loop-guard',
        accountScope: scope,
        shell: 'default',
      }),
    ).toBeNull();

    // User clicks New session -> opens S3; once S3 stays open past stability window, budget is restored
    fireEvent.click(screen.getByTestId('machine-terminal-reset-btn'));
    await waitFor(() => expect(ws.openMachineTerminal).toHaveBeenCalledTimes(3));
    const tid3 = (ws.openMachineTerminal.mock.calls[2][0] as { terminalId: string }).terminalId;

    act(() => {
      ws.emitMachineEvent(tid3, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: tid3,
        sessionId: 'trm_loop_s3',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 2003,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('PID 2003'));

    // First exit on S3 consumes budget (S3 -> S4)
    act(() => {
      ws.emitMachineEvent(tid3, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: tid3,
        exitCode: 0,
      });
    });
    await waitFor(() => expect(ws.openMachineTerminal).toHaveBeenCalledTimes(4));
    const tid4 = (ws.openMachineTerminal.mock.calls[3][0] as { terminalId: string }).terminalId;

    act(() => {
      ws.emitMachineEvent(tid4, {
        type: MACHINE_TERMINAL_MSG.OPENED,
        terminalId: tid4,
        sessionId: 'trm_loop_s4',
        shell: '/bin/bash',
        cols: 110,
        rows: 32,
        pid: 2004,
        resumable: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId('machine-terminal-status').textContent).toContain('PID 2004'));

    // S4 stays open past MACHINE_TERMINAL_RECOVERY_STABLE_MS -> budget restored -> subsequent EXIT auto-opens S5
    act(() => {
      vi.advanceTimersByTime(MACHINE_TERMINAL_RECOVERY_STABLE_MS);
    });
    act(() => {
      ws.emitMachineEvent(tid4, {
        type: MACHINE_TERMINAL_MSG.EXIT,
        terminalId: tid4,
        exitCode: 0,
      });
    });
    await waitFor(() => expect(ws.openMachineTerminal).toHaveBeenCalledTimes(5));
  });

  it('reuses MobileComputerKeyboard on mobile with IME editing keys, fitTerminal refit, readOnly auto-close, platform labels, and per-tab isolation', async () => {
    mockIsMobile = true;
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn() as unknown as typeof window.cancelAnimationFrame;

    const fakeWs = createFakeWs();
    try {
      const darwinMachine: MachineListItem = { ...makeMachine('srv-mac', 'Mac Box'), os: 'darwin' };
      const freebsdMachine: MachineListItem = { ...makeMachine('srv-bsd', 'BSD Box'), os: 'freebsd' };

      const tabs: MachineTerminalTab[] = [
        { tabId: 'tab-mac', machine: darwinMachine, shell: 'zsh' },
        { tabId: 'tab-bsd', machine: freebsdMachine, shell: 'sh' },
      ];

      const stableWsFactory = () => fakeWs as unknown as WsClient;
      const noop = vi.fn();
      const view = render(
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="tab-mac"
          onSelectTab={noop}
          onCloseTab={noop}
          onChangeShell={noop}
          onClosePanel={noop}
          wsFactory={stableWsFactory}
        />,
      );

      await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(2));
      const openCalls = fakeWs.openMachineTerminal.mock.calls.map((c) => c[0] as { terminalId: string });
      const [macCall, bsdCall] = openCalls as [{ terminalId: string }, { terminalId: string }];

      // Before OPENED (readOnly=true): virtual keyboard toggle is disabled, quick-key scroll strip is NOT rendered, and tap cannot open
      const macSessionEl = screen.getByTestId('machine-terminal-session-srv-mac');
      expect(macSessionEl.querySelector('.machine-terminal-quick-keys-scroll')).toBeNull();
      expect(Array.from(macSessionEl.querySelectorAll('button')).some((b) => b.textContent === 'Esc')).toBe(false);
      const toggleBtnsPre = screen.getAllByTestId('machine-terminal-virtual-keyboard-btn') as HTMLButtonElement[];
      expect(toggleBtnsPre[0]!.disabled).toBe(true);
      const macTermPre = screen.getByTestId(`mock-terminal-view-machine:srv-mac:${macCall.terminalId}`);
      expect(macTermPre.getAttribute('data-mobile-input')).toBe('false');
      expect(macTermPre.getAttribute('data-has-mobile-tap')).toBe('false');
      fireEvent.click(toggleBtnsPre[0]!);
      fireEvent.click(macTermPre);
      expect(view.container.querySelector('.machine-terminal-mobile-keyboard')).toBeNull();

      act(() => {
        fakeWs.emitMachineEvent(macCall.terminalId, {
          type: MACHINE_TERMINAL_MSG.OPENED,
          terminalId: macCall.terminalId,
          shell: 'zsh',
          cols: 110,
          rows: 32,
        });
        fakeWs.emitMachineEvent(bsdCall.terminalId, {
          type: MACHINE_TERMINAL_MSG.OPENED,
          terminalId: bsdCall.terminalId,
          shell: 'sh',
          cols: 110,
          rows: 32,
        });
      });

      const macTermView = screen.getByTestId(`mock-terminal-view-machine:srv-mac:${macCall.terminalId}`);
      expect(macSessionEl.querySelector('.machine-terminal-quick-keys-scroll')).toBeTruthy();
      expect(Array.from(macSessionEl.querySelectorAll('button')).some((b) => b.textContent === 'Esc')).toBe(true);
      expect(macTermView.getAttribute('data-mobile-input')).toBe('false');
      expect(macTermView.getAttribute('data-has-mobile-tap')).toBe('true');

      const macKbToggle = macSessionEl.querySelector('[data-testid="machine-terminal-virtual-keyboard-btn"]') as HTMLButtonElement;
      expect(macKbToggle.disabled).toBe(false);
      expect(macKbToggle.getAttribute('aria-expanded')).toBe('false');

      const macCaptured = [...capturedTransports].reverse().find((c) => c.sessionName === `machine:srv-mac:${macCall.terminalId}`)!;
      const fitSpy = macCaptured.fitSpy!;
      const focusSpy = macCaptured.focusSpy!;
      fitSpy.mockClear();
      focusSpy.mockClear();

      // Tapping quick key on mobile sends input without calling xterm focus (avoids opening raw OS keyboard)
      fireEvent.click(Array.from(macSessionEl.querySelectorAll('button')).find((b) => b.textContent === 'Esc')!);
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenCalledWith(macCall.terminalId, '\x1b');
      expect(focusSpy).not.toHaveBeenCalled();
      fakeWs.sendMachineTerminalInput.mockClear();

      // Tapping terminal viewport on mobile opens MobileComputerKeyboard and clears onMobileTap while open
      act(() => {
        fireEvent.click(macTermView);
      });
      expect(macKbToggle.getAttribute('aria-expanded')).toBe('true');
      expect(macKbToggle.classList.contains('is-active')).toBe(true);
      expect(macTermView.getAttribute('data-mobile-input')).toBe('false');
      expect(macTermView.getAttribute('data-has-mobile-tap')).toBe('false');
      expect(macSessionEl.querySelectorAll('.machine-terminal-quick-btn').length).toBe(2); // ⌨ + Paste only
      expect(focusSpy).not.toHaveBeenCalled();

      // Tapping terminal while MobileComputerKeyboard is already open does not close or re-trigger it
      fireEvent.click(macTermView);
      expect(macSessionEl.querySelector('.machine-terminal-mobile-keyboard')).not.toBeNull();

      // Close via toggle then verify button re-opens too
      act(() => {
        macKbToggle.click();
      });
      expect(macSessionEl.querySelector('.machine-terminal-mobile-keyboard')).toBeNull();
      expect(macTermView.getAttribute('data-has-mobile-tap')).toBe('true');

      // Open virtual keyboard via toggle -> mobileInput stays false, redundant quick keys hide (⌨ & Paste stay), fitTerminal runs
      act(() => {
        macKbToggle.click();
      });
      expect(macKbToggle.getAttribute('aria-expanded')).toBe('true');
      expect(macKbToggle.classList.contains('is-active')).toBe(true);
      expect(macTermView.getAttribute('data-mobile-input')).toBe('false');
      expect(macTermView.getAttribute('data-has-mobile-tap')).toBe('false');
      expect(macSessionEl.querySelectorAll('.machine-terminal-quick-btn').length).toBe(2); // ⌨ + Paste only

      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(16);
      });
      expect(fitSpy).toHaveBeenCalled();

      const kbRoot = macSessionEl.querySelector('.machine-terminal-mobile-keyboard.remote-desktop-mobile-keyboard') as HTMLElement;
      expect(kbRoot).not.toBeNull();

      const kbButton = (label: string) => Array.from(kbRoot.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === label || b.lastChild?.textContent === label,
      )!;

      // Darwin machine maps to macOS keyboard modifier label `CMD`
      expect(kbButton('CMD')).toBeTruthy();

      // Send Ctrl+C, Tab, F1 without stealing focus back to xterm
      act(() => { kbButton('CTRL').click(); });
      expect(kbButton('CTRL').getAttribute('data-modifier-state')).toBe('oneshot');
      act(() => { kbButton('c').click(); });
      act(() => { kbButton('Tab').click(); });
      act(() => { kbButton('F1').click(); });
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(1, macCall.terminalId, '\x03');
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(2, macCall.terminalId, '\t');
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(3, macCall.terminalId, '\x1bOP');
      expect(focusSpy).not.toHaveBeenCalled();

      // Switch to IME tab and send text, Enter, Backspace, Delete (even with CTRL latched -> no Ctrl+Backspace leak)
      act(() => { kbButton('CTRL').click(); });
      const imeTab = Array.from(kbRoot.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (b) => b.textContent === 'remote_desktop.mobile_keyboard_tab_ime',
      )!;
      act(() => { imeTab.click(); });
      const imeInput = kbRoot.querySelector('.remote-desktop-mobile-hidden-input') as HTMLTextAreaElement;
      fakeWs.sendMachineTerminalInput.mockClear();
      act(() => {
        imeInput.value = 'uname -a\n';
        fireEvent.input(imeInput);
        fireEvent.keyDown(imeInput, { key: 'Backspace', keyCode: 8 });
        fireEvent.keyDown(imeInput, { key: 'Enter', keyCode: 13 });
        fireEvent.keyDown(imeInput, { key: 'Delete', keyCode: 46 });
      });
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(1, macCall.terminalId, 'uname -a');
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(2, macCall.terminalId, '\r');
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(3, macCall.terminalId, '\x7f');
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(4, macCall.terminalId, '\r');
      expect(fakeWs.sendMachineTerminalInput).toHaveBeenNthCalledWith(5, macCall.terminalId, '\x1b[3~');

      // Switch to BSD tab (unknown platform -> WIN modifier, separate state, CTRL not leaked)
      view.rerender(
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="tab-bsd"
          onSelectTab={noop}
          onCloseTab={noop}
          onChangeShell={noop}
          onClosePanel={noop}
          wsFactory={stableWsFactory}
        />,
      );
      const bsdSessionEl = screen.getByTestId('machine-terminal-session-srv-bsd');
      expect(bsdSessionEl.querySelector('.machine-terminal-mobile-keyboard')).toBeNull();
      const bsdKbToggle = bsdSessionEl.querySelector('[data-testid="machine-terminal-virtual-keyboard-btn"]') as HTMLButtonElement;
      act(() => { bsdKbToggle.click(); });
      const bsdKbRoot = bsdSessionEl.querySelector('.machine-terminal-mobile-keyboard') as HTMLElement;
      expect(bsdKbRoot).not.toBeNull();
      const bsdBtn = (label: string) => Array.from(bsdKbRoot.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === label || b.lastChild?.textContent === label,
      )!;
      expect(bsdBtn('WIN')).toBeTruthy();
      expect(bsdBtn('CTRL').getAttribute('data-modifier-state')).toBeNull();

      // Exited / readOnly transition automatically closes MobileComputerKeyboard, hides quick-key scroll strip, and clears onMobileTap
      act(() => {
        fakeWs.emitMachineEvent(bsdCall.terminalId, {
          type: MACHINE_TERMINAL_MSG.EXIT,
          terminalId: bsdCall.terminalId,
          exitCode: 0,
        });
      });
      expect(bsdSessionEl.querySelector('.machine-terminal-mobile-keyboard')).toBeNull();
      expect(bsdSessionEl.querySelector('.machine-terminal-quick-keys-scroll')).toBeNull();
      expect(Array.from(bsdSessionEl.querySelectorAll('button')).some((b) => b.textContent === 'Esc')).toBe(false);
      expect(bsdKbToggle.disabled).toBe(true);
      const bsdTermExited = screen.getByTestId(`mock-terminal-view-machine:srv-bsd:${bsdCall.terminalId}`);
      expect(bsdTermExited.getAttribute('data-has-mobile-tap')).toBe('false');

      // Switching back to active Mac tab and closing virtual keyboard triggers refit & restores onMobileTap while keeping mobileInput=false
      view.rerender(
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="tab-mac"
          onSelectTab={noop}
          onCloseTab={noop}
          onChangeShell={noop}
          onClosePanel={noop}
          wsFactory={stableWsFactory}
        />,
      );
      fitSpy.mockClear();
      act(() => { macKbToggle.click(); });
      expect(macSessionEl.querySelector('.machine-terminal-mobile-keyboard')).toBeNull();
      expect(macTermView.getAttribute('data-mobile-input')).toBe('false');
      expect(macTermView.getAttribute('data-has-mobile-tap')).toBe('true');
      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(32);
      });
      expect(fitSpy).toHaveBeenCalled();

      // Reconnecting (readOnly=true) on active Mac tab hides quick-key scroll strip and clears onMobileTap until re-opened
      act(() => {
        fakeWs.disconnect();
        fakeWs.emitSessionEvent({ type: 'session.event', event: 'disconnected', reason: 'network_drop' });
      });
      expect(macSessionEl.querySelector('.machine-terminal-quick-keys-scroll')).toBeNull();
      expect(Array.from(macSessionEl.querySelectorAll('button')).some((b) => b.textContent === 'Esc')).toBe(false);
      expect(macTermView.getAttribute('data-has-mobile-tap')).toBe('false');
      expect(macKbToggle.disabled).toBe(true);
      act(() => {
        fakeWs.connect();
        fireEvent.click(macSessionEl.querySelector('[data-testid="machine-terminal-reconnect-btn"]')!);
      });
      await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(3));
      const reconnectCall = fakeWs.openMachineTerminal.mock.calls[2]![0] as { terminalId: string };
      act(() => {
        fakeWs.emitMachineEvent(reconnectCall.terminalId, {
          type: MACHINE_TERMINAL_MSG.OPENED,
          terminalId: reconnectCall.terminalId,
          shell: 'zsh',
          cols: 110,
          rows: 32,
        });
      });
      expect(macSessionEl.querySelector('.machine-terminal-quick-keys-scroll')).toBeTruthy();
      expect(Array.from(macSessionEl.querySelectorAll('button')).some((b) => b.textContent === 'Esc')).toBe(true);

      view.unmount();
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
    }
  });

  it('switches into compact mobile-keyboard chrome when visible height shrinks below 240px and restores normal layout when height recovers', async () => {
    mockIsMobile = true;
    let mockShellHeight = 320;
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        if ((this as HTMLElement).classList?.contains('machine-terminal-shell-root')) {
          return mockShellHeight;
        }
        return origClientHeight?.get ? origClientHeight.get.call(this) : 0;
      },
    });

    const fakeWs = createFakeWs();
    const noop = vi.fn();
    try {
      const view = render(
        <MachineTerminalPanel
          tabs={[{ tabId: 'tab-c', machine: makeMachine('srv-c', 'Compact Box'), shell: 'bash' }]}
          activeTabId="tab-c"
          onSelectTab={noop}
          onCloseTab={noop}
          onChangeShell={noop}
          onClosePanel={noop}
          wsFactory={() => fakeWs as unknown as WsClient}
        />,
      );

      await waitFor(() => expect(fakeWs.openMachineTerminal).toHaveBeenCalledTimes(1));
      const openCall = fakeWs.openMachineTerminal.mock.calls[0][0] as { terminalId: string };
      act(() => {
        fakeWs.emitMachineEvent(openCall.terminalId, {
          type: MACHINE_TERMINAL_MSG.OPENED,
          terminalId: openCall.terminalId,
          shell: 'bash',
          cols: 80,
          rows: 24,
        });
      });

      const rootEl = view.container.querySelector('.machine-terminal-shell-root') as HTMLElement;
      expect(rootEl.classList.contains('is-mobile-keyboard-compact')).toBe(false);

      // Open keyboard at 320px height -> still normal mode
      act(() => {
        screen.getByTestId('machine-terminal-virtual-keyboard-btn').click();
      });
      expect(rootEl.classList.contains('is-mobile-keyboard-compact')).toBe(false);
      expect(screen.queryByTestId('machine-terminal-compact-actions')).toBeNull();
      expect(screen.getByTestId('machine-terminal-quick-keys')).toBeTruthy();

      // Shrink height to 120px (e.g. 568x320 with --kbh: 200px) -> compact mode moves Paste + ⌨ to tabbar and hides quick-keys row
      mockShellHeight = 120;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(rootEl.classList.contains('is-mobile-keyboard-compact')).toBe(true);
      expect(screen.getByTestId('machine-terminal-compact-actions')).toBeTruthy();
      expect(screen.queryByTestId('machine-terminal-quick-keys')).toBeNull();

      // Clicking compact ⌨ button closes MobileComputerKeyboard and exits compact mode cleanly
      act(() => {
        screen.getByTestId('machine-terminal-virtual-keyboard-btn').click();
      });
      expect(rootEl.classList.contains('is-mobile-keyboard-compact')).toBe(false);
      expect(view.container.querySelector('.machine-terminal-mobile-keyboard')).toBeNull();
      expect(screen.getByTestId('machine-terminal-quick-keys')).toBeTruthy();

      // Re-open keyboard in compact mode, then restore portrait height -> restores normal quick-keys layout automatically
      act(() => {
        screen.getByTestId('machine-terminal-virtual-keyboard-btn').click();
      });
      expect(rootEl.classList.contains('is-mobile-keyboard-compact')).toBe(true);
      mockShellHeight = 509;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(rootEl.classList.contains('is-mobile-keyboard-compact')).toBe(false);
      expect(screen.getByTestId('machine-terminal-quick-keys')).toBeTruthy();
      expect(view.container.querySelector('.machine-terminal-mobile-keyboard')).toBeTruthy();

      view.unmount();
    } finally {
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      }
    }
  });
});
