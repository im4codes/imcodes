/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { MACHINE_TERMINAL_CAPABILITY } from '@shared/machine-terminal.js';
import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import type { MachineListItem } from '../../src/api/machines.js';
import {
  formatCloudDocQuoteBadge,
  formatCloudDocQuoteText,
  getCloudDocQuoteKey,
} from '../../src/cloud-docs-reference.js';
import { openRemoteDesktopReference, resolveMachineReferenceMachine } from '../../src/remote-desktop-open.js';
import {
  createRemoteDesktopWorkspaceState,
  openRemoteDesktopWorkspaceHost,
} from '../../src/remote-desktop-workspace-state.js';

function makeMachine(overrides: Partial<MachineListItem> = {}): MachineListItem {
  return {
    serverId: 'srv-default',
    refName: 'default-box',
    displayName: 'Default Box',
    os: 'win',
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: [REMOTE_DESKTOP_CAPABILITY],
    ...overrides,
  };
}

describe('remote desktop quote & open helpers', () => {
  it('opens a terminal for an eligible headless node and preserves Remote Desktop as the primary action for dual-capability nodes', async () => {
    const headless = makeMachine({ nodeId: '6000000041', refName: 'headless', capabilities: [MACHINE_TERMINAL_CAPABILITY] });
    const dual = makeMachine({ serverId: 'dual', nodeId: '6000000042', capabilities: [REMOTE_DESKTOP_CAPABILITY, MACHINE_TERMINAL_CAPABILITY] });
    const offline = makeMachine({ serverId: 'offline', nodeId: '6000000043', online: false, capabilities: [MACHINE_TERMINAL_CAPABILITY] });
    const viewer = makeMachine({ serverId: 'viewer', nodeId: '6000000044', accessRole: 'viewer', capabilities: [MACHINE_TERMINAL_CAPABILITY] });
    const noExec = makeMachine({ serverId: 'no-exec', nodeId: '6000000045', execEnabled: false, capabilities: [MACHINE_TERMINAL_CAPABILITY] });
    const deps = {
      workspace: createRemoteDesktopWorkspaceState(), machines: [headless, dual, offline, viewer, noExec],
      openRemoteDesktop: vi.fn(), openMachineTerminal: vi.fn(), openRemoteDesktopById: vi.fn(), notifyUnavailable: vi.fn(),
    };
    expect(await openRemoteDesktopReference(headless.nodeId!, deps)).toBe('terminal');
    expect(await openRemoteDesktopReference('headless', deps)).toBe('terminal');
    expect(deps.openMachineTerminal).toHaveBeenCalledTimes(2);
    expect(deps.openMachineTerminal).toHaveBeenLastCalledWith(headless);
    expect(deps.openRemoteDesktop).not.toHaveBeenCalled();
    expect(await openRemoteDesktopReference(dual.nodeId!, deps)).toBe('machine');
    expect(deps.openRemoteDesktop).toHaveBeenCalledWith(dual);
    expect(await openRemoteDesktopReference(dual.nodeId!, { ...deps, terminalOnly: true })).toBe('terminal');
    expect(deps.openMachineTerminal).toHaveBeenLastCalledWith(dual);
    expect(deps.openRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(await openRemoteDesktopReference(offline.nodeId!, deps)).toBe('offline');
    expect(await openRemoteDesktopReference(viewer.nodeId!, deps)).toBe('unavailable');
    expect(await openRemoteDesktopReference(noExec.nodeId!, deps)).toBe('unavailable');
    expect(await openRemoteDesktopReference('7123456789', { ...deps, terminalOnly: true })).toBe('unavailable');
    expect(deps.openRemoteDesktopById).not.toHaveBeenCalled();
    expect(deps.openMachineTerminal).toHaveBeenCalledTimes(3);
    expect(resolveMachineReferenceMachine('headless', deps.machines)).toBe(headless);
    expect(resolveMachineReferenceMachine(offline.nodeId!, deps.machines)).toBe(offline);
    expect(resolveMachineReferenceMachine('7123456789', deps.machines)).toBeNull();
    expect(resolveMachineReferenceMachine('headless', [headless, { ...dual, refName: 'headless' }])).toBeNull();
    expect(resolveMachineReferenceMachine('headless', deps.machines, [{ id: 'headless', name: 'Full daemon' }])).toBeNull();
  });

  it('formats remote_desktop quote keys, badges, and sanitized send text', () => {
    const target = {
      kind: 'remote_desktop' as const,
      id: '5123456789',
      serverId: 'srv-1',
      nodeId: '5123456789',
      name: 'Mac "Mini" [Lab]\n| 01',
    };
    expect(getCloudDocQuoteKey(target)).toBe('remote_desktop:5123456789');
    expect(formatCloudDocQuoteBadge(target)).toBe('^^(5123456789)-(Mac "Mini" Lab 01)');
    expect(formatCloudDocQuoteText(target)).toBe('^^(5123456789)-(Mac "Mini" Lab 01) ');
  });

  it('opens an already-open workspace host immediately without fetching machines', async () => {
    const openMachine = makeMachine({ serverId: 'srv-node', nodeId: '5123456789', displayName: 'Open Node' });
    const workspace = openRemoteDesktopWorkspaceHost(createRemoteDesktopWorkspaceState(), openMachine);
    const openRemoteDesktop = vi.fn();
    const refetchMachines = vi.fn();

    const result = await openRemoteDesktopReference('5123456789', {
      workspace,
      machines: [],
      refetchMachines,
      openRemoteDesktop,
      openRemoteDesktopById: vi.fn(),
      openControlledNodes: vi.fn(),
    });

    expect(result).toBe('workspace');
    expect(openRemoteDesktop).toHaveBeenCalledWith(openMachine);
    expect(refetchMachines).not.toHaveBeenCalled();
  });

  it('resolves controlled nodeId, hostServerId-linked node, FULL daemon serverId, remoteDesktopHostId, and 10-digit guest fallback', async () => {
    const node = makeMachine({ serverId: 'cn_host', nodeId: '6000000001', displayName: 'CN Node' });
    const linked = makeMachine({ serverId: 'cn_linked', nodeId: '6000000002', hostServerId: 'srv-linked', displayName: 'Linked Node' });
    const hostMapped = makeMachine({
      serverId: 'srv-other',
      remoteDesktopHostId: 'rd-host-42',
      displayName: 'Host Mapped',
    });

    const openRemoteDesktop = vi.fn();
    const openRemoteDesktopById = vi.fn();
    const openControlledNodes = vi.fn();
    const baseDeps = {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [node, linked, hostMapped],
      servers: [{ id: 'srv-full-daemon', name: 'Full Daemon Mac', status: 'online' }],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    };

    expect(await openRemoteDesktopReference('6000000001', baseDeps)).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(node);

    expect(await openRemoteDesktopReference('srv-linked', baseDeps)).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(linked);

    expect(await openRemoteDesktopReference('srv-full-daemon', baseDeps)).toBe('daemon');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(expect.objectContaining({
      serverId: 'srv-full-daemon',
      displayName: 'Full Daemon Mac',
      capabilities: [REMOTE_DESKTOP_CAPABILITY],
    }));

    expect(await openRemoteDesktopReference('rd-host-42', baseDeps)).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(hostMapped);

    const refetchMachines = vi.fn(async () => [node]);
    expect(await openRemoteDesktopReference('7123456789', {
      ...baseDeps,
      machines: [],
      refetchMachines,
    })).toBe('guest');
    expect(refetchMachines).toHaveBeenCalledTimes(1);
    expect(openRemoteDesktopById).toHaveBeenCalledWith('7123456789');

    expect(await openRemoteDesktopReference('unknown-srv', {
      ...baseDeps,
      machines: [],
      refetchMachines: vi.fn(async () => []),
    })).toBe('nodes');
    expect(openControlledNodes).toHaveBeenCalledTimes(1);
  });

  it('notifies offline instead of opening AI Desk list when a matched controlled node or daemon server is offline', async () => {
    const offlineNode = makeMachine({
      serverId: 'cn_off',
      nodeId: '7454097385',
      displayName: 'Win Lab',
      online: false,
    });
    const offlineHostLinked = makeMachine({
      serverId: 'cn_host_off',
      nodeId: '7454097386',
      hostServerId: 'srv-linked-off',
      displayName: 'Linked Offline Box',
      online: false,
    });

    const openRemoteDesktop = vi.fn();
    const openControlledNodes = vi.fn();
    const notifyUnavailable = vi.fn();
    const deps = {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [offlineNode, offlineHostLinked],
      servers: [{ id: 'srv-daemon-off', name: 'Office Mac', status: 'offline' }],
      openRemoteDesktop,
      openRemoteDesktopById: vi.fn(),
      openControlledNodes,
      notifyUnavailable,
    };

    expect(await openRemoteDesktopReference('7454097385', deps)).toBe('offline');
    expect(notifyUnavailable).toHaveBeenLastCalledWith({
      reason: 'offline',
      displayName: 'Win Lab',
      machine: offlineNode,
    });

    expect(await openRemoteDesktopReference('srv-linked-off', deps)).toBe('offline');
    expect(notifyUnavailable).toHaveBeenLastCalledWith({
      reason: 'offline',
      displayName: 'Linked Offline Box',
      machine: offlineHostLinked,
    });

    expect(await openRemoteDesktopReference('srv-daemon-off', deps)).toBe('offline');
    expect(notifyUnavailable).toHaveBeenLastCalledWith({
      reason: 'offline',
      displayName: 'Office Mac',
    });

    expect(openControlledNodes).not.toHaveBeenCalled();
    expect(openRemoteDesktop).not.toHaveBeenCalled();
  });

  it('notifies unavailable when an online matched controlled node cannot open Remote Desktop', async () => {
    const unopenableNode = makeMachine({
      serverId: 'cn_no_rd',
      nodeId: '7454097387',
      displayName: 'Headless Linux',
      online: true,
      execEnabled: false,
    });
    const openRemoteDesktop = vi.fn();
    const openControlledNodes = vi.fn();
    const notifyUnavailable = vi.fn();

    expect(await openRemoteDesktopReference('7454097387', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [unopenableNode],
      openRemoteDesktop,
      openRemoteDesktopById: vi.fn(),
      openControlledNodes,
      notifyUnavailable,
    })).toBe('unavailable');
    expect(notifyUnavailable).toHaveBeenCalledWith({
      reason: 'unavailable',
      displayName: 'Headless Linux',
      machine: unopenableNode,
    });
    expect(openControlledNodes).not.toHaveBeenCalled();
    expect(openRemoteDesktop).not.toHaveBeenCalled();

    // Without notifyUnavailable, online-but-unopenable keeps legacy openControlledNodes fallback.
    expect(await openRemoteDesktopReference('7454097387', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [unopenableNode],
      openRemoteDesktop,
      openRemoteDesktopById: vi.fn(),
      openControlledNodes,
    })).toBe('nodes');
    expect(openControlledNodes).toHaveBeenCalledTimes(1);
  });

  it('resolves unique legacy refName aliases while refusing ambiguous aliases and preserving canonical IDs', async () => {
    const primaryNode = makeMachine({
      serverId: 'cn_host_1',
      nodeId: '6000000001',
      refName: 'unique-legacy-alias',
      displayName: 'Host (west *prod*',
    });
    const dupA = makeMachine({
      serverId: 'cn_dup_a',
      nodeId: '6000000011',
      refName: 'shared-legacy-alias',
      displayName: 'Dup A',
    });
    const dupB = makeMachine({
      serverId: 'cn_dup_b',
      nodeId: '6000000012',
      refName: 'shared-legacy-alias',
      displayName: 'Dup B',
    });
    const spoofedNode = makeMachine({
      serverId: 'cn_spoof',
      nodeId: '7000000001',
      refName: '6000000001',
      displayName: 'Spoofed Alias',
    });

    const openRemoteDesktop = vi.fn();
    const openRemoteDesktopById = vi.fn();
    const openControlledNodes = vi.fn();
    const notifyUnavailable = vi.fn();

    // Unique legacy refName resolves to owner's machine via refetch when initial machines list is empty.
    expect(await openRemoteDesktopReference('unique-legacy-alias', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [],
      refetchMachines: async () => [primaryNode, dupA, dupB, spoofedNode],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(primaryNode);

    // Canonical nodeId always wins over another machine's matching refName.
    expect(await openRemoteDesktopReference('6000000001', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [spoofedNode, primaryNode],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(primaryNode);

    // Canonical 10-digit ID not found by nodeId MUST NOT match another machine's legacy refName; falls back to guest dialog.
    openRemoteDesktop.mockClear();
    expect(await openRemoteDesktopReference('7888888888', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [makeMachine({ serverId: 'cn_other', nodeId: '6000000055', refName: '7888888888', displayName: 'Spoof Guest Alias' })],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('guest');
    expect(openRemoteDesktop).not.toHaveBeenCalled();
    expect(openRemoteDesktopById).toHaveBeenLastCalledWith('7888888888');

    // Any canonical 10-digit ID (1-4 or 5-9 leading) not found by nodeId MUST NOT match refName; falls back to guest dialog.
    openRemoteDesktopById.mockClear();
    expect(await openRemoteDesktopReference('1234567890', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [makeMachine({ serverId: 'cn_low', nodeId: '6000000056', refName: '1234567890', displayName: 'Spoof Low Alias' })],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('guest');
    expect(openRemoteDesktop).not.toHaveBeenCalled();
    expect(openRemoteDesktopById).toHaveBeenLastCalledWith('1234567890');

    // Explicit FULL-daemon server match MUST win over a machine's legacy refName alias.
    openRemoteDesktop.mockClear();
    expect(await openRemoteDesktopReference('srv-full-priority', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [makeMachine({ serverId: 'cn_alias', nodeId: '6000000077', refName: 'srv-full-priority', displayName: 'Alias Box' })],
      servers: [{ id: 'srv-full-priority', name: 'Full Daemon Priority', status: 'online' }],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('daemon');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(expect.objectContaining({
      serverId: 'srv-full-priority',
      displayName: 'Full Daemon Priority',
    }));

    // Workspace alias MUST NOT short-circuit when authoritative inventory has a higher-priority explicit match pointing elsewhere.
    const workspaceWithAlias = openRemoteDesktopWorkspaceHost(createRemoteDesktopWorkspaceState(), primaryNode);
    const explicitTarget = makeMachine({
      serverId: 'unique-legacy-alias',
      nodeId: '6000000088',
      refName: 'other-alias',
      displayName: 'Explicit ServerId Match',
    });
    openRemoteDesktop.mockClear();
    expect(await openRemoteDesktopReference('unique-legacy-alias', {
      workspace: workspaceWithAlias,
      machines: [primaryNode, explicitTarget],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(explicitTarget);

    // Ambiguous legacy alias refuses to guess even when one conflicting machine is open in workspace.
    openRemoteDesktop.mockClear();
    openRemoteDesktopById.mockClear();
    const workspaceWithDupA = openRemoteDesktopWorkspaceHost(createRemoteDesktopWorkspaceState(), dupA);
    expect(await openRemoteDesktopReference('shared-legacy-alias', {
      workspace: workspaceWithDupA,
      machines: [],
      refetchMachines: async () => [dupA, dupB],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
      notifyUnavailable,
    })).toBe('unavailable');
    expect(openRemoteDesktop).not.toHaveBeenCalled();
    expect(openRemoteDesktopById).not.toHaveBeenCalled();
    expect(notifyUnavailable).toHaveBeenLastCalledWith({
      reason: 'unavailable',
      displayName: 'shared-legacy-alias',
    });

    // Ambiguous alias without notifyUnavailable falls back to Controlled Nodes panel without opening guest dialog.
    openControlledNodes.mockClear();
    expect(await openRemoteDesktopReference('shared-legacy-alias', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [dupA, dupB],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('nodes');
    expect(openRemoteDesktop).not.toHaveBeenCalled();
    expect(openControlledNodes).toHaveBeenCalledTimes(1);

    // Unique legacy alias that IS already open in workspace focuses it as 'workspace' once inventory confirms uniqueness and no explicit match exists.
    openRemoteDesktop.mockClear();
    expect(await openRemoteDesktopReference('unique-legacy-alias', {
      workspace: workspaceWithAlias,
      machines: [primaryNode],
      openRemoteDesktop,
      openRemoteDesktopById,
      openControlledNodes,
    })).toBe('workspace');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(primaryNode);

    // Quote badge keeps unmatched paren & Markdown punctuation round-trippable.
    expect(formatCloudDocQuoteBadge({
      kind: 'remote_desktop',
      id: 'unique-legacy-alias',
      serverId: 'cn_host_1',
      name: 'Host (west *prod*',
    })).toBe('^^(unique-legacy-alias)-(Host \uFF08west *prod*)');
  });
});
