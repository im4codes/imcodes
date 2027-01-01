/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import type { MachineListItem } from '../../src/api/machines.js';

const refetch = vi.fn(async (): Promise<MachineListItem[] | null> => null);
let machines: MachineListItem[] = [];
let machinesError: unknown | null = null;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../src/hooks/useMachines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/hooks/useMachines.js')>();
  return {
    ...orig,
    useMachines: () => ({
      machines,
      filtered: machines,
      loaded: true,
      loading: false,
      error: machinesError,
      stale: machinesError != null,
      refetch,
    }),
  };
});

import { ControlledNodeQuickMenu } from '../../src/components/ControlledNodeQuickMenu.js';
import { ControlledNodeMachineMenu } from '../../src/components/ControlledNodeMachineMenu.js';
import { MACHINE_GROUP_STORAGE_KEY } from '../../src/machine-grouping.js';
import { RemoteDesktopWindowBlockedNotice } from '../../src/components/RemoteDesktopWindowBlockedNotice.js';
import { resetRemoteDesktopWindowNoticeForTests } from '../../src/remote-desktop-window-notice.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

afterEach(() => {
  cleanup();
  machines = [];
  machinesError = null;
  vi.clearAllMocks();
  localStorage.clear();
});

function node(overrides: Partial<MachineListItem>): MachineListItem {
  return {
    serverId: 'node-1',
    refName: 'desktop-one',
    displayName: 'Desktop One',
    os: 'win',
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: [REMOTE_DESKTOP_CAPABILITY],
    ...overrides,
  };
}

function pointerPress(target: EventTarget, pointerType: 'mouse' | 'touch'): void {
  // jsdom has no PointerEvent constructor. Testing Library's pointerDown
  // fallback also omits `composed`, so it never reaches the document capture
  // listener under the component CI config. MouseEvent preserves the browser
  // event path; pointerType supplies the only pointer-specific detail needed.
  const event = new MouseEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 0,
  });
  Object.defineProperty(event, 'pointerType', { configurable: true, value: pointerType });
  fireEvent(target, event);
}

