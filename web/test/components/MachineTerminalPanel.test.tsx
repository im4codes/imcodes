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
  encodeMachineTerminalBytes,
  type MachineTerminalDaemonMessage,
} from '@shared/machine-terminal.js';
import type { MachineListItem } from '../../src/api/machines.js';
import type { TerminalTransport } from '../../src/components/TerminalView.js';

let mockIsMobile = false;
let mockPopupResult: Window | null = {} as Window;
const capturedTransports: Array<{ sessionName: string; transport?: TerminalTransport; mobileInput?: boolean; readOnly?: boolean }> = [];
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
      readOnly?: boolean;
      onFocusFn?: (fn: () => void) => void;
      onFitFn?: (fn: () => void) => void;
    }) => {
      const receivedRef = hooks.useRef<string[]>([]);
      const [, setTick] = hooks.useState(0);
      capturedTransports.push(props);
      hooks.useEffect(() => {
        props.onFocusFn?.(vi.fn());
        props.onFitFn?.(vi.fn());
        const unsub = props.transport?.onRawOutput((bytes) => {
          receivedRef.current.push(new TextDecoder().decode(bytes));
          setTick((n) => n + 1);
        });
        props.transport?.onReady?.({ cols: 110, rows: 32 });
        return () => {
          unsub?.();
        };
      }, [props.sessionName]); // eslint-disable-line react-hooks/exhaustive-deps
      return (
        <div
          data-testid={`mock-terminal-view-${props.sessionName}`}
          data-mobile-input={String(Boolean(props.mobileInput))}
          data-readonly={String(Boolean(props.readOnly))}
        >
          {receivedRef.current.join('')}
        </div>
      );
    },
  };
});

import { MachineTerminalPanel, type MachineTerminalTab } from '../../src/components/MachineTerminalPanel.js';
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
    openMachineTerminal: vi.fn(() => true),
    sendMachineTerminalInput: vi.fn(() => true),
    sendMachineTerminalResize: vi.fn(),
    closeMachineTerminal: vi.fn(() => true),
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
    mockIsMobile = false;
    mockPopupResult = {} as Window;
    capturedTransports.length = 0;
    openedWindows.length = 0;
    listControllableMachinesMock.mockReset();
  });

  afterEach(() => {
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
    expect(termView.getAttribute('data-mobile-input')).toBe('true');

    const quickKeys = screen.getByTestId('machine-terminal-quick-keys');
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
});
