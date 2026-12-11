/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import type { MachineListItem } from '../src/api/machines.js';
import {
  DESKTOP_WINDOW_IDS,
  DESKTOP_WINDOW_KINDS,
  MutableDesktopWindowStack,
  resolveMobileFloatingPanelZIndex,
} from '../src/window-stack.js';

let mockIsMobile = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? key,
  }),
}));

vi.mock('../src/mobile-device.js', () => ({
  isMobileDevice: () => mockIsMobile,
  subscribeDeviceLayoutChange: () => () => {},
}));

vi.mock('../src/machine-terminal-window.js', () => ({
  openMachineTerminalWindow: vi.fn(),
}));

vi.mock('../src/api/machines.js', () => ({
  listControllableMachines: vi.fn(async () => ({ items: [] })),
}));

vi.mock('../src/components/ControlledNodeMachineMenu.js', () => ({
  ControlledNodeMachineMenu: () => null,
}));

vi.mock('../src/components/TerminalView.js', () => ({
  TerminalView: () => <div data-testid="mock-terminal-view" />,
}));

vi.mock('../src/pages/LoginPage.js', () => ({
  LoginPage: () => <div data-testid="mock-login-page" />,
}));

const { FloatingPanel } = await import('../src/components/FloatingPanel.js');
const { MachineTerminalPanel } = await import('../src/components/MachineTerminalPanel.js');
const { RemoteDesktopGuestAccess } = await import('../src/components/RemoteDesktopGuestAccess.js');
const { RemoteDesktopMinimizedDock } = await import('../src/components/RemoteDesktopMinimizedDock.js');
const { RemoteDesktopWall } = await import('../src/components/RemoteDesktopWall.js');

function makeMachine(): MachineListItem {
  return {
    serverId: 'node-1',
    refName: 'node-1',
    displayName: 'Linux Node 1',
    os: 'linux',
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: ['machine.terminal.v1'],
    lastSeen: null,
  };
}

function makeFakeWs() {
  return {
    connected: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    openMachineTerminal: vi.fn(() => true),
    attachMachineTerminal: vi.fn(() => true),
    sendMachineTerminalInput: vi.fn(() => true),
    sendMachineTerminalResize: vi.fn(),
    closeMachineTerminal: vi.fn(() => true),
    onMachineTerminalEvent: vi.fn(() => () => {}),
    onSessionMessage: vi.fn(() => () => {}),
    consumeFlushedMachineTerminalCloseIds: vi.fn(() => []),
  } as any;
}

