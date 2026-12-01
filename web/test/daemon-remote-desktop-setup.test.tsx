/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_LOGIN_SCREEN_STATE } from '@shared/remote-desktop-login-screen.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/api.js', () => ({
  ApiError: class extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
  controlledNodeDownloadErrorKey: () => 'controlled_nodes.download_error',
  createControlledNodeInstallCommand: vi.fn(),
}));

const { setMachineExecEnabledMock } = vi.hoisted(() => ({
  setMachineExecEnabledMock: vi.fn(async () => undefined),
}));

vi.mock('../src/api/machines.js', () => ({
  artifactSelectionKey: (t: { os: string; arch: string }) => `${t.os}:${t.arch}`,
  buildControlledNodeDownloadTargets: () => [],
  installMachineRemoteDesktopWorker: vi.fn(async () => undefined),
  listAvailableExecutables: vi.fn(async () => ({ items: [] })),
  requestMachineRemoteDesktopPermissions: vi.fn(async () => undefined),
  setMachineExecEnabled: setMachineExecEnabledMock,
  setMachineHostServer: vi.fn(async () => undefined),
}));

import { CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS } from '@shared/daemon-upgrade.js';
import { DaemonRemoteDesktopSetup } from '../src/components/DaemonRemoteDesktopSetup.js';
import type { MachineListItem } from '../src/api/machines.js';

describe('DaemonRemoteDesktopSetup follow-up polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('continues polling past 3 minutes so Linux apt XFCE provisioning completes', () => {
    const onChanged = vi.fn();
    render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        serverName="Test Daemon"
        machines={[]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={onChanged}
        installHere={{
          state: { state: REMOTE_DESKTOP_LOGIN_SCREEN_STATE.COMPLETED },
          start: vi.fn(),
        }}
      />,
    );

    // Past the old 180s (60 * 3s) limit, still polling up to 15 minutes (300 * 3s).
    vi.advanceTimersByTime(240_000);
    expect(onChanged).toHaveBeenCalledTimes(80);

    // Bounded at 300 reads (900s) without running forever.
    vi.advanceTimersByTime(720_000);
    expect(onChanged).toHaveBeenCalledTimes(300);
  });
});

function linkedNode(over: Partial<MachineListItem> = {}): MachineListItem {
  return {
    serverId: 'node-1',
    refName: 'ref-1',
    displayName: 'Host Box',
    os: 'linux',
    online: true,
    execEnabled: false,
    accessRole: 'owner',
    hostServerId: 'srv-1',
    capabilities: [],
    ...over,
  };
}

describe('DaemonRemoteDesktopSetup linked status clarity', () => {
  afterEach(() => {
    cleanup();
    setMachineExecEnabledMock.mockReset();
    setMachineExecEnabledMock.mockResolvedValue(undefined);
  });

  it('offers owner an enable button when online node has execEnabled=false, and shows shared note for non-owners', async () => {
    const onChanged = vi.fn(async () => undefined);
    const { rerender } = render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[linkedNode({ online: true, execEnabled: false, accessRole: 'owner' })]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByText('remote_desktop.setup_node_exec_disabled')).toBeTruthy();
    expect(screen.queryByText('remote_desktop.setup_node_unavailable')).toBeNull();
    const enableBtn = screen.getByRole('button', { name: 'remote_desktop.setup_enable_exec' });
    fireEvent.click(enableBtn);
    await waitFor(() => expect(setMachineExecEnabledMock).toHaveBeenCalledWith('node-1', true));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());

    setMachineExecEnabledMock.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.setup_enable_exec' }));
    await waitFor(() => expect(screen.getByText('remote_desktop.setup_enable_exec_failed')).toBeTruthy());

    rerender(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[linkedNode({ online: true, execEnabled: false, accessRole: 'participant' })]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={onChanged}
      />,
    );
    expect(screen.getByText('remote_desktop.setup_node_exec_disabled_shared')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'remote_desktop.setup_enable_exec' })).toBeNull();
  });

  it('distinguishes upgrading/worker-restart from plain offline within reconnect window and falls back once expired', () => {
    const now = Date.now();
    const { rerender } = render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[linkedNode({ online: false, upgradeStatus: 'upgrading', lastSeenMs: now - 30_000, execEnabled: true })]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText('remote_desktop.setup_node_upgrading')).toBeTruthy();
    expect(screen.queryByText('remote_desktop.setup_node_offline')).toBeNull();

    rerender(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[linkedNode({ online: false, execEnabled: true, workerRefresh: { phase: 'started', recordedAt: now - 30_000 } })]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText('remote_desktop.setup_node_upgrading')).toBeTruthy();

    rerender(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[linkedNode({
          online: false,
          upgradeStatus: 'upgrading',
          lastSeenMs: now - CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS - 1_000,
          execEnabled: true,
          workerRefresh: { phase: 'started', recordedAt: now - CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS - 1_000 },
        })]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText('remote_desktop.setup_node_offline')).toBeTruthy();
    expect(screen.queryByText('remote_desktop.setup_node_upgrading')).toBeNull();

    rerender(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[linkedNode({ online: false, execEnabled: true })]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText('remote_desktop.setup_node_offline')).toBeTruthy();
  });

  it('automatically reverts from setup_node_upgrading to setup_node_offline while idle once the reconnect window expires', async () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      vi.setSystemTime(t0);
      render(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: false, upgradeStatus: 'upgrading', lastSeenMs: t0 - 30_000, execEnabled: true })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={vi.fn()}
        />,
      );
      expect(screen.getByText('remote_desktop.setup_node_upgrading')).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS + 1_000);
      });

      expect(screen.getByText('remote_desktop.setup_node_offline')).toBeTruthy();
      expect(screen.queryByText('remote_desktop.setup_node_upgrading')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
