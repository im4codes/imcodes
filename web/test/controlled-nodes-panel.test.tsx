/**
 * @vitest-environment jsdom
 *
 * ControlledNodesPanel (tasks 12.2/12.3): download buttons gated by server
 * availability + machine list with exec toggle and revoke.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, render, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { ApiError, configureExpectedUserId } from '../src/api.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectPreferredControlledNodeDownloadTargets, type ControlledNodeAvailability, type MachineListItem } from '../src/api/machines.js';
import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217,
  CONTROLLED_NODE_ABI_MODERN,
} from '@shared/controlled-node-abi.js';
import { REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY } from '@shared/remote-desktop.js';
import { CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY } from '@shared/controlled-node-worker-refresh.js';
import { MACHINE_TERMINAL_CAPABILITY } from '@shared/machine-terminal.js';
import { CONTROLLED_NODE_ID_MIN } from '@shared/controlled-node-identity.js';
import { CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS } from '@shared/daemon-upgrade.js';
import { installClipboardStub, removeClipboardStub } from './support/clipboard-stub.js';
import { stubDisplayMode } from './support/display-mode.js';
import { RemoteDesktopWindowBlockedNotice } from '../src/components/RemoteDesktopWindowBlockedNotice.js';
import { resetRemoteDesktopWindowNoticeForTests } from '../src/remote-desktop-window-notice.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '@shared/controlled-node-auto-unlock.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY,
} from '@shared/remote-desktop-install.js';
import {
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
} from '@shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_LOCAL_MANAGEMENT,
  REMOTE_DESKTOP_LOCAL_WEB_ACTION,
} from '@shared/remote-desktop-local-management.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '@shared/remote-desktop-platform.js';

const translate = (key: string, options?: Record<string, string>) =>
  key === 'controlled_nodes.artifact_meta' && options?.detail ? options.detail
    : key.startsWith('controlled_nodes.presence_') && options?.value ? `${key}:${options.value}` : key;
const testI18n = { language: 'en', changeLanguage: vi.fn() };
vi.mock('react-i18next', () => ({
  // Keep these references stable across renders. A new `t` function on every
  // render would retrigger the component's availability effect indefinitely.
  useTranslation: () => ({ t: translate, i18n: testI18n }),
}));

// Mutable machine list + spies shared across the mock and assertions.
let machines: MachineListItem[] = [];
let machinesLoaded = true;
let machinesLoading = false;
let freshEmptyMachinesPerCall = false;
let useMachinesCallCount = 0;
const refetch = vi.fn(async (): Promise<MachineListItem[] | null> => null);
vi.mock('../src/hooks/useMachines.js', () => ({
  useMachines: () => {
    useMachinesCallCount += 1;
    const list = freshEmptyMachinesPerCall ? [] : machines;
    return { machines: list, filtered: list, loaded: machinesLoaded, loading: machinesLoading, error: null, stale: false, refetch };
  },
}));

const setMachineExecEnabled = vi.fn(async () => {});
const revokeMachine = vi.fn(async () => {});
const renameMachine = vi.fn(async () => {});
const updateMachineRemark = vi.fn(async () => null);
const installMachineRemoteDesktopWorker = vi.fn(async () => {});
const upgradeControlledMachine = vi.fn(async () => {});
const getMachineUpgradeStatus = vi.fn(async () => ({
  currentVersion: '2026.4.904-dev.876',
  latestVersion: '2026.4.905-dev.877',
  upgrade: {
    upgradeId: 'upgrade-1', targetVersion: '2026.4.905-dev.877', source: 'manual' as const,
    status: 'pending_offline' as const, createdAt: 1, updatedAt: 2, lastSentAt: null,
  },
}));
const requestMachineUpgrade = vi.fn(async () => ({
  ok: true, upgradeId: 'upgrade-2', targetVersion: '2026.4.905-dev.877', deliveryStatus: 'sent',
  currentVersion: '2026.4.904-dev.876', latestVersion: '2026.4.905-dev.877',
}));
const listAvailableExecutables = vi.fn(async (): Promise<ControlledNodeAvailability> => ({
  available: ['win', 'mac', 'linux'],
  artifacts: [
    { os: 'win', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge.exe', sizeBytes: 12_345_678, sha256: 'abc', arch: 'x64' },
    { os: 'mac', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-macos', sizeBytes: 22_000_000, sha256: 'abd', arch: 'universal' },
    { os: 'linux', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 9_876_543, sha256: 'def', arch: 'x64' },
  ],
}));
vi.mock('../src/api/machines.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/machines.js')>();
  return {
    ...actual,
    setMachineExecEnabled: (...a: unknown[]) => setMachineExecEnabled(...a),
    revokeMachine: (...a: unknown[]) => revokeMachine(...a),
    renameMachine: (...a: unknown[]) => renameMachine(...a),
    updateMachineRemark: (...a: unknown[]) => updateMachineRemark(...a),
    setMachineGroupMembership: (...a: unknown[]) => setMachineGroupMembership(...a),
    installMachineRemoteDesktopWorker: (...a: unknown[]) => installMachineRemoteDesktopWorker(...a),
    upgradeControlledMachine: (...a: unknown[]) => upgradeControlledMachine(...a),
    getMachineUpgradeStatus: (...a: unknown[]) => getMachineUpgradeStatus(...a),
    requestMachineUpgrade: (...a: unknown[]) => requestMachineUpgrade(...a),
    listAvailableExecutables: () => listAvailableExecutables(),
  };
});

/**
 * One mintable Desk. The panel auto-selects a single Desk and renders it next
 * to the actions, so these tests exercise the visible-confirmation path; the
 * multi-Desk and no-Desk paths get their own cases below.
 */
const TEST_DESK = { id: 'desk-1', name: 'Ops Desk', role: 'owner' as const };
const listMintableDesks = vi.fn(async () => [TEST_DESK]);
const createTeam = vi.fn(async (..._a: unknown[]) => ({ id: 'desk-new', name: 'My AI Desk', role: 'owner' as const }));
const listTeams = vi.fn(async () => [] as { id: string; name: string; role: 'owner' | 'admin' | 'member' }[]);
const getTeam = vi.fn(async (..._a: unknown[]) => ({ id: 'team-1', name: 'Ops', myRole: 'owner' as const, members: [] as unknown[] }));
const addTeamMember = vi.fn(async (..._a: unknown[]) => ({ ok: true as const }));
const setMachineGroupMembership = vi.fn(async (..._a: unknown[]) => {});
const renameTeam = vi.fn(async (..._a: unknown[]) => {});
const deleteTeam = vi.fn(async (..._a: unknown[]) => {});

const downloadControlledNodeExecutable = vi.fn(async () => ({
  version: 2 as const,
  ticket: 'raw-ticket',
  ticketId: 'tid-1',
  os: 'win' as const,
  arch: 'x64' as const,
  filename: 'imcodes-node.exe',
  sizeBytes: 12_345_678,
  sha256: 'abc',
  expiresAt: Date.now() + 60_000,
}));
const beginControlledNodeDesktopDownload = vi.fn(() => ({
  location: { href: 'about:blank' },
  closed: false,
  close: vi.fn(),
}));
const createControlledNodeRemoteInstallLink = vi.fn(async () => ({
  url: 'https://im.example.test/api/enroll/v2/bootstrap#ticket=remote-raw-ticket',
  expiresAt: null,
  ticketId: 'tid-remote-1',
}));
const revokeControlledNodeRemoteInstallLink = vi.fn(async (..._a: unknown[]) => true);
const listControlledNodeRemoteInstallLinks = vi.fn(async () => [] as Array<{
  ticketId: string;
  os: string;
  arch: string;
  abiProfile: string;
  hostServerId: string | null;
  targetTeamId: string | null;
  teamName: string | null;
  teamStatus: 'ungrouped' | 'active' | 'deleted' | 'unauthorized';
  createdAt: number;
}>);
// Platform-faithful: these tests click the Windows row, so the fixture must be
// the command the server actually mints for Windows. A curl fixture behind a
// Windows click would assert clipboard behaviour against a string that platform
// never produces.
const createControlledNodeInstallCommand = vi.fn(async () => ({
  command: 'irm -MaximumRedirection 0 https://im.example.test/i/0123456789AB | iex',
  expiresAt: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000,
  ticketId: 'tid-cmd-1',
}));
let savedRemoteDevices: Array<{ id: string; publicNodeId: string; displayName: string; savedAt: number }> = [];
const listSharesForTarget = vi.fn(async () => []);
const createShare = vi.fn(async () => ({
  id: 'share-1', targetUserId: 'user-2', role: 'viewer' as const, status: 'active' as const,
}));
const updateControlledNodeTargetGroupRollout = vi.fn(async (input: { ready: boolean }) => ({
  ok: true,
  targetGroupRedeemReady: input.ready,
  effectiveReady: input.ready,
  updatedAt: 1778460000001,
  activeGroupedTickets: 0,
  revokedGroupedTickets: 0,
}));
const fetchControlledNodeTargetGroupRollout = vi.fn(async () => ({
  targetGroupRedeemReady: false,
  effectiveReady: false,
  updatedAt: 0,
  activeGroupedTickets: 0,
}));
const fetchAdminUsers = vi.fn(async () => []);
const fetchAdminSettings = vi.fn(async () => ({ registration_enabled: 'true', require_approval: 'false' }));
vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    apiFetch: async (path: string, init?: RequestInit) => {
      if (path === '/api/remote-desktop/guest/saved-devices') {
        return { devices: savedRemoteDevices };
      }
      if (path.startsWith('/api/remote-desktop/guest/saved-devices/') && init?.method === 'PATCH') {
        const id = decodeURIComponent(path.slice('/api/remote-desktop/guest/saved-devices/'.length));
        const body = JSON.parse(String(init.body ?? '{}')) as { customName?: string | null };
        const existing = savedRemoteDevices.find((item) => item.id === id);
        if (!existing) throw new Error('not_found');
        const nextName = body.customName?.trim() || null;
        const updated = {
          ...existing,
          displayName: nextName ?? existing.publicNodeId,
          customName: nextName,
        };
        savedRemoteDevices = savedRemoteDevices.map((item) => (item.id === id ? updated : item));
        return { device: updated };
      }
      return actual.apiFetch(path, init);
    },
    downloadControlledNodeExecutable: (...a: unknown[]) => downloadControlledNodeExecutable(...a),
    createControlledNodeRemoteInstallLink: (...a: unknown[]) => createControlledNodeRemoteInstallLink(...a),
    revokeControlledNodeRemoteInstallLink: (...a: unknown[]) => revokeControlledNodeRemoteInstallLink(...a),
    listControlledNodeRemoteInstallLinks: () => listControlledNodeRemoteInstallLinks(),
    createControlledNodeInstallCommand: (...a: unknown[]) => createControlledNodeInstallCommand(...a),
    beginControlledNodeDesktopDownload: () => beginControlledNodeDesktopDownload(),
    listMintableDesks: () => listMintableDesks(),
    createTeam: (...a: unknown[]) => createTeam(...a),
    listTeams: (...a: unknown[]) => listTeams(...a),
    getTeam: (...a: unknown[]) => getTeam(...a),
    addTeamMember: (...a: unknown[]) => addTeamMember(...a),
    setMachineGroupMembership: (...a: unknown[]) => setMachineGroupMembership(...a),
    renameTeam: (...a: unknown[]) => renameTeam(...a),
    deleteTeam: (...a: unknown[]) => deleteTeam(...a),
    listSharesForTarget: (...a: unknown[]) => listSharesForTarget(...a),
    createShare: (...a: unknown[]) => createShare(...a),
    updateControlledNodeTargetGroupRollout: (...a: unknown[]) => updateControlledNodeTargetGroupRollout(...a),
    fetchControlledNodeTargetGroupRollout: () => fetchControlledNodeTargetGroupRollout(),
    fetchAdminUsers: () => fetchAdminUsers(),
    fetchAdminSettings: () => fetchAdminSettings(),
  };
});

vi.mock('../src/components/RemoteDesktopOwnerAccess.js', () => ({
  RemoteDesktopOwnerAccess: ({ hostId, endpointLabel }: { hostId: string | null; endpointLabel: string }) => (
    <div data-testid="remote-desktop-owner-access">{hostId ?? 'missing-host'}:{endpointLabel}</div>
  ),
}));

import {
  notifyControlledNodeTargetGroupRolloutChanged,
  subscribeControlledNodeTargetGroupRolloutChanged,
} from '../src/controlled-node-rollout-sync.js';
import {
  CONTROLLED_NODE_PRESENCE_REFRESH_MS,
  ControlledNodesPanel,
} from '../src/components/ControlledNodesPanel.js';
import { AdminPage } from '../src/pages/AdminPage.js';
import { MACHINE_GROUP_STORAGE_KEY } from '../src/machine-grouping.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

/** Set by the clipboard-denied test; `vi.unstubAllGlobals` does not cover
 *  properties defined directly on `document`. */
let restoreExecCommand: (() => void) | null = null;
const originalViewportWidth = window.innerWidth;
const originalViewportHeight = window.innerHeight;

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

function setViewportSize(width: number, height: number): void {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  setViewportWidth(width);
}

// The global afterEach clears every mock, which also drops this one's
// implementation. Re-establish it before each test so the panel can always
// resolve a Desk; individual tests override it to exercise the other shapes.
beforeEach(() => {
  // The chosen machine group is remembered in localStorage; start every test
  // from the default rather than from whatever the previous test clicked.
  localStorage.clear();
  savedRemoteDevices = [];
  listMintableDesks.mockResolvedValue([TEST_DESK]);
  listControlledNodeRemoteInstallLinks.mockClear();
  listControlledNodeRemoteInstallLinks.mockResolvedValue([]);
  revokeControlledNodeRemoteInstallLink.mockClear();
  revokeControlledNodeRemoteInstallLink.mockResolvedValue(true);
  createTeam.mockClear();
  listTeams.mockClear();
  listTeams.mockResolvedValue([]);
  getTeam.mockClear();
  addTeamMember.mockClear();
  setMachineGroupMembership.mockClear();
  renameTeam.mockClear();
  deleteTeam.mockClear();
  getMachineUpgradeStatus.mockClear();
  requestMachineUpgrade.mockClear();
  upgradeControlledMachine.mockClear();
  upgradeControlledMachine.mockResolvedValue(undefined);
  updateControlledNodeTargetGroupRollout.mockClear();
  updateControlledNodeTargetGroupRollout.mockResolvedValue({
    ok: true,
    targetGroupRedeemReady: true,
    effectiveReady: true,
    updatedAt: 1778460000001,
    activeGroupedTickets: 0,
    revokedGroupedTickets: 0,
  });
  fetchControlledNodeTargetGroupRollout.mockClear();
  fetchControlledNodeTargetGroupRollout.mockResolvedValue({
    targetGroupRedeemReady: false,
    effectiveReady: false,
    updatedAt: 0,
    activeGroupedTickets: 0,
  });
  fetchAdminUsers.mockClear();
  fetchAdminSettings.mockClear();
  createTeam.mockResolvedValue({ id: 'desk-new', name: 'My AI Desk', role: 'owner' as const });
});

afterEach(() => {
  restoreExecCommand?.();
  cleanup();
  configureExpectedUserId(null);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  machines = [];
  machinesLoaded = true;
  machinesLoading = false;
  refetch.mockResolvedValue(null);
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalViewportHeight });
  setViewportWidth(originalViewportWidth);
});

const machine = (over: Partial<MachineListItem>): MachineListItem => ({ serverId: 's', nodeId: CONTROLLED_NODE_ID_MIN, refName: 'r', displayName: 'D', online: true, execEnabled: false, ...over });

function rejectRefreshAfterInitialLoad(): void {
  refetch
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
}

/**
 * Render and switch to the Download & install tab.
 *
 * Downloading lives behind a tab now, so a test that renders and immediately
 * looks for a download button is looking at the machines list. Switching here
 * rather than defaulting the panel to this tab keeps the tests describing what
 * a person does.
 */
function renderInstallTab() {
  const result = render(<ControlledNodesPanel />);
  act(() => {
    (result.container.querySelector('[data-testid="controlled-nodes-tab-install"]') as HTMLButtonElement | null)?.click();
  });
  return result;
}