describe('AI Desk / FloatingPanel / MachineTerminalPanel / GuestAccess real stacking', () => {
  beforeEach(() => {
    mockIsMobile = true;
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps real mobile MachineTerminalPanel overlay strictly above real mobile FloatingPanel across normal and enterprise elevations', () => {
    const originalUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
    const machine = makeMachine();
    const fakeWs = makeFakeWs();
    const tabs = [{ tabId: 'tab-1', machine, shell: 'default' as const }];

    const view = render(
      <>
        <FloatingPanel id="controlled-nodes" title="AI Desk" onClose={vi.fn()} zIndex={7010}>
          <div>ai desk body</div>
        </FloatingPanel>
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="tab-1"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onChangeShell={vi.fn()}
          onClosePanel={vi.fn()}
          zIndex={7020}
          wsFactory={() => fakeWs}
        />
      </>,
    );

    const floating = screen.getByTestId('floating-panel-controlled-nodes');
    const mobileTerminal = screen.getByTestId('machine-terminal-mobile-overlay');
    expect(Number(floating.style.zIndex)).toBe(resolveMobileFloatingPanelZIndex(7010));
    expect(Number(mobileTerminal.style.zIndex)).toBe(resolveMobileFloatingPanelZIndex(7020));
    expect(Number(mobileTerminal.style.zIndex)).toBeGreaterThan(Number(floating.style.zIndex));

    // Even unstacked fallback terminal zIndex (6530) must exceed unstacked FloatingPanel (5100).
    view.rerender(
      <>
        <FloatingPanel id="controlled-nodes" title="AI Desk" onClose={vi.fn()} zIndex={5100}>
          <div>ai desk body</div>
        </FloatingPanel>
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="tab-1"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onChangeShell={vi.fn()}
          onClosePanel={vi.fn()}
          zIndex={6530}
          wsFactory={() => fakeWs}
        />
      </>,
    );
    expect(Number(screen.getByTestId('machine-terminal-mobile-overlay').style.zIndex)).toBeGreaterThan(
      Number(screen.getByTestId('floating-panel-controlled-nodes').style.zIndex),
    );

    // Enterprise Console elevated mode: terminal (12020 -> 14020) > AI Desk (12010 -> 14010) > 9999.
    view.rerender(
      <>
        <FloatingPanel id="controlled-nodes" title="AI Desk" onClose={vi.fn()} zIndex={12010}>
          <div>ai desk body</div>
        </FloatingPanel>
        <MachineTerminalPanel
          tabs={tabs}
          activeTabId="tab-1"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onChangeShell={vi.fn()}
          onClosePanel={vi.fn()}
          zIndex={12020}
          wsFactory={() => fakeWs}
        />
      </>,
    );
    const eeFloatingZ = Number(screen.getByTestId('floating-panel-controlled-nodes').style.zIndex);
    const eeTermZ = Number(screen.getByTestId('machine-terminal-mobile-overlay').style.zIndex);
    expect(eeFloatingZ).toBeGreaterThan(9999);
    expect(eeTermZ).toBeGreaterThan(eeFloatingZ);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUa });
    }
  });

  it('keeps newly opened window above AI Desk even after FloatingPanel capture pointerdown raises AI Desk first', () => {
    mockIsMobile = false;
    const stack = new MutableDesktopWindowStack();
    stack.ensureWindow(DESKTOP_WINDOW_IDS.controlledNodes, { kind: DESKTOP_WINDOW_KINDS.controlledNodes });
    stack.bringToFront(DESKTOP_WINDOW_IDS.controlledNodes);

    const openTarget = () => {
      stack.ensureWindow(DESKTOP_WINDOW_IDS.machineTerminal, { kind: DESKTOP_WINDOW_KINDS.machineTerminal });
      stack.bringToFront(DESKTOP_WINDOW_IDS.machineTerminal);
    };

    render(
      <FloatingPanel
        id="controlled-nodes"
        title="AI Desk"
        onClose={vi.fn()}
        zIndex={stack.getZIndex(DESKTOP_WINDOW_IDS.controlledNodes) ?? 5100}
        onFocus={() => stack.bringToFront(DESKTOP_WINDOW_IDS.controlledNodes)}
      >
        <button data-testid="launch-terminal" onClick={openTarget}>open</button>
      </FloatingPanel>,
    );

    const btn = screen.getByTestId('launch-terminal');
    fireEvent.pointerDown(btn);
    fireEvent.click(btn);

    const aiDeskZ = stack.getZIndex(DESKTOP_WINDOW_IDS.controlledNodes)!;
    const terminalZ = stack.getZIndex(DESKTOP_WINDOW_IDS.machineTerminal)!;
    expect(terminalZ).toBeGreaterThan(aiDeskZ);
  });

  it('keeps RemoteDesktopGuestAccess overlay above mobile Enterprise-elevated FloatingPanel', () => {
    const originalUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
    const { container } = render(
      <>
        <FloatingPanel id="controlled-nodes" title="AI Desk" onClose={vi.fn()} zIndex={12010}>
          <div>ai desk body</div>
        </FloatingPanel>
        <RemoteDesktopGuestAccess standalone={false} zIndex={20000} onExit={vi.fn()} />
      </>,
    );

    const floatingZ = Number(screen.getByTestId('floating-panel-controlled-nodes').style.zIndex);
    const guestOverlay = container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
    expect(guestOverlay).toBeTruthy();
    expect(Number(guestOverlay.style.zIndex)).toBeGreaterThan(floatingZ);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUa });
    }
  });

  it('keeps real minimized dock buttons above Enterprise-elevated mobile and desktop AI Desk while staying below GuestAccess, and raises wall on restore', () => {
    const originalUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    try {
      const originRef = { current: null };
      const restoreDock = vi.fn();
      const restoreWall = vi.fn();
      const focusWall = vi.fn();
      const fakeManager = {
        getWallSnapshot: () => ({ hosts: [] }),
        subscribeWall: () => () => {},
        stop: vi.fn(),
      } as any;

      const view = render(
        <>
          <FloatingPanel id="controlled-nodes" title="AI Desk" onClose={vi.fn()} zIndex={12010}>
            <div>ai desk body</div>
          </FloatingPanel>
          <RemoteDesktopMinimizedDock
            originRef={originRef}
            zIndex={14030}
            label="Remote Desktop · 1"
            onRestore={restoreDock}
          />
          <RemoteDesktopWall
            manager={fakeManager}
            retainedHostKeys={new Set()}
            minimized={true}
            zIndex={12030}
            dockZIndex={14030}
            onRestore={restoreWall}
            onFocus={focusWall}
            onOpenHost={vi.fn()}
            onHostKeysChange={vi.fn()}
            onClose={vi.fn()}
          />
          <RemoteDesktopGuestAccess standalone={false} zIndex={20000} onExit={vi.fn()} />
        </>,
      );

      const floatingZ = Number(screen.getByTestId('floating-panel-controlled-nodes').style.zIndex);
      expect(floatingZ).toBe(14010);
      const docks = Array.from(view.container.querySelectorAll('.remote-desktop-minimized-dock')) as HTMLButtonElement[];
      expect(docks).toHaveLength(2);
      for (const dock of docks) {
        expect(Number(dock.style.zIndex)).toBeGreaterThan(floatingZ);
        expect(Number(dock.style.zIndex)).toBeLessThan(20000);
      }

      fireEvent.click(docks[0]!);
      fireEvent.click(docks[1]!);
      expect(restoreDock).toHaveBeenCalledTimes(1);
      expect(restoreWall).toHaveBeenCalledTimes(1);
      expect(focusWall).toHaveBeenCalledTimes(1);

      // Default un-elevated dock omits inline zIndex so CSS 10020 fallback stays intact.
      view.rerender(
        <RemoteDesktopMinimizedDock originRef={originRef} label="Default Dock" onRestore={vi.fn()} />,
      );
      const defaultDock = view.container.querySelector('.remote-desktop-minimized-dock') as HTMLButtonElement;
      expect(defaultDock.style.zIndex).toBe('');
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUa });
    }
  });
});
