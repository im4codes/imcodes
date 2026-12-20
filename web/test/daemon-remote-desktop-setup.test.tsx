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

const { setMachineExecEnabledMock, installMachineRemoteDesktopWorkerMock, listAvailableExecutablesMock } = vi.hoisted(() => ({
  setMachineExecEnabledMock: vi.fn(async () => undefined),
  installMachineRemoteDesktopWorkerMock: vi.fn(async () => undefined),
  listAvailableExecutablesMock: vi.fn(async () => ({ available: [], artifacts: [] })),
}));

vi.mock('../src/api/machines.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/machines.js')>();
  return {
    artifactSelectionKey: actual.artifactSelectionKey,
    buildControlledNodeDownloadTargets: actual.buildControlledNodeDownloadTargets,
    selectPreferredControlledNodeDownloadTargets: actual.selectPreferredControlledNodeDownloadTargets,
    installMachineRemoteDesktopWorker: installMachineRemoteDesktopWorkerMock,
    listAvailableExecutables: listAvailableExecutablesMock,
    requestMachineRemoteDesktopPermissions: vi.fn(async () => undefined),
    setMachineExecEnabled: setMachineExecEnabledMock,
    setMachineHostServer: vi.fn(async () => undefined),
  };
});

import { CONTROLLED_NODE_UPGRADE_RECONNECT_WINDOW_MS } from '@shared/daemon-upgrade.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
} from '@shared/remote-desktop-install.js';
import {
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
} from '@shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '@shared/remote-desktop-platform.js';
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

  it('continues polling through brief offline reconnect and transient onChanged failures until ready, then stops', async () => {
    vi.useFakeTimers();
    try {
      const onChanged = vi.fn(async () => undefined);
      onChanged.mockRejectedValueOnce(new Error('transient get error'));
      const { rerender, unmount } = render(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );

      expect(screen.getByRole('status').textContent).toBe('remote_desktop.configuring');
      expect(screen.queryByText('remote_desktop.install_worker')).toBeNull();

      // Poll tick 1 (10s active_configuring interval) hits transient read rejection — absorbed cleanly.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_100);
      });
      expect(onChanged).toHaveBeenCalledTimes(1);

      // Node briefly disconnects while republishing capabilities (configuring -> offline -> ready).
      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: false, execEnabled: true, capabilities: [] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );
      expect(screen.getByText('remote_desktop.setup_node_offline')).toBeTruthy();

      // Polling MUST keep running across brief offline reconnect and recover to ready!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(onChanged).toHaveBeenCalledTimes(2);

      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({
            online: true,
            execEnabled: true,
            capabilities: [
              REMOTE_DESKTOP_SESSION_CAPABILITY,
              REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
              REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
              REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
              REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
              REMOTE_DESKTOP_INPUT_CAPABILITY,
            ],
          })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );

      expect(screen.getByText('remote_desktop.open')).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(onChanged).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps optimistic configuring when post-202 refresh fails, consumes optimistic once CONFIGURING appears, and reverts cleanly on fast CONFIGURING->INSTALLABLE failure', async () => {
    vi.useFakeTimers();
    try {
      installMachineRemoteDesktopWorkerMock.mockRejectedValueOnce(new Error('503'));
      const onChanged = vi.fn(async () => undefined);
      const { rerender, unmount } = render(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );

      // Actual POST failure surfaces install_failed and keeps retryable button.
      await act(async () => {
        fireEvent.click(screen.getByText('remote_desktop.install_worker'));
      });
      expect(screen.getByText('remote_desktop.install_failed')).toBeTruthy();
      expect(screen.queryByText('remote_desktop.configuring')).toBeNull();
      expect(screen.getByText('remote_desktop.install_worker')).toBeTruthy();

      // POST 202 succeeds, immediate onChanged GET fails -> must stay configuring with NO install_failed!
      installMachineRemoteDesktopWorkerMock.mockResolvedValueOnce(undefined);
      onChanged.mockRejectedValueOnce(new Error('transient GET fail'));
      await act(async () => {
        fireEvent.click(screen.getByText('remote_desktop.install_worker'));
      });
      expect(screen.queryByText('remote_desktop.install_failed')).toBeNull();
      expect(screen.getByRole('status').textContent).toBe('remote_desktop.configuring');

      // Server confirms CONFIGURING, then fails quickly back to INSTALLABLE within 20s -> optimistic is consumed!
      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );
      expect(screen.getByRole('status').textContent).toBe('remote_desktop.configuring');

      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );
      expect(screen.queryByText('remote_desktop.configuring')).toBeNull();
      expect(screen.getByText('remote_desktop.install_worker')).toBeTruthy();

      // Polling stops cleanly once configuring exited to installable.
      const callsAfterExit = onChanged.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(onChanged).toHaveBeenCalledTimes(callsAfterExit);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues low-frequency coalesced polling past 15 minutes while active CONFIGURING persists, then transitions to ready and stops', async () => {
    vi.useFakeTimers();
    try {
      const onChanged = vi.fn(async () => undefined);
      const { rerender, unmount } = render(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );

      // Advance past the old 15-minute (900_000 ms) cap up to 18 minutes.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16 * 60 * 1000);
      });
      const callsAt16Min = onChanged.mock.calls.length;
      expect(callsAt16Min).toBeGreaterThan(0);

      // Still polling past the old 15-minute limit!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(onChanged.mock.calls.length).toBeGreaterThan(callsAt16Min);

      // Coalescing check: while an async onChanged is still pending, another tick does not overlap.
      let resolveSlowRead: (() => void) | null = null;
      onChanged.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSlowRead = resolve; }));
      const callsBeforeSlow = onChanged.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });
      expect(onChanged.mock.calls.length).toBe(callsBeforeSlow + 1);
      await act(async () => {
        resolveSlowRead?.();
      });

      // Node finally completes at ~19 minutes -> switches to openable Remote Desktop and stops polling.
      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({
            online: true,
            execEnabled: true,
            capabilities: [
              REMOTE_DESKTOP_SESSION_CAPABILITY,
              REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
              REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
              REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
              REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
              REMOTE_DESKTOP_INPUT_CAPABILITY,
            ],
          })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );
      expect(screen.getByText('remote_desktop.open')).toBeTruthy();

      const callsAtReady = onChanged.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(onChanged.mock.calls.length).toBe(callsAtReady);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a late 202 overwrite an already-observed CONFIGURING->INSTALLABLE cycle back to configuring', async () => {
    vi.useFakeTimers();
    try {
      let resolvePost: (() => void) | null = null;
      installMachineRemoteDesktopWorkerMock.mockImplementationOnce(
        () => new Promise<void>((resolve) => { resolvePost = resolve; }),
      );
      const onChanged = vi.fn(async () => undefined);
      const { rerender, unmount } = render(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );

      // Start install POST (still in flight).
      act(() => {
        fireEvent.click(screen.getByText('remote_desktop.install_worker'));
      });

      // Background update observes CONFIGURING, then fast failure back to INSTALLABLE BEFORE late 202 resolves!
      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_CONFIGURING_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );
      expect(screen.getByRole('status').textContent).toBe('remote_desktop.configuring');

      rerender(
        <DaemonRemoteDesktopSetup
          serverId="srv-1"
          machines={[linkedNode({ online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY] })]}
          onClose={vi.fn()}
          onOpen={vi.fn()}
          onChanged={onChanged}
        />,
      );

      // Late HTTP 202 finally resolves now — MUST NOT restart 20s optimistic grace!
      await act(async () => {
        resolvePost?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByText('remote_desktop.configuring')).toBeNull();
      const retryBtn = screen.getByText('remote_desktop.install_worker') as HTMLButtonElement;
      expect(retryBtn.disabled).toBe(false);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('selects strictly Rust edge download targets across all platforms and omits legacy-only catalogs', async () => {
    const validSha = 'a'.repeat(64);
    listAvailableExecutablesMock.mockResolvedValueOnce({
      available: ['win', 'mac', 'linux'],
      artifacts: [
        { os: 'win', arch: 'x64', filename: 'imcodes-node.exe', sizeBytes: 12, sha256: validSha },
        { os: 'linux', arch: 'x64', filename: 'imcodes-node-linux', sizeBytes: 10, sha256: validSha },
        { os: 'linux', arch: 'x64', abiProfile: 'linux-glibc217', filename: 'imcodes-node-linux-glibc217', sizeBytes: 10, sha256: validSha },
        { os: 'win', arch: 'x64', abiProfile: 'edge', filename: 'imcodes-edge.exe', sizeBytes: 5, sha256: validSha },
        { os: 'mac', arch: 'universal', abiProfile: 'edge', filename: 'imcodes-edge-macos', sizeBytes: 4, sha256: validSha },
        { os: 'linux', arch: 'x64', abiProfile: 'edge', filename: 'imcodes-edge-linux', sizeBytes: 4, sha256: validSha },
        { os: 'linux', arch: 'arm64', abiProfile: 'edge', filename: 'imcodes-edge-linux-arm64', sizeBytes: 4, sha256: validSha },
      ],
    });
    const firstView = render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.body.querySelectorAll('.daemon-rd-setup-target')).toHaveLength(4);
    });
    const { createControlledNodeInstallCommand } = await import('../src/api.js');
    fireEvent.click(document.body.querySelectorAll('.daemon-rd-setup-target button')[3]!);
    await waitFor(() => {
      expect(createControlledNodeInstallCommand).toHaveBeenCalledWith(
        { os: 'linux', arch: 'arm64', abiProfile: 'edge' },
        'srv-1',
      );
    });
    firstView.unmount();

    listAvailableExecutablesMock.mockClear();
    listAvailableExecutablesMock.mockResolvedValueOnce({
      available: ['win'],
      artifacts: [
        { os: 'win', arch: 'x64', filename: 'imcodes-node.exe', sizeBytes: 12, sha256: validSha },
      ],
    });
    const secondView = render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(listAvailableExecutablesMock).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('controlled_nodes.loading_availability');
    });
    expect(document.body.querySelectorAll('.daemon-rd-setup-target')).toHaveLength(0);
    secondView.unmount();
  });

  it('excludes modern-only fallback platforms when only some platforms have edge artifacts', async () => {
    const validSha = 'b'.repeat(64);
    listAvailableExecutablesMock.mockResolvedValueOnce({
      available: ['win', 'linux'],
      artifacts: [
        { os: 'win', arch: 'x64', abiProfile: 'modern', filename: 'imcodes-node.exe', sizeBytes: 12, sha256: validSha },
        { os: 'linux', arch: 'x64', abiProfile: 'edge', filename: 'imcodes-edge-linux', sizeBytes: 4, sha256: validSha },
        { os: 'linux', arch: 'x64', abiProfile: 'linux-glibc217', filename: 'imcodes-node-linux-glibc217', sizeBytes: 10, sha256: validSha },
      ],
    });
    const mixedView = render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.body.querySelectorAll('.daemon-rd-setup-target')).toHaveLength(1);
    });
    const { createControlledNodeInstallCommand } = await import('../src/api.js');
    fireEvent.click(document.body.querySelectorAll('.daemon-rd-setup-target button')[0]!);
    await waitFor(() => {
      expect(createControlledNodeInstallCommand).toHaveBeenCalledWith(
        { os: 'linux', arch: 'x64', abiProfile: 'edge' },
        'srv-1',
      );
    });
    mixedView.unmount();
  });

  it('labels Linux armv7 as AIKVMbox and Linux arm64 as AIKVM (ARM64) in the setup target list', async () => {
    const validSha = 'c'.repeat(64);
    listAvailableExecutablesMock.mockResolvedValueOnce({
      available: ['linux'],
      artifacts: [
        { os: 'linux', arch: 'x64', abiProfile: 'edge', filename: 'imcodes-edge-linux', sizeBytes: 4, sha256: validSha },
        { os: 'linux', arch: 'arm64', abiProfile: 'edge', filename: 'imcodes-edge-linux-arm64', sizeBytes: 4, sha256: validSha },
        { os: 'linux', arch: 'armv7', abiProfile: 'edge', filename: 'imcodes-edge-linux-armv7', sizeBytes: 4, sha256: validSha },
      ],
    });
    const view = render(
      <DaemonRemoteDesktopSetup
        serverId="srv-1"
        machines={[]}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.body.querySelectorAll('.daemon-rd-setup-target')).toHaveLength(3);
    });
    expect(document.body.querySelector('[data-testid="daemon-rd-setup-edition-badge-linux-x64"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="daemon-rd-setup-edition-badge-linux-arm64"]')?.textContent).toBe('controlled_nodes.edition_aikvm_arm64');
    expect(document.body.querySelector('[data-testid="daemon-rd-setup-edition-badge-linux-armv7"]')?.textContent).toBe('controlled_nodes.edition_aikvmbox_armv7');
    view.unmount();
  });
});