describe('ControlledNodesPanel (12.3)', () => {
  it('refreshes DB-backed presence while open and stops polling after close', async () => {
    vi.useFakeTimers();
    try {
      const rendered = render(<ControlledNodesPanel />);
      expect(CONTROLLED_NODE_PRESENCE_REFRESH_MS).toBe(5_000);
      expect(refetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_999);
      });
      expect(refetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(refetch).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(refetch).toHaveBeenCalledTimes(3);

      rendered.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(refetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes immediately when a throttled background tab becomes visible', () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const rendered = render(<ControlledNodesPanel />);
    expect(refetch).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(refetch).toHaveBeenCalledTimes(2);

    rendered.unmount();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(refetch).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });

  it('skips interval presence refreshes while hidden and resumes immediately when visible again', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      const rendered = render(<ControlledNodesPanel />);
      expect(refetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_PRESENCE_REFRESH_MS * 3);
      });
      expect(refetch).toHaveBeenCalledTimes(1);

      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(refetch).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_PRESENCE_REFRESH_MS);
      });
      expect(refetch).toHaveBeenCalledTimes(3);

      rendered.unmount();
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps background presence reloads visually quiet for an empty loaded list', () => {
    machinesLoaded = true;
    machinesLoading = true;
    const { container } = render(<ControlledNodesPanel />);

    expect(container.textContent).toContain('controlled_nodes.empty');
    expect(container.querySelector('.controlled-nodes-refresh')?.hasAttribute('disabled')).toBe(false);
    expect(container.querySelector('.controlled-nodes-refresh-icon')?.classList.contains('is-spinning')).toBe(false);
  });

  it('keeps one stable refresh warning across repeated failures and clears it after recovery', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    refetch
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(null);
    const { container } = render(<ControlledNodesPanel />);

    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.refresh_error'));
    const firstAlert = container.querySelector('.controlled-nodes-presence-error');
    expect(firstAlert).toBeTruthy();

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(refetch).toHaveBeenCalledTimes(2));
    expect(container.querySelector('.controlled-nodes-presence-error')).toBe(firstAlert);

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(refetch).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(container.querySelector('.controlled-nodes-presence-error')).toBeNull());
    visibility.mockRestore();
  });

  it('renders the node-grid hierarchy and live machine metrics', async () => {
    machines = [
      machine({ serverId: 'online', refName: 'win-edge', displayName: 'Edge One', os: 'win', online: true, execEnabled: true }),
      machine({ serverId: 'offline', refName: 'linux-edge', displayName: 'Edge Two', os: 'linux', online: false, execEnabled: false }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Edge One'));

    expect(container.querySelector('.controlled-nodes-hero')).toBeTruthy();
    expect(Array.from(container.querySelectorAll('.controlled-nodes-metric strong')).map((node) => node.textContent)).toEqual(['2', '1', '1']);
    expect(container.querySelector('.controlled-nodes-machine-row.is-online code')?.textContent).toBe(CONTROLLED_NODE_ID_MIN);
    expect(container.querySelector('.controlled-nodes-machine-row.is-offline code')?.textContent).toBe(CONTROLLED_NODE_ID_MIN);
    expect(container.querySelector('.controlled-nodes-exec-toggle.is-enabled')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('renders the durable paused state and opens the exact device share surface from a local-panel deep link', async () => {
    machines = [machine({
      serverId: 'paused-node',
      nodeId: CONTROLLED_NODE_ID_MIN,
      displayName: 'Paused Mac',
      remoteDesktopHostId: 'host-00000000000000000001',
      capabilities: [REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY],
      accessRole: 'owner',
    })];
    const { container } = render(<ControlledNodesPanel
      initialNodeId={CONTROLLED_NODE_ID_MIN}
      initialAction={REMOTE_DESKTOP_LOCAL_WEB_ACTION.SHARE}
    />);
    await waitFor(() => expect(container.querySelector('.controlled-nodes-remote-access-paused')).toBeTruthy());
    expect(container.textContent).toContain('controlled_nodes.remote_access_paused');
    expect(container.querySelector('.controlled-nodes-remote-desktop')).toBeNull();
    await waitFor(() => expect(listSharesForTarget).toHaveBeenCalledWith(
      'paused-node',
      { kind: 'server', serverId: 'paused-node' },
    ));
    fireEvent.click(container.querySelectorAll('.share-dialog-tab')[1]!);
    await waitFor(() => expect(container.querySelector('[data-testid="remote-desktop-owner-access"]')?.textContent)
      .toBe('host-00000000000000000001:Paused Mac'));
  });

  it('labels each node with its reported version and marks only the stale one', async () => {
    machines = [
      machine({ serverId: 'current', refName: 'cur', displayName: 'Current', online: true, daemonVersion: '2026.8.3447-dev.3884' }),
      machine({ serverId: 'stale', refName: 'old', displayName: 'Stale', online: true, daemonVersion: '2026.8.3400-dev.3800', updateAvailable: true }),
      machine({ serverId: 'silent', refName: 'quiet', displayName: 'Silent', online: false }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Current'));

    const rows = Array.from(container.querySelectorAll('.controlled-nodes-machine-row'));
    expect(rows).toHaveLength(3);
    const chipTitles = rows.map((row) => row.querySelector('.controlled-nodes-version')?.getAttribute('title') ?? null);
    expect(chipTitles).toEqual([
      'controlled_nodes.version_current',
      'controlled_nodes.version_outdated',
      // A node that never reported a version gets no version chip at all
      // rather than a chip claiming it is current.
      null,
    ]);
    expect(container.querySelectorAll('.controlled-nodes-version.is-outdated')).toHaveLength(1);
    expect(rows[1]?.querySelector('.controlled-nodes-version.is-outdated')).toBeTruthy();
    expect(rows[2]?.textContent).toContain('controlled_nodes.version_unknown');
  });

  it('offers auto unlock only from explicit capability evidence, never OS metadata', async () => {
    machines = [
      machine({
        serverId: 'capable-contradictory-os',
        refName: 'w1',
        displayName: 'Capability says yes',
        os: 'linux',
        capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
      }),
      machine({
        serverId: 'capable-no-os',
        refName: 'w2',
        displayName: 'Capability without metadata',
        os: undefined,
        capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
      }),
      // A Windows label is descriptive and cannot synthesize authority.
      machine({ serverId: 'win-old', refName: 'w3', displayName: 'Old Windows', os: 'win', capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
      machine({
        serverId: 'shared-capable',
        refName: 'w4',
        displayName: 'Shared capable',
        os: 'win',
        accessRole: 'participant',
        capabilities: [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Capability says yes'));

    const rows = Array.from(container.querySelectorAll('.controlled-nodes-machine-row'));
    const autoUnlockFlags = rows.map((row) => {
      const trigger = row.querySelector('.controlled-nodes-mobile-menu-trigger') as HTMLButtonElement | null;
      if (!trigger) return false;
      fireEvent.click(trigger);
      const hasAutoUnlock = Boolean(row.querySelector('.controlled-nodes-mobile-menu-panel .controlled-nodes-auto-unlock'));
      fireEvent.click(trigger);
      return hasAutoUnlock;
    });
    expect(autoUnlockFlags).toEqual([true, true, false, false]);
  });

  it('offers one download button per canonical (os, arch) artifact', async () => {
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.download_action'));
    // The os/arch detail moved into the button's title when the row gained a
    // second action; assert it is still reachable rather than silently dropped.
    expect(container.querySelector('.controlled-nodes-download-btn')?.getAttribute('title'))
      .toContain('controlled_nodes.download_target');
    const downloadBtns = Array.from(container.querySelectorAll('.controlled-nodes-download-btn'));
    expect(downloadBtns).toHaveLength(3); // win x64, mac Universal 2, linux x64
    expect(container.textContent).toContain('universal');
    expect(container.querySelector('.controlled-nodes-download-item.is-win')).toBeTruthy();
    expect(container.querySelector('.controlled-nodes-download-item.is-mac')).toBeTruthy();
    expect(container.querySelector('.controlled-nodes-download-item.is-linux')).toBeTruthy();
  });

  it('shows artifact metadata (arch + size) when present', async () => {
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.textContent).toContain('x64'));
    expect(container.textContent).toContain('universal');
    expect(container.textContent).toContain('21.0 MB');
    expect(container.textContent).toContain('9.4 MB');
  });

  it('clicking a download button uses desktop flow with the Capacitor web shim present', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const b = container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-download-btn');
      if (!b) throw new Error('win x64 download button not found');
      return b;
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(beginControlledNodeDesktopDownload).toHaveBeenCalled();
      // No team argument. A machine belongs to whoever installs it; sharing
      // is a separate decision made later about machines that already exist.
      expect(downloadControlledNodeExecutable).toHaveBeenCalledWith(
        { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
        '',
        expect.objectContaining({ desktopWindow: expect.anything() }),
      );
    });
    const preOpenOrder = beginControlledNodeDesktopDownload.mock.invocationCallOrder[0] ?? 0;
    const downloadOrder = downloadControlledNodeExecutable.mock.invocationCallOrder[0] ?? 0;
    expect(preOpenOrder).toBeLessThan(downloadOrder);
  });

  it('copies a remote install link without navigating anywhere', async () => {
    // The operator is not at the target machine, so the useful outcome is a
    // string on the clipboard — explicitly NOT a download in this browser.
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const b = container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-link-btn');
      if (!b) throw new Error('win x64 copy-link button not found');
      return b;
    });
    fireEvent.click(btn);

    await waitFor(() => {
      // The selected Desk must reach the API from the real UI action.
      expect(createControlledNodeRemoteInstallLink)
        .toHaveBeenCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
      expect(writeText).toHaveBeenCalledWith(
        'https://im.example.test/api/enroll/v2/bootstrap#ticket=remote-raw-ticket',
      );
    });
    // Minting a link must never start a local download or open a window.
    expect(downloadControlledNodeExecutable).not.toHaveBeenCalled();
    expect(beginControlledNodeDesktopDownload).not.toHaveBeenCalled();
  });

  it('gives the row actions a real side-by-side rule, not just a comment', () => {
    // jsdom does not compute layout, so this is a static contract check: the
    // container the component renders must actually have a multi-column rule,
    // and neither child may keep the full-width/push-to-bottom sizing that
    // made them stack. It cannot prove pixels — a browser check would — but it
    // does prove the markup and the stylesheet agree about the intent.
    // Resolved against this module: these tests run both from the repo root
    // and from `web/` via the package's own `npm test`, and a cwd-relative
    // literal is ENOENT under one of them. Not `new URL(..., import.meta.url)`
    // — Vite rewrites that pattern for asset resolution and yields `undefined`
    // for an argument it cannot statically resolve.
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const read = (relative: string): string => readFileSync(resolve(webRoot, relative), 'utf8');
    const markup = read('src/components/ControlledNodesPanel.tsx');
    const css = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    expect(markup).toContain('class="controlled-nodes-download-actions"');

    // A selector may be declared alone or grouped with a peer that shares its
    // rules, so match either `sel {` or `sel,`. Matching only the first form
    // would report a grouped-but-present selector as missing.
    const rule = (selector: string): string => {
      const at = [`${selector} {`, `${selector},`]
        .map((needle) => css.indexOf(needle))
        .filter((index) => index >= 0)
        .sort((a, b) => a - b)[0] ?? -1;
      expect({ selector, defined: at >= 0 }).toEqual({ selector, defined: true });
      return css.slice(at, css.indexOf('}', at));
    };

    const container = rule('.controlled-nodes-download-actions');
    expect(container).toMatch(/display:\s*(grid|flex)/);
    expect(container).toMatch(/grid-template-columns|flex-direction:\s*row/);
    // The container now owns bottom alignment for the pair.
    expect(container).toContain('margin-top: auto');

    for (const selector of [
      '.controlled-nodes-download-btn',
      '.controlled-nodes-copy-link-btn',
      '.controlled-nodes-copy-command-btn',
      '.controlled-nodes-revoke-link-btn',
    ]) {
      const child = rule(selector);
      expect({ selector, fullWidth: /width:\s*100%/.test(child) })
        .toEqual({ selector, fullWidth: false });
      expect({ selector, pushesItself: /margin-top:\s*auto/.test(child) })
        .toEqual({ selector, pushesItself: false });
    }

    // Download is the primary action and spans the row; the two copy actions
    // share the row beneath it. Spanning is the container's job, so the button
    // itself still must not carry its own full-width sizing (asserted above).
    expect(css).toContain('.controlled-nodes-download-actions > .controlled-nodes-download-btn');
    expect(css).toContain('.controlled-nodes-download-actions > .controlled-nodes-revoke-link-btn');
    expect(markup).toContain('class="controlled-nodes-copy-command-btn"');
    expect(markup).toMatch(/class(?:Name)?="controlled-nodes-revoke-link-btn"/);
  });

  it('reports a denied clipboard instead of claiming the link was copied', async () => {
    // The mint succeeded but the operator never received the URL. Showing
    // "copied" here would send them to the target machine with an empty
    // clipboard and no way to tell what went wrong.
    const writeText = vi.fn(async () => { throw new Error('denied'); });
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    // Define rather than spy. `document.execCommand` is not implemented by
    // jsdom; it exists only when a setup file polyfills it, and the CI unit
    // project loads a different setup than the workspace project does. Spying
    // therefore throws "execCommand does not exist" in exactly one of the two
    // runners. Defining it makes the fallback deterministically fail here no
    // matter which setup is loaded, which is the behaviour under test.
    const previousExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', {
      configurable: true, writable: true, value: vi.fn(() => false),
    });
    restoreExecCommand = () => {
      if (previousExecCommand) Object.defineProperty(document, 'execCommand', previousExecCommand);
      else delete (document as { execCommand?: unknown }).execCommand;
      restoreExecCommand = null;
    };

    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const b = container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-link-btn');
      if (!b) throw new Error('copy-link button not found');
      return b;
    });
    fireEvent.click(btn);

    await waitFor(() => {
      const alert = container.querySelector('.controlled-nodes-error');
      expect(alert?.textContent).toContain('controlled_nodes.copy_install_link_clipboard_error');
    });
    expect(createControlledNodeRemoteInstallLink).toHaveBeenCalled();
    // Neither the success flash nor the expiry may appear for a copy that
    // never reached the clipboard.
    expect(btn.textContent).not.toContain('controlled_nodes.copy_install_link_copied');
    expect(container.textContent).not.toContain('controlled_nodes.copy_install_link_expires_at');
  });

  it('offers the copy-link action on every platform row, beside the download button', async () => {
    const { container } = renderInstallTab();
    await waitFor(() => {
      if (!container.querySelector('.controlled-nodes-download-item.is-win')) {
        throw new Error('rows not rendered');
      }
    });
    for (const os of ['win', 'mac', 'linux']) {
      const row = container.querySelector(`.controlled-nodes-download-item.is-${os}`);
      expect(row?.querySelector('.controlled-nodes-download-btn')).toBeTruthy();
      expect(row?.querySelector('.controlled-nodes-copy-link-btn')).toBeTruthy();
    }
  });

  it('shows a copied confirmation without inventing an expiry, and surfaces mint failures', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const b = container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-link-btn');
      if (!b) throw new Error('copy-link button not found');
      return b;
    });

    fireEvent.click(btn);
    await waitFor(() => {
      expect(btn.textContent).toContain('controlled_nodes.copy_install_link_copied');
    });
    // The stable link ends only at explicit revocation; a fabricated expiry
    // label would contradict the authority enforced by the server.
    expect(container.textContent).not.toContain('controlled_nodes.copy_install_link_expires_at');

    // A mint failure must be visible, not swallowed into a silent no-op.
    createControlledNodeRemoteInstallLink.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(btn);
    await waitFor(() => {
      expect(container.querySelector('.controlled-nodes-error')).toBeTruthy();
    });
  });

  it('revokes the stable artifact binding only after two-step ConfirmButton confirmation and supports Escape/outside/resetKey disarm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { container } = renderInstallTab();
    try {
      const btn = await waitFor(() => {
        const found = container.querySelector(
          '.controlled-nodes-download-item.is-win .controlled-nodes-revoke-link-btn',
        ) as HTMLButtonElement | null;
        if (!found) throw new Error('revoke-link button not found');
        return found;
      });

      // First click arms without revoking or calling window.confirm.
      fireEvent.click(btn);
      expect(btn.getAttribute('data-armed')).toBe('true');
      expect(btn.textContent).toBe('controlled_nodes.confirm_again');
      expect(revokeControlledNodeRemoteInstallLink).not.toHaveBeenCalled();

      // Escape disarms without revoking.
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(btn.getAttribute('data-armed')).toBeNull();
      expect(btn.textContent).toBe('controlled_nodes.revoke_install_link');

      // Re-arm then click outside disarms without revoking.
      fireEvent.click(btn);
      expect(btn.getAttribute('data-armed')).toBe('true');
      fireEvent.click(container);
      expect(btn.getAttribute('data-armed')).toBeNull();

      // Re-arm then change auto-assign group (resetKey) disarms without revoking.
      fireEvent.click(btn);
      expect(btn.getAttribute('data-armed')).toBe('true');
      const select = await waitFor(() => {
        const el = container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
        if (!el) throw new Error('auto-group select not found');
        return el;
      });
      await act(async () => {
        fireEvent.change(select, { target: { value: 'desk-1' } });
      });
      expect(btn.getAttribute('data-armed')).toBeNull();

      // Reset group back to none, then arm + confirm revokes.
      await act(async () => {
        fireEvent.change(select, { target: { value: '' } });
      });
      fireEvent.click(btn);
      expect(btn.getAttribute('data-armed')).toBe('true');
      fireEvent.click(btn);
      await waitFor(() => {
        expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
        expect(btn.textContent).toContain('controlled_nodes.revoke_install_link_done');
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(createControlledNodeRemoteInstallLink).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps revoke-link unarmed while disabled during rowBusy', async () => {
    let resolveDownload!: (value: never) => void;
    downloadControlledNodeExecutable.mockImplementationOnce(
      () => new Promise((res) => { resolveDownload = res as (value: never) => void; }) as never,
    );
    const { container } = renderInstallTab();
    const winCard = await waitFor(() => {
      const card = container.querySelector('.controlled-nodes-download-item.is-win');
      if (!card) throw new Error('win card not found');
      return card;
    });
    const dlBtn = winCard.querySelector('.controlled-nodes-download-btn') as HTMLButtonElement;
    const revBtn = winCard.querySelector('.controlled-nodes-revoke-link-btn') as HTMLButtonElement;

    fireEvent.click(dlBtn);
    await waitFor(() => expect(revBtn.disabled).toBe(true));

    fireEvent.click(revBtn);
    expect(revBtn.getAttribute('data-armed')).toBeNull();
    expect(revokeControlledNodeRemoteInstallLink).not.toHaveBeenCalled();

    resolveDownload({
      version: 2,
      ticket: 't-1',
      ticketId: 'tid-1',
      expiresAt: 1_700_000_000_000,
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      sha256: 'a'.repeat(64),
      sizeBytes: 100,
      filename: 'imcodes-edge.exe',
      os: 'win',
      arch: 'x64',
    } as never);
    await waitFor(() => expect(revBtn.disabled).toBe(false));
  });

  it('fail-closes when artifacts lack arch metadata', async () => {
    listAvailableExecutables.mockResolvedValueOnce({
      available: ['win', 'mac'],
      artifacts: [
        { os: 'win', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge.exe', sizeBytes: 1000, sha256: null } as never,
        { os: 'mac', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-macos', sizeBytes: 2000, sha256: null } as never,
      ],
    });
    const { container } = renderInstallTab();
    await waitFor(() => {
      expect(container.querySelectorAll('.controlled-nodes-download-btn')).toHaveLength(0);
      expect(container.textContent).toContain('controlled_nodes.no_executables');
    });
  });

  it('shows availability error distinct from empty catalog', async () => {
    listAvailableExecutables.mockRejectedValueOnce(new Error('network'));
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.availability_error'));
    expect(container.textContent).not.toContain('controlled_nodes.no_executables');
  });

  it('shows neutral empty catalog when availability succeeds with no targets', async () => {
    listAvailableExecutables.mockResolvedValueOnce({ available: [], artifacts: [] });
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.no_executables'));
    expect(container.textContent).not.toContain('controlled_nodes.availability_error');
  });

  it('shows neutral empty catalog when legacy error field is present on availability', async () => {
    listAvailableExecutables.mockResolvedValueOnce({
      available: [],
      artifacts: [],
      error: 'executable_dir_not_configured',
    } as ControlledNodeAvailability & { error: string });
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.no_executables'));
    expect(container.textContent).not.toContain('controlled_nodes.availability_error');
  });

  it('shows ticket expiry hint after a successful download mint', async () => {
    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const b = container.querySelector('.controlled-nodes-download-btn');
      if (!b) throw new Error('download button not found');
      return b;
    });
    fireEvent.click(btn);
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.ticket_expires_at'));
  });

  it('shows that the downloaded installer is permanent and reusable', async () => {
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.usage_step4'));
  });

  it('shows the Windows antivirus and trust-directory notice only when Windows is available', async () => {
    const { container } = renderInstallTab();
    const notice = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-win-security-notice"]');
      if (!el) throw new Error('Windows security notice not found');
      return el;
    });
    expect(notice.textContent).toContain('controlled_nodes.win_security_notice_tag');
    expect(notice.textContent).toContain('controlled_nodes.win_security_notice');

    const macCard = container.querySelector('.controlled-nodes-usage-os')?.textContent ?? '';
    expect(macCard).not.toContain('controlled_nodes.win_security_notice');
  });

  it('omits the Windows antivirus notice when only macOS and Linux executables are available', async () => {
    listAvailableExecutables.mockResolvedValueOnce({
      available: ['mac', 'linux'],
      artifacts: [
        { os: 'mac', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-macos', sizeBytes: 22_000_000, sha256: 'abd', arch: 'universal' },
        { os: 'linux', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 9_876_543, sha256: 'def', arch: 'x64' },
      ],
    });
    const { container } = renderInstallTab();
    await waitFor(() => {
      expect(container.querySelector('.controlled-nodes-download-item.is-mac')).toBeTruthy();
      expect(container.querySelector('.controlled-nodes-download-item.is-linux')).toBeTruthy();
    });
    expect(container.querySelector('[data-testid="controlled-nodes-win-security-notice"]')).toBeNull();
    expect(container.textContent).not.toContain('controlled_nodes.win_security_notice');
  });

  it('maps mint executable_not_built to a specific message', async () => {
    const { ApiError, controlledNodeDownloadErrorKey } = await import('../src/api.js');
    const { container } = renderInstallTab();
    await waitFor(() => expect(container.querySelector('.controlled-nodes-download-btn')).toBeTruthy());
    downloadControlledNodeExecutable.mockRejectedValueOnce(new ApiError(503, '{"error":"executable_not_built"}'));
    fireEvent.click(container.querySelector('.controlled-nodes-download-btn')!);
    await waitFor(() => {
      expect(container.textContent).toContain(controlledNodeDownloadErrorKey(new ApiError(503, '{"error":"executable_not_built"}')));
    });
  });

  it('shows an empty state when there are no machines', async () => {
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.empty'));
  });

  it('renders a machine row and toggles exec via the API', async () => {
    machines = [machine({ serverId: 'srv1', refName: 'win-a1', displayName: 'Win Box', online: true, execEnabled: false })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Win Box'));
    const toggle = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'controlled_nodes.exec_off');
    expect(toggle).toBeTruthy();
    fireEvent.click(toggle!);
    await waitFor(() => expect(setMachineExecEnabled).toHaveBeenCalledWith('srv1', true));
    expect(refetch).toHaveBeenCalled();
  });

  it('renders bound time and mutually exclusive active durations, including missing and future timestamps', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 5, 4);
    vi.setSystemTime(now);
    try {
      const bound = now - 3 * 86400_000;
      const priorOffline = now - 2 * 86400_000;
      machines = [
        machine({ serverId: 'online', displayName: 'Online node', boundAtMs: bound, onlineSinceMs: now - 59_000, lastOfflineAtMs: priorOffline }),
        machine({ serverId: 'offline', displayName: 'Offline node', online: false, boundAtMs: bound, lastOfflineAtMs: now - 3660_000 }),
        machine({ serverId: 'first', displayName: 'First connection', boundAtMs: bound, onlineSinceMs: now + 50_000 }),
        machine({ serverId: 'never', displayName: 'Never connected', online: false, boundAtMs: bound }),
      ];
      const rendered = render(<ControlledNodesPanel />);
      const values = () => [...rendered.container.querySelectorAll('.controlled-nodes-machine-presence')].map(row =>
        [...row.querySelectorAll('dd')].map(dd => dd.textContent),
      );
      const formatter = new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' });
      const expectedDate = formatter.format(bound);
      expect(values()).toEqual([
        [expectedDate, 'controlled_nodes.presence_less_minute', formatter.format(priorOffline), '—'],
        [expectedDate, '—', formatter.format(now - 3660_000), 'controlled_nodes.presence_hours:1 controlled_nodes.presence_minutes:1'],
        [expectedDate, 'controlled_nodes.presence_less_minute', '—', '—'],
        [expectedDate, '—', '—', '—'],
      ]);
      expect([...rendered.container.querySelectorAll('.controlled-nodes-machine-presence dt')].slice(0, 4).map(dt => dt.textContent)).toEqual([
        'controlled_nodes.bound_time', 'controlled_nodes.online_duration', 'controlled_nodes.last_offline_time', 'controlled_nodes.offline_duration',
      ]);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(values()[0][1]).toBe('controlled_nodes.presence_minutes:1');
      fireEvent.click(rendered.container.querySelector('[data-testid="controlled-nodes-tab-install"]')!);
      expect(values()).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      fireEvent.click(rendered.container.querySelector('[data-testid="controlled-nodes-tab-machines"]')!);
      expect(values()[0][1]).toBe('controlled_nodes.presence_minutes:3');
      rendered.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats compact presence duration boundaries without negative or invalid values', async () => {
    const { formatPresenceDuration } = await import('../src/components/ControlledNodesPanel.js');
    expect(formatPresenceDuration(-10, translate)).toBe('controlled_nodes.presence_less_minute');
    expect(formatPresenceDuration(0, translate)).toBe('controlled_nodes.presence_less_minute');
    expect(formatPresenceDuration(60_000, translate)).toBe('controlled_nodes.presence_minutes:1');
    expect(formatPresenceDuration(7200_000, translate)).toBe('controlled_nodes.presence_hours:2');
    expect(formatPresenceDuration(25 * 3600_000, translate)).toBe('controlled_nodes.presence_days:1 controlled_nodes.presence_hours:1');
    expect(formatPresenceDuration(NaN, translate)).toBe('—');
  });

  it('keeps only Remote Desktop and one menu trigger visible on a mobile owner card', async () => {
    setViewportSize(390, 944);
    machines = [machine({
      serverId: 'mobile-owner',
      displayName: 'Pocket Mac',
      os: 'mac',
      accessRole: 'owner',
      execEnabled: true,
      capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
    })];
    const onOpenRemoteDesktop = vi.fn();
    const { container } = render(<ControlledNodesPanel onOpenRemoteDesktop={onOpenRemoteDesktop} />);
    const card = await waitFor(() => {
      const candidate = container.querySelector('.controlled-nodes-machine-row');
      if (!(candidate instanceof HTMLLIElement)) throw new Error('mobile machine card not found');
      return candidate;
    });

    const remoteDesktop = card.querySelector<HTMLButtonElement>('.controlled-nodes-remote-desktop')!;
    expect(remoteDesktop.textContent).toBe('');
    expect(remoteDesktop.querySelector('svg[aria-hidden="true"][width="16"]')).not.toBeNull();
    expect(remoteDesktop.getAttribute('aria-label')).toBe('remote_desktop.open');
    expect(remoteDesktop.title).toBe('remote_desktop.open');
    fireEvent.click(remoteDesktop);
    expect(onOpenRemoteDesktop).toHaveBeenCalledWith(machines[0]);
    expect(card.querySelector('.controlled-nodes-machine-actions .controlled-nodes-exec-toggle')).not.toBeNull();
    expect(card.querySelector('.controlled-nodes-machine-actions .controlled-nodes-control-toggle')).not.toBeNull();
    expect(card.querySelector('.controlled-nodes-machine-actions')?.classList.contains('is-owner')).toBe(true);
    const trigger = card.querySelector('.controlled-nodes-mobile-menu-trigger') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute('aria-label')).toBe('controlled_nodes.more_actions');
    expect(card.querySelectorAll('.controlled-nodes-machine-actions > button')).toHaveLength(4);
    expect(card.querySelector('.share-revoke-btn')).toBeNull();
    expect(card.querySelector('.controlled-nodes-rename')).toBeNull();
    expect(card.querySelector('.controlled-nodes-auto-unlock')).toBeNull();
    expect(card.querySelector('.controlled-nodes-revoke')).toBeNull();

    // Owner can toggle execution directly in the mobile card action bar without opening the menu.
    fireEvent.click(card.querySelector('.controlled-nodes-machine-actions .controlled-nodes-exec-toggle')!);
    expect(setMachineExecEnabled).toHaveBeenCalledWith('mobile-owner', false);

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const menu = card.querySelector('.controlled-nodes-mobile-menu-panel');
    expect(menu?.getAttribute('role')).toBe('dialog');
    expect(menu?.querySelector('.share-revoke-btn')).not.toBeNull();
    expect(menu?.querySelector('.controlled-nodes-rename')).not.toBeNull();
    expect(menu?.querySelector('.controlled-nodes-exec-toggle')).toBeNull();
    expect(menu?.querySelector('.controlled-nodes-auto-unlock')).not.toBeNull();
    expect(menu?.querySelector('.controlled-nodes-revoke')).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(card.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(card.querySelector('.controlled-nodes-mobile-menu-panel')).not.toBeNull();
    fireEvent(document.body, new Event('pointerdown', { bubbles: true }));
    expect(card.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();
  });

  it('shows the auto-unlock password field placeholder naming the machine\'s own OS, not a hardcoded "Windows"', async () => {
    machines = [
      machine({
        serverId: 'mac-owner',
        displayName: 'Mac Owner Node',
        os: 'mac',
        accessRole: 'owner',
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
      }),
      machine({
        serverId: 'win-owner',
        displayName: 'Win Owner Node',
        os: 'win',
        accessRole: 'owner',
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    const rows = await waitFor(() => {
      const candidates = container.querySelectorAll('.controlled-nodes-machine-row');
      if (candidates.length !== 2) throw new Error('expected both machine rows to be present');
      return candidates;
    });

    const setButtonIn = (row: Element): HTMLButtonElement => {
      const trigger = row.querySelector('.controlled-nodes-mobile-menu-trigger') as HTMLButtonElement | null;
      if (trigger && trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
      const button = Array.from(row.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('controlled_nodes.auto_unlock_set'));
      if (!button) throw new Error('missing auto_unlock_set button');
      return button as HTMLButtonElement;
    };

    fireEvent.click(setButtonIn(rows[0]!));
    const macInput = rows[0]!.querySelector('input[type="password"]') as HTMLInputElement;
    expect(macInput.placeholder).toBe('controlled_nodes.auto_unlock_placeholder_mac');
    expect(macInput.getAttribute('aria-label')).toBe('controlled_nodes.auto_unlock_placeholder_mac');

    fireEvent.click(setButtonIn(rows[1]!));
    const winInput = rows[1]!.querySelector('input[type="password"]') as HTMLInputElement;
    expect(winInput.placeholder).toBe('controlled_nodes.auto_unlock_placeholder');
    expect(winInput.getAttribute('aria-label')).toBe('controlled_nodes.auto_unlock_placeholder');
  });

  it('uses a compact role-aware action row for a Participant at a 390x944 CSS-pixel viewport', async () => {
    setViewportSize(390, 944);
    machines = [machine({
      serverId: 'mobile-participant',
      displayName: 'Shared Windows Node',
      os: 'win',
      accessRole: 'participant',
      execEnabled: true,
      capabilities: [REMOTE_DESKTOP_CAPABILITY],
    })];
    const onOpenRemoteDesktop = vi.fn();
    const { container } = render(<ControlledNodesPanel onOpenRemoteDesktop={onOpenRemoteDesktop} />);
    const card = await waitFor(() => {
      const candidate = container.querySelector('.controlled-nodes-machine-row');
      if (!(candidate instanceof HTMLLIElement)) throw new Error('mobile participant card not found');
      return candidate;
    });

    expect(window.innerWidth).toBe(390);
    expect(window.innerHeight).toBe(944);
    const actions = card.querySelector('.controlled-nodes-machine-actions') as HTMLElement;
    expect(actions.classList.contains('is-mobile')).toBe(true);
    expect(actions.classList.contains('is-participant')).toBe(true);
    expect(actions.classList.contains('is-owner')).toBe(false);
    const remoteDesktop = actions.querySelector<HTMLButtonElement>('.controlled-nodes-remote-desktop')!;
    expect(remoteDesktop.textContent).toBe('');
    expect(remoteDesktop.querySelector('svg[aria-hidden="true"][width="16"]')).not.toBeNull();
    expect(remoteDesktop.getAttribute('aria-label')).toBe('remote_desktop.open');
    expect(remoteDesktop.title).toBe('remote_desktop.open');
    fireEvent.click(remoteDesktop);
    expect(onOpenRemoteDesktop).toHaveBeenCalledWith(machines[0]);
    expect(actions.querySelector('.controlled-nodes-muted')?.textContent).toBe('controlled_nodes.exec_on');
    expect(actions.querySelector('.controlled-nodes-mobile-menu-trigger')).toBeNull();

    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const css = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const participantRuleStart = css.indexOf('.controlled-nodes-machine-actions.is-mobile.is-participant,');
    expect(participantRuleStart).toBeGreaterThanOrEqual(0);
    const participantRule = css.slice(participantRuleStart, css.indexOf('}', participantRuleStart));
    expect(participantRule).toContain('display: flex');
    expect(participantRule).toContain('flex-flow: row wrap');
    expect(participantRule).toContain('align-items: center');
    expect(css).toContain('.controlled-nodes-machine-actions.is-mobile.is-owner {');
    expect(css).not.toMatch(/\.controlled-nodes-machine-actions\.is-mobile\s*\{[^}]*grid-template-columns/);

    const remoteRuleStart = css.indexOf('.controlled-nodes-machine-actions.is-mobile.is-participant > .controlled-nodes-remote-desktop.is-permission-required {');
    const remoteRule = css.slice(remoteRuleStart, css.indexOf('}', remoteRuleStart));
    expect(remoteRule).toContain('width: auto');
    expect(remoteRule).toContain('flex: 0 0 auto');

    const statusRuleStart = css.indexOf('.controlled-nodes-machine-actions.is-mobile.is-participant > .controlled-nodes-muted,');
    const statusRule = css.slice(statusRuleStart, css.indexOf('}', statusRuleStart));
    expect(statusRule).toContain('margin: 0');
    expect(statusRule).toContain('white-space: nowrap');
  });

  it('keeps conditional worker installation in the mobile primary action bar without duplicating it in the overflow menu', async () => {
    setViewportWidth(390);
    machines = [machine({
      serverId: 'mobile-install',
      displayName: 'Install Worker',
      os: 'win',
      accessRole: 'owner',
      capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY],
    })];
    const { container } = render(<ControlledNodesPanel />);
    const card = await waitFor(() => {
      const candidate = container.querySelector('.controlled-nodes-machine-row');
      if (!(candidate instanceof HTMLLIElement)) throw new Error('mobile install card not found');
      return candidate;
    });

    expect(card.querySelector('.controlled-nodes-machine-actions .controlled-nodes-install-worker')).not.toBeNull();
    const trigger = card.querySelector('.controlled-nodes-mobile-menu-trigger')!;
    expect(card.querySelectorAll('.controlled-nodes-machine-actions button')).toHaveLength(4);
    fireEvent.click(trigger);
    expect(card.querySelector('.controlled-nodes-mobile-menu-panel .controlled-nodes-install-worker')).toBeNull();
  });

  it('keeps primary actions inline on desktop and moves secondary management actions into the unified overflow menu', async () => {
    setViewportWidth(1024);
    machines = [machine({
      serverId: 'desktop-owner',
      displayName: 'Desktop Owner',
      os: 'win',
      accessRole: 'owner',
      execEnabled: true,
      remoteDesktopHostId: 'host-desktop-1',
      capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
    })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Desktop Owner'));

    expect(container.querySelector('.controlled-nodes-remote-desktop')).not.toBeNull();
    expect(container.querySelector('.controlled-nodes-exec-toggle')).not.toBeNull();
    expect(container.querySelector('.controlled-nodes-machine-actions .controlled-nodes-control-toggle')).not.toBeNull();
    const trigger = container.querySelector('.controlled-nodes-mobile-menu-trigger') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();

    // Secondary items stay collapsed until ⋯ is opened.
    expect(container.querySelector('.share-revoke-btn')).toBeNull();
    expect(container.querySelector('.controlled-nodes-rename')).toBeNull();
    expect(container.querySelector('.controlled-nodes-auto-unlock')).toBeNull();
    expect(container.querySelector('.controlled-nodes-revoke')).toBeNull();

    fireEvent.click(trigger!);
    const menu = container.querySelector('.controlled-nodes-mobile-menu-panel.is-desktop') as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect(menu?.querySelector('.controlled-nodes-rename')).not.toBeNull();
    expect(menu?.querySelectorAll('.controlled-nodes-share')).toHaveLength(2);
    expect(menu?.querySelector('.controlled-nodes-auto-unlock')).not.toBeNull();
    expect(menu?.querySelector('.controlled-nodes-menu-divider')).not.toBeNull();
    expect(menu?.querySelector('.controlled-nodes-revoke')).not.toBeNull();
    // Exec toggle is already in the desktop action bar, not duplicated in the desktop menu.
    expect(menu?.querySelector('.controlled-nodes-exec-toggle')).toBeNull();
  });

  it('removes aiDesk.to branding from the Remote Desktop button in every locale', () => {
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    for (const locale of ['en', 'es', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW']) {
      const messages = JSON.parse(readFileSync(
        resolve(webRoot, `src/i18n/locales/${locale}.json`),
        'utf8',
      )) as { remote_desktop?: { open?: string }; controlled_nodes?: { more_actions?: string } };
      expect(messages.remote_desktop?.open).toBeTruthy();
      expect(messages.remote_desktop?.open?.toLowerCase()).not.toContain('aidesk.to');
      expect(messages.controlled_nodes?.more_actions).toBeTruthy();
    }
  });

  it('does not report a successful exec toggle as failed when its refresh fails', async () => {
    rejectRefreshAfterInitialLoad();
    machines = [machine({ serverId: 'srv-toggle-refresh', displayName: 'Toggle Node', execEnabled: false })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Toggle Node'));

    fireEvent.click(container.querySelector('.controlled-nodes-exec-toggle')!);

    await waitFor(() => expect(setMachineExecEnabled).toHaveBeenCalledWith('srv-toggle-refresh', true));
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.refresh_error'));
    expect(container.textContent).not.toContain('controlled_nodes.error_generic');
  });

  it('opens fixed-target sharing for an owner machine', async () => {
    machines = [machine({ serverId: 'shared-machine', displayName: 'Office Node', accessRole: 'owner' })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Office Node'));
    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('.share-revoke-btn')!);

    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.share.title'));
    expect(listSharesForTarget).toHaveBeenCalledWith(
      'shared-machine',
      { kind: 'server', serverId: 'shared-machine' },
    );
    expect(container.querySelector('[role="radiogroup"][aria-label="share.target.label"]')).toBeNull();
  });

  it('contains a failed post-share refresh without rejecting or marking the share failed', async () => {
    rejectRefreshAfterInitialLoad();
    machines = [machine({ serverId: 'share-refresh', displayName: 'Share Refresh', accessRole: 'owner' })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Share Refresh'));
    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('.share-revoke-btn')!);

    const recipient = await waitFor(() => {
      const input = container.querySelector('#share-target-user');
      if (!(input instanceof HTMLInputElement)) throw new Error('share recipient input not found');
      return input;
    });
    fireEvent.input(recipient, { target: { value: 'user-2' } });
    fireEvent.click(container.querySelector('.ask-btn-submit')!);

    await waitFor(() => expect(createShare).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.refresh_error'));
    expect(container.querySelector('.share-error')).toBeNull();
    expect(container.textContent).not.toContain('controlled_nodes.error_generic');
  });

  it('keeps owner controls hidden for shared Viewer and Participant machines', async () => {
    machines = [
      machine({ serverId: 'viewer', displayName: 'Viewer Node', accessRole: 'viewer', execEnabled: false }),
      machine({ serverId: 'participant', displayName: 'Participant Node', accessRole: 'participant', execEnabled: true }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Participant Node'));

    expect(container.querySelector('.share-revoke-btn')).toBeNull();
    expect(container.querySelector('.controlled-nodes-rename')).toBeNull();
    expect(container.querySelector('.controlled-nodes-exec-toggle')).toBeNull();
    expect(container.querySelector('.controlled-nodes-revoke')).toBeNull();
    expect(container.textContent).toContain('controlled_nodes.share.view_only');
    expect(container.textContent).toContain('controlled_nodes.exec_on');
  });

  it('shows Remote Desktop only for an operable Owner or Participant with a resolved profile', async () => {
    machines = [
      machine({ serverId: 'owner-ready', displayName: 'Owner Ready', os: 'win', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
      machine({ serverId: 'participant-ready', displayName: 'Participant Ready', os: 'win', accessRole: 'participant', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
      machine({ serverId: 'viewer', displayName: 'Viewer', os: 'win', accessRole: 'viewer', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
      machine({ serverId: 'disabled', displayName: 'Disabled', os: 'win', accessRole: 'owner', execEnabled: false, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
      machine({ serverId: 'offline', displayName: 'Offline', os: 'win', accessRole: 'owner', online: false, execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
      machine({ serverId: 'old-node', displayName: 'Old Node', os: 'win', accessRole: 'owner', execEnabled: true }),
      machine({ serverId: 'incomplete', displayName: 'Incomplete', os: 'win', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_SESSION_CAPABILITY] }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Owner Ready'));

    const buttons = container.querySelectorAll('.controlled-nodes-remote-desktop');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.closest('li')?.textContent).toContain('Owner Ready');
    expect(buttons[1]?.closest('li')?.textContent).toContain('Participant Ready');
  });

  it('splits the Remote Desktop button: the right third opens the machine in its own window, not here', async () => {
    machines = [
      machine({ serverId: 'owner-ready', displayName: 'Owner Ready', os: 'win', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
    ];
    const opened = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    const onOpenRemoteDesktop = vi.fn();
    const { container } = render(<ControlledNodesPanel onOpenRemoteDesktop={onOpenRemoteDesktop} />);
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-rd-split')).toHaveLength(1));

    const split = container.querySelector('.controlled-nodes-rd-split') as HTMLElement;
    const main = split.querySelector('.controlled-nodes-rd-main') as HTMLButtonElement;
    const windowButton = split.querySelector('.controlled-nodes-rd-window') as HTMLButtonElement;
    expect(main.querySelector('svg[aria-hidden="true"][width="15"]')).not.toBeNull();
    expect(main.textContent).toBe('remote_desktop.open');
    expect(main.title).toBe('remote_desktop.open');
    expect(main.nextElementSibling).toBe(windowButton);
    expect(windowButton.getAttribute('aria-label')).toBe('remote_desktop.open_new_window');

    fireEvent.click(windowButton);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(String(opened.mock.calls[0]?.[0])).toContain('remoteDesktopServer=owner-ready');
    expect(onOpenRemoteDesktop).not.toHaveBeenCalled();

    fireEvent.click(main);
    expect(onOpenRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    opened.mockRestore();
  });

  it('tells the user when the browser blocks the machine\'s own window, instead of doing nothing', async () => {
    machines = [
      machine({ serverId: 'owner-ready', displayName: 'Owner Ready', os: 'win', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
    ];
    resetRemoteDesktopWindowNoticeForTests();
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const { container } = render(<><ControlledNodesPanel onOpenRemoteDesktop={vi.fn()} /><RemoteDesktopWindowBlockedNotice /></>);
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-rd-window')).toHaveLength(1));
    expect(container.querySelector('[data-testid="remote-desktop-window-blocked"]')).toBeNull();

    fireEvent.click(container.querySelector('.controlled-nodes-rd-window') as HTMLButtonElement);
    expect(opened).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(container.querySelector('[data-testid="remote-desktop-window-blocked"]')?.textContent).toContain('remote_desktop.window_blocked'));
    opened.mockRestore();
  });

  it('keeps wall and refresh actions without an install-as-app entry in browser or standalone mode', async () => {
    machines = [
      machine({ serverId: 'owner-ready', displayName: 'Owner Ready', os: 'win', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
    ];
    const displayMode = stubDisplayMode('browser');
    try {
      const { container, unmount } = render(<ControlledNodesPanel onOpenRemoteDesktopWall={vi.fn()} />);
      await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-rd-split')).toHaveLength(1));
      const actions = container.querySelector('.controlled-nodes-machines-actions') as HTMLElement;
      expect(actions.querySelector('[data-testid="remote-desktop-install-app"]')).toBeNull();
      expect(actions.querySelector('[data-testid="remote-desktop-install-guide"]')).toBeNull();
      expect(actions.querySelector('.controlled-nodes-wall')).not.toBeNull();
      expect(actions.querySelector('.controlled-nodes-refresh')).not.toBeNull();
      unmount();
      displayMode.set('standalone');
      const inApp = render(<ControlledNodesPanel onOpenRemoteDesktopWall={vi.fn()} />);
      await waitFor(() => expect(inApp.container.querySelectorAll('.controlled-nodes-rd-split')).toHaveLength(1));
      expect(inApp.container.querySelector('[data-testid="remote-desktop-install-app"]')).toBeNull();
    } finally {
      displayMode.restore();
    }
  });

  it('keeps a uniform single-row desktop action bar across Windows and Linux owner cards while gating capability items inside the menu', async () => {
    machines = [
      machine({ serverId: 'win-node', displayName: 'Win Node', os: 'win', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY] }),
      machine({ serverId: 'linux-node', displayName: 'Linux Node', os: 'linux', accessRole: 'owner', execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-machine-actions.is-desktop.is-owner')).toHaveLength(2));

    const actionBars = Array.from(container.querySelectorAll('.controlled-nodes-machine-actions.is-desktop.is-owner'));
    for (const actions of actionBars) {
      const cells = Array.from(actions.children);
      expect(cells).toHaveLength(4);
      expect(cells[0]?.classList.contains('controlled-nodes-rd-split')).toBe(true);
      expect(cells[1]?.classList.contains('controlled-nodes-exec-toggle')).toBe(true);
      expect(cells[2]?.classList.contains('controlled-nodes-control-toggle')).toBe(true);
      expect(cells[3]?.classList.contains('controlled-nodes-mobile-menu-trigger')).toBe(true);
    }

    fireEvent.click(actionBars[0]!.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    expect(container.querySelector('.controlled-nodes-mobile-menu-panel .controlled-nodes-auto-unlock')).not.toBeNull();
    fireEvent.click(actionBars[1]!.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    expect(container.querySelector('.controlled-nodes-mobile-menu-panel .controlled-nodes-auto-unlock')).toBeNull();
  });

  it('offers worker installation from explicit capability evidence, never OS metadata', async () => {
    machines = [
      machine({ serverId: 'missing', displayName: 'Missing Worker', os: 'win', accessRole: 'owner', online: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] }),
      machine({ serverId: 'metadata-linux', displayName: 'Metadata Linux', os: 'linux', accessRole: 'owner', online: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] }),
      machine({ serverId: 'metadata-only', displayName: 'Windows Without Evidence', os: 'win', accessRole: 'owner', online: true, capabilities: [] }),
      machine({ serverId: 'viewer', displayName: 'Shared Viewer', os: 'win', accessRole: 'viewer', online: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] }),
      machine({ serverId: 'offline', displayName: 'Offline Win', os: 'win', accessRole: 'owner', online: false, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] }),
      machine({ serverId: 'already-ready', displayName: 'Already Ready', os: 'win', accessRole: 'owner', online: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_CAPABILITY] }),
      machine({ serverId: 'updating', displayName: 'Updating', os: 'win', accessRole: 'owner', online: true, updateAvailable: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    const button = await waitFor(() => {
      const candidate = container.querySelector('.controlled-nodes-install-worker');
      if (!(candidate instanceof HTMLButtonElement)) throw new Error('install button not found');
      return candidate;
    });

    const installButtons = container.querySelectorAll('.controlled-nodes-install-worker');
    expect(installButtons).toHaveLength(2);
    expect(button.closest('li')?.textContent).toContain('Missing Worker');
    expect(installButtons[1]?.closest('li')?.textContent).toContain('Metadata Linux');
    expect(container.textContent).toContain('Windows Without Evidence');
    expect(installButtons[0]?.closest('li')?.textContent).not.toContain('Windows Without Evidence');
    expect(installButtons[1]?.closest('li')?.textContent).not.toContain('Windows Without Evidence');
    expect(button.textContent).toBe('remote_desktop.install_worker');
    fireEvent.click(button);
    await waitFor(() => expect(installMachineRemoteDesktopWorker).toHaveBeenCalledWith('missing'));
    expect(refetch).toHaveBeenCalled();
  });

  it('opens manual install dialog for Linux machine when sudo is required, without calling API', async () => {
    machines = [machine({
      serverId: 'linux-sudo-needed',
      displayName: 'Linux No Sudo',
      os: 'linux',
      accessRole: 'owner',
      online: true,
      capabilities: [
        REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
        REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY,
      ],
    })];
    const { container } = render(<ControlledNodesPanel />);
    const button = await waitFor(() => {
      const candidate = container.querySelector('.controlled-nodes-install-worker');
      if (!(candidate instanceof HTMLButtonElement)) throw new Error('install button not found');
      return candidate;
    });

    expect(button.textContent).toBe('remote_desktop.linux_manual_command');
    fireEvent.click(button);

    expect(installMachineRemoteDesktopWorker).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="linux-desktop-manual-install-dialog"]')).not.toBeNull();
    expect(container.textContent).toContain('remote_desktop.linux_manual_install_title');
    expect(container.textContent).toContain('remote_desktop.linux_manual_install_sudo_notice');
  });

  it('keeps the quick-install action visible after a bounded install failure', async () => {
    installMachineRemoteDesktopWorker.mockRejectedValueOnce(new Error('unavailable'));
    machines = [machine({
      serverId: 'repair-failed',
      displayName: 'Repair Me',
      os: 'win',
      accessRole: 'owner',
      online: true,
      capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY],
    })];
    const { container } = render(<ControlledNodesPanel />);
    const button = await waitFor(() => container.querySelector('.controlled-nodes-install-worker') as HTMLButtonElement);
    fireEvent.click(button);

    await waitFor(() => expect(container.textContent).toContain('remote_desktop.install_failed'));
    expect(container.querySelector('.controlled-nodes-install-worker')).not.toBeNull();
    expect((container.querySelector('.controlled-nodes-install-worker') as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens the Remote Desktop panel from the machine action', async () => {
    const onOpenRemoteDesktop = vi.fn();
    machines = [
      machine({
        serverId: 'desktop-ready',
        displayName: 'Desktop Ready',
        os: 'win',
        accessRole: 'owner',
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
    ];
    const { container } = render(
      <ControlledNodesPanel onOpenRemoteDesktop={onOpenRemoteDesktop} />,
    );
    await waitFor(() => expect(container.querySelector('.controlled-nodes-remote-desktop')).not.toBeNull());

    fireEvent.click(container.querySelector('.controlled-nodes-remote-desktop')!);

    expect(onOpenRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteDesktop).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'desktop-ready',
      displayName: 'Desktop Ready',
    }));
    expect(container.querySelector('.remote-desktop-panel')).toBeNull();
  });

  it.each([390, 1280])('explains missing Screen Recording permission at %ipx even with conflicting OS metadata', async (width) => {
    setViewportWidth(width);
    machines = [
      machine({
        serverId: 'mac-capture-missing',
        refName: 'mac-capture-missing',
        displayName: 'Capture Missing',
        // Deliberately contradictory descriptive metadata: readiness must come
        // from the advertised profile, not this field.
        os: 'win',
        online: true,
        execEnabled: true,
        capabilities: [
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
          REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
          REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        ],
      }),
      machine({
        serverId: 'legacy-on-mac-metadata',
        refName: 'legacy-on-mac-metadata',
        displayName: 'Legacy Ready',
        os: 'mac',
        online: true,
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel onOpenRemoteDesktop={vi.fn()} />);
    await waitFor(() => expect(container.textContent).toContain('Capture Missing'));

    const rows = [...container.querySelectorAll('.controlled-nodes-machine-row')];
    const missing = rows.find((row) => row.textContent?.includes('Capture Missing'))!;
    const legacy = rows.find((row) => row.textContent?.includes('Legacy Ready'))!;
    expect(missing.querySelector('[data-readiness="screen_recording_required"]')).not.toBeNull();
    expect(missing.textContent).toContain('remote_desktop.macos_screen_recording_guidance');
    // Not openable -- but no longer silent either. The machine is one grant
    // away, so it offers to ask for it rather than showing nothing, which read
    // as "this Mac will never do remote desktop".
    const permission = missing.querySelector('.controlled-nodes-remote-desktop.is-permission-required');
    expect(permission).not.toBeNull();
    expect(permission!.textContent).toBe('remote_desktop.request_permission');
    expect(permission!.querySelector('svg')).toBeNull();
    expect(missing.querySelector(
      '.controlled-nodes-remote-desktop:not(.is-permission-required)',
    )).toBeNull();
    expect(legacy.querySelector('.remote-desktop-readiness')).toBeNull();
    expect(legacy.querySelector('.controlled-nodes-remote-desktop')).not.toBeNull();
    expect(legacy.querySelector('.is-permission-required')).toBeNull();
  });

  it('keeps one Share entry and opens Owner invitations inside that dialog without connecting', async () => {
    const onOpenRemoteDesktop = vi.fn();
    machines = [
      machine({
        serverId: 'desktop-owner',
        remoteDesktopHostId: 'canonical-host-owner',
        displayName: 'Owner Desktop',
        os: 'win',
        accessRole: 'owner',
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
      machine({
        serverId: 'desktop-participant',
        remoteDesktopHostId: 'canonical-host-participant',
        displayName: 'Participant Desktop',
        os: 'win',
        accessRole: 'participant',
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
    ];
    const { container, getByTestId } = render(
      <ControlledNodesPanel onOpenRemoteDesktop={onOpenRemoteDesktop} />,
    );
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-remote-desktop')).toHaveLength(2));

    expect(container.querySelector('.controlled-nodes-remote-desktop-access')).toBeNull();
    const ownerCard = [...container.querySelectorAll('.controlled-nodes-machine-row')]
      .find((card) => card.textContent?.includes('Owner Desktop'))!;
    fireEvent.click(ownerCard.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    const shareButton = ownerCard.querySelector('.controlled-nodes-mobile-menu-panel .share-revoke-btn');
    expect(shareButton).not.toBeNull();
    fireEvent.click(shareButton!);

    const shareTabs = container.querySelectorAll('.share-dialog-tab');
    expect(shareTabs).toHaveLength(2);
    fireEvent.click(shareTabs[1]!);

    expect(onOpenRemoteDesktop).not.toHaveBeenCalled();
    expect(getByTestId('remote-desktop-owner-access').textContent)
      .toBe('canonical-host-owner:Owner Desktop');
    expect(container.querySelector('.remote-desktop-panel')).toBeNull();
  });

  it('renames only the mutable display name and refreshes the list', async () => {
    machines = [machine({ serverId: 'srv-rename', refName: 'stable-ref', displayName: 'Old name' })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Old name'));

    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('.controlled-nodes-rename')!);
    const input = container.querySelector('.controlled-nodes-rename-input') as HTMLInputElement;
    expect(input.value).toBe('Old name');
    fireEvent.input(input, { target: { value: 'New display name' } });
    fireEvent.click(container.querySelector('.controlled-nodes-rename-save')!);

    await waitFor(() => expect(renameMachine).toHaveBeenCalledWith('srv-rename', 'New display name'));
    expect(refetch).toHaveBeenCalled();
    expect(container.textContent).toContain(CONTROLLED_NODE_ID_MIN);
  });

  it('does not report a successful rename as failed when its refresh fails', async () => {
    rejectRefreshAfterInitialLoad();
    machines = [machine({ serverId: 'rename-refresh', displayName: 'Old refresh name' })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Old refresh name'));

    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('.controlled-nodes-rename')!);
    fireEvent.input(container.querySelector('.controlled-nodes-rename-input')!, { target: { value: 'New refresh name' } });
    fireEvent.click(container.querySelector('.controlled-nodes-rename-save')!);

    await waitFor(() => expect(renameMachine).toHaveBeenCalledWith('rename-refresh', 'New refresh name'));
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.refresh_error'));
    expect(container.textContent).not.toContain('controlled_nodes.error_generic');
  });

  it('rejects an invalid display name before calling the API', async () => {
    machines = [machine({ serverId: 'srv-invalid', displayName: 'Old name' })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Old name'));
    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('.controlled-nodes-rename')!);
    fireEvent.input(container.querySelector('.controlled-nodes-rename-input')!, { target: { value: '   ' } });
    fireEvent.click(container.querySelector('.controlled-nodes-rename-save')!);

    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.rename_invalid'));
    expect(renameMachine).not.toHaveBeenCalled();
  });

  it('revoke uses in-place ConfirmButton confirmation and supports Escape/outside disarm without closing the menu prematurely', async () => {
    machines = [machine({ serverId: 'srv2', displayName: 'Mac' })];
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { container } = render(<ControlledNodesPanel />);
    try {
      await waitFor(() => expect(container.textContent).toContain('Mac'));
      fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
      const revoke = container.querySelector('.controlled-nodes-revoke') as HTMLButtonElement | null;
      expect(revoke).toBeTruthy();

      // First click arms in-place and keeps the overflow menu open.
      fireEvent.click(revoke!);
      expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeTruthy();
      expect(revoke!.getAttribute('data-armed')).toBe('true');
      expect(revoke!.textContent).toContain('controlled_nodes.confirm_again');
      expect(revokeMachine).not.toHaveBeenCalled();

      // Escape disarms the button without closing the overflow menu; second Escape closes the menu.
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeTruthy();
      expect(revoke!.getAttribute('data-armed')).toBeNull();
      expect(revoke!.textContent).toContain('controlled_nodes.revoke');
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();

      // Re-open, arm, then outside click disarms without revoking.
      fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
      fireEvent.click(container.querySelector('.controlled-nodes-revoke')!);
      expect(container.querySelector('.controlled-nodes-revoke')?.getAttribute('data-armed')).toBe('true');
      fireEvent.click(document.body);
      expect(container.querySelector('.controlled-nodes-revoke')?.getAttribute('data-armed')).toBeNull();
      expect(revokeMachine).not.toHaveBeenCalled();

      // Arm + second click confirms and closes the overflow menu.
      fireEvent.click(container.querySelector('.controlled-nodes-revoke')!);
      fireEvent.click(container.querySelector('.controlled-nodes-revoke')!);
      await waitFor(() => expect(revokeMachine).toHaveBeenCalledWith('srv2'));
      expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('does not report a successful revoke as failed when its refresh fails', async () => {
    rejectRefreshAfterInitialLoad();
    machines = [machine({ serverId: 'revoke-refresh', displayName: 'Revoke Refresh' })];
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      const { container } = render(<ControlledNodesPanel />);
      await waitFor(() => expect(container.textContent).toContain('Revoke Refresh'));

      fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
      fireEvent.click(container.querySelector('.controlled-nodes-revoke')!);
      fireEvent.click(container.querySelector('.controlled-nodes-revoke')!);

      await waitFor(() => expect(revokeMachine).toHaveBeenCalledWith('revoke-refresh'));
      await waitFor(() => expect(container.textContent).toContain('controlled_nodes.refresh_error'));
      expect(container.textContent).not.toContain('controlled_nodes.error_generic');
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });
});

/**
 * The copy-command button had only a static layout assertion, so nothing
 * verified what actually reaches the clipboard. That matters more here than for
 * an ordinary copy control: this string is pasted into a root shell, and an
 * unpinned transport would follow an HTTPS→HTTP redirect into `sudo sh`.
 */
describe('ControlledNodesPanel — copy install command', () => {
  it('copies the minted command verbatim, transport pin included', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    const { container } = renderInstallTab();

    const btn = await waitFor(() => {
      const b = container.querySelector(
        '.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn',
      );
      if (!b) throw new Error('copy-command button not found');
      return b;
    });
    fireEvent.click(btn);

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(createControlledNodeInstallCommand)
      .toHaveBeenCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
    const copied = String(writeText.mock.calls[0]?.[0] ?? '');
    // Verbatim: the UI must not reformat, wrap or truncate a command that will
    // be executed as root.
    expect(copied).toBe((await createControlledNodeInstallCommand.mock.results[0]!.value).command);
    // The redirect pin must survive the copy: this string is executed elevated.
    expect(copied).toContain('-MaximumRedirection 0');
    await waitFor(() =>
      expect(btn.textContent).toContain('controlled_nodes.copy_install_command_copied'));
  });

  it('reaches the clipboard on an iPhone, where a write after the mint is refused', async () => {
    // The reported bug: on some iPhones the button answered "无法复制命令,
    // 请检查剪贴板权限" -- at people whose permissions were fine. iOS only
    // allows a clipboard write while the tap still counts as a user
    // activation, and awaiting the mint spends it. Chrome and most Android
    // browsers allow the late write, which is why it worked on one phone and
    // not another.
    //
    // This clipboard refuses exactly what iOS refuses.
    const clipboard = installClipboardStub({ activationExpired: true });
    try {
      const { container } = renderInstallTab();
      const btn = await waitFor(() => {
        const b = container.querySelector(
          '.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn',
        );
        if (!b) throw new Error('copy-command button not found');
        return b;
      });
      fireEvent.click(btn);
      // Everything from here on counts as after the tap.
      clipboard.endGesture();

      await waitFor(() =>
        expect(btn.textContent).toContain('controlled_nodes.copy_install_command_copied'));
      expect(clipboard.written).toEqual([
        (await createControlledNodeInstallCommand.mock.results[0]!.value).command,
      ]);
      expect(container.textContent)
        .not.toContain('controlled_nodes.copy_install_command_clipboard_error');
    } finally {
      removeClipboardStub();
    }
  });

  it('still blames the mint, not the clipboard, when minting is what failed', async () => {
    // Telling someone to check a permission they have, because a server call
    // failed, is the same bug wearing a different hat.
    installClipboardStub();
    createControlledNodeInstallCommand.mockRejectedValueOnce(new Error('nope'));
    try {
      const { container } = renderInstallTab();
      const btn = await waitFor(() => {
        const b = container.querySelector(
          '.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn',
        );
        if (!b) throw new Error('copy-command button not found');
        return b;
      });
      fireEvent.click(btn);
      await waitFor(() =>
        expect(container.textContent).toContain('controlled_nodes.copy_install_command_error'));
      expect(container.textContent)
        .not.toContain('controlled_nodes.copy_install_command_clipboard_error');
    } finally {
      removeClipboardStub();
    }
  });

  it('reports a denied clipboard instead of claiming the command was copied', async () => {
    const writeText = vi.fn(async () => { throw new Error('denied'); });
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    const previousExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', {
      configurable: true, writable: true, value: vi.fn(() => false),
    });
    try {
      const { container } = renderInstallTab();
      const btn = await waitFor(() => {
        const b = container.querySelector(
          '.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn',
        );
        if (!b) throw new Error('copy-command button not found');
        return b;
      });
      fireEvent.click(btn);
      await waitFor(() => {
        const alert = container.querySelector('.controlled-nodes-error');
        expect(alert?.textContent).toContain('controlled_nodes.copy_install_command_clipboard_error');
      });
      // No success flash for a copy that never reached the clipboard: the
      // operator would otherwise walk to the target machine with nothing.
      expect(btn.textContent).not.toContain('controlled_nodes.copy_install_command_copied');
    } finally {
      if (previousExecCommand) Object.defineProperty(document, 'execCommand', previousExecCommand);
      else delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('surfaces a mint failure without pretending anything was copied', async () => {
    createControlledNodeInstallCommand.mockRejectedValueOnce(new Error('boom'));
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const b = container.querySelector(
        '.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn',
      );
      if (!b) throw new Error('copy-command button not found');
      return b;
    });
    fireEvent.click(btn);
    await waitFor(() => {
      const alert = container.querySelector('.controlled-nodes-error');
      expect(alert?.textContent).toContain('controlled_nodes.copy_install_command_error');
    });
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe('ControlledNodesPanel teams tab', () => {
  /** These actions change who can reach a machine, so they ask again first. */
  const confirmClick = async (el: HTMLButtonElement) => {
    await act(async () => { fireEvent.click(el); });
    await act(async () => { fireEvent.click(el); });
  };

  const openTeams = (container: HTMLElement) => act(() => {
    (container.querySelector('[data-testid="controlled-nodes-tab-teams"]') as HTMLButtonElement).click();
  });

  it('adds a machine by picking it, and removes the ones already in the group', async () => {
    // The group panel answers "what is in this group". It used to list every
    // machine you own with an Add button, so it looked identical whichever
    // group was selected.
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    machines = [
      {
        serverId: 'srv-in', nodeId: '1234567890', refName: 'in', displayName: 'Already in',
        online: true, execEnabled: true, accessRole: 'owner' as const,
        teamIds: ['team-1'], teamNames: ['Ops'],
      },
      {
        serverId: 'srv-out', nodeId: '1234567891', refName: 'out', displayName: 'Not in',
        online: true, execEnabled: true, accessRole: 'owner' as const,
      },
    ];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    const pick = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-machine-pick"]') as HTMLSelectElement | null;
      if (!el) throw new Error('machine picker not rendered');
      return el;
    });
    // Only machines that are NOT already in the group are offerable.
    const options = Array.from(pick.querySelectorAll('option')).map((o) => o.value);
    expect(options).toEqual(['', 'srv-out']);
    // And the one already in it is listed with a way out, not a way in.
    expect(container.querySelector('[data-testid="controlled-nodes-team-machine-remove-srv-in"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="controlled-nodes-team-machine-remove-srv-out"]')).toBeNull();

    await act(async () => { fireEvent.input(pick, { target: { value: 'srv-out' } }); });
    const add = container.querySelector('[data-testid="controlled-nodes-machine-add"]') as HTMLButtonElement;
    await act(async () => { fireEvent.click(add); });
    expect(setMachineGroupMembership, 'one click only arms it').not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(add); });
    expect(setMachineGroupMembership).toHaveBeenCalledWith('srv-out', 'team-1', true);

    // The panel disables its actions while one is in flight, so wait for the
    // add to finish rather than clicking into a disabled button and calling
    // that a failure.
    const removeIn = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-team-machine-remove-srv-in"]') as HTMLButtonElement | null;
      if (!el || el.disabled) throw new Error('remove action still busy');
      return el;
    });
    await confirmClick(removeIn);
    // Names the group it is leaving and says so explicitly. A machine can be in
    // several, so there is no "the" group to clear, and a body that omitted
    // either half must not be able to change membership by default.
    expect(setMachineGroupMembership).toHaveBeenLastCalledWith('srv-in', 'team-1', false);
  });

  it('says what went wrong instead of showing a status code', async () => {
    // "Add user" answered 404 and the screen said nothing, which is
    // indistinguishable from a broken button.
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    const { ApiError } = await import('../src/api.js');
    addTeamMember.mockRejectedValueOnce(new ApiError(404, JSON.stringify({ error: 'user_not_found' })));
    machines = [];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    const input = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-member-name"]') as HTMLInputElement | null;
      if (!el) throw new Error('member input not rendered');
      return el;
    });
    await act(async () => { fireEvent.input(input, { target: { value: 'ghost' } }); });
    await confirmClick(container.querySelector('[data-testid="controlled-nodes-member-add"]') as HTMLButtonElement);

    await waitFor(() => {
      expect(container.textContent).toContain('controlled_nodes.team_error_user_not_found');
    });
    expect(container.textContent, 'a raw status code is not an explanation').not.toContain('API 404');
  });

  it('never offers to file a machine the person does not own', async () => {
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    machines = [{
      serverId: 'srv-2', nodeId: '1234567891', refName: 'theirs', displayName: 'Theirs',
      online: true, execEnabled: true, accessRole: 'participant' as const,
    }];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);
    await waitFor(() => expect(container.textContent).toContain('controlled_nodes.team_machines'));
    // Putting someone else's machine into your group is not filing it, it is
    // taking it.
    expect(container.querySelector('[data-testid="controlled-nodes-team-machine-srv-2"]')).toBeNull();
  });

  it('adds a member by username, the same identifier machine sharing uses', async () => {
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    const input = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-member-name"]') as HTMLInputElement | null;
      if (!el) throw new Error('member input not rendered');
      return el;
    });
    await act(async () => { fireEvent.input(input, { target: { value: 'alice' } }); });
    await confirmClick(container.querySelector('[data-testid="controlled-nodes-member-add"]') as HTMLButtonElement);
    expect(addTeamMember).toHaveBeenCalledWith('team-1', 'alice');
  });

  it('lets only the owner change roles, and never the owner s own', async () => {
    // Three roles, and the owner is the only one who appoints admins. A team
    // where nobody can appoint anyone is a team nobody can run.
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'admin' as const }]);
    getTeam.mockResolvedValue({
      id: 'team-1',
      name: 'Ops',
      myRole: 'admin',
      members: [
        { user_id: 'u-owner', username: 'boss', role: 'owner' as const, joined_at: 1 },
        { user_id: 'u-mate', username: 'mate', role: 'member' as const, joined_at: 2 },
      ],
    });
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    await waitFor(() => expect(container.textContent).toContain('mate'));
    // An admin may add and remove, but may not promote.
    expect(container.querySelector('[data-testid="controlled-nodes-member-role-u-mate"]')).toBeNull();
    expect(container.querySelector('[data-testid="controlled-nodes-member-remove-u-mate"]')).not.toBeNull();
    // Nobody demotes the owner, including the owner.
    expect(container.querySelector('[data-testid="controlled-nodes-member-role-u-owner"]')).toBeNull();
    expect(container.querySelector('[data-testid="controlled-nodes-member-remove-u-owner"]')).toBeNull();
  });

  it('shows a plain member their team without management controls', async () => {
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'member' as const }]);
    getTeam.mockResolvedValue({
      id: 'team-1',
      name: 'Ops',
      myRole: 'member',
      members: [{ user_id: 'u-mate', username: 'mate', role: 'member' as const, joined_at: 2 }],
    });
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    await waitFor(() => expect(container.textContent).toContain('mate'));
    expect(container.querySelector('[data-testid="controlled-nodes-member-name"]')).toBeNull();
    expect(container.querySelector('[data-testid="controlled-nodes-member-remove-u-mate"]')).toBeNull();
  });
});

describe('ControlledNodesPanel machine grouping', () => {
  const mine = {
    serverId: 'srv-mine', nodeId: '1234567890', refName: 'mine', displayName: 'Mine',
    online: true, execEnabled: true, accessRole: 'owner' as const,
  };
  const viaTeam = {
    serverId: 'srv-team', nodeId: '1234567891', refName: 'team', displayName: 'Team box',
    online: true, execEnabled: true, accessRole: 'participant' as const,
    teamIds: ['team-1'], teamNames: ['Ops'],
  };

  it('defaults to what is yours and shared with you, not the team s machines', async () => {
    // Reached-through-a-team and shared-with-me-directly are different things.
    // Pouring them into one list means reading it apart every time.
    machines = [mine, viaTeam];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Mine'));
    expect(container.textContent).not.toContain('Team box');

    await act(async () => {
      (container.querySelector('[data-testid="controlled-nodes-group-team-1"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('Team box');
    expect(container.textContent).not.toContain('Mine');

    await act(async () => {
      (container.querySelector('[data-testid="controlled-nodes-group-all"]') as HTMLButtonElement).click();
    });
    // Nothing is unreachable: All still shows both.
    expect(container.textContent).toContain('Mine');
    expect(container.textContent).toContain('Team box');
  });

  it('keeps your own machine on the default view after you file it in a group', async () => {
    // Filing your own device in a group shares it; it does not put it away.
    // It used to vanish from the list you land on, which reads as a lost
    // device rather than a shared one.
    const mineGrouped = { ...mine, teamIds: ['team-1'], teamNames: ['Ops'] };
    machines = [mineGrouped, viaTeam];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Mine'));
    // Still not the one reachable only through the group.
    expect(container.textContent).not.toContain('Team box');

    // And it is under its group as well, not instead.
    await act(async () => {
      (container.querySelector('[data-testid="controlled-nodes-group-team-1"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('Mine');
    expect(container.textContent).toContain('Team box');
  });

  it('remembers the chosen group across closing and reopening the panel', async () => {
    const mineGrouped = { ...mine, teamIds: ['team-1'], teamNames: ['Ops'] };
    machines = [mineGrouped, viaTeam];
    const first = render(<ControlledNodesPanel />);
    await waitFor(() => expect(first.container.textContent).toContain('Mine'));
    await act(async () => {
      (first.container.querySelector('[data-testid="controlled-nodes-group-team-1"]') as HTMLButtonElement).click();
    });
    first.unmount();

    const reopened = render(<ControlledNodesPanel />);
    await waitFor(() => expect(reopened.container.textContent).toContain('Team box'));
    expect(reopened.container.querySelector('[data-testid="controlled-nodes-group-team-1"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('falls back to the default view when the remembered group is gone, without forgetting it', async () => {
    localStorage.setItem(MACHINE_GROUP_STORAGE_KEY, JSON.stringify({ version: 1, group: 'team-gone' }));
    const mineGrouped = { ...mine, teamIds: ['team-1'], teamNames: ['Ops'] };
    machines = [mineGrouped, viaTeam];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Mine'));
    expect(container.querySelector('[data-testid="controlled-nodes-group-direct"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).not.toContain('Team box');
    expect(JSON.parse(localStorage.getItem(MACHINE_GROUP_STORAGE_KEY)!)).toEqual({ version: 1, group: 'team-gone' });
  });

  it('puts a count on every group tab, matching what the tab opens', async () => {
    const mineGrouped = { ...mine, teamIds: ['team-1'], teamNames: ['Ops'] };
    machines = [mineGrouped, viaTeam];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Mine'));

    const countOf = (id: string): string | undefined => container
      .querySelector(`[data-testid="controlled-nodes-group-${id}"] .controlled-nodes-team-chip-count`)
      ?.textContent ?? undefined;
    expect(countOf('direct'), 'your own grouped machine counts here too').toBe('1');
    expect(countOf('team-1')).toBe('2');
    expect(countOf('all')).toBe('2');

    // The number has to agree with the list, or it is decoration.
    await act(async () => {
      (container.querySelector('[data-testid="controlled-nodes-group-team-1"]') as HTMLButtonElement).click();
    });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(2);
  });

  it('shows no group filter at all when no machine is in a team', async () => {
    // A chooser with one choice is furniture.
    machines = [mine];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Mine'));
    expect(container.querySelector('.controlled-nodes-group-filter')).toBeNull();
  });

  it('keeps verification devices on their own tab, out of the machine list', async () => {
    machines = [mine];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Mine'));
    expect(container.textContent).not.toContain('controlled_nodes.verification.title');

    await act(async () => {
      (container.querySelector('[data-testid="controlled-nodes-tab-verification"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('controlled_nodes.verification.title');
    expect(container.textContent, 'the machine list is not on this tab').not.toContain('Mine');
  });
});

describe('ControlledNodesPanel install instructions', () => {
  it('gives each OS both routes as full-width rows, not spans in a 64px column', async () => {
    // They were two <span>s dropped straight into a two-column grid whose first
    // track is 64px, so the second one wrapped at about a dozen characters and
    // read as a vertical ribbon. The regression is a layout one, so the shape
    // is what is asserted: a labelled row per route, inside the OS card.
    const { container } = renderInstallTab();
    const card = await waitFor(() => {
      const el = container.querySelector('.controlled-nodes-usage-os li');
      if (!el) throw new Error('per-OS install card not rendered');
      return el;
    });

    const routes = card.querySelectorAll('.controlled-nodes-usage-route');
    expect(routes, 'both install routes, every OS').toHaveLength(2);
    for (const route of Array.from(routes)) {
      // A tag plus a paragraph. A bare text node would land in whatever grid
      // cell came next, which is exactly how this broke.
      expect(route.querySelector('.controlled-nodes-usage-route-tag')).not.toBeNull();
      expect(route.querySelector('p')).not.toBeNull();
    }
    expect(card.textContent).toContain('controlled_nodes.usage_route_command');
    expect(card.textContent).toContain('controlled_nodes.usage_route_download');
  });

  it('does not squeeze the instructions into a 64px track', async () => {
    const css = readStylesheetWithImports(resolve(dirname(fileURLToPath(import.meta.url)), '../src/styles.css'));
    const block = css.slice(css.indexOf('.controlled-nodes-usage-os li {'));
    // The old rule. Reintroducing it puts the text back in the ribbon.
    expect(block.slice(0, 400)).not.toContain('grid-template-columns: 64px');
    expect(css).toContain('.controlled-nodes-usage-route {');
  });
});

describe('ControlledNodesPanel group rename and delete', () => {
  const openTeams = (container: HTMLElement) => act(() => {
    (container.querySelector('[data-testid="controlled-nodes-tab-teams"]') as HTMLButtonElement).click();
  });
  const owned = (over: Record<string, unknown> = {}) => ({
    serverId: 'srv-1', nodeId: '1234567890', refName: 'm', displayName: 'Mine',
    online: true, execEnabled: true, accessRole: 'owner' as const, ...over,
  });

  it('renames a group, and will not send a blank name', async () => {
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    machines = [];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    const input = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-group-rename"]') as HTMLInputElement | null;
      if (!el) throw new Error('rename input not rendered');
      return el;
    });
    const save = container.querySelector('[data-testid="controlled-nodes-group-rename-save"]') as HTMLButtonElement;
    expect(save.disabled, 'an empty name is not a rename').toBe(true);

    await act(async () => { fireEvent.input(input, { target: { value: '  运维组  ' } }); });
    await act(async () => { fireEvent.click(save); });
    expect(renameTeam).toHaveBeenCalledWith('team-1', '运维组');
  });

  it('will not offer delete while machines are still in the group, and says why', async () => {
    // Disabled with the reason on it rather than clickable and then refused:
    // the machines have to come out first, and that is something to be told
    // before trying.
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    machines = [owned({ teamIds: ['team-1'], teamNames: ['Ops'] })];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="controlled-nodes-group-delete-blocked"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="controlled-nodes-group-delete"]')).toBeNull();
    expect(deleteTeam).not.toHaveBeenCalled();
  });

  it('deletes an empty group, and asks once first', async () => {
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'owner' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    machines = [owned()];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    const del = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-group-delete"]') as HTMLButtonElement | null;
      if (!el) throw new Error('delete action not rendered');
      return el;
    });
    await act(async () => { fireEvent.click(del); });
    expect(deleteTeam, 'one click only arms it').not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(del); });
    expect(deleteTeam).toHaveBeenCalledWith('team-1');
  });

  it('shows an admin rename but never delete, and a member neither', async () => {
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'admin' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'admin', members: [] });
    machines = [];
    const { container: asAdmin } = render(<ControlledNodesPanel />);
    openTeams(asAdmin);
    await waitFor(() => {
      expect(asAdmin.querySelector('[data-testid="controlled-nodes-group-rename"]')).not.toBeNull();
    });
    expect(asAdmin.querySelector('[data-testid="controlled-nodes-group-delete"]')).toBeNull();

    cleanup();
    listTeams.mockResolvedValue([{ id: 'team-1', name: 'Ops', role: 'member' as const }]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'member', members: [] });
    const { container: asMember } = render(<ControlledNodesPanel />);
    openTeams(asMember);
    await waitFor(() => expect(asMember.textContent).toContain('controlled_nodes.team_machines'));
    expect(asMember.querySelector('[data-testid="controlled-nodes-group-rename"]')).toBeNull();
    expect(asMember.querySelector('[data-testid="controlled-nodes-group-delete"]')).toBeNull();
  });

  it('lists a machine under every group it is in', async () => {
    listTeams.mockResolvedValue([
      { id: 'team-1', name: 'Ops', role: 'owner' as const },
      { id: 'team-2', name: 'Support', role: 'owner' as const },
    ]);
    getTeam.mockResolvedValue({ id: 'team-1', name: 'Ops', myRole: 'owner', members: [] });
    machines = [owned({ teamIds: ['team-1', 'team-2'], teamNames: ['Ops', 'Support'] })];
    const { container } = render(<ControlledNodesPanel />);
    openTeams(container);

    // It is offered a way OUT of the selected group, not a way in.
    await waitFor(() => {
      expect(container.querySelector('[data-testid="controlled-nodes-team-machine-remove-srv-1"]')).not.toBeNull();
    });
    // And both chips carry a count of one for the same machine, because it
    // really is in both.
    expect(container.querySelector('[data-testid="controlled-nodes-team-chip-team-1"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="controlled-nodes-team-chip-team-2"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="controlled-nodes-machine-pick"]')).toBeNull();
  });

  it('opens the formal control surface, shows authoritative upgrade state, and de-duplicates retry', async () => {
    machines = [owned({ serverId: 'control-node', displayName: 'Control Node', updateAvailable: true })];
    let resolveRetry: ((value: unknown) => void) | undefined;
    requestMachineUpgrade.mockImplementation(() => new Promise((resolve) => { resolveRetry = resolve; }));
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(getMachineUpgradeStatus).toHaveBeenCalledWith('control-node'));
    fireEvent.click(container.querySelector('.controlled-nodes-control-toggle')!);
    expect(container.querySelector('[data-testid="controlled-node-panel-control-node"]')?.textContent)
      .toContain('controlled_nodes.upgrade_status_pending_offline');
    const retry = container.querySelector('.controlled-nodes-upgrade-retry') as HTMLButtonElement;
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(requestMachineUpgrade).toHaveBeenCalledTimes(1);
    resolveRetry?.({ ok: true, deliveryStatus: 'sent', currentVersion: '2026.4.904-dev.876', latestVersion: '2026.4.905-dev.877' });
  });

  it('distinguishes the daemon release from the worker version actually installed', async () => {
    getMachineUpgradeStatus.mockResolvedValueOnce({
      currentVersion: '2026.10.5425-dev.5872',
      latestVersion: '2026.10.5425-dev.5872',
      upgrade: null,
    });
    machines = [machine({
      serverId: 'version-node',
      daemonVersion: '2026.10.5425-dev.5872',
      workerRefresh: {
        attemptId: 'attempt-1', phase: 'failed',
        installedVersion: '2026.9.5113-dev.5644', reason: 'worker_current', recordedAt: 1,
      },
    })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(getMachineUpgradeStatus).toHaveBeenCalledWith('version-node'));
    fireEvent.click(container.querySelector('.controlled-nodes-control-toggle')!);
    const panel = container.querySelector('[data-testid="controlled-node-panel-version-node"]')!;
    expect(panel.textContent).toContain('server.daemon_current_version');
    expect(panel.textContent).toContain('2026.10.5425-dev.5872');
    expect(panel.textContent).toContain('controlled_nodes.worker_version');
    expect(container.querySelector('[data-testid="controlled-node-worker-version-version-node"]')?.textContent)
      .toContain('2026.9.5113-dev.5644');
  });

  it('keeps the controlled-node command deck dark, layered, and single-line for retry', () => {
    const css = readStylesheetWithImports(resolve(dirname(fileURLToPath(import.meta.url)), '../src/styles.css'));
    const panelStart = css.indexOf('.controlled-nodes-control-toggle,');
    expect(panelStart).toBeGreaterThanOrEqual(0);
    const panelSkin = css.slice(panelStart, css.indexOf('.controlled-nodes-upgrade-summary,', panelStart));
    expect(panelSkin).not.toContain('var(--surface-2');
    expect(panelSkin).not.toContain('#fff');
    expect(css).toContain('.controlled-nodes-control-panel {');
    expect(css).toContain('.controlled-nodes-control-panel button:focus-visible');
    expect(css).toContain('.controlled-nodes-danger-action');
    const retryStart = css.lastIndexOf('.controlled-nodes-upgrade-retry,');
    const retryRule = css.slice(retryStart, css.indexOf('}', retryStart));
    expect(retryRule).toContain('white-space: nowrap');
    expect(retryRule).toContain('text-overflow: ellipsis');
  });

  it('keeps viewer controls visible but disables upgrade and connection actions', async () => {
    machines = [machine({ serverId: 'viewer-node', accessRole: 'viewer', online: true, updateAvailable: true })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(getMachineUpgradeStatus).toHaveBeenCalledWith('viewer-node'));
    fireEvent.click(container.querySelector('.controlled-nodes-control-toggle')!);
    expect((container.querySelector('.controlled-nodes-upgrade-retry') as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('.controlled-nodes-control-panel')).not.toBeNull();
  });
});


describe('group label management is not device control', () => {
  it.each([false,true])('live canRename=%s projects only rename to a group Participant', async (canRename) => {
    machines = [machine({serverId:'group-device',displayName:'Group device',accessRole:'participant',canRename,execEnabled:true})];
    const {container} = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Group device'));
    const trigger = container.querySelector('.controlled-nodes-mobile-menu-trigger');
    expect(trigger !== null).toBe(canRename);
    for (const selector of ['.controlled-nodes-exec-toggle','.controlled-nodes-revoke','.controlled-nodes-auto-unlock','.share-revoke-btn']) expect(container.querySelector(selector)).toBeNull();
    if (canRename) {
      fireEvent.click(trigger!);
      const menu = container.querySelector('.controlled-nodes-mobile-menu-panel')!;
      expect(menu.querySelector('.controlled-nodes-rename')).not.toBeNull();
      for (const selector of ['.controlled-nodes-exec-toggle','.controlled-nodes-revoke','.controlled-nodes-auto-unlock','.share-revoke-btn']) expect(menu.querySelector(selector)).toBeNull();
      renameMachine.mockClear();
      fireEvent.click(menu.querySelector('.controlled-nodes-rename')!);
      fireEvent.input(container.querySelector('.controlled-nodes-rename-input')!, {target:{value:'Group renamed'}});
      fireEvent.click(container.querySelector('.controlled-nodes-rename-save')!);
      await waitFor(() => expect(renameMachine).toHaveBeenCalledWith('group-device','Group renamed'));
    }
  });
});


it('group admins get a mobile rename-only menu while owner safety actions remain unavailable', async () => {
  setViewportSize(390,944);
  machines = [machine({serverId:'mobile-group',displayName:'Mobile group',accessRole:'participant',canRename:true,execEnabled:true})];
  const {container} = render(<ControlledNodesPanel />);
  await waitFor(() => expect(container.querySelector('.controlled-nodes-mobile-menu-trigger')).not.toBeNull());
  fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
  const menu = container.querySelector('.controlled-nodes-mobile-menu-panel')!;
  expect(menu.querySelector('.controlled-nodes-rename')).not.toBeNull();
  for (const selector of ['.controlled-nodes-exec-toggle','.controlled-nodes-revoke','.controlled-nodes-auto-unlock','.share-revoke-btn','.controlled-nodes-install-worker']) expect(menu.querySelector(selector)).toBeNull();
});

it('opens connect-by-id and saved remote devices in-app without window.open on mobile and desktop', async () => {
  setViewportSize(390, 844);
  savedRemoteDevices = [
    { id: 'saved-1', publicNodeId: '5123456789', displayName: 'Office PC', savedAt: 1_700_000_000_000 },
  ];
  const openSpy = vi.spyOn(window, 'open');
  const onConnectById = vi.fn();
  const { container, unmount } = render(<ControlledNodesPanel onConnectById={onConnectById} />);

  const savedSection = await waitFor(() => {
    const el = container.querySelector('.controlled-nodes-saved-remote');
    expect(el).not.toBeNull();
    return el!;
  });
  const headerConnectBtn = container.querySelector('.controlled-nodes-machines-actions button.controlled-nodes-wall') as HTMLButtonElement;
  fireEvent.click(headerConnectBtn);
  expect(onConnectById).toHaveBeenCalledWith();
  expect(openSpy).not.toHaveBeenCalled();

  const savedConnectBtn = savedSection.querySelector('button') as HTMLButtonElement;
  fireEvent.click(savedConnectBtn);
  expect(onConnectById).toHaveBeenLastCalledWith('5123456789');
  expect(openSpy).not.toHaveBeenCalled();
  unmount();

  // Fallback when rendered standalone without onConnectById still opens in-app overlay with prefilled ID.
  const fallback = render(<ControlledNodesPanel />);
  const fallbackSaved = await waitFor(() => {
    const el = fallback.container.querySelector('.controlled-nodes-saved-remote button');
    expect(el).not.toBeNull();
    return el as HTMLButtonElement;
  });
  fireEvent.click(fallbackSaved);
  expect(openSpy).not.toHaveBeenCalled();
  const overlay = await waitFor(() => {
    const element = document.body.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
    expect(element).not.toBeNull();
    return element;
  });
  const idInput = overlay.querySelector('input[inputmode="numeric"]') as HTMLInputElement;
  expect(idInput.value).toBe('5123456789');

  fireEvent.click(overlay.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
  expect(document.body.querySelector('.remote-desktop-guest-overlay')).toBeNull();
  openSpy.mockRestore();
});

it('renames saved remote devices inline via PATCH and clears back to public ID on blank input', async () => {
  savedRemoteDevices = [
    { id: 'saved-1', publicNodeId: '5123456789', displayName: 'Office PC', savedAt: 1_700_000_000_000 },
  ];
  const { container } = render(<ControlledNodesPanel onConnectById={vi.fn()} />);
  const renameBtn = await waitFor(() => {
    const section = container.querySelector('.controlled-nodes-saved-remote');
    expect(section).not.toBeNull();
    const btns = [...section!.querySelectorAll('button')];
    const target = btns.find((btn) => btn.textContent?.includes('remote_desktop.guest.rename'));
    expect(target).toBeTruthy();
    return target!;
  });
  fireEvent.click(renameBtn);
  const input = container.querySelector('.controlled-nodes-saved-remote-edit input') as HTMLInputElement;
  expect(input).not.toBeNull();
  fireEvent.input(input, { target: { value: 'Renamed Office' } });
  const saveBtn = [...container.querySelectorAll('.controlled-nodes-saved-remote-edit button')]
    .find((btn) => btn.textContent?.includes('remote_desktop.guest.rename_save'))!;
  fireEvent.click(saveBtn);
  await waitFor(() => {
    expect(container.querySelector('.controlled-nodes-saved-remote')?.textContent).toContain('Renamed Office');
  });

  // Clearing to whitespace resets displayName back to publicNodeId.
  const renameAgainBtn = [...container.querySelectorAll('.controlled-nodes-saved-remote button')]
    .find((btn) => btn.textContent?.includes('remote_desktop.guest.rename'))!;
  fireEvent.click(renameAgainBtn);
  const clearInput = container.querySelector('.controlled-nodes-saved-remote-edit input') as HTMLInputElement;
  fireEvent.input(clearInput, { target: { value: '   ' } });
  const clearSaveBtn = [...container.querySelectorAll('.controlled-nodes-saved-remote-edit button')]
    .find((btn) => btn.textContent?.includes('remote_desktop.guest.rename_save'))!;
  fireEvent.click(clearSaveBtn);
  await waitFor(() => {
    const text = container.querySelector('.controlled-nodes-saved-remote')?.textContent ?? '';
    expect(text).toContain('5123456789');
    expect(text).not.toContain('Renamed Office');
  });

  // Inline rename enforces the 80-code-point limit (not UTF-16 maxLength).
  const emoji80 = '😀'.repeat(80);
  const emoji81 = '😀'.repeat(81);
  const renameThirdBtn = [...container.querySelectorAll('.controlled-nodes-saved-remote button')]
    .find((btn) => btn.textContent?.includes('remote_desktop.guest.rename'))!;
  fireEvent.click(renameThirdBtn);
  const emojiInput = container.querySelector('.controlled-nodes-saved-remote-edit input') as HTMLInputElement;
  expect(emojiInput.hasAttribute('maxlength')).toBe(false);
  fireEvent.input(emojiInput, { target: { value: emoji81 } });
  const emojiSaveBtn = [...container.querySelectorAll('.controlled-nodes-saved-remote-edit button')]
    .find((btn) => btn.textContent?.includes('remote_desktop.guest.rename_save'))!;
  fireEvent.click(emojiSaveBtn);
  expect(await waitFor(() => container.textContent?.includes('remote_desktop.guest.bookmark_invalid_name'))).toBe(true);

  fireEvent.input(emojiInput, { target: { value: emoji80 } });
  fireEvent.click(emojiSaveBtn);
  await waitFor(() => {
    expect(container.querySelector('.controlled-nodes-saved-remote')?.textContent).toContain(emoji80);
  });
});

it('renders empty catalog state when only retired legacy modern and glibc217 artifacts are reported', async () => {
  const availability: ControlledNodeAvailability = {
    available: ['win', 'mac', 'linux'],
    artifacts: [
      { os: 'linux', arch: 'x64', filename: 'imcodes-node-linux', sizeBytes: 10 * 1024 * 1024, sha256: '1'.repeat(64) },
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_GLIBC217, filename: 'imcodes-node-linux-glibc217', sizeBytes: 22 * 1024 * 1024, sha256: '2'.repeat(64) },
    ],
  };
  listAvailableExecutables.mockResolvedValueOnce(availability);

  const view = renderInstallTab();
  await waitFor(() => {
    expect(view.getByText('controlled_nodes.no_executables')).not.toBeNull();
  });
  expect(view.container.querySelectorAll('.controlled-nodes-download-item')).toHaveLength(0);
  expect(selectPreferredControlledNodeDownloadTargets(availability)).toEqual([]);
});

it('renders clean standard platform names for Rust edge targets across Linux x64/arm64, macOS universal, and Windows x64', async () => {
  const clipboard = installClipboardStub();
  const confirmSpy = vi.spyOn(window, 'confirm');

  const availability: ControlledNodeAvailability = {
    available: ['win', 'mac', 'linux'],
    artifacts: [
      { os: 'win', arch: 'x64', filename: 'imcodes-node.exe', sizeBytes: 12 * 1024 * 1024, sha256: '0'.repeat(64) },
      { os: 'mac', arch: 'universal', filename: 'imcodes-node-macos', sizeBytes: 11 * 1024 * 1024, sha256: '1'.repeat(64) },
      { os: 'linux', arch: 'x64', filename: 'imcodes-node-linux', sizeBytes: 10 * 1024 * 1024, sha256: '2'.repeat(64) },
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_GLIBC217, filename: 'imcodes-node-linux-glibc217', sizeBytes: 22 * 1024 * 1024, sha256: '3'.repeat(64) },
      { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge.exe', sizeBytes: 5 * 1024 * 1024, sha256: '4'.repeat(64) },
      { os: 'mac', arch: 'universal', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-macos', sizeBytes: 4 * 1024 * 1024, sha256: '5'.repeat(64) },
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 6 * 1024 * 1024, sha256: '6'.repeat(64) },
      { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux-arm64', sizeBytes: 4 * 1024 * 1024, sha256: '7'.repeat(64) },
    ],
  };
  listAvailableExecutables.mockResolvedValueOnce(availability);

  const view = renderInstallTab();
  const { container } = view;
  await waitFor(() => {
    expect(container.querySelectorAll('.controlled-nodes-download-item')).toHaveLength(4);
  });

  // Experimental toggle and note are removed when edge is primary/default
  expect(view.queryByTestId('controlled-nodes-download-tab-standard')).toBeNull();
  expect(view.queryByTestId('controlled-nodes-download-tab-experimental')).toBeNull();
  expect(view.queryByTestId('controlled-nodes-experimental-note')).toBeNull();
  expect(container.querySelectorAll('.controlled-nodes-download-item.is-linux')).toHaveLength(2);
  expect(container.querySelectorAll('.controlled-nodes-download-item.is-win')).toHaveLength(1);
  expect(container.querySelectorAll('.controlled-nodes-download-item.is-mac')).toHaveLength(1);
  expect(view.queryByTestId('controlled-nodes-win-security-notice')).not.toBeNull();

  const edgeTitles = Array.from(container.querySelectorAll('.controlled-nodes-download-item .controlled-nodes-platform-copy strong'))
    .map((el) => el.textContent);
  expect(edgeTitles).toEqual(['Windows', 'macOS', 'Linux', 'Linux']);

  const linuxMetas = Array.from(container.querySelectorAll('.controlled-nodes-download-item.is-linux .controlled-nodes-artifact-meta'))
    .map((el) => el.textContent);
  expect(linuxMetas[0]).toContain('x64');
  expect(linuxMetas[1]).toContain('arm64');
  expect(linuxMetas[0]).not.toBe(linuxMetas[1]);

  const firstLinuxEdgeCard = container.querySelector('.controlled-nodes-download-item.is-linux')!;
  expect(firstLinuxEdgeCard.querySelector('.controlled-nodes-download-btn')?.getAttribute('title')).toBe('controlled_nodes.download_target');
  fireEvent.click(firstLinuxEdgeCard.querySelector('.controlled-nodes-download-btn')!);
  await waitFor(() => {
    expect(downloadControlledNodeExecutable).toHaveBeenCalledWith(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      '',
      { desktopWindow: expect.any(Object) },
    );
  });

  fireEvent.click(firstLinuxEdgeCard.querySelector('.controlled-nodes-copy-link-btn')!);
  await waitFor(() => {
    expect(createControlledNodeRemoteInstallLink).toHaveBeenCalledWith(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
    );
  });

  fireEvent.click(firstLinuxEdgeCard.querySelector('.controlled-nodes-copy-command-btn')!);
  await waitFor(() => {
    expect(createControlledNodeInstallCommand).toHaveBeenCalledWith(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
    );
    expect(clipboard.written.some((entry) => entry.includes('https://im.example.test'))).toBe(true);
    expect((firstLinuxEdgeCard.querySelector('.controlled-nodes-revoke-link-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  const edgeRevokeBtn = firstLinuxEdgeCard.querySelector('.controlled-nodes-revoke-link-btn') as HTMLButtonElement;
  fireEvent.click(edgeRevokeBtn);
  expect(revokeControlledNodeRemoteInstallLink).not.toHaveBeenCalled();
  fireEvent.click(edgeRevokeBtn);
  await waitFor(() => {
    expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledWith(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
    );
  });
  expect(confirmSpy).not.toHaveBeenCalled();
  confirmSpy.mockRestore();
});

it('distinguishes Linux Headless Edition vs Remote Desktop Edition on x64 and shows default RD/headless badges on win/mac/arm64', async () => {
  installClipboardStub();
  listAvailableExecutables.mockResolvedValueOnce({
    available: ['win', 'mac', 'linux'],
    artifacts: [
      { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge.exe', sizeBytes: 5 * 1024 * 1024, sha256: '4'.repeat(64) },
      { os: 'mac', arch: 'universal', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-macos', sizeBytes: 4 * 1024 * 1024, sha256: '5'.repeat(64) },
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 3_700_000, sha256: '6'.repeat(64) },
      { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux-arm64', sizeBytes: 3_500_000, sha256: '7'.repeat(64) },
      { os: 'linux', arch: 'armv7', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux-armv7', sizeBytes: 3_200_000, sha256: '8'.repeat(64) },
    ],
  });

  const view = renderInstallTab();
  const { container } = view;
  await waitFor(() => {
    expect(container.querySelectorAll('.controlled-nodes-download-item')).toHaveLength(5);
  });

  // Win & macOS advertise RD included; Linux arm64/armv7 advertise AIKVM / AIKVMbox headless badges + hints; only Linux x64 shows the edition toggle.
  expect(view.getByTestId('controlled-nodes-edition-badge-win-x64').textContent).toBe('controlled_nodes.edition_rd_included');
  expect(view.getByTestId('controlled-nodes-edition-badge-mac-universal').textContent).toBe('controlled_nodes.edition_rd_included');
  expect(view.getByTestId('controlled-nodes-edition-badge-linux-arm64').textContent).toBe('controlled_nodes.edition_aikvm_arm64');
  expect(view.getByTestId('controlled-nodes-edition-hint-linux-arm64').textContent).toBe('controlled_nodes.edition_aikvm_arm64_desc');
  expect(view.getByTestId('controlled-nodes-edition-badge-linux-armv7').textContent).toBe('controlled_nodes.edition_aikvmbox_armv7');
  expect(view.getByTestId('controlled-nodes-edition-hint-linux-armv7').textContent).toBe('controlled_nodes.edition_aikvmbox_armv7_desc');
  expect(container.querySelectorAll('[data-testid="controlled-nodes-linux-edition-toggle"]')).toHaveLength(1);

  const headlessBtn = view.getByTestId('controlled-nodes-linux-edition-headless');
  const rdBtn = view.getByTestId('controlled-nodes-linux-edition-rd');
  expect(headlessBtn.getAttribute('aria-checked')).toBe('true');
  expect(rdBtn.getAttribute('aria-checked')).toBe('false');
  expect(view.getByTestId('controlled-nodes-linux-edition-desc').textContent).toBe('controlled_nodes.linux_edition_headless_desc');

  const linuxX64Card = container.querySelector('.controlled-nodes-download-item.is-linux')!;
  const linuxX64CopyCmd = linuxX64Card.querySelector('.controlled-nodes-copy-command-btn')!;

  // Default Headless mint omits withRemoteDesktop.
  fireEvent.click(linuxX64CopyCmd);
  await waitFor(() => {
    expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
    );
  });
  await waitFor(() => {
    expect(linuxX64CopyCmd.textContent).toContain('controlled_nodes.copy_install_command_copied');
  });

  // Switching to Remote Desktop Edition clears previous copied confirmation and mints with withRemoteDesktop: true.
  fireEvent.click(rdBtn);
  expect(headlessBtn.getAttribute('aria-checked')).toBe('false');
  expect(rdBtn.getAttribute('aria-checked')).toBe('true');
  expect(view.getByTestId('controlled-nodes-linux-edition-desc').textContent).toBe('controlled_nodes.linux_edition_rd_desc');
  expect(linuxX64CopyCmd.textContent).not.toContain('controlled_nodes.copy_install_command_copied');

  fireEvent.click(linuxX64CopyCmd);
  await waitFor(() => {
    expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      undefined,
      undefined,
      { withRemoteDesktop: true },
    );
  });
});

it('excludes legacy-only platforms alongside edge targets and hides Windows security notice unless Windows edge exists', async () => {
  const firstAvailability: ControlledNodeAvailability = {
    available: ['win', 'linux'],
    artifacts: [
      { os: 'win', arch: 'x64', filename: 'imcodes-node.exe', sizeBytes: 12 * 1024 * 1024, sha256: '1'.repeat(64) },
      { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux-arm64', sizeBytes: 4 * 1024 * 1024, sha256: '2'.repeat(64) },
    ],
  };
  const secondAvailability: ControlledNodeAvailability = {
    available: ['win', 'linux'],
    artifacts: [
      { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge.exe', sizeBytes: 5 * 1024 * 1024, sha256: '3'.repeat(64) },
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN, filename: 'imcodes-node-linux', sizeBytes: 9 * 1024 * 1024, sha256: '4'.repeat(64) },
    ],
  };
  listAvailableExecutables.mockResolvedValueOnce(firstAvailability);

  configureExpectedUserId('user-edge-1');
  const view = render(<ControlledNodesPanel initialTab="install" initialTabNonce={1} />);
  await waitFor(() => {
    expect(view.container.querySelectorAll('.controlled-nodes-download-item')).toHaveLength(1);
    expect(view.container.querySelectorAll('.controlled-nodes-download-item.is-linux')).toHaveLength(1);
    expect(view.container.querySelectorAll('.controlled-nodes-download-item.is-win')).toHaveLength(0);
  });
  // Only legacy modern Windows was present -> Windows card excluded & security notice hidden.
  expect(view.queryByTestId('controlled-nodes-win-security-notice')).toBeNull();
  fireEvent.click(view.container.querySelector('.controlled-nodes-download-item.is-linux .controlled-nodes-copy-command-btn')!);
  await waitFor(() => {
    expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith({ os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
  });

  // Switch account where Windows edge IS available and Linux only has legacy -> only Windows edge renders & security notice shows.
  listAvailableExecutables.mockResolvedValueOnce(secondAvailability);
  await act(async () => {
    configureExpectedUserId('user-edge-2');
  });
  await waitFor(() => {
    expect(view.container.querySelectorAll('.controlled-nodes-download-item')).toHaveLength(1);
    expect(view.container.querySelectorAll('.controlled-nodes-download-item.is-win')).toHaveLength(1);
    expect(view.container.querySelector('.controlled-nodes-platform-copy strong')?.textContent).toBe('Windows');
    expect(view.queryByTestId('controlled-nodes-win-security-notice')).not.toBeNull();
  });
  fireEvent.click(view.container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn')!);
  await waitFor(() => {
    expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
  });
});

it('respects initialTab on mount and switches tabs when initialTab or initialTabNonce updates', async () => {
  const view = render(<ControlledNodesPanel initialTab="install" initialTabNonce={1} />);
  expect(view.getByTestId('controlled-nodes-tab-install').getAttribute('aria-selected')).toBe('true');
  expect(view.getByTestId('controlled-nodes-tab-machines').getAttribute('aria-selected')).toBe('false');

  // User manually switches to teams tab while panel remains open
  fireEvent.click(view.getByTestId('controlled-nodes-tab-teams'));
  expect(view.getByTestId('controlled-nodes-tab-teams').getAttribute('aria-selected')).toBe('true');

  // Re-opening with the same initialTab="install" and incremented initialTabNonce switches back to install
  view.rerender(<ControlledNodesPanel initialTab="install" initialTabNonce={2} />);
  await waitFor(() => {
    expect(view.getByTestId('controlled-nodes-tab-install').getAttribute('aria-selected')).toBe('true');
  });

  // Changing initialTab directly also switches tabs immediately
  view.rerender(<ControlledNodesPanel initialTab="verification" initialTabNonce={2} />);
  await waitFor(() => {
    expect(view.getByTestId('controlled-nodes-tab-verification').getAttribute('aria-selected')).toBe('true');
  });
});

it('keeps explicit initialTab install after delayed machine load even when initialNodeId is present, while preserving deep-link without explicit tab', async () => {
  machines = [{
    serverId: 'srv-deep-1',
    refName: 'deep-1',
    displayName: 'Deep Node 1',
    os: 'linux',
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    nodeId: 'node-deep-1',
    capabilities: [],
  }];
  machinesLoaded = false;

  // 1. With explicit initialTab='install' + initialTabNonce, delayed machine load MUST NOT snap back to 'machines'.
  const explicitView = render(
    <ControlledNodesPanel
      initialNodeId="node-deep-1"
      initialTab="install"
      initialTabNonce={1}
    />,
  );
  expect(explicitView.getByTestId('controlled-nodes-tab-install').getAttribute('aria-selected')).toBe('true');

  machinesLoaded = true;
  explicitView.rerender(
    <ControlledNodesPanel
      initialNodeId="node-deep-1"
      initialTab="install"
      initialTabNonce={1}
    />,
  );
  await waitFor(() => {
    expect(explicitView.getByTestId('controlled-nodes-tab-install').getAttribute('aria-selected')).toBe('true');
  });
  explicitView.unmount();

  // 2. Without explicit tab (initialTab=undefined, no nonce), page deep-link still selects 'machines' once loaded.
  machinesLoaded = false;
  const deepLinkView = render(<ControlledNodesPanel initialNodeId="node-deep-1" />);
  machinesLoaded = true;
  deepLinkView.rerender(<ControlledNodesPanel initialNodeId="node-deep-1" />);
  await waitFor(() => {
    expect(deepLinkView.getByTestId('controlled-nodes-tab-machines').getAttribute('aria-selected')).toBe('true');
  });
});

it('shows upgrading status instead of plain offline during reconnect window, expires when stale, and lets newer list state override stale push events', async () => {
  const now = Date.now();
  machines = [
    machine({
      serverId: 'srv-upg',
      displayName: 'Upgrading Node',
      online: false,
      updateAvailable: false,
      upgradeStatus: 'upgrading',
      lastSeenMs: now - 30_000,
    }),
    machine({
      serverId: 'srv-wref',
      displayName: 'Worker Refresh Node',
      online: false,
      workerRefresh: { attemptId: 'att-wref-1', phase: 'started', recordedAt: now - 30_000 },
    }),
    machine({
      serverId: 'srv-stale-upg',
      displayName: 'Stale Upgrading Node',
      online: false,
      updateAvailable: false,
      upgradeStatus: 'upgrading',
      lastSeenMs: now - CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS - 1_000,
    }),
    machine({
      serverId: 'srv-stale-wref',
      displayName: 'Stale Refresh Node',
      online: false,
      workerRefresh: {
        attemptId: 'att-wref-stale',
        phase: 'started',
        recordedAt: now - CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS - 1_000,
      },
    }),
    machine({ serverId: 'srv-off', displayName: 'Offline Node', online: false }),
  ];
  machinesLoaded = true;
  const view = render(<ControlledNodesPanel />);
  await waitFor(() => {
    expect(view.container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(5);
  });
  const rows = [...view.container.querySelectorAll('.controlled-nodes-machine-row')];
  expect(rows[0]!.className).toContain('is-upgrading');
  expect(rows[0]!.querySelector('.controlled-nodes-status.upgrading')?.textContent).toContain('controlled_nodes.status_upgrading');
  expect(rows[0]!.textContent).toContain('controlled_nodes.upgrade_status_upgrading');

  expect(rows[1]!.className).toContain('is-upgrading');
  expect(rows[1]!.querySelector('.controlled-nodes-status.upgrading')?.textContent).toContain('controlled_nodes.status_upgrading');

  // Expired reconnect window converges permanently offline nodes back to plain offline.
  expect(rows[2]!.className).not.toContain('is-upgrading');
  expect(rows[2]!.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');
  expect(rows[2]!.textContent).not.toContain('controlled_nodes.upgrade_status_upgrading');

  expect(rows[3]!.className).not.toContain('is-upgrading');
  expect(rows[3]!.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');

  expect(rows[4]!.className).not.toContain('is-upgrading');
  expect(rows[4]!.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');

  // A live WS 'started' push updates srv-off to upgrading within the window, then a newer terminal
  // list item overrides the cached push even without another WS event (and late stale started cannot revert it).
  await act(async () => {
    window.dispatchEvent(new CustomEvent('controlled-node-worker-refresh-status', {
      detail: {
        serverId: 'srv-off',
        attemptId: 'att-push-1',
        phase: 'started',
        recordedAt: now - 10_000,
      },
    }));
  });
  await waitFor(() => {
    expect(view.container.querySelectorAll('.controlled-nodes-machine-row')[4]!.querySelector('.controlled-nodes-status.upgrading')).toBeTruthy();
  });

  machines = machines.map((item) => item.serverId === 'srv-off'
    ? {
        ...item,
        workerRefresh: {
          attemptId: 'att-push-1',
          phase: 'failed',
          reason: 'worker_checksum_mismatch',
          recordedAt: now - 5_000,
        },
      }
    : item);
  view.rerender(<ControlledNodesPanel />);
  await waitFor(() => {
    const offRow = view.container.querySelectorAll('.controlled-nodes-machine-row')[4]!;
    expect(offRow.className).not.toContain('is-upgrading');
    expect(offRow.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');
  });

  // Late arriving older 'started' push must not clobber the newer terminal phase.
  await act(async () => {
    window.dispatchEvent(new CustomEvent('controlled-node-worker-refresh-status', {
      detail: {
        serverId: 'srv-off',
        attemptId: 'att-push-1',
        phase: 'started',
        recordedAt: now - 8_000,
      },
    }));
  });
  const offRowAfterLatePush = view.container.querySelectorAll('.controlled-nodes-machine-row')[4]!;
  expect(offRowAfterLatePush.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');

  // Authoritative newer server upgrade terminal status supersedes recent lastSeenMs.
  getMachineUpgradeStatus.mockImplementationOnce(async () => ({
    currentVersion: '2026.4.904-dev.876',
    latestVersion: '2026.4.905-dev.877',
    upgrade: {
      upgradeId: 'upgrade-term',
      targetVersion: '2026.4.905-dev.877',
      source: 'manual' as const,
      status: 'terminal_blocked' as const,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
      lastSentAt: now - 10_000,
    },
  }));
  machines = machines.map((item) => ({ ...item }));
  view.rerender(<ControlledNodesPanel />);
  await waitFor(() => {
    const firstRow = view.container.querySelectorAll('.controlled-nodes-machine-row')[0]!;
    expect(firstRow.className).not.toContain('is-upgrading');
    expect(firstRow.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');
  });
});

it('automatically transitions idle ControlledNodesPanel reconnecting row back to offline on window expiry', async () => {
  vi.useFakeTimers();
  try {
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    machines = [
      machine({
        serverId: 'srv-idle-exp',
        displayName: 'Idle Exp Node',
        online: false,
        updateAvailable: false,
        upgradeStatus: 'upgrading',
        lastSeenMs: t0 - 30_000,
      }),
    ];
    machinesLoaded = true;
    const view = render(<ControlledNodesPanel />);
    expect(view.container.querySelector('.controlled-nodes-status.upgrading')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS + 1_000);
    });

    const row = view.container.querySelector('.controlled-nodes-machine-row')!;
    expect(row.className).not.toContain('is-upgrading');
    expect(row.querySelector('.controlled-nodes-status.offline')?.textContent).toContain('controlled_nodes.offline');
  } finally {
    vi.useRealTimers();
  }
});

describe('ControlledNodesPanel progressive disclosure, upward flip, and filter bar', () => {
  it('places the control toggle in the action bar and expands the control panel as a full-width direct row child', async () => {
    machines = [machine({ serverId: 'ctrl-full', displayName: 'Full Width Ctrl', online: true })];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Full Width Ctrl'));

    const row = container.querySelector('.controlled-nodes-machine-row')!;
    const info = row.querySelector('.controlled-nodes-machine-info')!;
    const actions = row.querySelector('.controlled-nodes-machine-actions')!;
    const toggle = actions.querySelector('.controlled-nodes-control-toggle') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(info.querySelector('.controlled-nodes-control-toggle')).toBeNull();

    fireEvent.click(toggle!);
    const panel = row.querySelector('.controlled-nodes-control-panel');
    expect(panel).not.toBeNull();
    expect(panel?.parentElement).toBe(row);
    expect(info.querySelector('.controlled-nodes-control-panel')).toBeNull();
    expect(row.classList.contains('is-expanded')).toBe(true);

    fireEvent.click(toggle!);
    expect(row.querySelector('.controlled-nodes-control-panel')).toBeNull();
  });

  it('closes the desktop overflow menu on Escape (clearing auto-unlock draft), outside click, and flips upward near the bottom viewport edge', async () => {
    setViewportSize(1280, 720);
    machines = [
      machine({ serverId: 'top-node', displayName: 'Top Node', capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY] }),
      machine({ serverId: 'bottom-node', displayName: 'Bottom Node', capabilities: [REMOTE_DESKTOP_CAPABILITY] }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Bottom Node'));

    const triggers = Array.from(container.querySelectorAll('.controlled-nodes-mobile-menu-trigger')) as HTMLButtonElement[];
    expect(triggers).toHaveLength(2);

    // Open top menu, open auto-unlock form, then Escape closes & clears draft.
    fireEvent.click(triggers[0]!);
    fireEvent.click(container.querySelector('.controlled-nodes-auto-unlock')!);
    expect(container.querySelector('.controlled-nodes-auto-unlock-form')).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();
    fireEvent.click(triggers[0]!);
    expect(container.querySelector('.controlled-nodes-auto-unlock-form')).toBeNull();

    // Opening second row's trigger flips upward when near bottom viewport edge and switches active menu.
    vi.spyOn(triggers[1]!, 'getBoundingClientRect').mockReturnValue({
      top: 600, bottom: 632, left: 1180, right: 1212, width: 32, height: 32, x: 1180, y: 600, toJSON: () => ({}),
    });
    fireEvent.click(triggers[1]!);
    const openMenus = container.querySelectorAll('.controlled-nodes-mobile-menu-panel');
    expect(openMenus).toHaveLength(1);
    expect(openMenus[0]?.classList.contains('is-upward')).toBe(true);
    expect(container.querySelectorAll('.controlled-nodes-machine-row')[1]?.classList.contains('is-menu-open')).toBe(true);

    // Outside pointerdown closes cleanly.
    fireEvent(document.body, new Event('pointerdown', { bubbles: true }));
    expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();
  });

  it('filters machines client-side by search query and online-only toggle without showing group tabs when ungrouped', async () => {
    machines = [
      machine({ serverId: 'win-on', nodeId: '1000000001', displayName: 'Alpha Windows', os: 'win', online: true }),
      machine({ serverId: 'mac-off', nodeId: '2000000002', displayName: 'Beta Mac', os: 'mac', online: false }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Alpha Windows'));

    expect(container.querySelector('.controlled-nodes-group-filter')).toBeNull();
    const search = container.querySelector('.controlled-nodes-search-input') as HTMLInputElement;
    expect(search).not.toBeNull();

    // Online-only toggle filters out offline Beta Mac while keeping pill counts invariant.
    const filterButtons = Array.from(container.querySelectorAll('.controlled-nodes-filter-pill')) as HTMLButtonElement[];
    const pillCounts = () => filterButtons.map((btn) => btn.querySelector('.controlled-nodes-filter-pill-count')?.textContent);
    expect(pillCounts()).toEqual(['2', '1']);
    fireEvent.click(filterButtons[1]!);
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('Alpha Windows');
    expect(container.textContent).not.toContain('Beta Mac');
    expect(pillCounts()).toEqual(['2', '1']);

    // Switch back to All, search by Node ID, then clear with × and test empty-search state.
    fireEvent.click(filterButtons[0]!);
    fireEvent.input(search, { target: { value: '2000000002' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('Beta Mac');
    expect(pillCounts()).toEqual(['1', '0']);

    fireEvent.click(container.querySelector('.controlled-nodes-search-clear')!);
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(2);
    expect(pillCounts()).toEqual(['2', '1']);

    fireEvent.input(search, { target: { value: 'non-existent-host' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(0);
    expect(pillCounts()).toEqual(['0', '0']);
    expect(container.querySelector('.controlled-nodes-empty-filtered')?.textContent).toContain('controlled_nodes.no_matching_machines');
  });

  it('does not loop state updates or re-render repeatedly when initial machines list is empty', async () => {
    machines = [];
    machinesLoaded = false;
    freshEmptyMachinesPerCall = true;
    useMachinesCallCount = 0;

    try {
      render(<ControlledNodesPanel />);
      await act(async () => {
        for (let i = 0; i < 10; i += 1) {
          await Promise.resolve();
        }
        await new Promise((r) => setTimeout(r, 25));
      });

      expect(getMachineUpgradeStatus).not.toHaveBeenCalled();
      expect(useMachinesCallCount).toBeLessThanOrEqual(5);
    } finally {
      freshEmptyMachinesPerCall = false;
      machinesLoaded = true;
    }
  });

  it.each([390, 320])('renders primary owner exec toggle directly on %ipx mobile while keeping participant and viewer read-only', async (width) => {
    setViewportSize(width, 844);
    machines = [
      machine({ serverId: 'm-owner', displayName: 'Owner Node', accessRole: 'owner', execEnabled: false, updateAvailable: true }),
      machine({ serverId: 'm-part', displayName: 'Participant Node', accessRole: 'participant', execEnabled: true, canRename: false }),
      machine({ serverId: 'm-view', displayName: 'Viewer Node', accessRole: 'viewer', execEnabled: false }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(3));

    const rows = Array.from(container.querySelectorAll('.controlled-nodes-machine-row'));
    const ownerToggle = rows[0]!.querySelector('.controlled-nodes-machine-actions > .controlled-nodes-exec-toggle') as HTMLButtonElement | null;
    expect(ownerToggle).not.toBeNull();
    expect(rows[0]!.querySelector('.controlled-nodes-machine-actions .controlled-nodes-upgrade')).not.toBeNull();
    expect(ownerToggle?.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(ownerToggle!);
    expect(setMachineExecEnabled).toHaveBeenCalledWith('m-owner', true);

    expect(rows[1]!.querySelector('.controlled-nodes-exec-toggle')).toBeNull();
    expect(rows[1]!.querySelector('.controlled-nodes-role-status')?.textContent).toBe('controlled_nodes.exec_on');
    expect(rows[1]!.querySelector('.controlled-nodes-mobile-menu-trigger')).toBeNull();

    expect(rows[2]!.querySelector('.controlled-nodes-exec-toggle')).toBeNull();
    expect(rows[2]!.querySelector('.controlled-nodes-role-status')?.textContent).toBe('controlled_nodes.share.view_only');
    expect(rows[2]!.querySelector('.controlled-nodes-mobile-menu-trigger')).toBeNull();
  });

  it('measures mobile menu against the scroll container intersection, flips upward at the bottom, and re-measures on auto-unlock expand', async () => {
    setViewportSize(390, 1024);
    machines = [
      machine({ serverId: 'scroll-bottom-node', displayName: 'Bottom Scroll Node', capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY] }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Bottom Scroll Node'));

    const panel = container.querySelector('.controlled-nodes-panel') as HTMLDivElement;
    const trigger = container.querySelector('.controlled-nodes-mobile-menu-trigger') as HTMLButtonElement;
    // Simulate a scrollable panel shorter than window height (bottom at y=520 inside a 1024px window).
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
      top: 100, bottom: 520, left: 0, right: 390, width: 390, height: 420, x: 0, y: 100, toJSON: () => ({}),
    });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 470, bottom: 500, left: 330, right: 364, width: 34, height: 30, x: 330, y: 470, toJSON: () => ({}),
    });

    fireEvent.click(trigger);
    const menu = container.querySelector('.controlled-nodes-mobile-menu-panel.is-mobile') as HTMLDivElement;
    expect(menu).not.toBeNull();
    expect(menu.classList.contains('is-upward')).toBe(true);
    expect(menu.style.getPropertyValue('--controlled-nodes-menu-max-h')).toBe('360px');

    // Expanding auto-unlock triggers layout re-measurement while remaining upward within panel bounds.
    Object.defineProperty(menu, 'scrollHeight', { configurable: true, value: 320 });
    fireEvent.click(menu.querySelector('.controlled-nodes-auto-unlock')!);
    expect(menu.querySelector('.controlled-nodes-auto-unlock-form')).not.toBeNull();
    expect(menu.classList.contains('is-upward')).toBe(true);
    expect(menu.style.getPropertyValue('--controlled-nodes-menu-max-h')).toBe('360px');
  });

  it('moves upgrade status out of the action bar into machine metadata and preserves full accessible names on mobile action buttons', async () => {
    setViewportSize(390, 844);
    machines = [
      machine({
        serverId: 'update-node',
        displayName: 'Update Node',
        online: true,
        execEnabled: true,
        updateAvailable: true,
        upgradeStatus: 'deferred',
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel onOpenRemoteDesktop={vi.fn()} />);
    await waitFor(() => expect(container.textContent).toContain('Update Node'));

    expect(container.querySelector('.controlled-nodes-machine-meta .controlled-nodes-upgrade-status')?.textContent)
      .toBe('controlled_nodes.upgrade_status_deferred');
    const actions = container.querySelector('.controlled-nodes-machine-actions')!;
    expect(actions.querySelector('.controlled-nodes-upgrade-status')).toBeNull();

    const upgradeBtn = actions.querySelector('.controlled-nodes-upgrade') as HTMLButtonElement | null;
    const execBtn = actions.querySelector('.controlled-nodes-exec-toggle') as HTMLButtonElement | null;
    const controlBtn = actions.querySelector('.controlled-nodes-control-toggle') as HTMLButtonElement | null;
    expect(upgradeBtn?.getAttribute('aria-label')).toBe('controlled_nodes.upgrade_retry');
    expect(execBtn?.getAttribute('aria-label')).toBe('controlled_nodes.exec_on');
    expect(execBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(controlBtn?.getAttribute('aria-label')).toBe('controlled_nodes.show_controls');
  });

  it('surfaces machine.upgradeReason visibly on failed upgrades in the machine row and expanded panel', async () => {
    machines = [
      machine({
        serverId: 'failed-edge-node',
        displayName: 'Failed Edge Node',
        os: 'linux',
        online: true,
        updateAvailable: true,
        upgradeStatus: 'failed',
        upgradeTargetVersion: '2026.12.9001',
        upgradeReason: 'artifact_http_502',
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Failed Edge Node'));

    const statusBadge = container.querySelector('.controlled-nodes-machine-meta .controlled-nodes-upgrade-status');
    expect(statusBadge?.textContent).toBe('controlled_nodes.upgrade_status_failed');
    expect(statusBadge?.getAttribute('title')).toBe('artifact_http_502');
    const reasonChip = container.querySelector('.controlled-nodes-machine-meta .controlled-nodes-upgrade-reason');
    expect(reasonChip?.textContent).toBe('artifact_http_502');
    expect(reasonChip?.getAttribute('title')).toBe('artifact_http_502');

    // Open expanded controls panel and verify upgradeReason still appears even without transient WS upgradeResult
    const toggle = container.querySelector('.controlled-nodes-control-toggle') as HTMLButtonElement;
    toggle.click();
    await waitFor(() => {
      const detailErr = container.querySelector('.controlled-nodes-upgrade-error');
      expect(detailErr?.textContent).toContain('artifact_http_502');
    });
  });

  it('moves Linux secondary manual install fallback into owner overflow menu while keeping primary install and sudo-required single manual entry on the card bar', async () => {
    setViewportSize(390, 844);
    machines = [
      machine({
        serverId: 'linux-auto',
        displayName: 'Linux Auto+Manual',
        os: 'linux',
        online: true,
        capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY],
      }),
      machine({
        serverId: 'linux-sudo',
        displayName: 'Linux Sudo Manual',
        os: 'linux',
        online: true,
        capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(2));

    const rows = Array.from(container.querySelectorAll('.controlled-nodes-machine-row'));
    const autoActions = rows[0]!.querySelector('.controlled-nodes-machine-actions')!;
    expect(autoActions.querySelector('.controlled-nodes-install-worker')?.getAttribute('aria-label'))
      .toBe('remote_desktop.install_worker');
    expect(autoActions.querySelector('.controlled-nodes-install-manual-btn')).toBeNull();

    // Opening ⋯ exposes the Linux manual command fallback cleanly and opens the manual dialog.
    fireEvent.click(autoActions.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    const manualMenuItem = rows[0]!.querySelector('.controlled-nodes-mobile-menu-panel .controlled-nodes-install-manual-btn') as HTMLButtonElement | null;
    expect(manualMenuItem).not.toBeNull();
    fireEvent.click(manualMenuItem!);
    await waitFor(() => expect(container.querySelector('[data-testid="linux-desktop-manual-install-dialog"]')).not.toBeNull());

    // Sudo-required Linux keeps its unique manual install entry on the card bar and does not duplicate it in ⋯.
    const sudoActions = rows[1]!.querySelector('.controlled-nodes-machine-actions')!;
    expect(sudoActions.querySelector('.controlled-nodes-install-worker')?.getAttribute('aria-label'))
      .toBe('remote_desktop.linux_manual_command');
    fireEvent.click(sudoActions.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    expect(rows[1]!.querySelector('.controlled-nodes-mobile-menu-panel .controlled-nodes-install-manual-btn')).toBeNull();
  });

  it('defaults install auto-assign group to none and forwards selected teamId to download, link, install command, and revoke', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { container } = renderInstallTab();
    const select = await waitFor(() => {
      const el = container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
      if (!el) throw new Error('auto-group select not rendered');
      return el;
    });
    expect(select.value).toBe('');
    expect(Array.from(select.querySelectorAll('option')).map((o) => ({ value: o.value, text: o.textContent }))).toEqual([
      { value: '', text: 'controlled_nodes.auto_group_none' },
      { value: 'desk-1', text: 'Ops Desk' },
    ]);

    // Default (none) omits teamId across download, copy link, copy command, and revoke
    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-download-btn')!);
    await waitFor(() => expect(downloadControlledNodeExecutable).toHaveBeenCalledTimes(1));
    expect(downloadControlledNodeExecutable).toHaveBeenLastCalledWith(
      { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      '',
      { desktopWindow: expect.any(Object) },
    );

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-link-btn')!);
    await waitFor(() => expect(createControlledNodeRemoteInstallLink).toHaveBeenCalledTimes(1));
    expect(createControlledNodeRemoteInstallLink).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn')!);
    await waitFor(() => expect(createControlledNodeInstallCommand).toHaveBeenCalledTimes(1));
    expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-revoke-link-btn')!);
    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-revoke-link-btn')!);
    await waitFor(() => expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledTimes(1));
    expect(revokeControlledNodeRemoteInstallLink).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });

    // Select a manageable group -> teamId is forwarded across all four actions
    await act(async () => {
      fireEvent.change(select, { target: { value: 'desk-1' } });
    });
    expect(select.value).toBe('desk-1');

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-download-btn')!);
    await waitFor(() => expect(downloadControlledNodeExecutable).toHaveBeenCalledTimes(2));
    expect(downloadControlledNodeExecutable).toHaveBeenLastCalledWith(
      { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      '',
      { desktopWindow: expect.any(Object), teamId: 'desk-1' },
    );

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-link-btn')!);
    await waitFor(() => expect(createControlledNodeRemoteInstallLink).toHaveBeenCalledTimes(2));
    expect(createControlledNodeRemoteInstallLink).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE }, undefined, 'desk-1');

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-copy-command-btn')!);
    await waitFor(() => expect(createControlledNodeInstallCommand).toHaveBeenCalledTimes(2));
    expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE }, undefined, 'desk-1');

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-revoke-link-btn')!);
    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-revoke-link-btn')!);
    await waitFor(() => expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledTimes(2));
    expect(revokeControlledNodeRemoteInstallLink).toHaveBeenLastCalledWith({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE }, undefined, 'desk-1');
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('hides the install auto-assign group selector when the user has no manageable groups', async () => {
    listMintableDesks.mockResolvedValueOnce([]);
    const { container } = renderInstallTab();
    await waitFor(() => expect(listMintableDesks).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector('.controlled-nodes-download-item.is-win')).toBeTruthy());
    expect(container.querySelector('#controlled-nodes-auto-group-select')).toBeNull();
  });

  it('shows honest error when revoke returns false instead of claiming Link revoked', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    revokeControlledNodeRemoteInstallLink.mockResolvedValueOnce(false);
    const { container } = renderInstallTab();
    const btn = await waitFor(() => {
      const found = container.querySelector('.controlled-nodes-download-item.is-win .controlled-nodes-revoke-link-btn');
      if (!found) throw new Error('revoke btn not rendered');
      return found;
    });
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => {
      expect(container.querySelector('.controlled-nodes-error')?.textContent).toContain('controlled_nodes.revoke_install_link_none');
    });
    expect(btn.textContent).not.toContain('controlled_nodes.revoke_install_link_done');
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('lists surviving deleted/unauthorized group remote links and lets issuer revoke by ticketId after ConfirmButton confirmation', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    listControlledNodeRemoteInstallLinks.mockResolvedValue([
      {
        ticketId: '11111111-1111-4111-8111-111111111111',
        os: 'win',
        arch: 'x64',
        abiProfile: 'modern',
        hostServerId: null,
        targetTeamId: null,
        teamName: null,
        teamStatus: 'deleted',
        createdAt: 1700000000000,
      },
      {
        ticketId: '22222222-2222-4222-8222-222222222222',
        os: 'linux',
        arch: 'x64',
        abiProfile: 'modern',
        hostServerId: null,
        targetTeamId: null,
        teamName: null,
        teamStatus: 'unauthorized',
        createdAt: 1700000001000,
      },
      {
        ticketId: '33333333-3333-4333-8333-333333333333',
        os: 'mac',
        arch: 'arm64',
        abiProfile: 'modern',
        hostServerId: null,
        targetTeamId: null,
        teamName: null,
        teamStatus: 'ungrouped',
        createdAt: 1700000002000,
      },
    ]);
    const { container } = renderInstallTab();
    const staleBox = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-nodes-stale-links"]');
      if (!el) throw new Error('stale links box not rendered');
      return el;
    });
    expect(staleBox.textContent).toContain('controlled_nodes.stale_link_deleted');
    expect(staleBox.textContent).toContain('controlled_nodes.stale_link_unauthorized');
    expect(container.querySelector('[data-testid="controlled-nodes-revoke-stale-link-33333333-3333-4333-8333-333333333333"]')).toBeNull();

    const revokeDeletedBtn = container.querySelector(
      '[data-testid="controlled-nodes-revoke-stale-link-11111111-1111-4111-8111-111111111111"]',
    ) as HTMLButtonElement;
    listControlledNodeRemoteInstallLinks.mockResolvedValue([
      {
        ticketId: '22222222-2222-4222-8222-222222222222',
        os: 'linux',
        arch: 'x64',
        abiProfile: 'modern',
        hostServerId: null,
        targetTeamId: null,
        teamName: null,
        teamStatus: 'unauthorized',
        createdAt: 1700000001000,
      },
    ]);
    fireEvent.click(revokeDeletedBtn);
    expect(revokeDeletedBtn.getAttribute('data-armed')).toBe('true');
    expect(revokeDeletedBtn.textContent).toBe('controlled_nodes.confirm_again');
    expect(revokeControlledNodeRemoteInstallLink).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(revokeDeletedBtn.getAttribute('data-armed')).toBeNull();
    fireEvent.click(revokeDeletedBtn);
    fireEvent.click(revokeDeletedBtn);
    await waitFor(() => {
      expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledWith(
        { os: 'win', arch: 'x64', abiProfile: 'modern' },
        undefined,
        undefined,
        '11111111-1111-4111-8111-111111111111',
      );
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
    await waitFor(() => {
      expect(container.querySelector('[data-testid="controlled-nodes-revoke-stale-link-11111111-1111-4111-8111-111111111111"]')).toBeNull();
    });
    expect(container.querySelector('[data-testid="controlled-nodes-revoke-stale-link-22222222-2222-4222-8222-222222222222"]')).toBeTruthy();
  });

  it('disables auto-group selection and omits teamId when availability reports targetGroupReady=false, and maps rollout pending errors', async () => {
    listAvailableExecutables.mockResolvedValueOnce({
      available: ['linux'],
      artifacts: [
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' },
      ],
      targetGroupReady: false,
    });
    const { container } = renderInstallTab();
    const select = await waitFor(() => {
      const el = container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
      if (!el) throw new Error('auto-group select not rendered');
      return el;
    });
    await waitFor(() => {
      expect(select.disabled).toBe(true);
    });
    expect(container.textContent).toContain('controlled_nodes.auto_group_rollout_pending');

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-linux .controlled-nodes-copy-command-btn')!);
    await waitFor(() => {
      expect(createControlledNodeInstallCommand).toHaveBeenCalledWith({ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
    });
    expect(createControlledNodeInstallCommand).not.toHaveBeenCalledWith(expect.anything(), undefined, 'desk-1');

    // If rollout status flips server-side before UI refreshes, 503 maps to a clear rollout pending message.
    cleanup();
    listAvailableExecutables.mockResolvedValueOnce({
      available: ['linux'],
      artifacts: [
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' },
      ],
      targetGroupReady: true,
    });
    createControlledNodeInstallCommand.mockRejectedValueOnce(new ApiError(503, JSON.stringify({ error: 'controlled_node_target_group_rollout_pending' })));
    const readyRender = renderInstallTab();
    const readySelect = await waitFor(() => {
      const el = readyRender.container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
      if (!el || el.disabled) throw new Error('ready auto-group select not enabled');
      return el;
    });
    await act(async () => {
      fireEvent.change(readySelect, { target: { value: 'desk-1' } });
    });
    fireEvent.click(readyRender.container.querySelector('.controlled-nodes-download-item.is-linux .controlled-nodes-copy-command-btn')!);
    await waitFor(() => {
      expect(readyRender.container.textContent).toContain('controlled_nodes.auto_group_rollout_pending');
    });
  });

  it('renders unboxed auto-group hint, hides admin rollout unlock from non-admins, and unlocks dropdown in-place for admins', async () => {
    listAvailableExecutables.mockResolvedValue({
      available: ['linux'],
      artifacts: [
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' },
      ],
      targetGroupReady: false,
    });

    // Non-admin user: disabled select has tooltip, hint has no pill box class, zero admin button or calls.
    const nonAdmin = render(<ControlledNodesPanel initialTab="install" isAdmin={false} />);
    const nonAdminSelect = await waitFor(() => {
      const el = nonAdmin.container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
      if (!el || !el.disabled) throw new Error('disabled auto-group select not rendered');
      return el;
    });
    expect(nonAdminSelect.getAttribute('title')).toBe('controlled_nodes.auto_group_rollout_pending');
    const hint = nonAdmin.container.querySelector('.controlled-nodes-auto-group-hint');
    expect(hint?.textContent).toBe('controlled_nodes.auto_group_rollout_pending');
    expect(hint?.classList.contains('controlled-nodes-muted')).toBe(false);
    expect(nonAdmin.container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]')).toBeNull();
    expect(updateControlledNodeTargetGroupRollout).not.toHaveBeenCalled();

    // Admin user with env-kill-switch blocking effectiveReady shows env-blocked error and keeps select disabled.
    cleanup();
    updateControlledNodeTargetGroupRollout.mockResolvedValueOnce({
      ok: true,
      targetGroupRedeemReady: true,
      effectiveReady: false,
      updatedAt: 1778460000001,
      activeGroupedTickets: 0,
      revokedGroupedTickets: 0,
    });
    const adminBlocked = render(<ControlledNodesPanel initialTab="install" isAdmin={true} />);
    const enableBlockedBtn = await waitFor(() => {
      const btn = adminBlocked.container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('admin rollout enable button not rendered');
      return btn;
    });
    fireEvent.click(enableBlockedBtn);
    await waitFor(() => {
      expect(updateControlledNodeTargetGroupRollout).toHaveBeenCalledWith({ ready: true });
      expect(adminBlocked.container.querySelector('.controlled-nodes-auto-group-error')?.textContent)
        .toBe('controlled_nodes.auto_group_rollout_env_blocked');
    });
    expect((adminBlocked.container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement).disabled).toBe(true);

    // Admin user normal 1-click unlock enables select immediately and refreshes availability.
    cleanup();
    updateControlledNodeTargetGroupRollout.mockClear();
    listAvailableExecutables.mockClear();
    listAvailableExecutables
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [
          { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' },
        ],
        targetGroupReady: false,
      })
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [
          { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' },
        ],
        targetGroupReady: true,
      });
    const admin = render(<ControlledNodesPanel initialTab="install" isAdmin={true} />);
    const enableBtn = await waitFor(() => {
      const btn = admin.container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('admin rollout enable button not rendered');
      return btn;
    });
    fireEvent.click(enableBtn);
    await waitFor(() => {
      expect(updateControlledNodeTargetGroupRollout).toHaveBeenCalledWith({ ready: true });
      const selectAfter = admin.container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
      expect(selectAfter?.disabled).toBe(false);
    });
    expect(admin.container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]')).toBeNull();
    expect(listAvailableExecutables).toHaveBeenCalledTimes(2);
  });

  it('synchronizes rollout enable and disable across mounted AdminPage and ControlledNodesPanel without stale availability overwrites', async () => {
    let resolveStaleAvail!: (value: ControlledNodeAvailability) => void;
    const staleAvailPromise = new Promise<ControlledNodeAvailability>((resolve) => {
      resolveStaleAvail = resolve;
    });
    listAvailableExecutables
      .mockImplementationOnce(() => staleAvailPromise)
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: true,
      })
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: false,
      })
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: true,
      });

    fetchControlledNodeTargetGroupRollout.mockResolvedValueOnce({
      targetGroupRedeemReady: false,
      effectiveReady: false,
      updatedAt: 0,
      activeGroupedTickets: 0,
    });

    const { container } = render(
      <>
        <ControlledNodesPanel initialTab="install" isAdmin={true} />
        <AdminPage onBack={vi.fn()} />
      </>,
    );

    const adminToggle = await waitFor(() => {
      const btn = container.querySelector('[data-testid="admin-target-group-rollout-toggle"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('admin rollout toggle not mounted');
      return btn;
    });
    expect(adminToggle.getAttribute('aria-pressed')).toBe('false');

    // 1. AdminPage enables rollout while initial availability fetch (#1) is still in flight
    fireEvent.click(adminToggle);
    const select = await waitFor(() => {
      const el = container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement | null;
      if (!el || el.disabled) throw new Error('auto-group select did not unlock from AdminPage toggle');
      return el;
    });
    expect(container.querySelector('[data-testid="admin-target-group-rollout-toggle"]')?.getAttribute('aria-pressed')).toBe('true');

    // Resolve stale #1 availability response (targetGroupReady: false) AFTER post-toggle #2 settled -> must NOT revert select!
    await act(async () => {
      resolveStaleAvail({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: false,
      });
    });
    expect(select.disabled).toBe(false);

    // Select group while enabled
    await act(async () => {
      fireEvent.change(select, { target: { value: 'desk-1' } });
    });

    // 2. AdminPage disables rollout -> mounted ControlledNodesPanel disables select immediately and omits teamId
    updateControlledNodeTargetGroupRollout.mockResolvedValueOnce({
      ok: true,
      targetGroupRedeemReady: false,
      effectiveReady: false,
      updatedAt: 1778460000002,
      activeGroupedTickets: 0,
      revokedGroupedTickets: 0,
    });
    fireEvent.click(container.querySelector('[data-testid="admin-target-group-rollout-toggle"]')!);
    await waitFor(() => {
      expect((container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement).disabled).toBe(true);
    });
    expect(container.querySelector('[data-testid="admin-target-group-rollout-toggle"]')?.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(container.querySelector('.controlled-nodes-download-item.is-linux .controlled-nodes-copy-command-btn')!);
    await waitFor(() => {
      expect(createControlledNodeInstallCommand).toHaveBeenLastCalledWith({ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
    });

    // 3. Reverse direction: clicking enable button inside ControlledNodesPanel syncs open AdminPage toggle back to active
    const panelEnableBtn = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('panel enable button not visible');
      return btn;
    });
    fireEvent.click(panelEnableBtn);
    await waitFor(() => {
      expect((container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement).disabled).toBe(false);
      expect(container.querySelector('[data-testid="admin-target-group-rollout-toggle"]')?.getAttribute('aria-pressed')).toBe('true');
    });
  });

  it('prevents stale AdminPage GET or PUT error rollback from overwriting confirmed cross-entry rollout updates', async () => {
    let resolveAdminUsers!: (users: unknown[]) => void;
    let resolveStaleRolloutGet!: (status: { targetGroupRedeemReady: boolean; effectiveReady: boolean; updatedAt: number; activeGroupedTickets: number }) => void;

    listAvailableExecutables
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: false,
      })
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: true,
      });

    fetchAdminUsers.mockImplementationOnce(() => new Promise((resolve) => {
      resolveAdminUsers = resolve;
    }));
    fetchControlledNodeTargetGroupRollout.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStaleRolloutGet = resolve;
    }));

    const { container } = render(
      <>
        <ControlledNodesPanel initialTab="install" isAdmin={true} />
        <AdminPage onBack={vi.fn()} />
      </>,
    );

    // ControlledNodesPanel enables rollout BEFORE AdminPage's in-flight loadData GET settles
    const panelEnableBtn = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('panel enable button not rendered');
      return btn;
    });
    fireEvent.click(panelEnableBtn);
    await waitFor(() => {
      expect((container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement).disabled).toBe(false);
    });

    // Now resolve AdminPage's stale GET (false) and pending users list -> AdminPage toggle MUST remain ON ('true')
    await act(async () => {
      resolveStaleRolloutGet({
        targetGroupRedeemReady: false,
        effectiveReady: false,
        updatedAt: 0,
        activeGroupedTickets: 0,
      });
      resolveAdminUsers([]);
    });

    const toggleAfterStaleLoad = await waitFor(() => {
      const btn = container.querySelector('[data-testid="admin-target-group-rollout-toggle"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('admin toggle not rendered after loadData');
      return btn;
    });
    expect(toggleAfterStaleLoad.getAttribute('aria-pressed')).toBe('true');

    // Second counterexample: AdminPage starts a failing PUT while panel concurrently commits an enable;
    // AdminPage's error handler must NOT revert over the newer confirmed state.
    cleanup();
    let rejectAdminPut: ((err: Error) => void) | null = null;
    let resolveAdminRolloutLoad!: (status: { targetGroupRedeemReady: boolean; effectiveReady: boolean; updatedAt: number; activeGroupedTickets: number }) => void;
    fetchAdminUsers.mockResolvedValueOnce([]);
    fetchControlledNodeTargetGroupRollout.mockImplementationOnce(() => new Promise((resolve) => {
      resolveAdminRolloutLoad = resolve;
    }));
    listAvailableExecutables
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: false,
      })
      .mockResolvedValueOnce({
        available: ['linux'],
        artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
        targetGroupReady: true,
      });

    const secondRender = render(
      <>
        <ControlledNodesPanel initialTab="install" isAdmin={true} />
        <AdminPage onBack={vi.fn()} />
      </>,
    );
    await act(async () => {
      resolveAdminRolloutLoad({
        targetGroupRedeemReady: false,
        effectiveReady: false,
        updatedAt: 0,
        activeGroupedTickets: 0,
      });
    });

    const secondToggle = await waitFor(() => {
      const btn = secondRender.container.querySelector('[data-testid="admin-target-group-rollout-toggle"]') as HTMLButtonElement | null;
      if (!btn) throw new Error('second admin toggle not mounted');
      return btn;
    });
    const secondPanelBtn = secondRender.container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement;
    expect(secondToggle.getAttribute('aria-pressed')).toBe('false');

    updateControlledNodeTargetGroupRollout
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectAdminPut = reject;
      }))
      .mockResolvedValueOnce({
        ok: true,
        targetGroupRedeemReady: true,
        effectiveReady: true,
        updatedAt: 1778460000010,
        activeGroupedTickets: 0,
        revokedGroupedTickets: 0,
      });

    // Trigger AdminPage PUT (queued #1, will reject), then wait for it to enter flight.
    fireEvent.click(secondToggle);
    await waitFor(() => expect(rejectAdminPut).toBeTypeOf('function'));

    // Queue ControlledNodesPanel PUT #2 behind #1, AND simulate an external confirmed rollout update arriving while #1 is in flight.
    fireEvent.click(secondPanelBtn);
    await act(async () => {
      notifyControlledNodeTargetGroupRolloutChanged({
        targetGroupRedeemReady: true,
        effectiveReady: true,
        updatedAt: 1778460000009,
        activeGroupedTickets: 0,
      });
    });

    await act(async () => {
      rejectAdminPut?.(new Error('network_timeout'));
    });

    await waitFor(() => {
      expect(secondRender.container.textContent).toContain('admin.action_error');
      expect((secondRender.container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement).disabled).toBe(false);
      expect(secondRender.container.querySelector('[data-testid="admin-target-group-rollout-toggle"]')?.getAttribute('aria-pressed')).toBe('true');
    });
  });

  it('cancels queued rollout mutations and drops stale completions when auth identity changes mid-flight', async () => {
    configureExpectedUserId('admin-a');

    listAvailableExecutables.mockResolvedValue({
      available: ['linux'],
      artifacts: [{ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 1024, sha256: 'def' }],
      targetGroupReady: false,
    });
    fetchControlledNodeTargetGroupRollout.mockResolvedValue({
      targetGroupRedeemReady: false,
      effectiveReady: false,
      updatedAt: 0,
      activeGroupedTickets: 0,
    });

    const publishedAfterSwitch: Array<unknown> = [];
    const unsubscribe = subscribeControlledNodeTargetGroupRolloutChanged((status) => {
      publishedAfterSwitch.push(status);
    });

    try {
      const { container } = render(
        <>
          <ControlledNodesPanel initialTab="install" isAdmin={true} />
          <AdminPage onBack={vi.fn()} />
        </>,
      );

      const adminToggle = await waitFor(() => {
        const btn = container.querySelector('[data-testid="admin-target-group-rollout-toggle"]') as HTMLButtonElement | null;
        if (!btn) throw new Error('admin rollout toggle not mounted');
        return btn;
      });
      const panelEnableBtn = container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement;

      let resolveFirstPut: ((value: {
        ok: boolean;
        targetGroupRedeemReady: boolean;
        effectiveReady: boolean;
        updatedAt: number;
        activeGroupedTickets: number;
        revokedGroupedTickets: number;
      }) => void) | null = null;
      updateControlledNodeTargetGroupRollout.mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirstPut = resolve;
      }));

      // 1. AdminPage starts PUT #1 -> waits in flight; ControlledNodesPanel queues PUT #2 behind #1
      fireEvent.click(adminToggle);
      await waitFor(() => expect(resolveFirstPut).toBeTypeOf('function'));
      fireEvent.click(panelEnableBtn);

      // Account switches to a non-admin / different server before #1 settles or #2 executes
      publishedAfterSwitch.length = 0;
      configureExpectedUserId('non-admin-b');

      await act(async () => {
        resolveFirstPut?.({
          ok: true,
          targetGroupRedeemReady: true,
          effectiveReady: true,
          updatedAt: 1778460000020,
          activeGroupedTickets: 0,
          revokedGroupedTickets: 0,
        });
      });

      // Flush queued promise turns: #2 must NOT call updateControlledNodeTargetGroupRollout, and #1 must NOT publish
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(updateControlledNodeTargetGroupRollout).toHaveBeenCalledTimes(1);
      expect(publishedAfterSwitch).toEqual([]);
      expect((container.querySelector('#controlled-nodes-auto-group-select') as HTMLSelectElement).disabled).toBe(true);

      // 2. Symmetric direction: ControlledNodesPanel in-flight PUT #1, AdminPage PUT #2 queued -> switch account cancels #2 and suppresses #1 broadcast
      cleanup();
      updateControlledNodeTargetGroupRollout.mockClear();
      configureExpectedUserId('admin-c');

      const secondRender = render(
        <>
          <ControlledNodesPanel initialTab="install" isAdmin={true} />
          <AdminPage onBack={vi.fn()} />
        </>,
      );

      const secondToggle = await waitFor(() => {
        const btn = secondRender.container.querySelector('[data-testid="admin-target-group-rollout-toggle"]') as HTMLButtonElement | null;
        if (!btn) throw new Error('second admin toggle not mounted');
        return btn;
      });
      const secondPanelBtn = secondRender.container.querySelector('[data-testid="controlled-nodes-auto-group-enable-btn"]') as HTMLButtonElement;

      let resolvePanelFirstPut: ((value: {
        ok: boolean;
        targetGroupRedeemReady: boolean;
        effectiveReady: boolean;
        updatedAt: number;
        activeGroupedTickets: number;
        revokedGroupedTickets: number;
      }) => void) | null = null;
      updateControlledNodeTargetGroupRollout.mockImplementationOnce(() => new Promise((resolve) => {
        resolvePanelFirstPut = resolve;
      }));

      fireEvent.click(secondPanelBtn);
      await waitFor(() => expect(resolvePanelFirstPut).toBeTypeOf('function'));
      fireEvent.click(secondToggle);

      publishedAfterSwitch.length = 0;
      configureExpectedUserId('other-admin-d');

      await act(async () => {
        resolvePanelFirstPut?.({
          ok: true,
          targetGroupRedeemReady: true,
          effectiveReady: true,
          updatedAt: 1778460000021,
          activeGroupedTickets: 0,
          revokedGroupedTickets: 0,
        });
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(updateControlledNodeTargetGroupRollout).toHaveBeenCalledTimes(1);
      expect(publishedAfterSwitch).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('renders visible configuring status chip without install button when node advertises REMOTE_DESKTOP_CONFIGURING_CAPABILITY and opens Remote Desktop when ready', async () => {
    const baseMachine: MachineListItem = {
      serverId: 'srv-configuring',
      displayName: 'Datou Linux',
      os: 'linux',
      arch: 'x64',
      online: true,
      execEnabled: true,
      accessRole: 'owner',
      capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY],
      createdAt: 1,
      lastSeenAt: 1,
    };
    machines = [baseMachine];
    const { container, rerender } = render(<ControlledNodesPanel />);

    const badge = container.querySelector('.controlled-nodes-rd-configuring') as HTMLElement | null;
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('remote_desktop.configuring');
    expect(container.querySelector('.controlled-nodes-install-worker')).toBeNull();
    expect(container.querySelector('.controlled-nodes-remote-desktop')).toBeNull();

    // Non-owner viewer must not see the configuring status chip.
    machines = [{ ...baseMachine, accessRole: 'viewer' }];
    rerender(<ControlledNodesPanel />);
    expect(container.querySelector('.controlled-nodes-rd-configuring')).toBeNull();

    // Once Linux X11 v3 ready profile arrives (configuring cleared), Remote Desktop opens.
    machines = [{
      ...baseMachine,
      capabilities: [
        REMOTE_DESKTOP_SESSION_CAPABILITY,
        REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
        REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
        REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        REMOTE_DESKTOP_INPUT_CAPABILITY,
      ],
    }];
    rerender(<ControlledNodesPanel />);
    expect(container.querySelector('.controlled-nodes-rd-configuring')).toBeNull();
    expect(container.querySelector('.controlled-nodes-install-worker')).toBeNull();
    const rdBtnAfter = container.querySelector('.controlled-nodes-remote-desktop') as HTMLButtonElement | null;
    expect(rdBtnAfter).not.toBeNull();
    expect(rdBtnAfter?.disabled).toBe(false);
  });

  it('keeps optimistic configuring after 202 across stale/offline reads, consumes optimistic when CONFIGURING arrives, and reverts immediately on fast failure', async () => {
    vi.useFakeTimers();
    try {
      const installableMachine: MachineListItem = {
        serverId: 'srv-opt-cfg',
        displayName: 'Datou Headless',
        os: 'linux',
        arch: 'x64',
        online: true,
        execEnabled: true,
        accessRole: 'owner',
        capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY],
        createdAt: 1,
        lastSeenAt: 1,
      };
      machines = [installableMachine];
      installMachineRemoteDesktopWorker.mockResolvedValueOnce(undefined);
      refetch.mockResolvedValue(machines);

      const rendered = render(<ControlledNodesPanel />);
      const { container, rerender, unmount } = rendered;

      const installBtn = container.querySelector('.controlled-nodes-install-worker') as HTMLButtonElement | null;
      expect(installBtn).not.toBeNull();
      expect(installBtn?.disabled).toBe(false);

      await act(async () => {
        fireEvent.click(installBtn!);
      });
      expect(installMachineRemoteDesktopWorker).toHaveBeenCalledWith('srv-opt-cfg');

      // Stale snapshot right after 202 (even if immediate presence refetch fails transiently) still renders
      // the visible configuring chip & hides install button.
      expect(container.querySelector('.controlled-nodes-rd-configuring')?.textContent).toContain('remote_desktop.configuring');
      expect(container.querySelector('.controlled-nodes-install-worker')).toBeNull();
      expect(container.querySelector('.controlled-nodes-install-manual-btn')).toBeNull();
      expect(container.textContent).not.toContain('remote_desktop.install_failed');

      refetch.mockRejectedValueOnce(new Error('transient presence error'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(container.querySelector('.controlled-nodes-rd-configuring')?.textContent).toContain('remote_desktop.configuring');
      expect(container.textContent).not.toContain('remote_desktop.install_failed');
      refetch.mockResolvedValue(machines);

      // Fast poll runs while configuring.
      const callsBeforeFastPoll = refetch.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(refetch.mock.calls.length).toBeGreaterThan(callsBeforeFastPoll);

      // Once server confirms CONFIGURING and then fails back to INSTALLABLE inside 20s, optimistic grace is consumed immediately.
      machines = [{ ...installableMachine, capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY] }];
      rerender(<ControlledNodesPanel />);
      expect(container.querySelector('.controlled-nodes-rd-configuring')?.textContent).toContain('remote_desktop.configuring');

      machines = [installableMachine];
      rerender(<ControlledNodesPanel />);
      expect(container.querySelector('.controlled-nodes-rd-configuring')).toBeNull();
      const revertedBtn = container.querySelector('.controlled-nodes-install-worker') as HTMLButtonElement | null;
      expect(revertedBtn).not.toBeNull();
      expect(revertedBtn?.disabled).toBe(false);
      expect(revertedBtn?.textContent).toContain('remote_desktop.install_worker');

      // If unconfirmed 202 never sees CONFIGURING within 20s, it also expires cleanly.
      installMachineRemoteDesktopWorker.mockResolvedValueOnce(undefined);
      await act(async () => {
        fireEvent.click(revertedBtn!);
      });
      expect(container.querySelector('.controlled-nodes-rd-configuring')?.textContent).toContain('remote_desktop.configuring');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(container.querySelector('.controlled-nodes-rd-configuring')).toBeNull();
      expect(container.querySelector('.controlled-nodes-install-worker')).not.toBeNull();

      // Fast poll stops cleanly when unmounted.
      installMachineRemoteDesktopWorker.mockResolvedValueOnce(undefined);
      await act(async () => {
        fireEvent.click(container.querySelector('.controlled-nodes-install-worker')!);
      });
      const callsAtUnmount = refetch.mock.calls.length;
      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(refetch.mock.calls.length).toBe(callsAtUnmount);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a late 202 overwrite an already-observed CONFIGURING->INSTALLABLE cycle back to configuring', async () => {
    const installableMachine: MachineListItem = {
      serverId: 'srv-late-202',
      displayName: 'Datou Late 202',
      os: 'linux',
      arch: 'x64',
      online: true,
      execEnabled: true,
      accessRole: 'owner',
      capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY],
      createdAt: 1,
      lastSeenAt: 1,
    };
    machines = [installableMachine];

    let resolvePost: (() => void) | null = null;
    installMachineRemoteDesktopWorker.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolvePost = resolve; }),
    );
    refetch.mockResolvedValue(machines);

    const { container, rerender, unmount } = render(<ControlledNodesPanel />);
    const installBtn = container.querySelector('.controlled-nodes-install-worker') as HTMLButtonElement;
    act(() => {
      fireEvent.click(installBtn);
    });

    // Server reports CONFIGURING, then fails back to INSTALLABLE while POST 202 is still pending.
    machines = [{ ...installableMachine, capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY] }];
    rerender(<ControlledNodesPanel />);
    expect(container.querySelector('.controlled-nodes-rd-configuring')?.textContent).toContain('remote_desktop.configuring');

    machines = [installableMachine];
    rerender(<ControlledNodesPanel />);

    // Late 202 resolves now — button MUST remain clickable install_worker with NO configuring chip!
    await act(async () => {
      resolvePost?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(container.querySelector('.controlled-nodes-rd-configuring')).toBeNull();
      const retryBtn = container.querySelector('.controlled-nodes-install-worker') as HTMLButtonElement | null;
      expect(retryBtn).not.toBeNull();
      expect(retryBtn?.disabled).toBe(false);
      expect(retryBtn?.textContent).toContain('remote_desktop.install_worker');
    });
    unmount();
  });

  it('copies ^^(<nodeId>)-(<name>) from the Controlled Nodes list and omits copy-ref when nodeId is missing', async () => {
    const clipboard = installClipboardStub();
    try {
      machines = [
        {
          serverId: 'srv-node-copy',
          nodeId: '9535523706',
          displayName: 'Host (win)',
          os: 'windows',
          arch: 'x64',
          online: true,
          execEnabled: true,
          accessRole: 'owner',
          capabilities: [],
          createdAt: 1,
          lastSeenAt: 1,
        },
        {
          serverId: 'srv-no-nodeid',
          displayName: 'Unassigned Box',
          os: 'linux',
          arch: 'x64',
          online: false,
          execEnabled: false,
          accessRole: 'owner',
          capabilities: [],
          createdAt: 1,
          lastSeenAt: 1,
        },
      ];

      const { unmount } = render(<ControlledNodesPanel />);
      const copyBtn = await waitFor(() => {
        const el = document.querySelector('[data-testid="controlled-node-copy-ref-srv-node-copy"]') as HTMLButtonElement | null;
        if (!el) throw new Error('controlled-node copy-ref button not found');
        return el;
      });
      expect(copyBtn.getAttribute('data-copy-text')).toBe('^^(9535523706)-(Host (win))');
      expect(document.querySelector('[data-testid="controlled-node-copy-ref-srv-no-nodeid"]')).toBeNull();

      await act(async () => {
        fireEvent.click(copyBtn);
      });
      expect(clipboard.writeText).toHaveBeenCalledWith('^^(9535523706)-(Host (win))');
      expect(copyBtn.classList.contains('is-copied')).toBe(true);
      unmount();
    } finally {
      removeClipboardStub();
    }
  });

  it('normalizes unmatched parens and preserves Markdown punctuation when copying a node reference', async () => {
    const clipboard = installClipboardStub();
    try {
      machines = [
        {
          serverId: 'srv-node-punct',
          nodeId: '9535523706',
          displayName: 'Host (west *prod*',
          os: 'linux',
          arch: 'x64',
          online: true,
          execEnabled: true,
          accessRole: 'owner',
          capabilities: [],
          createdAt: 1,
          lastSeenAt: 1,
        },
      ];

      const { unmount } = render(<ControlledNodesPanel />);
      const copyBtn = await waitFor(() => {
        const el = document.querySelector('[data-testid="controlled-node-copy-ref-srv-node-punct"]') as HTMLButtonElement | null;
        if (!el) throw new Error('controlled-node copy-ref button not found');
        return el;
      });
      expect(copyBtn.getAttribute('data-copy-text')).toBe('^^(9535523706)-(Host \uFF08west *prod*)');

      await act(async () => {
        fireEvent.click(copyBtn);
      });
      expect(clipboard.writeText).toHaveBeenCalledWith('^^(9535523706)-(Host \uFF08west *prod*)');
      unmount();
    } finally {
      removeClipboardStub();
    }
  });

  it('displays single-line remark subtitle, filters by remark, enforces 20-codepoint limit, and clears remark', async () => {
    machines = [
      {
        serverId: 'srv-remark-1',
        nodeId: '9535523706',
        displayName: 'Alpha Node',
        remark: '东京GPU主节点',
        os: 'linux',
        arch: 'x64',
        online: true,
        execEnabled: true,
        accessRole: 'owner',
        capabilities: [],
        createdAt: 1,
        lastSeenAt: 1,
      },
      {
        serverId: 'srv-remark-2',
        nodeId: '9535523707',
        displayName: 'Beta Node',
        os: 'mac',
        arch: 'arm64',
        online: true,
        execEnabled: true,
        accessRole: 'owner',
        capabilities: [],
        createdAt: 1,
        lastSeenAt: 1,
      },
    ];

    updateMachineRemark.mockClear();
    const { container, unmount } = render(<ControlledNodesPanel />);

    const subtitle = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-remark-srv-remark-1"]') as HTMLElement | null;
      if (!el) throw new Error('remark subtitle not found');
      return el;
    });
    expect(subtitle.textContent).toBe('东京GPU主节点');
    expect(subtitle.getAttribute('title')).toBe('东京GPU主节点');
    expect(subtitle.classList.contains('server-remark-subtitle')).toBe(true);

    // Search filters by remark substring.
    const searchInput = container.querySelector('.controlled-nodes-search-input') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: '东京GPU' } });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="controlled-node-remark-srv-remark-1"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Beta Node');
    });
    fireEvent.input(searchInput, { target: { value: '' } });

    // Edit remark via overflow menu: reject 21 chars, accept 20 CJK chars, clear to null.
    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    const editBtn = container.querySelector('[data-testid="controlled-node-edit-remark-srv-remark-1"]') as HTMLButtonElement;
    fireEvent.click(editBtn);
    const remarkInput = container.querySelector('.controlled-nodes-remark-input') as HTMLInputElement;
    fireEvent.input(remarkInput, { target: { value: '一二三四五六七八九十一二三四五六七八九十一' } });
    fireEvent.click(container.querySelector('.controlled-nodes-remark-editor .controlled-nodes-rename-save')!);
    expect(container.querySelector('.controlled-nodes-remark-error')?.textContent).toBe('controlled_nodes.remark_invalid');
    expect(updateMachineRemark).not.toHaveBeenCalled();

    const cjk20 = '一二三四五六七八九十一二三四五六七八九十';
    fireEvent.input(remarkInput, { target: { value: cjk20 } });
    fireEvent.click(container.querySelector('.controlled-nodes-remark-editor .controlled-nodes-rename-save')!);
    await waitFor(() => expect(updateMachineRemark).toHaveBeenCalledWith('srv-remark-1', cjk20));

    // Reopen editor and clear via clear button.
    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-edit-remark-srv-remark-1"]') as HTMLButtonElement);
    fireEvent.click(container.querySelector('.controlled-nodes-remark-clear') as HTMLButtonElement);
    await waitFor(() => expect(updateMachineRemark).toHaveBeenCalledWith('srv-remark-1', null));

    // IME composition keys (isComposing / keyCode 229) must not submit or dismiss inline remark or rename editors.
    updateMachineRemark.mockClear();
    fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-edit-remark-srv-remark-1"]') as HTMLButtonElement);
    const imeRemarkInput = container.querySelector('.controlled-nodes-remark-input') as HTMLInputElement;
    fireEvent.input(imeRemarkInput, { target: { value: '输入法测试' } });
    fireEvent.keyDown(imeRemarkInput, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(imeRemarkInput, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(imeRemarkInput, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(imeRemarkInput, { key: 'Escape', keyCode: 229 });
    expect(updateMachineRemark).not.toHaveBeenCalled();
    expect(container.querySelector('.controlled-nodes-remark-input')).not.toBeNull();
    fireEvent.keyDown(imeRemarkInput, { key: 'Enter' });
    await waitFor(() => expect(updateMachineRemark).toHaveBeenCalledWith('srv-remark-1', '输入法测试'));

    unmount();
  });

  it('provides inline rename and inline remark add/edit buttons on editable cards without opening the overflow menu, while hiding them for read-only viewers', async () => {
    machines = [
      machine({ serverId: 'own-unset', displayName: 'Node One', accessRole: 'owner', remark: null }),
      machine({ serverId: 'own-set', displayName: 'Node Two', accessRole: 'owner', remark: '主力测试机' }),
      machine({ serverId: 'part-can', displayName: 'Part Editable', accessRole: 'participant', canRename: true, remark: null }),
      machine({ serverId: 'part-ro', displayName: 'Part Readonly', accessRole: 'participant', canRename: false, remark: '只读备注' }),
      machine({ serverId: 'view-ro', displayName: 'Viewer Readonly', accessRole: 'viewer', canRename: false, remark: '访客备注' }),
    ];

    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Node One'));

    // Overflow menu stays closed initially
    expect(container.querySelector('.controlled-nodes-mobile-menu-panel')).toBeNull();

    // Read-only participant & viewer have NO inline rename or inline remark buttons
    expect(container.querySelector('[data-testid="controlled-node-inline-rename-part-ro"]')).toBeNull();
    expect(container.querySelector('[data-testid="controlled-node-inline-remark-part-ro"]')).toBeNull();
    expect(container.querySelector('[data-testid="controlled-node-inline-rename-view-ro"]')).toBeNull();
    expect(container.querySelector('[data-testid="controlled-node-inline-remark-view-ro"]')).toBeNull();

    // Editable participant (canRename=true) sees inline rename & inline add-remark controls
    expect(container.querySelector('[data-testid="controlled-node-inline-rename-part-can"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="controlled-node-inline-remark-part-can"]')).not.toBeNull();

    // 1. Inline rename directly next to Node One display name without opening ⋯ menu
    const inlineRename = container.querySelector('[data-testid="controlled-node-inline-rename-own-unset"]') as HTMLButtonElement;
    expect(inlineRename).not.toBeNull();
    expect(inlineRename.closest('.controlled-nodes-machine-heading')).not.toBeNull();
    fireEvent.click(inlineRename);
    const renameInput = container.querySelector('.controlled-nodes-rename-input') as HTMLInputElement;
    fireEvent.input(renameInput, { target: { value: 'Node One Renamed' } });
    fireEvent.click(container.querySelector('.controlled-nodes-rename-save')!);
    await waitFor(() => expect(renameMachine).toHaveBeenCalledWith('own-unset', 'Node One Renamed'));

    // 2. Inline add remark when remark is unset
    const addRemarkBtn = container.querySelector('[data-testid="controlled-node-inline-remark-own-unset"]') as HTMLButtonElement;
    expect(addRemarkBtn).not.toBeNull();
    expect(addRemarkBtn.textContent).toContain('controlled_nodes.add_remark');
    fireEvent.click(addRemarkBtn);
    const addInput = container.querySelector('.controlled-nodes-remark-input') as HTMLInputElement;
    fireEvent.input(addInput, { target: { value: '新建备注' } });
    fireEvent.click(container.querySelector('.controlled-nodes-remark-editor .controlled-nodes-rename-save')!);
    await waitFor(() => expect(updateMachineRemark).toHaveBeenCalledWith('own-unset', '新建备注'));

    // 3. Inline edit remark when remark is already set
    const editRemarkBtn = container.querySelector('[data-testid="controlled-node-inline-remark-own-set"]') as HTMLButtonElement;
    expect(editRemarkBtn).not.toBeNull();
    fireEvent.click(editRemarkBtn);
    const editInput = container.querySelector('.controlled-nodes-remark-input') as HTMLInputElement;
    expect(editInput.value).toBe('主力测试机');
    fireEvent.input(editInput, { target: { value: '已更新备注' } });
    fireEvent.click(container.querySelector('.controlled-nodes-remark-editor .controlled-nodes-rename-save')!);
    await waitFor(() => expect(updateMachineRemark).toHaveBeenCalledWith('own-set', '已更新备注'));
  });

  it('adds "Add to group" in owner overflow menu to toggle multi-group membership, guard concurrent double-clicks, surface errors, and navigate on empty groups', async () => {
    listTeams.mockResolvedValue([
      { id: 'team-a', name: 'Alpha Group', role: 'owner' },
      { id: 'team-b', name: 'Beta Group', role: 'admin' },
      { id: 'team-c', name: 'Member ReadOnly', role: 'member' },
    ]);
    machines = [
      machine({
        serverId: 'srv-grp-1',
        displayName: 'Group Box',
        accessRole: 'owner',
        teamIds: ['team-a'],
        teamNames: ['Alpha Group'],
      }),
      machine({
        serverId: 'srv-part-1',
        displayName: 'Shared Box',
        accessRole: 'participant',
        canRename: true,
      }),
      machine({
        serverId: 'srv-ungrouped',
        displayName: 'Ungrouped Box',
        accessRole: 'owner',
      }),
    ];

    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.textContent).toContain('Group Box'));

    // Participant overflow menu does NOT show add-to-group
    const triggers = container.querySelectorAll('.controlled-nodes-mobile-menu-trigger');
    fireEvent.click(triggers[1]!);
    expect(container.querySelector('[data-testid="controlled-node-add-to-group-srv-part-1"]')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    // Owner overflow menu shows add-to-group
    fireEvent.click(triggers[0]!);
    const addToGroupBtn = container.querySelector('[data-testid="controlled-node-add-to-group-srv-grp-1"]') as HTMLButtonElement;
    expect(addToGroupBtn).not.toBeNull();
    fireEvent.click(addToGroupBtn);

    const dialog = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-grp-1"]');
      if (!el) throw new Error('group dialog not open');
      return el;
    });
    await waitFor(() => expect(dialog.textContent).toContain('Alpha Group'));
    expect(dialog.textContent).toContain('Beta Group');
    // Unaffiliated 'member' team without membership is omitted
    expect(dialog.textContent).not.toContain('Member ReadOnly');

    const cbA = container.querySelector('[data-testid="controlled-node-group-checkbox-srv-grp-1-team-a"]') as HTMLInputElement;
    const cbB = container.querySelector('[data-testid="controlled-node-group-checkbox-srv-grp-1-team-b"]') as HTMLInputElement;
    expect(cbA.checked).toBe(true);
    expect(cbB.checked).toBe(false);

    // Adding Beta Group must keep Alpha Group intact and prevent concurrent double submit on Beta
    let resolveToggleB!: () => void;
    setMachineGroupMembership.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveToggleB = resolve; }),
    );
    fireEvent.click(cbB);
    fireEvent.click(cbB);
    expect(setMachineGroupMembership).toHaveBeenCalledTimes(1);
    expect(setMachineGroupMembership).toHaveBeenCalledWith('srv-grp-1', 'team-b', true);
    await waitFor(() => expect(cbB.disabled).toBe(true));
    resolveToggleB();
    await waitFor(() => expect(cbB.disabled).toBe(false));
    expect(cbB.checked).toBe(true);
    expect(cbA.checked).toBe(true);
    expect(refetch).toHaveBeenCalled();

    // Error on toggle stays visible inside the modal and preserves previous checkbox state
    setMachineGroupMembership.mockRejectedValueOnce(new ApiError(403, JSON.stringify({ error: 'group_manage_denied' })));
    fireEvent.click(cbA);
    await waitFor(() => expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('controlled_nodes.team_error_group_manage_denied'));
    expect(cbA.checked).toBe(true);

    // Close via Escape
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('[data-testid="controlled-node-group-dialog-srv-grp-1"]')).toBeNull();

    // Empty teams case on an ungrouped machine shows empty hint and navigates to Groups tab
    listTeams.mockResolvedValueOnce([]);
    fireEvent.click(container.querySelectorAll('.controlled-nodes-mobile-menu-trigger')[2]!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-ungrouped"]')!);
    const openTabBtn = await waitFor(() => {
      const btn = container.querySelector('[data-testid="controlled-node-group-open-tab-srv-ungrouped"]');
      if (!btn) throw new Error('open groups tab button not found');
      return btn;
    });
    expect(container.textContent).toContain('controlled_nodes.no_groups_yet');
    fireEvent.click(openTabBtn);
    await waitFor(() => expect(container.querySelector('[data-testid="controlled-nodes-tab-teams"]')?.getAttribute('aria-selected')).toBe('true'));
  });

  it('scopes listTeams/group membership for companion machines, allows leaving bound-only groups omitted by listTeams, and preserves in-flight lock/error across close/reopen', async () => {
    listTeams.mockImplementation(async (opts?: { accountUserId?: string | null }) => {
      if (opts?.accountUserId === 'acc-2') {
        return [{ id: 'team-comp', name: 'Companion Group', role: 'owner' }];
      }
      return [{ id: 'team-a', name: 'Alpha Group', role: 'owner' }];
    });
    machines = [
      machine({
        serverId: 'srv-bound-only',
        nodeId: '1000000001',
        displayName: 'Bound Lost Group Box',
        accessRole: 'owner',
        teamIds: ['team-lost'],
        teamNames: ['Lost Group'],
      }),
    ];
    const companionList = [
      machine({
        serverId: 'srv-comp',
        nodeId: '1000000002',
        displayName: 'Companion Box',
        accessRole: 'owner',
        accountUserId: 'acc-2',
        accountBadge: 'acc-2@example.com',
      }),
    ];

    const { container } = render(
      <ControlledNodesPanel companionMachines={companionList} primaryAccountBadge="primary@example.com" />,
    );
    await waitFor(() => expect(container.textContent).toContain('Bound Lost Group Box'));

    // 1. Bound-only group omitted by listTeams() stays visible, allows unchecking (leaving), and blocks re-adding
    fireEvent.click(container.querySelectorAll('.controlled-nodes-mobile-menu-trigger')[0]!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-bound-only"]')!);
    const boundDialog = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-bound-only"]');
      if (!el) throw new Error('bound dialog not open');
      return el;
    });
    await waitFor(() => expect(boundDialog.textContent).toContain('Alpha Group'));
    expect(boundDialog.textContent).toContain('Lost Group');
    expect(boundDialog.textContent).not.toContain('team_role_null');

    const cbLost = boundDialog.querySelector('[data-testid="controlled-node-group-checkbox-srv-bound-only-team-lost"]') as HTMLInputElement;
    expect(cbLost.checked).toBe(true);
    expect(cbLost.disabled).toBe(false);
    fireEvent.click(cbLost);
    await waitFor(() => expect(setMachineGroupMembership).toHaveBeenCalledWith('srv-bound-only', 'team-lost', false, { accountUserId: null }));
    await waitFor(() => expect(cbLost.checked).toBe(false));
    expect(cbLost.disabled).toBe(true);

    // 2. Closing and reopening mid-flight keeps the lock on team-a, rejects duplicate submit, and preserves post-close errors
    let resolveAlpha!: () => void;
    setMachineGroupMembership.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveAlpha = resolve; }),
    );
    const cbAlpha = boundDialog.querySelector('[data-testid="controlled-node-group-checkbox-srv-bound-only-team-a"]') as HTMLInputElement;
    fireEvent.click(cbAlpha);
    await waitFor(() => expect(cbAlpha.disabled).toBe(true));

    // Close dialog via Close button while request is still pending
    fireEvent.click(boundDialog.querySelector('.controlled-nodes-group-dialog-close')!);
    expect(container.querySelector('[data-testid="controlled-node-group-dialog-srv-bound-only"]')).toBeNull();

    // Reopen dialog before save resolves: team-a must still be disabled and not submit a second call
    fireEvent.click(container.querySelectorAll('.controlled-nodes-mobile-menu-trigger')[0]!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-bound-only"]')!);
    const reopenedDialog = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-bound-only"]');
      if (!el) throw new Error('reopened dialog not open');
      return el;
    });
    const reopenedCbAlpha = reopenedDialog.querySelector('[data-testid="controlled-node-group-checkbox-srv-bound-only-team-a"]') as HTMLInputElement;
    await waitFor(() => expect(reopenedCbAlpha.disabled).toBe(true));
    fireEvent.click(reopenedCbAlpha);
    expect(setMachineGroupMembership).toHaveBeenCalledTimes(2); // only team-lost + first team-a

    resolveAlpha();
    await waitFor(() => expect(reopenedCbAlpha.disabled).toBe(false));
    expect(reopenedCbAlpha.checked).toBe(true);

    // Delayed rejection after close must surface when reopened
    let rejectAlpha!: (err: unknown) => void;
    setMachineGroupMembership.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { rejectAlpha = reject; }),
    );
    fireEvent.click(reopenedCbAlpha);
    fireEvent.click(reopenedDialog.querySelector('.controlled-nodes-group-dialog-close')!);
    rejectAlpha(new ApiError(403, JSON.stringify({ error: 'group_manage_denied' })));
    await new Promise((r) => setTimeout(r, 0));

    fireEvent.click(container.querySelectorAll('.controlled-nodes-mobile-menu-trigger')[0]!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-bound-only"]')!);
    await waitFor(() => {
      const alert = container.querySelector('[data-testid="controlled-node-group-dialog-srv-bound-only"] [role="alert"]');
      expect(alert?.textContent).toBe('controlled_nodes.team_error_group_manage_denied');
    });
    fireEvent.keyDown(document, { key: 'Escape' });

    // 3. Companion machine forwards { accountUserId: 'acc-2' } to both listTeams and setMachineGroupMembership
    fireEvent.click(container.querySelectorAll('.controlled-nodes-mobile-menu-trigger')[1]!);
    fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-comp"]')!);
    const compDialog = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-comp"]');
      if (!el) throw new Error('companion dialog not open');
      return el;
    });
    await waitFor(() => expect(listTeams).toHaveBeenCalledWith({ accountUserId: 'acc-2' }));
    await waitFor(() => expect(compDialog.textContent).toContain('Companion Group'));
    const cbComp = compDialog.querySelector('[data-testid="controlled-node-group-checkbox-srv-comp-team-comp"]') as HTMLInputElement;
    fireEvent.click(cbComp);
    await waitFor(() => expect(setMachineGroupMembership).toHaveBeenCalledWith('srv-comp', 'team-comp', true, { accountUserId: 'acc-2' }));
  });

  it('retires optimistic group overrides once authoritative machine list refreshes, tracking Teams tab and subsequent refresh changes cleanly', async () => {
    listTeams.mockResolvedValue([{ id: 'team-a', name: 'Alpha Group', role: 'owner' }]);
    getTeam.mockResolvedValue({ id: 'team-a', name: 'Alpha Group', myRole: 'owner', members: [] });
    machines = [
      machine({
        serverId: 'srv-life',
        displayName: 'Lifecycle Box',
        accessRole: 'owner',
        teamIds: [],
        teamNames: [],
      }),
    ];

    try {
      const { container, rerender } = render(<ControlledNodesPanel />);
      refetch.mockImplementation(async () => {
        rerender(<ControlledNodesPanel />);
        return [...machines];
      });
      setMachineGroupMembership.mockImplementation(async (_serverId: unknown, _teamId: unknown, member: unknown) => {
        machines = [
          machine({
            serverId: 'srv-life',
            displayName: 'Lifecycle Box',
            accessRole: 'owner',
            teamIds: member ? ['team-a'] : [],
            teamNames: member ? ['Alpha Group'] : [],
          }),
        ];
      });

      await waitFor(() => expect(container.textContent).toContain('Lifecycle Box'));

      // 1. Add group via card picker -> saved & reflected in authoritative machines list
      fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
      fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-life"]')!);
      const dialog1 = await waitFor(() => {
        const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-life"]');
        if (!el) throw new Error('dialog1 not open');
        return el;
      });
      await waitFor(() => expect(dialog1.textContent).toContain('Alpha Group'));
      const cb1 = dialog1.querySelector('[data-testid="controlled-node-group-checkbox-srv-life-team-a"]') as HTMLInputElement;
      expect(cb1.checked).toBe(false);
      fireEvent.click(cb1);
      await waitFor(() => expect(cb1.disabled).toBe(false));
      expect(cb1.checked).toBe(true);
      fireEvent.keyDown(document, { key: 'Escape' });

      // 2. Remove from group via Teams tab -> machine list updates -> reopen picker must show unchecked
      fireEvent.click(container.querySelector('[data-testid="controlled-nodes-tab-teams"]')!);
      const removeBtn = await waitFor(() => {
        const btn = container.querySelector('[data-testid="controlled-nodes-team-machine-remove-srv-life"]') as HTMLButtonElement | null;
        if (!btn) throw new Error('team remove button not rendered');
        return btn;
      });
      fireEvent.click(removeBtn); // arms ConfirmButton
      fireEvent.click(removeBtn); // confirms removal
      await waitFor(() => expect(machines[0]!.teamIds).toEqual([]));

      fireEvent.click(container.querySelector('[data-testid="controlled-nodes-tab-machines"]')!);
      await waitFor(() => expect(container.querySelector('.controlled-nodes-mobile-menu-trigger')).not.toBeNull());
      fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
      fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-life"]')!);
      const dialog2 = await waitFor(() => {
        const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-life"]');
        if (!el) throw new Error('dialog2 not open');
        return el;
      });
      await waitFor(() => expect(dialog2.textContent).toContain('Alpha Group'));
      const cb2 = dialog2.querySelector('[data-testid="controlled-node-group-checkbox-srv-life-team-a"]') as HTMLInputElement;
      expect(cb2.checked).toBe(false);

      // 3. Even if post-save refresh failed once (leaving unconfirmed optimistic=true), a later authoritative refresh retires it
      setMachineGroupMembership.mockImplementationOnce(async () => {
        // Server added it, then refresh failed so machines stays stale ([])
      });
      refetch.mockRejectedValueOnce(new Error('transient_refresh_failure'));
      fireEvent.click(cb2);
      await waitFor(() => expect(cb2.disabled).toBe(false));
      expect(cb2.checked).toBe(true);
      fireEvent.keyDown(document, { key: 'Escape' });

      // External change removes membership before next successful refresh
      machines = [
        machine({
          serverId: 'srv-life',
          displayName: 'Lifecycle Box',
          accessRole: 'owner',
          teamIds: [],
          teamNames: [],
        }),
      ];
      const refreshCallsBeforeManual = refetch.mock.calls.length;
      fireEvent.click(container.querySelector('.controlled-nodes-refresh')!);
      await waitFor(() => expect(refetch.mock.calls.length).toBeGreaterThan(refreshCallsBeforeManual));

      fireEvent.click(container.querySelector('.controlled-nodes-mobile-menu-trigger')!);
      fireEvent.click(container.querySelector('[data-testid="controlled-node-add-to-group-srv-life"]')!);
      const dialog3 = await waitFor(() => {
        const el = container.querySelector('[data-testid="controlled-node-group-dialog-srv-life"]');
        if (!el) throw new Error('dialog3 not open');
        return el;
      });
      await waitFor(() => expect(dialog3.textContent).toContain('Alpha Group'));
      const cb3 = dialog3.querySelector('[data-testid="controlled-node-group-checkbox-srv-life-team-a"]') as HTMLInputElement;
      expect(cb3.checked).toBe(false);
    } finally {
      setMachineGroupMembership.mockReset();
      setMachineGroupMembership.mockResolvedValue(undefined);
      refetch.mockReset();
      refetch.mockResolvedValue(null);
    }
  });

  it('defines new inline rename, remark, and group-picker translation keys across all 7 locales', () => {
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const requiredKeys = [
      'add_remark',
      'edit_remark',
      'add_to_group',
      'manage_groups_title',
      'manage_groups_hint',
      'no_groups_yet',
      'manage_groups_open_tab',
      'other_group_badge',
      'other_group_badge_named',
    ];
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'ru']) {
      const messages = JSON.parse(readFileSync(resolve(webRoot, `src/i18n/locales/${locale}.json`), 'utf8')) as {
        controlled_nodes?: Record<string, string>;
      };
      for (const key of requiredKeys) {
        expect(typeof messages.controlled_nodes?.[key], `${locale} missing controlled_nodes.${key}`).toBe('string');
        expect(messages.controlled_nodes![key]!.trim().length, `${locale} empty controlled_nodes.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('searches across all groups in ControlledNodesPanel (even from an empty group) and badges other-group rows', async () => {
    machines = [
      machine({ serverId: 'srv-ops', nodeId: '1000000001', displayName: 'Alpha Ops', accessRole: 'viewer', teamIds: ['team-ops'], teamNames: ['Ops Team'] }),
      machine({ serverId: 'srv-lab', nodeId: '1000000002', displayName: 'Alpha Lab', accessRole: 'viewer', teamIds: ['team-lab'], teamNames: ['Lab Team'] }),
      machine({ serverId: 'srv-beta', nodeId: '1000000003', displayName: 'Gamma Lab', accessRole: 'viewer', teamIds: ['team-lab'], teamNames: ['Lab Team'] }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelector('[data-testid="controlled-nodes-group-team-ops"]')).not.toBeNull());

    // Start on Direct tab (which has 0 machines here, since all are viewer team machines): search bar stays accessible!
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(0);
    const search = container.querySelector('.controlled-nodes-search-input') as HTMLInputElement;
    expect(search).not.toBeNull();

    // Searching from empty Direct group shows matching rows across all groups, clearly badged as other-group.
    fireEvent.input(search, { target: { value: 'alpha' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(2);
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-ops"]')?.textContent).toBe('Ops Team');
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-lab"]')?.textContent).toBe('Lab Team');

    // Switch to Ops Team: Alpha Ops is unbadged and comes first; Alpha Lab stays visible with other-group badge.
    fireEvent.click(container.querySelector('[data-testid="controlled-nodes-group-team-ops"]')!);
    const rows = Array.from(container.querySelectorAll('.controlled-nodes-machine-row'));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Alpha Ops');
    expect(rows[0]?.classList.contains('is-other-group')).toBe(false);
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-ops"]')).toBeNull();
    expect(rows[1]?.textContent).toContain('Alpha Lab');
    expect(rows[1]?.classList.contains('is-other-group')).toBe(true);
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-lab"]')?.textContent).toBe('Lab Team');

    // Query matching only Lab Team while Ops Team is selected shows Gamma Lab with badge.
    fireEvent.input(search, { target: { value: 'gamma' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-beta"]')).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll('.controlled-nodes-filter-pill .controlled-nodes-filter-pill-count')).map((el) => el.textContent),
    ).toEqual(['1', '1']);

    // Clear query returns strictly to Ops Team (Alpha Ops only, no badge).
    fireEvent.click(container.querySelector('.controlled-nodes-search-clear')!);
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('Alpha Ops');
    expect(container.textContent).not.toContain('Alpha Lab');
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-ops"]')).toBeNull();

    // Switch to All group tab -> panel filter pills reflect all 3 online machines across groups
    fireEvent.click(container.querySelector('[data-testid="controlled-nodes-group-all"]')!);
    expect(
      Array.from(container.querySelectorAll('.controlled-nodes-filter-pill .controlled-nodes-filter-pill-count')).map((el) => el.textContent),
    ).toEqual(['3', '3']);
  });

  it('toggles Linux x64 between Headless and Remote Desktop editions independently across download, link, command, revoke, and stale links', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    installClipboardStub();
    try {
      listControlledNodeRemoteInstallLinks.mockResolvedValueOnce([
      {
        ticketId: 'stale-linux-rd-1',
        os: 'linux',
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_EDGE,
        withRemoteDesktop: true,
        hostServerId: null,
        targetTeamId: null,
        teamName: null,
        teamStatus: 'deleted',
        createdAt: 1,
      },
    ]);
    const view = renderInstallTab();
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="controlled-nodes-linux-edition-toggle"]')).not.toBeNull();
    });

    const firstLinuxCard = view.container.querySelector('.controlled-nodes-download-item.is-linux')!;
    const metaEl = firstLinuxCard.querySelector('.controlled-nodes-artifact-meta')!;
    expect(metaEl.textContent).toContain('imcodes-edge-linux');
    expect(metaEl.textContent).not.toContain('imcodes-edge-linux-desktop');

    // Stale remote link lists Linux RD edition and revokes with { withRemoteDesktop: true } on two-step confirmation.
    const staleRow = view.container.querySelector('.controlled-nodes-stale-link-row')!;
    expect(staleRow).not.toBeNull();
    fireEvent.click(staleRow.querySelector('button')!);
    expect(revokeControlledNodeRemoteInstallLink).not.toHaveBeenCalled();
    fireEvent.click(staleRow.querySelector('button')!);
    await waitFor(() => {
      expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledWith(
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
        undefined,
        undefined,
        'stale-linux-rd-1',
        { withRemoteDesktop: true },
      );
    });
    revokeControlledNodeRemoteInstallLink.mockClear();

    // Switch to Linux Remote Desktop Edition.
    fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
    expect(view.getByTestId('controlled-nodes-linux-edition-rd').getAttribute('aria-checked')).toBe('true');
    expect(metaEl.textContent).toContain('imcodes-edge-linux-desktop');

    // Download passes withRemoteDesktop: true.
    fireEvent.click(firstLinuxCard.querySelector('.controlled-nodes-download-btn')!);
    await waitFor(() => {
      expect(downloadControlledNodeExecutable).toHaveBeenCalledWith(
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
        '',
        { desktopWindow: expect.any(Object), withRemoteDesktop: true },
      );
    });

    // Copy install link passes withRemoteDesktop: true and renders copied state on RD only.
    fireEvent.click(firstLinuxCard.querySelector('.controlled-nodes-copy-link-btn')!);
    await waitFor(() => {
      expect(createControlledNodeRemoteInstallLink).toHaveBeenCalledWith(
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
        undefined,
        undefined,
        { withRemoteDesktop: true },
      );
      expect(firstLinuxCard.querySelector('.controlled-nodes-copy-link-btn')?.textContent)
        .toBe('controlled_nodes.copy_install_link_copied');
    });

    // Copy install command passes withRemoteDesktop: true.
    fireEvent.click(firstLinuxCard.querySelector('.controlled-nodes-copy-command-btn')!);
    await waitFor(() => {
      expect(createControlledNodeInstallCommand).toHaveBeenCalledWith(
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
        undefined,
        undefined,
        { withRemoteDesktop: true },
      );
      expect(firstLinuxCard.querySelector('.controlled-nodes-copy-command-btn')?.textContent)
        .toBe('controlled_nodes.copy_install_command_copied');
    });

    // Toggling back to Headless shows independent (uncopied) button state & imcodes-edge-linux filename.
    fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
    expect(metaEl.textContent).toContain('imcodes-edge-linux');
    expect(metaEl.textContent).not.toContain('imcodes-edge-linux-desktop');
    expect(firstLinuxCard.querySelector('.controlled-nodes-copy-link-btn')?.textContent)
      .toBe('controlled_nodes.copy_install_link');
    expect(firstLinuxCard.querySelector('.controlled-nodes-copy-command-btn')?.textContent)
      .toBe('controlled_nodes.copy_install_command');

    // Switch back to RD, confirm arming disarms on edition toggle (resetKey), then confirm Revoke Install Link -> passes withRemoteDesktop: true.
    fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
    const rdRevokeBtn = firstLinuxCard.querySelector('.controlled-nodes-revoke-link-btn')!;
    fireEvent.click(rdRevokeBtn);
    expect(rdRevokeBtn.getAttribute('data-armed')).toBe('true');
    fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
    expect(rdRevokeBtn.getAttribute('data-armed')).toBeNull();
    fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
    fireEvent.click(rdRevokeBtn);
    fireEvent.click(rdRevokeBtn);
    await waitFor(() => {
      expect(revokeControlledNodeRemoteInstallLink).toHaveBeenCalledWith(
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
        undefined,
        undefined,
        undefined,
        { withRemoteDesktop: true },
      );
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      removeClipboardStub();
      confirmSpy.mockRestore();
    }
  });

  it('keeps async in-flight busy and completion states independent when toggling Linux x64 editions mid-flight', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    installClipboardStub();
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => { resolve = res; });
      return { promise, resolve };
    };
    try {
      const dlHeadless = deferred<{ version: 2; ticket: string; ticketId: string; expiresAt: number | null; abiProfile: string; sha256: string; sizeBytes: number; filename: string; os: string; arch: string }>();
      const dlRd = deferred<{ version: 2; ticket: string; ticketId: string; expiresAt: number | null; abiProfile: string; sha256: string; sizeBytes: number; filename: string; os: string; arch: string }>();
      const linkHeadless = deferred<{ url: string; expiresAt: number | null; ticketId: string }>();
      const linkRd = deferred<{ url: string; expiresAt: number | null; ticketId: string }>();
      const cmdHeadless = deferred<{ command: string; expiresAt: number; ticketId: string }>();
      const cmdRd = deferred<{ command: string; expiresAt: number; ticketId: string }>();
      const revHeadless = deferred<boolean>();
      const revRd = deferred<boolean>();

      downloadControlledNodeExecutable.mockImplementation((_t: unknown, _team: unknown, opts?: { withRemoteDesktop?: boolean }) => (
        (opts?.withRemoteDesktop ? dlRd.promise : dlHeadless.promise) as never
      ));
      createControlledNodeRemoteInstallLink.mockImplementation((_t: unknown, _h: unknown, _team: unknown, opts?: { withRemoteDesktop?: boolean }) => (
        (opts?.withRemoteDesktop ? linkRd.promise : linkHeadless.promise) as never
      ));
      createControlledNodeInstallCommand.mockImplementation((_t: unknown, _h: unknown, _team: unknown, opts?: { withRemoteDesktop?: boolean }) => (
        (opts?.withRemoteDesktop ? cmdRd.promise : cmdHeadless.promise) as never
      ));
      revokeControlledNodeRemoteInstallLink.mockImplementation((_t: unknown, _h: unknown, _team: unknown, _tid: unknown, opts?: { withRemoteDesktop?: boolean }) => (
        (opts?.withRemoteDesktop ? revRd.promise : revHeadless.promise) as never
      ));

      const view = renderInstallTab();
      await waitFor(() => {
        expect(view.container.querySelector('[data-testid="controlled-nodes-linux-edition-toggle"]')).not.toBeNull();
      });

      const linuxCard = view.container.querySelector('.controlled-nodes-download-item.is-linux')!;
      const dlBtn = linuxCard.querySelector('.controlled-nodes-download-btn') as HTMLButtonElement;
      const linkBtn = linuxCard.querySelector('.controlled-nodes-copy-link-btn') as HTMLButtonElement;
      const cmdBtn = linuxCard.querySelector('.controlled-nodes-copy-command-btn') as HTMLButtonElement;
      const revBtn = linuxCard.querySelector('.controlled-nodes-revoke-link-btn') as HTMLButtonElement;

      // 1. Concurrent Download: start Headless -> switch to RD (must remain enabled!) -> start RD -> resolve Headless first (must NOT clear RD busy!).
      fireEvent.click(dlBtn);
      await waitFor(() => expect(dlBtn.disabled).toBe(true));

      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
      expect(dlBtn.disabled).toBe(false);
      fireEvent.click(dlBtn);
      await waitFor(() => expect(dlBtn.disabled).toBe(true));

      dlHeadless.resolve({
        version: 2, ticket: 't-hl', ticketId: 'tid-hl', expiresAt: 1_700_000_000_000,
        abiProfile: CONTROLLED_NODE_ABI_EDGE, sha256: 'a'.repeat(64), sizeBytes: 100,
        filename: 'imcodes-edge-linux', os: 'linux', arch: 'x64',
      });
      await new Promise((r) => setTimeout(r, 20));
      // RD download is STILL in flight on RD view!
      expect(dlBtn.disabled).toBe(true);
      expect(dlBtn.textContent).toContain('controlled_nodes.loading_download');

      // Headless view shows finished expiry even while RD is still busy!
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
      expect(dlBtn.disabled).toBe(false);
      expect(linuxCard.querySelector('.controlled-nodes-ticket-expiry')).not.toBeNull();

      // Resolve RD -> RD gets its own expiry and clears RD busy.
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
      dlRd.resolve({
        version: 2, ticket: 't-rd', ticketId: 'tid-rd', expiresAt: 1_700_000_500_000,
        abiProfile: CONTROLLED_NODE_ABI_EDGE, sha256: 'b'.repeat(64), sizeBytes: 200,
        filename: 'imcodes-edge-linux-desktop', os: 'linux', arch: 'x64',
      });
      await waitFor(() => expect(dlBtn.disabled).toBe(false));
      expect(linuxCard.querySelector('.controlled-nodes-ticket-expiry')).not.toBeNull();

      // 2. Concurrent Copy Link + Copy Command across editions: start both on Headless -> switch to RD -> start both on RD (no global guard block!).
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
      fireEvent.click(linkBtn);
      await waitFor(() => expect(linkBtn.disabled).toBe(true));

      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
      expect(linkBtn.disabled).toBe(false);
      fireEvent.click(linkBtn);
      await waitFor(() => expect(linkBtn.disabled).toBe(true));

      linkRd.resolve({ url: 'https://rd.link', expiresAt: null, ticketId: 'l-rd' });
      await waitFor(() => {
        expect(linkBtn.textContent).toBe('controlled_nodes.copy_install_link_copied');
      });

      // Switch back to Headless: Headless link is STILL busy (RD finish didn't clear it), and resolve it cleanly.
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
      expect(linkBtn.textContent).toBe('controlled_nodes.copy_install_link_pending');
      linkHeadless.resolve({ url: 'https://hl.link', expiresAt: null, ticketId: 'l-hl' });
      await waitFor(() => {
        expect(linkBtn.textContent).toBe('controlled_nodes.copy_install_link_copied');
      });

      // Both editions retain independent Copied feedback after resolving.
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
      expect(linkBtn.textContent).toBe('controlled_nodes.copy_install_link_copied');

      // 3. Concurrent Copy Command & Revoke Link across editions.
      fireEvent.click(cmdBtn);
      await waitFor(() => expect(cmdBtn.disabled).toBe(true));
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
      expect(cmdBtn.disabled).toBe(false);
      fireEvent.click(cmdBtn);
      await waitFor(() => expect(cmdBtn.disabled).toBe(true));

      cmdHeadless.resolve({ command: 'curl hl | sh', expiresAt: 1_700_000_000_000, ticketId: 'c-hl' });
      await waitFor(() => expect(cmdBtn.textContent).toBe('controlled_nodes.copy_install_command_copied'));
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
      expect(cmdBtn.textContent).toBe('controlled_nodes.copy_install_command_pending');
      cmdRd.resolve({ command: 'curl rd | sh', expiresAt: 1_700_000_000_000, ticketId: 'c-rd' });
      await waitFor(() => expect(cmdBtn.textContent).toBe('controlled_nodes.copy_install_command_copied'));

      fireEvent.click(revBtn);
      fireEvent.click(revBtn);
      await waitFor(() => expect(revBtn.disabled).toBe(true));
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-headless'));
      expect(revBtn.disabled).toBe(false);
      fireEvent.click(revBtn);
      fireEvent.click(revBtn);
      await waitFor(() => expect(revBtn.disabled).toBe(true));

      revHeadless.resolve(true);
      await waitFor(() => expect(revBtn.textContent).toBe('controlled_nodes.revoke_install_link_done'));
      fireEvent.click(view.getByTestId('controlled-nodes-linux-edition-rd'));
      expect(revBtn.textContent).toBe('controlled_nodes.revoke_install_link_pending');
      revRd.resolve(true);
      await waitFor(() => expect(revBtn.textContent).toBe('controlled_nodes.revoke_install_link_done'));
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      removeClipboardStub();
      confirmSpy.mockRestore();
      downloadControlledNodeExecutable.mockReset();
      createControlledNodeRemoteInstallLink.mockReset();
      createControlledNodeInstallCommand.mockReset();
      revokeControlledNodeRemoteInstallLink.mockReset();
    }
  });

  it('finds matching controlled nodes across groups when searching with copied ^^(nodeId)-(displayName) references', async () => {
    machines = [
      machine({
        serverId: 'srv-edge',
        nodeId: '8163270574',
        displayName: 'X-XRVD8EAFF3DB35E2-EDGE-NODE',
        os: 'win',
        accessRole: 'viewer',
        teamIds: ['team-edge'],
        teamNames: ['Edge Group'],
      }),
      machine({
        serverId: 'srv-paren',
        nodeId: '8435862698',
        displayName: '临平移动机房 (win)',
        os: 'win',
        accessRole: 'owner',
        teamIds: ['team-idc'],
        teamNames: ['IDC Group'],
      }),
      machine({
        serverId: 'srv-other',
        nodeId: '9000000001',
        displayName: 'Unrelated Node',
        os: 'linux',
        accessRole: 'owner',
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelector('.controlled-nodes-search-input')).not.toBeNull());
    const search = container.querySelector('.controlled-nodes-search-input') as HTMLInputElement;

    // Paste exact copied ^^(nodeId)-(displayName) of an out-of-group team machine while on Direct tab.
    fireEvent.input(search, { target: { value: '^^(8163270574)-(X-XRVD8EAFF3DB35E2-EDGE-NODE)' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('X-XRVD8EAFF3DB35E2-EDGE-NODE');
    expect(container.querySelector('[data-testid="controlled-node-other-group-srv-edge"]')?.textContent).toBe('Edge Group');

    // Matches renamed/outdated suffix when canonical nodeId matches.
    fireEvent.input(search, { target: { value: '^^(8163270574)-(Renamed-Old-Label)' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('8163270574');

    // Supports balanced parentheses inside display name.
    fireEvent.input(search, { target: { value: '^^(8435862698)-(临平移动机房 (win))' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('临平移动机房 (win)');

    // Partial ^^( prefix still filters live.
    fireEvent.input(search, { target: { value: '^^(8163' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('8163270574');

    // Empty-ID fallback matches by name cleanly, while empty name or unknown non-empty ID returns 0 rows.
    fireEvent.input(search, { target: { value: '^^()-(临平移动机房 (win))' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(1);
    expect(container.textContent).toContain('临平移动机房 (win)');

    fireEvent.input(search, { target: { value: '^^()-()' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(0);

    fireEvent.input(search, { target: { value: '^^(9999999999)-(临平移动机房 (win))' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(0);

    // Non-matching ^^(id)-(name) returns 0 rows cleanly.
    fireEvent.input(search, { target: { value: '^^(9999999999)-(NONEXISTENT)' } });
    expect(container.querySelectorAll('.controlled-nodes-machine-row')).toHaveLength(0);
    expect(container.querySelector('.controlled-nodes-empty-filtered')?.textContent).toContain('controlled_nodes.no_matching_machines');
  });

  it('renders desktop split terminal launcher and enforces capability/exec/viewer gating including legacy nodes and companion scope', async () => {
    const openSpy = vi.fn().mockReturnValue({} as Window);
    vi.stubGlobal('open', openSpy);
    const onOpenTerminal = vi.fn();
    machines = [
      machine({
        serverId: 'term-ok',
        displayName: 'Term Ready',
        online: true,
        execEnabled: true,
        accountUserId: 'usr-companion-9',
        capabilities: [REMOTE_DESKTOP_CAPABILITY, MACHINE_TERMINAL_CAPABILITY],
      }),
      machine({
        serverId: 'term-exec-off',
        displayName: 'Exec Disabled',
        online: true,
        execEnabled: false,
        capabilities: [MACHINE_TERMINAL_CAPABILITY],
      }),
      machine({
        serverId: 'term-legacy',
        displayName: 'Legacy Daemon',
        online: true,
        execEnabled: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
    ];

    const { container } = render(
      <ControlledNodesPanel isAdmin={false} onOpenTerminal={onOpenTerminal} />,
    );
    await waitFor(() => expect(container.querySelector('[data-testid="controlled-node-terminal-btn-term-ok"]')).toBeTruthy());

    const okBtn = container.querySelector<HTMLButtonElement>('[data-testid="controlled-node-terminal-btn-term-ok"]')!;
    expect(okBtn.disabled).toBe(false);
    fireEvent.click(okBtn);
    expect(onOpenTerminal).toHaveBeenCalledWith(expect.objectContaining({ serverId: 'term-ok' }));

    const winBtn = container.querySelector<HTMLButtonElement>('[data-testid="controlled-node-terminal-window-btn-term-ok"]')!;
    fireEvent.click(winBtn);
    expect(openSpy).toHaveBeenCalledTimes(1);
    const openedUrl = String(openSpy.mock.calls[0]?.[0]);
    expect(openedUrl).toContain('machineTerminal=term-ok');
    expect(openedUrl).toContain('machineTerminalAccount=usr-companion-9');

    const offBtn = container.querySelector<HTMLButtonElement>('[data-testid="controlled-node-terminal-btn-term-exec-off"]')!;
    expect(offBtn.disabled).toBe(true);
    expect(offBtn.title).toBe('controlled_nodes.exec_off');

    // Legacy host lacking machine.terminal.v1 remains visible as disabled with upgrade feedback
    const legacyBtn = container.querySelector<HTMLButtonElement>('[data-testid="controlled-node-terminal-btn-term-legacy"]')!;
    expect(legacyBtn).toBeTruthy();
    expect(legacyBtn.disabled).toBe(true);
    expect(legacyBtn.title).toBe('machine_terminal.capability_unavailable');
    onOpenTerminal.mockClear();
    fireEvent.click(legacyBtn);
    expect(onOpenTerminal).not.toHaveBeenCalled();

    // Overflow menu also keeps legacy node disabled with upgrade feedback
    const legacyRow = legacyBtn.closest('.controlled-nodes-machine-row')!;
    fireEvent.click(legacyRow.querySelector('.controlled-nodes-mobile-menu-trigger')!);
    const legacyMenuBtn = container.querySelector<HTMLButtonElement>('[data-testid="controlled-node-terminal-menu-term-legacy"]')!;
    expect(legacyMenuBtn).toBeTruthy();
    expect(legacyMenuBtn.disabled).toBe(true);
    expect(legacyMenuBtn.textContent).toContain('machine_terminal.capability_unavailable');
    fireEvent.click(legacyMenuBtn);
    expect(onOpenTerminal).not.toHaveBeenCalled();
  });

  it('prevents participant from triggering upgrade retry on card or control panel while preserving non-upgrade controls', async () => {
    machines = [
      machine({
        serverId: 'part-upgrade-node',
        displayName: 'Shared Participant Node',
        accessRole: 'participant',
        online: true,
        execEnabled: true,
        updateAvailable: true,
        upgradeStatus: 'failed',
        capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(getMachineUpgradeStatus).toHaveBeenCalledWith('part-upgrade-node'));

    expect(container.querySelector('.controlled-nodes-upgrade')).toBeNull();
    expect(container.querySelector('.controlled-nodes-machine-meta .controlled-nodes-upgrade-status')?.textContent)
      .toBe('controlled_nodes.upgrade_status_failed');

    fireEvent.click(container.querySelector('.controlled-nodes-control-toggle')!);
    const retryBtn = container.querySelector('.controlled-nodes-upgrade-retry') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.disabled).toBe(true);
    expect(retryBtn?.title).toBe('controlled_nodes.upgrade_permission_required');
    fireEvent.click(retryBtn!);
    expect(requestMachineUpgrade).not.toHaveBeenCalled();
    expect(upgradeControlledMachine).not.toHaveBeenCalled();

    const refreshWorkerBtn = container.querySelector('.controlled-nodes-worker-refresh') as HTMLButtonElement | null;
    expect(refreshWorkerBtn).not.toBeNull();
    expect(refreshWorkerBtn?.disabled).toBe(false);
  });

  it('allows owner to trigger upgrade retry and surfaces specific error messages with localized fallback', async () => {
    machines = [
      machine({
        serverId: 'owner-upgrade-node',
        displayName: 'Owner Upgrade Node',
        accessRole: 'owner',
        online: true,
        updateAvailable: true,
        upgradeStatus: 'failed',
      }),
    ];
    upgradeControlledMachine.mockRejectedValueOnce(new Error('specific_upgrade_denied_reason'));
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelector('.controlled-nodes-upgrade')).not.toBeNull());

    const upgradeBtn = container.querySelector('.controlled-nodes-upgrade') as HTMLButtonElement;
    fireEvent.click(upgradeBtn);
    await waitFor(() => expect(upgradeControlledMachine).toHaveBeenCalledWith('owner-upgrade-node'));
    await waitFor(() => expect(container.querySelector('.controlled-nodes-error')?.textContent).toBe('specific_upgrade_denied_reason'));

    upgradeControlledMachine.mockRejectedValueOnce(new Error('   '));
    fireEvent.click(upgradeBtn);
    await waitFor(() => expect(upgradeControlledMachine).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector('.controlled-nodes-error')?.textContent).toBe('controlled_nodes.upgrade_retry_failed'));
  });

  it('renders worker refresh button for macOS and Linux session capability nodes and hides it when refresh capability is missing', async () => {
    machines = [
      machine({
        serverId: 'mac-worker-node',
        displayName: 'Mac Mini',
        os: 'mac',
        arch: 'arm64',
        online: true,
        capabilities: [REMOTE_DESKTOP_SESSION_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY],
        workerRefresh: {
          attemptId: 'att-mac-1',
          phase: 'succeeded',
          installedVersion: '2026.12.1-dev.1',
          recordedAt: Date.now(),
        },
      }),
      machine({
        serverId: 'linux-worker-node',
        displayName: 'Linux Box',
        os: 'linux',
        arch: 'x64',
        online: true,
        capabilities: [REMOTE_DESKTOP_SESSION_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY],
      }),
      machine({
        serverId: 'legacy-win-node',
        displayName: 'Legacy Win',
        os: 'win',
        arch: 'x64',
        online: true,
        capabilities: [REMOTE_DESKTOP_CAPABILITY],
      }),
    ];
    const { container } = render(<ControlledNodesPanel />);
    await waitFor(() => expect(container.querySelectorAll('.controlled-nodes-control-toggle')).toHaveLength(3));
    const toggles = [...container.querySelectorAll('.controlled-nodes-control-toggle')];

    fireEvent.click(toggles[0]!);
    const macPanel = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-panel-mac-worker-node"]');
      if (!el) throw new Error('mac panel missing');
      return el;
    });
    expect(macPanel.querySelector('.controlled-nodes-worker-refresh')).not.toBeNull();
    expect(macPanel.querySelector('[data-testid="controlled-node-worker-refresh-mac-worker-node"]')?.textContent)
      .toContain('controlled_nodes.worker_refresh_succeeded');

    fireEvent.click(toggles[1]!);
    const linuxPanel = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-panel-linux-worker-node"]');
      if (!el) throw new Error('linux panel missing');
      return el;
    });
    expect(linuxPanel.querySelector('.controlled-nodes-worker-refresh')).not.toBeNull();

    fireEvent.click(toggles[2]!);
    const legacyPanel = await waitFor(() => {
      const el = container.querySelector('[data-testid="controlled-node-panel-legacy-win-node"]');
      if (!el) throw new Error('legacy panel missing');
      return el;
    });
    expect(legacyPanel.querySelector('.controlled-nodes-worker-refresh')).toBeNull();

    for (const locale of ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      const json = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), `../src/i18n/locales/${locale}.json`), 'utf8')) as {
        controlled_nodes: Record<string, unknown>;
      };
      for (const phase of ['started', 'deferred', 'succeeded', 'failed']) {
        expect(typeof json.controlled_nodes[`worker_refresh_${phase}`]).toBe('string');
        expect((json.controlled_nodes[`worker_refresh_${phase}`] as string).trim().length).toBeGreaterThan(0);
      }
    }
  });
});