describe('ControlledNodeQuickMenu', () => {
  it('lists every node and resolves eligibility without trusting OS metadata', async () => {
    const online = node({});
    machines = [
      online,
      node({ serverId: 'node-2', refName: 'offline-two', displayName: 'Offline Two', online: false }),
      node({ serverId: 'node-3', refName: 'linux-three', displayName: 'Linux Three', os: 'linux' }),
    ];
    const onOpenRemoteDesktop = vi.fn();
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={onOpenRemoteDesktop} />);

    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Desktop One')).toBeTruthy();
    expect(screen.queryByText('Offline Two')).toBeNull();
    expect(screen.getByText('Linux Three')).toBeTruthy();
    expect(screen.getByTestId('controlled-node-quick-status-online').getAttribute('aria-pressed')).toBe('true');

    // Switching to All reveals offline machines as disabled rows.
    fireEvent.click(screen.getByTestId('controlled-node-quick-status-all'));
    expect(screen.getByText('Offline Two')).toBeTruthy();

    // The whole row is the control; the only other per-row button is the
    // "open in a new window" one on its right (checked in its own test).
    expect(screen.queryByRole('menuitem', { name: /remote_desktop\.open\b(?!_new_window)/ })).toBeNull();
    const rows = screen.getAllByRole('menuitem').filter((item) => item.classList.contains('controlled-node-quick-row'));
    expect(rows).toHaveLength(3);
    expect(rows[0].getAttribute('aria-disabled')).toBeNull();
    expect(rows[1].getAttribute('aria-disabled')).toBe('true');
    expect(rows[1].getAttribute('title')).toBe('controlled_nodes.offline');
    // A reported OS label is descriptive. The legacy capability itself is the
    // understood Windows profile, so contradictory metadata cannot revoke it.
    expect(rows[2].getAttribute('aria-disabled')).toBeNull();

    // A disabled row does nothing and keeps the menu open.
    fireEvent.click(rows[1]);
    expect(onOpenRemoteDesktop).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.click(rows[0]);
    expect(onOpenRemoteDesktop).toHaveBeenCalledWith(online);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('tells the user when the browser blocks the machine\'s window (the button used to do nothing, silently)', async () => {
    resetRemoteDesktopWindowNoticeForTests();
    machines = [node({})];
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<><ControlledNodeQuickMenu onOpenRemoteDesktop={vi.fn()} /><RemoteDesktopWindowBlockedNotice /></>);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    await screen.findByText('Desktop One');
    expect(screen.queryByTestId('remote-desktop-window-blocked')).toBeNull();

    fireEvent.click(screen.getAllByRole('menuitem', { name: 'remote_desktop.open_new_window' })[0]!);
    expect(opened).toHaveBeenCalledTimes(1);
    expect((await screen.findByTestId('remote-desktop-window-blocked')).textContent).toContain('remote_desktop.window_blocked');
  });

  it('gives every row an open-in-a-new-window button on its right that opens that machine in its own window', async () => {
    const online = node({});
    machines = [online, node({ serverId: 'node-2', refName: 'offline-two', displayName: 'Offline Two', online: false })];
    const opened = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    const onOpenRemoteDesktop = vi.fn();
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={onOpenRemoteDesktop} />);
    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);
    await screen.findByText('Desktop One');
    expect(screen.queryByText('Offline Two')).toBeNull();
    fireEvent.click(screen.getByTestId('controlled-node-quick-status-all'));

    const buttons = screen.getAllByRole('menuitem', { name: 'remote_desktop.open_new_window' });
    expect(buttons).toHaveLength(2);
    // The button sits after (to the right of) its own row inside the same list item.
    expect(buttons[0].previousElementSibling?.classList.contains('controlled-node-quick-row')).toBe(true);

    // An unavailable machine's button does nothing and the menu stays open.
    expect(buttons[1].getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(buttons[1]);
    expect(opened).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.click(buttons[0]);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(String(opened.mock.calls[0]?.[0])).toContain('remoteDesktopServer=node-1');
    // Opening in a window is not opening it here.
    expect(onOpenRemoteDesktop).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    opened.mockRestore();
  });

  it('hides the open-in-new-window button when allowStandaloneWindow is false (mobile) while preserving row selection', async () => {
    const online = node({});
    machines = [
      online,
      node({ serverId: 'node-2', refName: 'offline-two', displayName: 'Offline Two', online: false }),
    ];
    const onOpenRemoteDesktop = vi.fn();
    const onWall = vi.fn();
    render(
      <ControlledNodeQuickMenu
        onOpenRemoteDesktop={onOpenRemoteDesktop}
        onOpenRemoteDesktopWall={onWall}
        allowStandaloneWindow={false}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);
    await screen.findByText('Desktop One');

    expect(screen.queryByRole('menuitem', { name: 'remote_desktop.open_new_window' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'remote_desktop.wall_short_title' })).toBeTruthy();
    expect(screen.queryByText('Offline Two')).toBeNull();

    fireEvent.click(screen.getByTestId('controlled-node-quick-status-all'));
    const rows = screen.getAllByRole('menuitem').filter((item) => item.classList.contains('controlled-node-quick-row'));
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[0]!);
    expect(onOpenRemoteDesktop).toHaveBeenCalledWith(online);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('shows no new-window button when the caller does not offer one', async () => {
    machines = [node({})];
    render(
      <div>
        <div data-testid="anchor" />
        <ControlledNodeMachineMenu
          anchorRef={{ current: document.body }}
          open
          onClose={() => {}}
          onSelect={() => {}}
        />
      </div>,
    );
    await screen.findByText('Desktop One');
    expect(screen.queryByRole('menuitem', { name: 'remote_desktop.open_new_window' })).toBeNull();
  });

  it('explains an online node with remote exec disabled', async () => {
    machines = [node({ execEnabled: false })];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    const row = await screen.findByRole('menuitem', { name: /Desktop One/ });
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.getAttribute('title')).toBe('controlled_nodes.exec_off');
  });

  it('centers the only wall entry in the title bar before group tabs and preserves click behavior', async () => {
    const prevMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getDisplayMedia: vi.fn() },
    });
    machines = [node({ teamIds: ['team-1'], teamNames: ['Ops'] })];
    const onWall = vi.fn();
    try {
      render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} onOpenRemoteDesktopWall={onWall} />);
      fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));

      const menu = await screen.findByRole('menu');
      const wall = screen.getByRole('menuitem', { name: 'remote_desktop.wall_short_title' });
      const liveEntry = screen.getByRole('menuitem', { name: 'live_control.local_entry' });
      const titleBar = menu.querySelector('.controlled-node-quick-menu-head')!;
      const tabs = menu.querySelector('.controlled-node-quick-groups')!;
      const titleActions = menu.querySelectorAll('.controlled-node-quick-wall');
      expect(titleActions).toHaveLength(2);
      expect(titleActions[0]).toBe(wall);
      expect(titleActions[1]).toBe(liveEntry);
      expect(titleBar.contains(wall)).toBe(true);
      expect(titleBar.contains(liveEntry)).toBe(true);
      expect(wall.parentElement?.classList.contains('controlled-node-quick-menu-title-action')).toBe(true);
      expect(wall.parentElement?.getAttribute('role')).toBe('none');
      expect(titleBar.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(wall.querySelector('[aria-hidden="true"]')).toBeNull();
      expect(wall.textContent).toBe('remote_desktop.wall_short_title');
      expect(menu.textContent).not.toContain('remote_desktop.workspace_wall');

      fireEvent.click(wall);
      expect(onWall).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    } finally {
      if (prevMedia) Object.defineProperty(navigator, 'mediaDevices', prevMedia);
      else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it('hides the local live control entry when local screen capture is unavailable', async () => {
    machines = [node({})];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} onOpenRemoteDesktopWall={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    expect(await screen.findByRole('menuitem', { name: 'remote_desktop.wall_short_title' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'live_control.local_entry' })).toBeNull();
  });

  it('keeps the wall action permission-gated', async () => {
    machines = [node({})];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    expect(await screen.findByRole('menu')).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'remote_desktop.wall_short_title' })).toBeNull();
  });

  it('exposes a focusable semantic wall button that Enter activates', async () => {
    machines = [node({})];
    const onWall = vi.fn();
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} onOpenRemoteDesktopWall={onWall} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    const wall = await screen.findByRole('menuitem', { name: 'remote_desktop.wall_short_title' }) as HTMLButtonElement;

    expect(wall.type).toBe('button');
    expect(wall.tabIndex).toBe(0);
    wall.focus();
    expect(document.activeElement).toBe(wall);
    // jsdom omits the browser's default Enter-to-click action for buttons.
    // Replaying that uncancelled default proves this remains native keyboard activation.
    const runDefault = fireEvent.keyDown(wall, { key: 'Enter' });
    if (runDefault) fireEvent.click(wall, { detail: 0 });
    fireEvent.keyUp(wall, { key: 'Enter' });

    expect(onWall).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('keeps the centered title action usable in a narrow touch viewport', async () => {
    const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const matchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    machines = [node({ teamIds: ['team-1'], teamNames: ['A very long shared team'] })];
    try {
      render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} onOpenRemoteDesktopWall={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
      const menu = await screen.findByRole('menu');
      const head = menu.querySelector('.controlled-node-quick-menu-head')!;
      const wall = screen.getByRole('menuitem', { name: 'remote_desktop.wall_short_title' });
      const tabs = menu.querySelector('.controlled-node-quick-groups')!;

      expect((menu as HTMLElement).style.width).toBe('304px');
      expect(head.contains(wall)).toBe(true);
      expect(head.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(wall.getAttribute('aria-label')).toBe('remote_desktop.wall_short_title');

      const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
      const css = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
      expect(css).toMatch(/\.controlled-node-quick-menu-head\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto minmax\(0, 1fr\)/);
      expect(css).toMatch(/@media \(max-width: 420px\)[\s\S]*?\.controlled-node-quick-wall\s*\{[^}]*max-width:/);
      expect(css).toMatch(/\.controlled-node-quick-wall:focus-visible\s*\{/);
      expect(css).toMatch(/\.controlled-node-quick-wall:active\s*\{/);
      expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.controlled-node-quick-wall\s*\{[^}]*transition:\s*none/);
    } finally {
      if (width) Object.defineProperty(window, 'innerWidth', width);
      if (matchMedia) Object.defineProperty(window, 'matchMedia', matchMedia);
      else delete (window as Window & { matchMedia?: typeof window.matchMedia }).matchMedia;
    }
  });

  it('provides an unbranded semantic short wall title in every locale without changing workspace_wall', () => {
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    for (const locale of ['en', 'es', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW']) {
      const messages = JSON.parse(readFileSync(
        resolve(webRoot, `src/i18n/locales/${locale}.json`),
        'utf8',
      )) as { remote_desktop?: { wall_short_title?: string; workspace_wall?: string } };
      const shortTitle = messages.remote_desktop?.wall_short_title;
      expect(shortTitle).toBeTruthy();
      expect(shortTitle?.toLowerCase()).not.toContain('aidesk.to');
      expect(messages.remote_desktop?.workspace_wall?.toLowerCase()).toContain('aidesk.to');
    }
  });

  it.each(['mouse', 'touch'] as const)('closes on an outside %s pointer press', async (pointerType) => {
    machines = [node({})];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    expect(await screen.findByRole('menu')).toBeTruthy();
    pointerPress(document.body, pointerType);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it.each(['mouse', 'touch'] as const)('keeps the menu open for inside %s pointer presses', async (pointerType) => {
    machines = [node({})];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    const row = await screen.findByRole('menuitem', { name: /Desktop One/ });

    pointerPress(row, pointerType);

    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('closes in capture phase when an outside control stops bubbling', async () => {
    machines = [node({})];
    const outside = document.createElement('button');
    outside.addEventListener('pointerdown', (event) => event.stopPropagation());
    document.body.appendChild(outside);
    try {
      render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
      expect(await screen.findByRole('menu')).toBeTruthy();

      pointerPress(outside, 'mouse');

      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    } finally {
      outside.remove();
    }
  });

  it('removes dismissal listeners while closed and reinstalls them on remount', async () => {
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const anchorRef = { current: anchor };
    const onClose = vi.fn();
    const props = {
      anchorRef,
      open: true,
      onClose,
      onSelect: () => {},
    };
    const view = render(<ControlledNodeMachineMenu {...props} />);

    expect(await screen.findByRole('menu')).toBeTruthy();
    pointerPress(document.body, 'mouse');
    expect(onClose).toHaveBeenCalledTimes(1);

    view.rerender(<ControlledNodeMachineMenu {...props} open={false} />);
    pointerPress(document.body, 'touch');
    expect(onClose, 'closed menu listener must be removed').toHaveBeenCalledTimes(1);

    view.rerender(<ControlledNodeMachineMenu {...props} />);
    expect(await screen.findByRole('menu')).toBeTruthy();
    pointerPress(document.body, 'touch');
    expect(onClose, 'reopened menu gets exactly one fresh listener').toHaveBeenCalledTimes(2);
    anchor.remove();
  });

  it('rebinds dismissal to the latest onClose callback', async () => {
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const anchorRef = { current: anchor };
    const firstClose = vi.fn();
    const latestClose = vi.fn();
    const view = render(
      <ControlledNodeMachineMenu
        anchorRef={anchorRef}
        open
        onClose={firstClose}
        onSelect={() => {}}
      />,
    );
    expect(await screen.findByRole('menu')).toBeTruthy();

    view.rerender(
      <ControlledNodeMachineMenu
        anchorRef={anchorRef}
        open
        onClose={latestClose}
        onSelect={() => {}}
      />,
    );
    pointerPress(document.body, 'mouse');

    expect(firstClose).not.toHaveBeenCalled();
    expect(latestClose).toHaveBeenCalledTimes(1);
    anchor.remove();
  });

  it('portals into the fullscreen element when it holds the trigger', async () => {
    machines = [node({})];
    const host = document.createElement('div');
    document.body.appendChild(host);
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => host });
    try {
      render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />, { container: host });
      fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
      const menu = await screen.findByRole('menu');
      expect(host.contains(menu)).toBe(true);
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
      host.remove();
    }
  });

  it('closes on Escape and restores focus to the chevron', async () => {
    machines = [node({})];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);
    expect(await screen.findByRole('menu')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe('ControlledNodeQuickMenu group tabs', () => {
  const open = (): void => {
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
  };

  it('carries the same counted tabs as the machines page', async () => {
    // Same control, same numbers, both built from one place: a count here
    // that disagreed with the one on the machines tab would make people
    // distrust both.
    machines = [
      node({ serverId: 'own', displayName: 'Own', accessRole: 'owner', teamIds: ['team-1'], teamNames: ['Ops'] }),
      node({ serverId: 'their', displayName: 'Theirs', accessRole: 'viewer', teamIds: ['team-1'], teamNames: ['Ops'] }),
      node({ serverId: 'loose', displayName: 'Loose', accessRole: 'owner' }),
    ];
    render(<ControlledNodeQuickMenu />);
    open();

    const countOf = (id: string): string | null | undefined => document
      .querySelector(`[data-testid="controlled-node-quick-group-${id}"] .controlled-nodes-team-chip-count`)
      ?.textContent;
    await waitFor(() => expect(countOf('direct')).toBe('2'));
    expect(countOf('team-1')).toBe('2');
    expect(countOf('all')).toBe('3');

    // Your own grouped machine is right there on the default tab.
    expect(document.body.textContent).toContain('Own');
    expect(document.body.textContent).toContain('Loose');
    expect(document.body.textContent).not.toContain('Theirs');

    fireEvent.click(document.querySelector('[data-testid="controlled-node-quick-group-team-1"]') as HTMLButtonElement);
    await waitFor(() => expect(document.body.textContent).toContain('Theirs'));
    expect(document.body.textContent).toContain('Own');
    expect(document.body.textContent).not.toContain('Loose');
    // Rows under a group chip are still the click targets.
    expect(
      screen.getAllByRole('menuitem')
        .filter((item) => item.classList.contains('controlled-node-quick-row'))
        .map((row) => row.textContent),
    ).toEqual([
      expect.stringContaining('Own'),
      expect.stringContaining('Theirs'),
    ]);
  });

  it('opens on the group last chosen anywhere, remembered in this browser', async () => {
    localStorage.setItem(MACHINE_GROUP_STORAGE_KEY, JSON.stringify({ version: 1, group: 'team-1' }));
    machines = [
      node({ serverId: 'their', displayName: 'Theirs', accessRole: 'viewer', teamIds: ['team-1'], teamNames: ['Ops'] }),
      node({ serverId: 'loose', displayName: 'Loose', accessRole: 'owner' }),
    ];
    render(<ControlledNodeQuickMenu />);
    open();
    await waitFor(() => expect(document.body.textContent).toContain('Theirs'));
    expect(document.body.textContent).not.toContain('Loose');
    expect(document.querySelector('[data-testid="controlled-node-quick-group-team-1"]')?.classList.contains('is-active')).toBe(true);
  });

  it('offers no group tabs when nothing is grouped', () => {
    machines = [node({ serverId: 'loose', displayName: 'Loose', accessRole: 'owner' })];
    render(<ControlledNodeQuickMenu />);
    open();
    expect(document.querySelector('[data-testid="controlled-node-quick-group-direct"]')).toBeNull();
  });

  it('invokes onConnectById without window.open and closes the quick menu', async () => {
    machines = [node({ serverId: 'node-1', displayName: 'Node One', accessRole: 'owner' })];
    const openSpy = vi.spyOn(window, 'open');
    const onConnectById = vi.fn();
    render(
      <ControlledNodeQuickMenu
        onOpenRemoteDesktop={() => {}}
        onOpenRemoteDesktopWall={() => {}}
        onConnectById={onConnectById}
        allowStandaloneWindow={false}
      />,
    );
    open();
    const connectBtn = await screen.findByRole('menuitem', { name: 'remote_desktop.connect_by_id' });
    fireEvent.click(connectBtn);
    expect(openSpy).not.toHaveBeenCalled();
    expect(onConnectById).toHaveBeenCalledOnce();
    expect(onConnectById).toHaveBeenCalledWith();
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    openSpy.mockRestore();
  });
});

describe('ControlledNodeQuickMenu search box', () => {
  it('filters machines by displayName, nodeId, refName, and remark, updates count, clears, and resets on close', async () => {
    machines = [
      node({
        serverId: 's-1',
        nodeId: '8435862698',
        refName: 'linping-edge',
        displayName: 'Linping Win',
        remark: 'GPU Cluster',
      }),
      node({
        serverId: 's-2',
        nodeId: '9988776655',
        refName: 'office-mac',
        displayName: 'Studio Mac',
        remark: 'Build host',
      }),
      node({
        serverId: 's-3',
        nodeId: '1122334455',
        refName: 'backup-box',
        displayName: 'Backup Node',
      }),
    ];

    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);

    const menu = await screen.findByRole('menu');
    const searchInput = screen.getByRole('searchbox', { name: 'controlled_nodes.search_placeholder' }) as HTMLInputElement;
    const countBadge = () => menu.querySelector('.controlled-node-quick-count')?.textContent;

    expect(searchInput.value).toBe('');
    expect(countBadge()).toBe('3');
    expect(screen.queryByRole('button', { name: 'controlled_nodes.search_clear' })).toBeNull();

    // Filter by remark
    fireEvent.input(searchInput, { target: { value: 'gpu' } });
    await waitFor(() => expect(countBadge()).toBe('1'));
    expect(screen.getByText('Linping Win')).toBeTruthy();
    expect(screen.queryByText('Studio Mac')).toBeNull();

    // Clear button shows while non-empty; clicking clears, focuses search input, and restores count
    const clearBtn = screen.getByRole('button', { name: 'controlled_nodes.search_clear' });
    fireEvent.click(clearBtn);
    await waitFor(() => expect(countBadge()).toBe('3'));
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);
    expect(screen.queryByRole('button', { name: 'controlled_nodes.search_clear' })).toBeNull();

    // Filter by nodeId and refName
    fireEvent.input(searchInput, { target: { value: '998877' } });
    await waitFor(() => expect(countBadge()).toBe('1'));
    expect(screen.getByText('Studio Mac')).toBeTruthy();

    fireEvent.input(searchInput, { target: { value: 'backup-box' } });
    await waitFor(() => expect(countBadge()).toBe('1'));
    expect(screen.getByText('Backup Node')).toBeTruthy();

    // Zero matches show no_matching_machines without error state
    fireEvent.input(searchInput, { target: { value: 'no-such-host-xyz' } });
    await waitFor(() => expect(countBadge()).toBe('0'));
    const emptyState = menu.querySelector('.controlled-node-quick-state');
    expect(emptyState?.textContent).toBe('controlled_nodes.no_matching_machines');
    expect(emptyState?.classList.contains('is-error')).toBe(false);

    // Close & reopen resets searchQuery
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(trigger);
    const reopenedInput = await screen.findByRole('searchbox', { name: 'controlled_nodes.search_placeholder' }) as HTMLInputElement;
    expect(reopenedInput.value).toBe('');
    expect(screen.getByRole('menu').querySelector('.controlled-node-quick-count')?.textContent).toBe('3');
  });

  it('composes search with MachineGroupTabs and navigates from search box to filtered machine rows on ArrowDown', async () => {
    machines = [
      node({ serverId: 'own-1', nodeId: '1000000001', refName: 'alpha-own', displayName: 'Alpha Own', accessRole: 'owner', teamIds: ['t-ops'], teamNames: ['Ops'] }),
      node({ serverId: 'own-2', nodeId: '1000000002', refName: 'beta-own', displayName: 'Beta Own', accessRole: 'owner' }),
      node({ serverId: 'shared-1', nodeId: '1000000003', refName: 'alpha-shared', displayName: 'Alpha Shared', accessRole: 'viewer', teamIds: ['t-ops'], teamNames: ['Ops'] }),
    ];

    const onSelect = vi.fn();
    render(
      <ControlledNodeQuickMenu
        onOpenRemoteDesktop={onSelect}
        onOpenRemoteDesktopWall={() => {}}
        onConnectById={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));

    const menu = await screen.findByRole('menu');
    const searchInput = screen.getByRole('searchbox', { name: 'controlled_nodes.search_placeholder' });

    // Default group is "direct" (own-1 + own-2); typing "alpha" searches across groups:
    // Alpha Own (in direct, first, unbadged) + Alpha Shared (in Ops, second, badged).
    fireEvent.input(searchInput, { target: { value: 'alpha' } });
    await waitFor(() => expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('2'));
    const directRows = Array.from(menu.querySelectorAll('.controlled-node-quick-list .controlled-node-quick-row'));
    expect(directRows[0]?.textContent).toContain('Alpha Own');
    expect(directRows[0]?.classList.contains('is-other-group')).toBe(false);
    expect(menu.querySelector('[data-testid="controlled-node-quick-other-group-own-1"]')).toBeNull();
    expect(directRows[1]?.textContent).toContain('Alpha Shared');
    expect(directRows[1]?.classList.contains('is-other-group')).toBe(true);
    expect(menu.querySelector('[data-testid="controlled-node-quick-other-group-shared-1"]')?.textContent).toBe('Ops');

    // Searching "beta" from Ops group (where own-2 does not live) still surfaces Beta Own badged as other-group.
    fireEvent.click(document.querySelector('[data-testid="controlled-node-quick-group-t-ops"]') as HTMLButtonElement);
    fireEvent.input(searchInput, { target: { value: 'beta' } });
    await waitFor(() => expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('1'));
    expect(screen.getByText('Beta Own')).toBeTruthy();
    expect(menu.querySelector('[data-testid="controlled-node-quick-other-group-own-2"]')?.textContent).toBe('controlled_nodes.group_direct');

    // Switching back to "alpha" under Ops group shows Alpha Own + Alpha Shared with NO other-group badges.
    fireEvent.input(searchInput, { target: { value: 'alpha' } });
    await waitFor(() => expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('2'));
    expect(screen.getByText('Alpha Own')).toBeTruthy();
    expect(screen.getByText('Alpha Shared')).toBeTruthy();
    expect(menu.querySelector('[data-testid="controlled-node-quick-other-group-own-1"]')).toBeNull();
    expect(menu.querySelector('[data-testid="controlled-node-quick-other-group-shared-1"]')).toBeNull();

    // ArrowDown from search input focuses first machine row in .controlled-node-quick-list (not header titleAction!)
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    const firstListRow = menu.querySelector('.controlled-node-quick-list .controlled-node-quick-row');
    expect(document.activeElement).toBe(firstListRow);

    // Escape closes menu cleanly even while search input was used
    searchInput.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('keeps empty search behavior safe when no machines exist', async () => {
    machines = [];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));
    const menu = await screen.findByRole('menu');
    const searchInput = screen.getByRole('searchbox', { name: 'controlled_nodes.search_placeholder' });
    expect(menu.querySelector('.controlled-node-quick-state')?.textContent).toBe('controlled_nodes.empty');
    fireEvent.input(searchInput, { target: { value: 'abc' } });
    expect(menu.querySelector('.controlled-node-quick-state')?.textContent).toBe('controlled_nodes.empty');
    expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('0');
  });

  it('shows no_matching_machines without error banner when cached machines exist but background refetch failed', async () => {
    machines = [
      node({ serverId: 's-1', nodeId: '8435862698', refName: 'cached-box', displayName: 'Cached Box' }),
    ];
    machinesError = new Error('network timeout');
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));

    const menu = await screen.findByRole('menu');
    const searchInput = screen.getByRole('searchbox', { name: 'controlled_nodes.search_placeholder' });
    expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('1');
    expect(menu.querySelector('.controlled-node-quick-state.is-error')).toBeNull();

    // Non-matching search over stale cache must display no_matching_machines (no error banner)
    fireEvent.input(searchInput, { target: { value: 'missing-host' } });
    await waitFor(() => expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('0'));
    const stateEl = menu.querySelector('.controlled-node-quick-state');
    expect(stateEl?.textContent).toBe('controlled_nodes.no_matching_machines');
    expect(stateEl?.classList.contains('is-error')).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('still shows the error banner when error occurs with empty cache', async () => {
    machines = [];
    machinesError = new Error('offline');
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'controlled_nodes.machines_title' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('controlled_nodes.refresh_error');
    expect(alert.classList.contains('is-error')).toBe(true);
  });
});

describe('ControlledNodeQuickMenu status filter', () => {
  it('defaults to online-only, switches between Online/Offline/All with groups and search, and resets on reopen', async () => {
    machines = [
      node({ serverId: 'on-direct', displayName: 'Online Direct', online: true, teamIds: [], teamNames: [] }),
      node({ serverId: 'off-direct', displayName: 'Offline Direct', online: false, teamIds: [], teamNames: [] }),
      node({
        serverId: 'on-ops',
        displayName: 'Online Ops',
        online: true,
        accessRole: 'participant',
        teamIds: ['t-ops'],
        teamNames: ['Ops'],
      }),
      node({
        serverId: 'off-ops',
        displayName: 'Offline Ops',
        online: false,
        accessRole: 'participant',
        teamIds: ['t-ops'],
        teamNames: ['Ops'],
      }),
    ];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);

    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);

    const menu = await screen.findByRole('menu');
    const onlineBtn = screen.getByTestId('controlled-node-quick-status-online');
    const offlineBtn = screen.getByTestId('controlled-node-quick-status-offline');
    const allBtn = screen.getByTestId('controlled-node-quick-status-all');
    const countBadge = () => menu.querySelector('.controlled-node-quick-count')?.textContent;
    const statusPillCounts = () => ({
      online: onlineBtn.querySelector('.controlled-nodes-filter-pill-count')?.textContent,
      offline: offlineBtn.querySelector('.controlled-nodes-filter-pill-count')?.textContent,
      all: allBtn.querySelector('.controlled-nodes-filter-pill-count')?.textContent,
    });

    // Defaults to Online inside default group (Direct); pill counts reflect full Direct group scope
    expect(onlineBtn.getAttribute('aria-pressed')).toBe('true');
    expect(offlineBtn.getAttribute('aria-pressed')).toBe('false');
    expect(allBtn.getAttribute('aria-pressed')).toBe('false');
    expect(countBadge()).toBe('1');
    expect(statusPillCounts()).toEqual({ online: '1', offline: '1', all: '2' });
    expect(screen.getByText('Online Direct')).toBeTruthy();
    expect(screen.queryByText('Offline Direct')).toBeNull();

    // Switch to Offline (still scoped to Direct group): pill counts stay invariant across status tabs
    fireEvent.click(offlineBtn);
    await waitFor(() => expect(countBadge()).toBe('1'));
    expect(statusPillCounts()).toEqual({ online: '1', offline: '1', all: '2' });
    expect(offlineBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Offline Direct')).toBeTruthy();
    expect(screen.queryByText('Online Direct')).toBeNull();

    // Search across groups while in Offline filter: pill counts update to matched scope
    const searchInput = screen.getByRole('searchbox', { name: 'controlled_nodes.search_placeholder' });
    fireEvent.input(searchInput, { target: { value: 'Ops' } });
    await waitFor(() => expect(countBadge()).toBe('1'));
    expect(statusPillCounts()).toEqual({ online: '1', offline: '1', all: '2' });
    expect(screen.getByText('Offline Ops')).toBeTruthy();
    expect(screen.queryByText('Online Ops')).toBeNull();

    // Search with zero matches -> all three pills show 0 cleanly
    fireEvent.input(searchInput, { target: { value: 'no-such-node' } });
    await waitFor(() => expect(countBadge()).toBe('0'));
    expect(statusPillCounts()).toEqual({ online: '0', offline: '0', all: '0' });

    // Restore Ops search and switch to All -> shows both Online Ops and Offline Ops, counts stay 1/1/2
    fireEvent.input(searchInput, { target: { value: 'Ops' } });
    fireEvent.click(allBtn);
    await waitFor(() => expect(countBadge()).toBe('2'));
    expect(statusPillCounts()).toEqual({ online: '1', offline: '1', all: '2' });
    expect(screen.getByText('Online Ops')).toBeTruthy();
    expect(screen.getByText('Offline Ops')).toBeTruthy();

    // Clear search and pick Ops tab -> still in All mode showing both Ops nodes
    fireEvent.input(searchInput, { target: { value: '' } });
    fireEvent.click(document.querySelector('[data-testid="controlled-node-quick-group-t-ops"]') as HTMLButtonElement);
    await waitFor(() => expect(countBadge()).toBe('2'));
    expect(statusPillCounts()).toEqual({ online: '1', offline: '1', all: '2' });
    expect(screen.getByText('Online Ops')).toBeTruthy();
    expect(screen.getByText('Offline Ops')).toBeTruthy();

    // Switch to All group tab -> pill counts aggregate across Direct + Ops (2 online + 2 offline = 4 all)
    fireEvent.click(document.querySelector('[data-testid="controlled-node-quick-group-all"]') as HTMLButtonElement);
    await waitFor(() => expect(countBadge()).toBe('4'));
    expect(statusPillCounts()).toEqual({ online: '2', offline: '2', all: '4' });

    // Close and reopen -> resets statusFilter back to default Online
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(trigger);
    await screen.findByRole('menu');
    expect(screen.getByTestId('controlled-node-quick-status-online').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Online Ops')).toBeTruthy();
    expect(screen.queryByText('Offline Ops')).toBeNull();
  });

  it('shows 0/0/0 status counts on empty machine list and all-online / all-offline boundaries', async () => {
    machines = [];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);

    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);
    await screen.findByRole('menu');

    const pillCount = (status: 'online' | 'offline' | 'all') =>
      screen.getByTestId(`controlled-node-quick-status-${status}`)
        .querySelector('.controlled-nodes-filter-pill-count')?.textContent;

    expect(pillCount('online')).toBe('0');
    expect(pillCount('offline')).toBe('0');
    expect(pillCount('all')).toBe('0');

    // All online: offline count is 0 while online == all
    machines = [
      node({ serverId: 'on-1', displayName: 'Online One', online: true }),
      node({ serverId: 'on-2', displayName: 'Online Two', online: true }),
    ];
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(trigger);
    await screen.findByRole('menu');
    expect(pillCount('online')).toBe('2');
    expect(pillCount('offline')).toBe('0');
    expect(pillCount('all')).toBe('2');
  });

  it('shows empty filter state when all machines are offline, reveals them on Offline/All, and keeps Arrow/Escape navigation working', async () => {
    machines = [
      node({ serverId: 'off-1', displayName: 'Offline Only 1', online: false }),
      node({ serverId: 'off-2', displayName: 'Offline Only 2', online: false }),
    ];
    render(<ControlledNodeQuickMenu onOpenRemoteDesktop={() => {}} />);

    const trigger = screen.getByRole('button', { name: 'controlled_nodes.machines_title' });
    fireEvent.click(trigger);
    const menu = await screen.findByRole('menu');

    // Empty under default Online filter without hiding status pills
    expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('0');
    expect(menu.querySelector('.controlled-node-quick-state')?.textContent).toBe('controlled_nodes.no_matching_machines');
    expect(screen.getByTestId('controlled-node-quick-status-online').querySelector('.controlled-nodes-filter-pill-count')?.textContent).toBe('0');
    expect(screen.getByTestId('controlled-node-quick-status-offline').querySelector('.controlled-nodes-filter-pill-count')?.textContent).toBe('2');
    expect(screen.getByTestId('controlled-node-quick-status-all').querySelector('.controlled-nodes-filter-pill-count')?.textContent).toBe('2');

    // Switching to Offline reveals both machines
    fireEvent.click(screen.getByTestId('controlled-node-quick-status-offline'));
    await waitFor(() => expect(menu.querySelector('.controlled-node-quick-count')?.textContent).toBe('2'));
    expect(screen.getByText('Offline Only 1')).toBeTruthy();
    expect(screen.getByText('Offline Only 2')).toBeTruthy();

    // Keyboard navigation from search input still targets list menuitems and Escape closes cleanly
    machines = [
      node({ serverId: 'on-1', displayName: 'Online Nav 1', online: true }),
      node({ serverId: 'off-1', displayName: 'Offline Only 1', online: false }),
    ];
    fireEvent.click(screen.getByTestId('controlled-node-quick-status-online'));
    await waitFor(() => expect(screen.getByText('Online Nav 1')).toBeTruthy());

    const searchInput = screen.getByRole('searchbox', { name: 'controlled_nodes.search_placeholder' });
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    const firstRow = menu.querySelector('.controlled-node-quick-list .controlled-node-quick-row');
    expect(document.activeElement).toBe(firstRow);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});
