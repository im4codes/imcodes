import { CONTROLLED_NODE_ABI_GLIBC217, CONTROLLED_NODE_ABI_PROFILE_FIELD } from '../../shared/controlled-node-abi.js';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { CONTROLLED_NODE_WORKER_REFRESH_MSG } from '../../shared/controlled-node-worker-refresh.js';
import { CONTROLLED_NODE_LOCAL_DAEMONS_RESCAN_MS } from '../../shared/controlled-node-host-link.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_MSG,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
} from '../../shared/transport/file-transfer.js';
import { markServiceHealthy } from '../../src/node/bootstrap.js';
import { LinuxRemoteDesktopWorkerHost } from '../../src/node/linux-remote-desktop-worker-host.js';
import { resolveRemoteDesktopSessionProfile } from '../../shared/remote-desktop-platform.js';
import { encodeEnrollmentBlob, parseEnrollmentBlob } from '../../src/node/enrollment.js';
import { loadInstallJournal } from '../../src/node/install-journal.js';
import {
  CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS,
  createControlledNodeRuntime,
  isControlledNodeAuthAck,
} from '../../src/node/runtime.js';
import type { AuthenticatedWebSocketLike } from '../../src/transport/authenticated-websocket.js';
import {
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_ERROR,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
} from '../../shared/machine-direct-file-transfer.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_TERMINAL_REASON,
} from '../../shared/remote-desktop.js';
import { CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY } from '../../shared/controlled-node-service.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '../../shared/controlled-node-auto-unlock.js';
import { REMOTE_DESKTOP_LOCAL_MANAGEMENT } from '../../shared/remote-desktop-local-management.js';
import {
  REMOTE_DESKTOP_ADAPTER_CAPABILITIES,
  REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
  REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
  REMOTE_DESKTOP_CONSENT_CANCEL_REASON,
  REMOTE_DESKTOP_CONSENT_DECISION,
  REMOTE_DESKTOP_CONSENT_MSG,
  REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  REMOTE_DESKTOP_LOCK_SCREEN_CAPABILITY,
  REMOTE_DESKTOP_NODE_CONTEXT_MSG,
  REMOTE_DESKTOP_SHELL_MSG,
  REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY,
} from '../../shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_SIGNED_SHELL_BOOTSTRAP_HOST_ARG,
  REMOTE_DESKTOP_SIGNED_SHELL_CONTEXT_ARG,
  REMOTE_DESKTOP_SIGNED_SHELL_LAUNCH_ARG,
  REMOTE_DESKTOP_SIGNED_SHELL_SERVER_ORIGIN_ARG,
} from '../../src/node/remote-desktop-shell-launch.js';
import {
  WORKER_CONSENT_FRAME,
  WORKER_CONSENT_OUTCOME,
  type WorkerConsentInboundFrame,
} from '../../src/node/remote-desktop-consent-ipc.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_INSTALL_MSG,
  REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY,
} from '../../shared/remote-desktop-install.js';
import { DAEMON_VERSION } from '../../src/util/version.js';
import { DAEMON_UPGRADE_BLOCK_REASON } from '../../shared/daemon-upgrade.js';
import logger from '../../src/util/logger.js';

// Runtimes built here with no `linuxDesktop` seam read the real machine. On a
// Linux CI runner that means "no X server", which (correctly) turns remote
// desktop off and offers the desktop install instead -- unrelated to what these
// tests exercise, and different from a developer's Mac. Report a display as
// present so the suite means the same thing on every host; the headless-Linux
// behaviour has its own test that injects the seam explicitly.
vi.mock('../../src/node/linux-desktop-environment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/node/linux-desktop-environment.js')>()),
  linuxGraphicalDisplayAvailable: () => true,
}));

const { receiveMachineDirectUploadMock, sendMachineDirectFetchMock } = vi.hoisted(() => ({
  receiveMachineDirectUploadMock: vi.fn(),
  sendMachineDirectFetchMock: vi.fn(),
}));

vi.mock('../../src/daemon/machine-direct-transfer.js', () => ({
  receiveMachineDirectUpload: receiveMachineDirectUploadMock,
  sendMachineDirectFetch: sendMachineDirectFetchMock,
}));

class MockSocket extends EventEmitter implements AuthenticatedWebSocketLike {
  readyState = 0;
  sent: string[] = [];
  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = 3; this.emit('close'); }
  open(): void { this.readyState = 1; this.emit('open'); }
}

const temporaryDirs: string[] = [];
const originalRemoteDesktopEnabled = process.env.IMCODES_REMOTE_DESKTOP_ENABLED;
afterEach(async () => {
  if (originalRemoteDesktopEnabled === undefined) delete process.env.IMCODES_REMOTE_DESKTOP_ENABLED;
  else process.env.IMCODES_REMOTE_DESKTOP_ENABLED = originalRemoteDesktopEnabled;
  vi.restoreAllMocks();
  receiveMachineDirectUploadMock.mockReset();
  sendMachineDirectFetchMock.mockReset();
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('controlled node enrollment and runtime', () => {
  it('scavenges crash-left upgrade staging at runtime startup but preserves a young live directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-runtime-upgrade-sweep-'));
    temporaryDirs.push(root);
    const stale = join(root, 'imcodes-node-upgrade-stale01');
    const young = join(root, 'imcodes-node-upgrade-young1');
    const marker = (name: string, pid: number, createdAt: number) => JSON.stringify({
      schemaVersion: 1,
      product: 'imcodes-controlled-node-upgrade',
      directoryName: name,
      ownerToken: '12345678-1234-4123-8123-123456789abc',
      createdAt,
      pid,
    });
    await mkdir(stale);
    await writeFile(join(stale, '.imcodes-controlled-node-upgrade.json'), marker('imcodes-node-upgrade-stale01', 2_805_176, Date.now() - 2 * 24 * 60 * 60 * 1_000));
    await mkdir(young);
    await writeFile(join(young, '.imcodes-controlled-node-upgrade.json'), marker('imcodes-node-upgrade-young1', process.pid, Date.now()));
    const old = (Date.now() - 2 * 24 * 60 * 60 * 1_000) / 1_000;
    await utimes(stale, old, old);
    await utimes(join(stale, '.imcodes-controlled-node-upgrade.json'), old, old);
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'sweep-test', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => new MockSocket(), { upgradeStagingRoot: root });
    await vi.waitFor(async () => {
      await expect(lstat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    expect((await lstat(young)).isDirectory()).toBe(true);
    runtime.stop();
  });

  it('enforces persisted pause before native admission, stops existing routes, and republishes on resume', async () => {
    const first = new MockSocket();
    const second = new MockSocket();
    const sockets = [first, second, new MockSocket()];
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => []),
      sessionCapabilities: vi.fn(() => [REMOTE_DESKTOP_CAPABILITY]),
      handle: vi.fn(async () => true),
      activeConnections: vi.fn(() => []),
      stopConnection: vi.fn(async () => true),
      stopAllConnections: vi.fn(async () => {}),
      setAccessPaused: vi.fn(async () => {}),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => sockets.shift()!, {
      remoteDesktopWorker,
      remoteDesktopAccessPaused: true,
      now: () => 1_000,
    });
    runtime.start();
    first.open();
    const firstAuth = JSON.parse(first.sent[0]!);
    expect(firstAuth.capabilities).toContain(REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY);
    expect(firstAuth.capabilities).not.toContain(REMOTE_DESKTOP_CAPABILITY);

    first.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_pause_12345678', sessionId: 'session_pause_12345678',
      capability: 'p'.repeat(43), expiresAt: 60_000, leaseExpiresAt: 20_000,
      daemonGeneration: 7, mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW, inputEpoch: 0,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(first.sent.map(JSON.parse)).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE,
    })));
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();

    await runtime.setRemoteDesktopAccessPaused(false);
    expect(remoteDesktopWorker.setAccessPaused).toHaveBeenLastCalledWith(false);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    second.open();
    expect(JSON.parse(second.sent[0]!).capabilities).toContain(REMOTE_DESKTOP_CAPABILITY);
    expect(JSON.parse(second.sent[0]!).capabilities).not.toContain(REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY);
    await runtime.setRemoteDesktopAccessPaused(true);
    expect(remoteDesktopWorker.stopAllConnections).toHaveBeenCalledOnce();
    expect(remoteDesktopWorker.setAccessPaused).toHaveBeenLastCalledWith(true);
    expect(runtime.remoteDesktopAccessStatus().paused).toBe(true);
    runtime.stop();
  });
  it('hands the identity the server puts in a heartbeat ack to the adopter, and only when one was wired', async () => {
    const credential = { serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED } as const;
    const socket = new MockSocket();
    const onAssignedIdentity = vi.fn(async () => { throw new Error('the adopter reports its own failures'); });
    const runtime = createControlledNodeRuntime(credential, () => socket, { platform: 'linux', arch: 'x64', onAssignedIdentity });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack', nodeId: '9909368908', serverId: 'controlled-1' }));
    await vi.waitFor(() => expect(onAssignedIdentity).toHaveBeenCalledWith({ nodeId: '9909368908', serverId: 'controlled-1' }));
    // A failing adopter never stops the ack from being processed: the next ack still arrives.
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(onAssignedIdentity).toHaveBeenCalledTimes(2));
    expect(onAssignedIdentity).toHaveBeenLastCalledWith({ nodeId: undefined, serverId: undefined });
    // Other frames are not acks.
    socket.emit('message', JSON.stringify({ type: 'something_else', nodeId: '9909368908', serverId: 'controlled-1' }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onAssignedIdentity).toHaveBeenCalledTimes(2);
    runtime.stop();

    // A node with a modern credential wires nothing: acks (old server or new) behave exactly as before.
    const plainSocket = new MockSocket();
    const plain = createControlledNodeRuntime(credential, () => plainSocket, { platform: 'linux', arch: 'x64' });
    plain.start();
    plainSocket.open();
    expect(() => plainSocket.emit('message', JSON.stringify({ type: 'heartbeat_ack', nodeId: '9909368908', serverId: 'controlled-1' }))).not.toThrow();
    plain.stop();
  });

  it('reports one bounded blocker when a staged Windows upgrade never hands off', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const startSelfUpgrade = vi.fn(async () => ({
      ok: true as const,
      targetVersion: '2026.9.9999',
      artifactSha256: 'c'.repeat(64),
    }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      now: () => now,
      startSelfUpgrade,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      targetVersion: '2026.9.9999',
    }));
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADING,
      targetVersion: '2026.9.9999',
      artifactSha256: 'c'.repeat(64),
    }));

    now += CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS - 1;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(socket.sent.map(JSON.parse).filter((frame) => (
      frame.type === DAEMON_MSG.UPGRADE_BLOCKED
      && frame.reason === DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS
    ))).toHaveLength(0);

    now += 1;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS,
    }));
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(socket.sent.map(JSON.parse).filter((frame) => (
      frame.type === DAEMON_MSG.UPGRADE_BLOCKED
      && frame.reason === DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS
    ))).toHaveLength(1);
    runtime.stop();
  });

  it('logs self-upgrade failure reason and resets upgradeInFlight when startSelfUpgrade rejects or fails', async () => {
    const socket = new MockSocket();
    const warnSpy = vi.spyOn(logger, 'warn');
    let attempt = 0;
    const startSelfUpgrade = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('download_timeout');
      return { ok: false as const, targetVersion: '2026.9.9999', reason: 'insufficient_disk_space' };
    });
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      startSelfUpgrade,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      targetVersion: '2026.9.9999',
    }));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'download_timeout',
    }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ targetVersion: '2026.9.9999', reason: 'download_timeout' }),
      'controlled node self-upgrade failed',
    );

    // upgradeInFlight was cleared: a subsequent daemon.upgrade must run startSelfUpgrade again, not reply already_in_progress.
    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      targetVersion: '2026.9.9999',
    }));
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'insufficient_disk_space',
    }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ targetVersion: '2026.9.9999', reason: 'insufficient_disk_space' }),
      'controlled node self-upgrade failed',
    );
    warnSpy.mockRestore();
    runtime.stop();
  });

  it('does not request the Windows rescue path for a stalled non-Windows upgrade', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const startSelfUpgrade = vi.fn(async () => ({
      ok: true as const,
      targetVersion: '2026.9.9999',
      artifactSha256: 'c'.repeat(64),
    }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      now: () => now,
      startSelfUpgrade,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      targetVersion: '2026.9.9999',
    }));
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledOnce());
    now += CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(socket.sent.map(JSON.parse).filter((frame) => (
      frame.type === DAEMON_MSG.UPGRADE_BLOCKED
      && frame.reason === DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS
    ))).toHaveLength(0);
    runtime.stop();
  });

  it('defers a daemon upgrade while a remote-desktop session is active', async () => {
    const socket = new MockSocket();
    let active = true;
    const startSelfUpgrade = vi.fn(async () => ({
      ok: true as const, targetVersion: '2026.9.9999', artifactSha256: 'd'.repeat(64),
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => active ? [{}] : []),
      handle: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { platform: 'win32', arch: 'x64', remoteDesktopWorker, startSelfUpgrade });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE, targetVersion: '2026.9.9999' }));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual(expect.objectContaining({
      type: DAEMON_MSG.UPGRADE_BLOCKED, reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
    })));
    expect(startSelfUpgrade).not.toHaveBeenCalled();
    active = false;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledOnce());
    runtime.stop();
  });

  it('tells the server which daemons share its computer: after authenticating, and again only when that changes', async () => {
    const socket = new MockSocket();
    let bound = ['daemon-a'];
    const pendingScans: Array<Promise<string[]>> = [];
    const discoverLocalDaemons = vi.fn(() => {
      const scan = Promise.resolve(bound);
      pendingScans.push(scan);
      return scan;
    });
    const flushScans = async (): Promise<void> => {
      while (pendingScans.length > 0) {
        await Promise.all(pendingScans.splice(0));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    let now = 1_000_000;
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      now: () => now,
      discoverLocalDaemons,
      cleanupLegacyUpgradeRescue: async () => {},
      installMacosRemoteDesktopComponents: async () => false,
      pruneMacosRemoteDesktopReleases: async () => undefined,
    });
    const reports = () => socket.sent
      .map((frame) => JSON.parse(frame) as Record<string, unknown>)
      .filter((frame) => frame.type === DAEMON_MSG.CONTROLLED_NODE_LOCAL_DAEMONS);
    try {
      runtime.start();
      socket.open();
      // Nothing before the server has acknowledged the connection.
      expect(discoverLocalDaemons).not.toHaveBeenCalled();

      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      await flushScans();
      await vi.waitFor(() => expect(reports()).toEqual([
        { type: DAEMON_MSG.CONTROLLED_NODE_LOCAL_DAEMONS, serverIds: ['daemon-a'] },
      ]));
      expect(discoverLocalDaemons).toHaveBeenCalledTimes(1);

      // Every 5 s heartbeat is not a rescan.
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      await flushScans();
      expect(discoverLocalDaemons).toHaveBeenCalledTimes(1);

      // A later rescan that finds the same daemons sends nothing new.
      now += CONTROLLED_NODE_LOCAL_DAEMONS_RESCAN_MS;
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      expect(discoverLocalDaemons).toHaveBeenCalledTimes(2);
      // Let that scan and its .finally() continuation settle completely before advancing `now`.
      await flushScans();
      expect(reports()).toHaveLength(1);

      // A daemon installed after the node is reported on the next rescan.
      bound = ['daemon-a', 'daemon-b'];
      now += CONTROLLED_NODE_LOCAL_DAEMONS_RESCAN_MS;
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      expect(discoverLocalDaemons).toHaveBeenCalledTimes(3);
      await flushScans();
      await vi.waitFor(() => expect(reports()).toHaveLength(2));
      expect(reports()[1]).toEqual({
        type: DAEMON_MSG.CONTROLLED_NODE_LOCAL_DAEMONS,
        serverIds: ['daemon-a', 'daemon-b'],
      });
    } finally {
      runtime.stop();
    }
  });

  it('round-trips an enrollment blob appended to arbitrary executable bytes', () => {
    const encoded = encodeEnrollmentBlob({ serverUrl: 'https://im.example/', enrollToken: 'once-123' });
    expect(parseEnrollmentBlob(Buffer.concat([Buffer.from('binary-prefix'), encoded]))).toEqual({
      serverUrl: 'https://im.example',
      enrollToken: 'once-123',
    });
    expect(parseEnrollmentBlob(Buffer.from('no marker'))).toBeNull();
    expect(parseEnrollmentBlob(Buffer.concat([encoded, Buffer.from('trailing-garbage')]))).toBeNull();
  });

  it('reports connection activity while the server cannot be reached, with no acknowledgement ever received', async () => {
    // The platform watchdogs must tell "offline and still retrying" from "wedged": every attempt, failure and scheduled
    // retry is a sign of life, and none of them is an authenticated acknowledgement.
    vi.useFakeTimers();
    try {
      const sockets: MockSocket[] = [];
      const onConnectionActivity = vi.fn();
      const onHeartbeatAck = vi.fn();
      const runtime = createControlledNodeRuntime({
        serverUrl: 'https://im.example', serverId: 'unreachable-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
      }, () => { const socket = new MockSocket(); sockets.push(socket); return socket; }, { onConnectionActivity, onHeartbeatAck });
      runtime.start();
      expect(sockets).toHaveLength(1);
      expect(onConnectionActivity).toHaveBeenCalled(); // the attempt itself
      // the connect never completes: connect timeout, a retry is scheduled, a second attempt follows, and so on
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const before = onConnectionActivity.mock.calls.length;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(onConnectionActivity.mock.calls.length, `attempt ${attempt}`).toBeGreaterThan(before);
      }
      expect(sockets.length).toBeGreaterThanOrEqual(4);
      expect(onHeartbeatAck).not.toHaveBeenCalled();
      runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the liveness publisher what kind of activity it saw (an opened socket starts the unacknowledged-open clock)', () => {
    const kinds: Array<string | undefined> = [];
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'kinds-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { onConnectionActivity: (kind) => { kinds.push(kind); } });
    runtime.start();
    socket.open();
    runtime.stop();
    expect(kinds).toContain('attempt');
    expect(kinds).toContain('socket_opened');
  });

  it('moves to the server\'s advertised address when the enrolled one cannot be reached, and sends nothing to an address it was not given', async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      const sockets: MockSocket[] = [];
      const { ControlledNodeEndpointSelector, emptyEndpointState } = await import('../../src/node/server-endpoints.js');
      const persisted: Array<{ lastGood?: string; advertised: string[] }> = [];
      const endpoints = new ControlledNodeEndpointSelector('https://im.example', { ...emptyEndpointState(), advertised: ['https://proxy.example'] }, {
        persist: (state) => { persisted.push(state); },
      });
      const runtime = createControlledNodeRuntime({
        serverUrl: 'https://im.example', serverId: 'fallback-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
      }, (url) => { urls.push(url); const socket = new MockSocket(); sockets.push(socket); return socket; }, {
        platform: 'linux',
        arch: 'x64',
        endpoints,
        installMacosRemoteDesktopComponents: async () => false,
        pruneMacosRemoteDesktopReleases: async () => undefined,
      });
      runtime.start();
      // three connection timeouts on the enrolled address (20 s each plus the retry delay)
      for (let guard = 0; guard < 40 && urls.length < 4; guard += 1) await vi.advanceTimersByTimeAsync(5_000);
      expect(urls.slice(0, 3).every((url) => url.startsWith('wss://im.example/'))).toBe(true);
      expect(urls[3]).toBe('wss://proxy.example/api/server/fallback-1/ws');
      expect(runtime.connectionStatus()).toMatchObject({ state: 'unreachable', target: 'proxy.example', failureClass: 'tcp_timeout' });
      // the alternate answers: authenticated, remembered
      const alternate = sockets[3]!;
      alternate.open();
      expect(JSON.parse(alternate.sent[0]!)).toMatchObject({ type: 'auth', serverId: 'fallback-1' });
      alternate.emit('message', JSON.stringify({ type: 'heartbeat_ack', serverUrls: ['https://proxy.example', 'https://other.example'] }));
      expect(runtime.connectionStatus()).toMatchObject({ state: 'connected', target: 'proxy.example' });
      expect(persisted.at(-1)).toMatchObject({ lastGood: 'https://proxy.example', advertised: ['https://proxy.example', 'https://other.example'] });
      // the sockets that never opened were never sent a credential
      for (const socket of sockets.slice(0, 3)) expect(socket.sent).toEqual([]);
      runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an ack that names another server ID authenticates nothing: no lease, no healthy service, the socket is dropped and the address is not used again', async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      const sockets: MockSocket[] = [];
      const { ControlledNodeEndpointSelector, emptyEndpointState } = await import('../../src/node/server-endpoints.js');
      const endpoints = new ControlledNodeEndpointSelector('https://im.example', { ...emptyEndpointState(), advertised: ['https://proxy.example'] });
      const onAuthenticated = vi.fn();
      const onHeartbeatAck = vi.fn();
      const runtime = createControlledNodeRuntime({
        serverUrl: 'https://im.example', serverId: 'mismatch-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
      }, (url) => { urls.push(url); const socket = new MockSocket(); sockets.push(socket); return socket; }, {
        platform: 'linux',
        arch: 'x64',
        endpoints,
        onAuthenticated,
        onHeartbeatAck,
        installMacosRemoteDesktopComponents: async () => false,
        pruneMacosRemoteDesktopReleases: async () => undefined,
      });
      runtime.start();
      for (let guard = 0; guard < 40 && urls.length < 4; guard += 1) await vi.advanceTimersByTimeAsync(5_000);
      expect(urls[3]).toContain('proxy.example');
      const alternate = sockets[3]!;
      alternate.open();
      alternate.emit('message', JSON.stringify({ type: 'heartbeat_ack', serverId: 'a-different-server' }));
      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(onHeartbeatAck).not.toHaveBeenCalled();
      expect(alternate.readyState).toBe(3);
      expect(runtime.connectionStatus().state).not.toBe('connected');
      expect(endpoints.candidates()).toEqual(['https://im.example']);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(urls.at(-1)).toContain('im.example');
      runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('authenticates, executes only machine.exec, and returns a correlated result', async () => {
    const socket = new MockSocket();
    const onAuthenticated = vi.fn();
    const onHeartbeatAck = vi.fn();
    const cleanupLegacyUpgradeRescue = vi.fn(async () => {});
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      onAuthenticated,
      onHeartbeatAck,
      cleanupLegacyUpgradeRescue,
      installMacosRemoteDesktopComponents: async () => false,
      pruneMacosRemoteDesktopReleases: async () => undefined,
    });
    runtime.start();
    socket.open();

    const authFrame = JSON.parse(socket.sent[0]!);
    expect(authFrame).toMatchObject({ type: 'auth', serverId: 'controlled-1' });
    expect(authFrame.nodeRole).toBeUndefined();
    expect(authFrame.capabilities).toEqual(expect.arrayContaining([
      FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
      FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
      FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
      MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
      MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
      CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY,
    ]));
    expect(JSON.parse(socket.sent[1]!)).toMatchObject({ type: 'heartbeat', daemonVersion: expect.any(String) });

    socket.emit('message', JSON.stringify({ type: 'session.send', correlationId: 'ignored', command: 'echo nope' }));
    expect(onAuthenticated).not.toHaveBeenCalled();

    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(onAuthenticated).toHaveBeenCalledOnce();
    expect(onHeartbeatAck).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(cleanupLegacyUpgradeRescue).toHaveBeenCalledOnce());
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(onAuthenticated).toHaveBeenCalledOnce();
    expect(onHeartbeatAck).toHaveBeenCalledTimes(2);
    expect(cleanupLegacyUpgradeRescue).toHaveBeenCalledOnce();
    expect(isControlledNodeAuthAck({ type: 'heartbeat_ack' })).toBe(true);

    const execCommand = process.platform === 'win32' ? "[Console]::Write('ok')" : 'printf ok';
    socket.emit('message', JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC, correlationId: 'exec-1', idempotencyKey: 'exec-1', command: execCommand }));
    await vi.waitFor(() => {
      const frames = socket.sent.map((value) => JSON.parse(value) as Record<string, unknown>);
      expect(frames.some((frame) => frame.type === DAEMON_MSG.MACHINE_EXEC_RESULT
        && frame.correlationId === 'exec-1')).toBe(true);
    }, { timeout: 5_000 });
    const execFrames = socket.sent
      .map((value) => JSON.parse(value) as Record<string, unknown>)
      .filter((frame) => frame.type === DAEMON_MSG.MACHINE_EXEC_CHUNK || frame.type === DAEMON_MSG.MACHINE_EXEC_RESULT);
    expect(execFrames).toContainEqual(expect.objectContaining({
      type: DAEMON_MSG.MACHINE_EXEC_CHUNK,
      correlationId: 'exec-1',
      seq: 0,
      stream: 'stdout',
      chunk: 'ok',
    }));
    expect(execFrames).toContainEqual(expect.objectContaining({
      type: DAEMON_MSG.MACHINE_EXEC_RESULT,
      correlationId: 'exec-1',
      ok: true,
      exitCode: 0,
      stdout: 'ok',
    }));
    runtime.stop();
  });

  it('advertises and dispatches remote desktop only through a verified worker', async () => {
    const socket = new MockSocket();
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      handle: vi.fn(async () => true),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { remoteDesktopWorker });
    runtime.start();
    socket.open();
    const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
    expect(advertised).toContain(REMOTE_DESKTOP_CAPABILITY);
    // Auto unlock lives in that same worker, so it is advertised with it.
    expect(advertised).toContain(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY);
    expect(advertised).not.toEqual(expect.arrayContaining([...REMOTE_DESKTOP_ADAPTER_CAPABILITIES]));
    for (const adapterCapability of REMOTE_DESKTOP_ADAPTER_CAPABILITIES) {
      expect(advertised).not.toContain(adapterCapability);
    }

    const prepare = {
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: ['stun:stun.example.test:3478'],
    };
    socket.emit('message', JSON.stringify(prepare));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledWith(prepare));

    socket.emit('message', JSON.stringify({ ...prepare, injected: true }));
    await Promise.resolve();
    expect(remoteDesktopWorker.handle).toHaveBeenCalledOnce();
    runtime.stop();
    expect(remoteDesktopWorker.close).toHaveBeenCalled();
  });

  it('answers consent only after Server binds the canonical host and connection generation', async () => {
    const socket = new MockSocket();
    let consentSubscriber: ((frame: WorkerConsentInboundFrame) => void) | undefined;
    const workerFrames: Record<string, unknown>[] = [];
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => [REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY]),
      handle: vi.fn(async () => true),
      applyAutoUnlockSecret: vi.fn(async () => true),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
      onConsentFrame: vi.fn((handler: (frame: WorkerConsentInboundFrame) => void) => {
        consentSubscriber = handler;
        return () => { consentSubscriber = undefined; };
      }),
      sendConsentFrame: vi.fn(async (frame: Record<string, unknown>) => {
        workerFrames.push(frame);
        if (frame.type === WORKER_CONSENT_FRAME.SURFACE_QUERY) {
          queueMicrotask(() => consentSubscriber?.({
            type: WORKER_CONSENT_FRAME.SURFACE_STATE,
            uiAvailable: true,
            interactiveSession: true,
            protectedDesktopActive: false,
          }));
        } else if (frame.type === WORKER_CONSENT_FRAME.ASK) {
          queueMicrotask(() => consentSubscriber?.({
            type: WORKER_CONSENT_FRAME.ANSWER,
            approvalId: String(frame.approvalId),
            outcome: WORKER_CONSENT_OUTCOME.ALLOWED,
          }));
        }
        return true;
      }),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { remoteDesktopWorker, now: () => 1_000 });
    runtime.start();
    socket.open();
    expect((JSON.parse(socket.sent[0]!).capabilities as string[]))
      .toContain(REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY);

    const consent = (approvalId: string) => ({
      type: REMOTE_DESKTOP_CONSENT_MSG.REQUEST,
      approvalId,
      hostId: 'host-00000000000000000001',
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      requesterLabel: 'Owner',
      createdAt: 1_000,
      deadlineAt: 31_000,
      daemonGeneration: 7,
    });

    // Endpoint serverId is not a canonical host and local generation zero is
    // not the Server bridge generation. No prompt may be shown by guessing.
    socket.emit('message', JSON.stringify(consent('approval-0000000000000001')));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_CONSENT_MSG.CANCEL,
      approvalId: 'approval-0000000000000001',
    })));
    expect(workerFrames).toEqual([]);

    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT,
      hostId: 'host-00000000000000000001',
      daemonGeneration: 7,
    }));
    socket.emit('message', JSON.stringify(consent('approval-0000000000000002')));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: REMOTE_DESKTOP_CONSENT_MSG.RESULT,
      approvalId: 'approval-0000000000000002',
      decision: REMOTE_DESKTOP_CONSENT_DECISION.APPROVED,
      daemonGeneration: 7,
    }));
    expect(workerFrames).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: WORKER_CONSENT_FRAME.SURFACE_QUERY }),
      expect.objectContaining({
        type: WORKER_CONSENT_FRAME.ASK,
        approvalId: 'approval-0000000000000002',
      }),
    ]));

    const askCount = workerFrames.filter((frame) => frame.type === WORKER_CONSENT_FRAME.ASK).length;
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.UNAVAILABLE,
      daemonGeneration: 7,
    }));
    socket.emit('message', JSON.stringify(consent('approval-0000000000000003')));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_CONSENT_MSG.CANCEL,
      approvalId: 'approval-0000000000000003',
    })));
    expect(workerFrames.filter((frame) => frame.type === WORKER_CONSENT_FRAME.ASK)).toHaveLength(askCount);
    runtime.stop();
  });

  it('advertises implemented adapter concerns independently and keeps missing shell/consent closed', () => {
    const socket = new MockSocket();
    const implemented = [
      REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
      REMOTE_DESKTOP_LOCK_SCREEN_CAPABILITY,
      REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
    ] as const;
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => implemented),
      sendConsentFrame: vi.fn(async () => false),
      sendPrivacyFrame: vi.fn(async () => false),
      onPrivacyFrame: vi.fn(() => () => {}),
      handle: vi.fn(async () => true),
      applyAutoUnlockSecret: vi.fn(async () => true),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { remoteDesktopWorker });
    runtime.start();
    socket.open();

    const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
    expect(advertised).toEqual(expect.arrayContaining([...implemented, REMOTE_DESKTOP_CAPABILITY]));
    expect(advertised).not.toContain(REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY);
    runtime.stop();
  });

  it('advertises and consumes shell launch context only with a separately verified sidecar', async () => {
    const socket = new MockSocket();
    const launch = vi.fn(async (_command: unknown) => {});
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => [REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY]),
      sendConsentFrame: vi.fn(async () => true),
      sendPrivacyFrame: vi.fn(async () => true),
      onPrivacyFrame: vi.fn(() => () => {}),
      supportsDefaultShieldedRoute: vi.fn(() => true),
      handle: vi.fn(async () => true),
      applyAutoUnlockSecret: vi.fn(async () => true),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      remoteDesktopWorker,
      remoteDesktopSignedShell: {
        available: () => true,
        executablePath: 'C:/Program Files/IM.codes/imcodes-remote-desktop-account-shell.exe',
        launcher: { launch },
      },
      now: () => 2_000,
    });
    runtime.start();
    socket.open();
    const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
    expect(advertised).toContain(REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY);
    expect(advertised).toContain(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY);
    expect(JSON.parse(socket.sent[0]!).capabilities)
      .toContain(REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY);
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT,
      hostId: '../not-a-canonical-host',
      daemonGeneration: 7,
    }));
    await Promise.resolve();
    expect(launch).not.toHaveBeenCalled();
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT,
      hostId: 'host-00000000000000000001',
      daemonGeneration: 7,
    }));
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(launch.mock.calls[0]![0]).toMatchObject({
      context: null,
      hostId: 'host-00000000000000000001',
      serverOrigin: 'https://im.example',
      args: [
        REMOTE_DESKTOP_SIGNED_SHELL_LAUNCH_ARG,
        REMOTE_DESKTOP_SIGNED_SHELL_SERVER_ORIGIN_ARG,
        'https://im.example',
        REMOTE_DESKTOP_SIGNED_SHELL_BOOTSTRAP_HOST_ARG,
        'host-00000000000000000001',
      ],
    });
    expect(remoteDesktopWorker.sendPrivacyFrame).not.toHaveBeenCalled();
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();
    const context = {
      hostId: 'host-00000000000000000001',
      launchId: 'launch-000000000000000001',
      issuedAt: 1_000,
      expiresAt: 61_000,
      endpointGeneration: 7,
    };
    for (const rejected of [
      { ...context, launchId: 'launch-000000000000000011', hostId: 'host-00000000000000000002' },
      { ...context, launchId: 'launch-000000000000000012', endpointGeneration: 8 },
      { ...context, launchId: 'launch-000000000000000013', expiresAt: 1_500 },
      { ...context, launchId: 'launch-000000000000000014', authority: 'node' },
    ]) {
      socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_SHELL_MSG.LAUNCH, context: rejected }));
    }
    await Promise.resolve();
    expect(launch).toHaveBeenCalledOnce();
    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_SHELL_MSG.LAUNCH, context }));
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    expect(launch.mock.calls[1]![0]).toMatchObject({
      context,
      hostId: context.hostId,
      serverOrigin: 'https://im.example',
    });
    const boundArgs = (launch.mock.calls[1]![0] as { args: readonly string[] }).args;
    expect(boundArgs).toHaveLength(5);
    expect(boundArgs.slice(0, 4)).toEqual([
      REMOTE_DESKTOP_SIGNED_SHELL_LAUNCH_ARG,
      REMOTE_DESKTOP_SIGNED_SHELL_SERVER_ORIGIN_ARG,
      'https://im.example',
      REMOTE_DESKTOP_SIGNED_SHELL_CONTEXT_ARG,
    ]);
    expect(JSON.parse(Buffer.from(boundArgs[4]!, 'base64url').toString('utf8'))).toEqual(context);
    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_SHELL_MSG.LAUNCH, context }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_SHELL_MSG.LAUNCH,
      context: { ...context, launchId: 'launch-000000000000000002', token: 'must-not-cross' },
    }));
    await Promise.resolve();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(remoteDesktopWorker.sendPrivacyFrame).not.toHaveBeenCalled();
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();
    runtime.stop();
  });

  it('keeps signed-shell capability closed when the sidecar trust probe fails', () => {
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      remoteDesktopWorker: {
        available: () => true,
        adapterCapabilities: () => [REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY],
        sendConsentFrame: async () => true,
        sendPrivacyFrame: async () => true,
        onPrivacyFrame: () => () => {},
        handle: async () => true,
        applyAutoUnlockSecret: async () => true,
        autoUnlockConfigured: async () => false,
        close: () => {},
      },
      remoteDesktopSignedShell: {
        available: () => { throw new Error('signature_invalid'); },
        executablePath: 'C:/untrusted-shell.exe',
        launcher: { launch: async () => {} },
      },
    });
    runtime.start();
    socket.open();
    expect(JSON.parse(socket.sent[0]!).capabilities)
      .not.toContain(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY);
    runtime.stop();
  });

  it('fails capture-privacy PREPARE/LEASE closed when routeGeneration is omitted or malformed', async () => {
    const socket = new MockSocket();
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => [REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY]),
      sendConsentFrame: vi.fn(async () => true),
      sendPrivacyFrame: vi.fn(async () => true),
      onPrivacyFrame: vi.fn(() => () => {}),
      handle: vi.fn(async () => true),
      applyAutoUnlockSecret: vi.fn(async () => true),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { remoteDesktopWorker, now: () => 1_000 });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT,
      hostId: 'host-00000000000000000001',
      daemonGeneration: 7,
    }));

    const base = {
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      leaseExpiresAt: 20_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
    };
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...base,
      expiresAt: 60_000,
      iceServers: [],
    }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.LEASE,
      ...base,
    }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...base,
      routeGeneration: '7',
      expiresAt: 60_000,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: REMOTE_DESKTOP_MSG.TERMINAL, reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE }),
    ])));
    expect(socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === REMOTE_DESKTOP_MSG.TERMINAL)).toHaveLength(3);
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();

    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...base,
      routeGeneration: 3,
      expiresAt: 60_000,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledOnce());
    runtime.stop();
  });



  it('keeps legacy authenticated remote desktop usable without capture-privacy advertisement', async () => {
    const socket = new MockSocket();
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => []),
      handle: vi.fn(async () => true),
      applyAutoUnlockSecret: vi.fn(async () => true),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { remoteDesktopWorker, now: () => 1_000 });
    runtime.start();
    socket.open();

    const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
    expect(advertised).toContain(REMOTE_DESKTOP_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY);

    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      leaseExpiresAt: 20_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      expiresAt: 60_000,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledOnce());
    expect(socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === REMOTE_DESKTOP_MSG.TERMINAL)).toHaveLength(0);
    runtime.stop();
  });

  it('fails a consent request closed when the declared adapter becomes unavailable', async () => {
    const socket = new MockSocket();
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      adapterCapabilities: vi.fn(() => [REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY]),
      sendConsentFrame: vi.fn(async () => false),
      onConsentFrame: vi.fn(() => () => {}),
      handle: vi.fn(async () => true),
      applyAutoUnlockSecret: vi.fn(async () => true),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { remoteDesktopWorker, now: () => 1_000 });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT,
      hostId: 'host-00000000000000000001',
      daemonGeneration: 7,
    }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_CONSENT_MSG.REQUEST,
      approvalId: 'approval-0000000000000009',
      hostId: 'host-00000000000000000001',
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      requesterLabel: 'Owner',
      createdAt: 1_000,
      deadlineAt: 31_000,
      daemonGeneration: 7,
    }));

    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: REMOTE_DESKTOP_CONSENT_MSG.CANCEL,
      approvalId: 'approval-0000000000000009',
      reason: REMOTE_DESKTOP_CONSENT_CANCEL_REASON.NON_INTERACTIVE_SESSION,
    }));
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();
    runtime.stop();
  });

  it('self-repairs a missing Windows worker even when the main version already matches', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const repairMissingRemoteDesktopWorker = vi.fn(async () => ({
      ok: true as const,
      targetVersion: 'current',
      artifactSha256: 'a'.repeat(64),
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();

    expect((JSON.parse(socket.sent[0]!).capabilities as string[])).toContain(
      REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
    );

    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledWith(DAEMON_VERSION);
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: DAEMON_MSG.UPGRADING,
      targetVersion: DAEMON_VERSION,
      artifactSha256: 'a'.repeat(64),
    });

    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce();
    runtime.stop();
  });

  it('clears upgradeInFlight without emitting UPGRADING or timing out when self-upgrade reports alreadyCurrent', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const repairMissingRemoteDesktopWorker = vi.fn(async () => ({
      ok: true as const,
      alreadyCurrent: true as const,
      targetVersion: DAEMON_VERSION,
      artifactSha256: 'a'.repeat(64),
    }));
    const startSelfUpgrade = vi.fn(async () => ({
      ok: true as const,
      alreadyCurrent: true as const,
      targetVersion: DAEMON_VERSION,
      artifactSha256: 'a'.repeat(64),
    }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
      startSelfUpgrade,
      now: () => now,
    });
    runtime.start();
    socket.open();

    // First heartbeat_ack arms remoteDesktopWorkerRepairEligibleAt = now + 10_000.
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();

    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());

    // Gate was released immediately: a manual upgrade command right afterwards is admitted (not ALREADY_IN_PROGRESS).
    socket.emit('message', JSON.stringify({ type: 'daemon.upgrade', targetVersion: DAEMON_VERSION }));
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledOnce());

    const sentTypes = socket.sent.map((raw) => (JSON.parse(raw) as { type: string }).type);
    expect(sentTypes).not.toContain(DAEMON_MSG.UPGRADING);
    expect(sentTypes).not.toContain(DAEMON_MSG.UPGRADE_BLOCKED);
    runtime.stop();
  });

  it('self-repairs a missing Linux worker even when the main version already matches', async () => {
    // A Linux node that upgraded to a version whose own self-upgrade.ts did
    // not yet know how to fetch the worker sidecar (i.e. it upgraded through
    // the exact release that added this repair) is stuck at a version that
    // now CAN fetch the sidecar but never gets asked to, because nothing
    // else changes on that node again. This mirrors the Windows repair test
    // above; Linux must get the same self-heal, not just the same download
    // function.
    const socket = new MockSocket();
    let now = 10_000;
    const repairMissingRemoteDesktopWorker = vi.fn(async () => ({
      ok: true as const,
      targetVersion: 'current',
      artifactSha256: 'c'.repeat(64),
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();

    expect((JSON.parse(socket.sent[0]!).capabilities as string[])).toContain(
      REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
    );

    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledWith(DAEMON_VERSION);
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: DAEMON_MSG.UPGRADING,
      targetVersion: DAEMON_VERSION,
      artifactSha256: 'c'.repeat(64),
    });

    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce();
    runtime.stop();
  });

  it('refreshes an installed worker independently when the daemon version is unchanged', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const refreshRemoteDesktopWorker = vi.fn(async () => ({
      updated: true,
      targetVersion: '2026.10.5371-dev.5816',
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => []),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(refreshRemoteDesktopWorker).not.toHaveBeenCalled();
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    expect(remoteDesktopWorker.reloadFromDisk).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      const statuses = socket.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.map((message) => message.phase)).toEqual(['started', 'succeeded']);
      expect(statuses[0]).not.toHaveProperty('targetVersion');
      expect(statuses[1]).toEqual(expect.objectContaining({ targetVersion: '2026.10.5371-dev.5816' }));
    });

    // Repeated heartbeats do not download the same release again within the
    // bounded refresh window, even though the daemon version never changed.
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce();
    runtime.stop();
  });

  it('runs one authorized manual worker refresh and ignores duplicate/inexact requests', async () => {
    const socket = new MockSocket();
    let resolveRefresh!: (result: { updated: boolean; targetVersion: string }) => void;
    const refreshRemoteDesktopWorker = vi.fn(() => new Promise<{ updated: boolean; targetVersion: string }>((resolve) => {
      resolveRefresh = resolve;
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => []),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32', arch: 'x64', remoteDesktopWorker, refreshRemoteDesktopWorker,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({ type: CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    socket.emit('message', JSON.stringify({ type: CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST }));
    socket.emit('message', JSON.stringify({ type: CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST, targetVersion: 'untrusted' }));
    await Promise.resolve();
    expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce();

    resolveRefresh({ updated: true, targetVersion: '2026.10.5427-dev.5876' });
    await vi.waitFor(() => {
      const statuses = socket.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.map((message) => message.phase)).toEqual(['started', 'succeeded']);
    });
    runtime.stop();
  });

  it('does not report the daemon version as a worker target when refresh fails without one', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const refreshRemoteDesktopWorker = vi.fn(async () => ({
      updated: false,
      installedVersion: '2026.9.5113-dev.5644',
      reason: 'worker_not_available',
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => []),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux', arch: 'x64', remoteDesktopWorker, refreshRemoteDesktopWorker, now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      const statuses = socket.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses).toContainEqual(expect.objectContaining({
        phase: 'failed', installedVersion: '2026.9.5113-dev.5644', reason: 'worker_not_available',
      }));
      expect(statuses.find((message) => message.phase === 'failed')).not.toHaveProperty('targetVersion');
    });
    runtime.stop();
  });

  it('defers an installed-worker refresh while a remote-desktop session is active', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    let active = true;
    const refreshRemoteDesktopWorker = vi.fn(async () => ({ updated: true }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => active ? [{}] : []),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(refreshRemoteDesktopWorker).not.toHaveBeenCalled();
    active = false;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    expect(socket.sent.map((raw) => JSON.parse(raw)).some((message) => message.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS && message.phase === 'deferred')).toBe(true);
    runtime.stop();
  });

  it('does not permanently defer refresh for a legacy worker without activeConnections', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const refreshRemoteDesktopWorker = vi.fn(async () => ({ updated: true }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    runtime.stop();
  });

  it('keeps a legacy worker session fenced until its stop edge', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const refreshRemoteDesktopWorker = vi.fn(async () => ({ updated: true }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => true),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_legacy_12345678',
      sessionId: 'session_legacy_12345678',
      capability: 'l'.repeat(43),
      expiresAt: 60_000,
      leaseExpiresAt: 20_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledOnce());
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(refreshRemoteDesktopWorker).not.toHaveBeenCalled();

    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: 'request_legacy_12345678',
      sessionId: 'session_legacy_12345678',
      capability: 'l'.repeat(43),
    }));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledTimes(2));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    runtime.stop();
  });

  it('backs off automatic worker checks for 6 hours after worker_current without emitting failed alerts, keeps 5-minute retry on transient failure, and runs immediately on manual refresh', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    let nextResult: { updated: boolean; installedVersion?: string; targetVersion?: string; reason?: string } = {
      updated: false,
      reason: 'worker_not_available',
    };
    const refreshRemoteDesktopWorker = vi.fn(async () => nextResult);
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));

    // Past 10s auth grace -> transient failure retries after 5 minutes (not before).
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const statuses = socket.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.some((m) => m.phase === 'failed' && m.reason === 'worker_not_available')).toBe(true);
    });

    now += 4 * 60_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(refreshRemoteDesktopWorker).toHaveBeenCalledTimes(1);

    // At +5 minutes -> retries and confirms worker_current -> emits succeeded (no new failed alert).
    nextResult = {
      updated: false,
      installedVersion: '2026.9.5113-dev.5644',
      targetVersion: '2026.9.5113-dev.5644',
      reason: 'worker_current',
    };
    now += 60_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      const statuses = socket.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.filter((m) => m.phase === 'failed')).toHaveLength(1);
      expect(statuses).toContainEqual(expect.objectContaining({
        phase: 'succeeded',
        installedVersion: '2026.9.5113-dev.5644',
        targetVersion: '2026.9.5113-dev.5644',
        reason: 'worker_current',
      }));
    });

    // After 5m, 1h, and 5h59m: still backed off (no polling).
    for (const deltaMs of [5 * 60_000, 60 * 60_000, 5 * 60 * 60_000 - 6 * 60_000]) {
      now += deltaMs;
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      await Promise.resolve();
      expect(refreshRemoteDesktopWorker).toHaveBeenCalledTimes(2);
    }

    // Passing the 6-hour mark triggers the next automatic check.
    now += 2 * 60_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledTimes(3));

    // Manual refresh request bypasses the 6-hour backoff immediately.
    await vi.waitFor(() => {
      const statuses = socket.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.filter((m) => m.phase === 'succeeded')).toHaveLength(2);
    });
    socket.emit('message', JSON.stringify({ type: CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledTimes(4));
    runtime.stop();
  });

  it('releases a stale legacy worker fence when the lease expires', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const refreshRemoteDesktopWorker = vi.fn(async () => ({ updated: true }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      reloadFromDisk: vi.fn(() => true),
      // Deliberately omit activeConnections: this is the legacy adapter path.
      handle: vi.fn(async () => true),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_legacy_expiry_12345678',
      sessionId: 'session_legacy_expiry_12345678',
      capability: 'l'.repeat(43),
      expiresAt: 60_000,
      leaseExpiresAt: 20_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledOnce());

    // No STOP/CANCEL arrives. Once the protocol lease is over, refresh must
    // recover instead of waiting forever on the legacy adapter's fence.
    now = 21_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshRemoteDesktopWorker).toHaveBeenCalledOnce());
    runtime.stop();
  });

  it('defers PREPARE admitted during the worker refresh commit fence', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    let releaseRefresh!: () => void;
    const refreshStarted = vi.fn();
    const refreshRemoteDesktopWorker = vi.fn((context: { commitFence: { acquire: () => (() => void) | null } }) => new Promise<{ updated: boolean }>((resolve) => {
      const release = context.commitFence.acquire();
      expect(release).not.toBeNull();
      refreshStarted();
      releaseRefresh = () => {
        release?.();
        resolve({ updated: true });
      };
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => []),
      reloadFromDisk: vi.fn(() => true),
      handle: vi.fn(async () => true),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      refreshRemoteDesktopWorker,
      now: () => now,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(refreshStarted).toHaveBeenCalledOnce());

    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_fenced_1234',
      sessionId: 'session_fenced_1234',
      capability: 'a'.repeat(43),
      leaseExpiresAt: 20_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      expiresAt: 60_000,
      iceServers: [],
    }));
    await Promise.resolve();
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE,
    }));

    releaseRefresh();
    await vi.waitFor(() => expect(remoteDesktopWorker.reloadFromDisk).toHaveBeenCalledOnce());
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_after_refresh_1234',
      sessionId: 'session_after_refresh_1234',
      capability: 'a'.repeat(43),
      leaseExpiresAt: 20_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      expiresAt: 60_000,
      iceServers: [],
    }));
    await vi.waitFor(() => expect(remoteDesktopWorker.handle).toHaveBeenCalledOnce());
    runtime.stop();
  });

  it('sends a resolvable v3 remote-desktop profile from a real LinuxRemoteDesktopWorkerHost once its sidecar exists', async () => {
    // Regression coverage for a production bug: a real worker binary
    // present on disk, running, with the fix above landed, still produced
    // an auth frame with ZERO remote-desktop capabilities. Root cause was
    // one layer up from the LinuxRemoteDesktopWorkerHost unit tests --
    // runtime.ts's refreshRemoteDesktopCapabilityState() merges
    // sessionCapabilities() and adapterCapabilities() through two
    // DIFFERENT filters, and the disclosure token was advertised from the
    // wrong one, so it was silently dropped before resolveRemoteDesktop
    // SessionProfile ever saw it -- and without it, the v3 profile refuses
    // to resolve at all. A host-level test that resolves a profile
    // straight from sessionCapabilities() alone cannot catch that; only
    // going through the real runtime merge, with a REAL
    // LinuxRemoteDesktopWorkerHost (not a hand-built capability list),
    // exercises the actual code path that broke in production.
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-linux-worker-e2e-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    await writeFile(workerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const remoteDesktopWorker = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      // A box with an X server running (the test host may have none).
      linuxDesktop: {
        displayAvailable: () => true,
        provisionSupported: () => true,
        provision: vi.fn(),
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    socket.open();

    const authFrame = JSON.parse(socket.sent[0]!) as { capabilities: string[] };
    const profile = resolveRemoteDesktopSessionProfile(authFrame.capabilities);
    expect(profile).not.toBeNull();
    expect(profile?.kind).toBe('common_v3');
    expect(profile?.platform).toBe('linux');
    expect(profile?.capture).toBe('linux_x11');
    expect(profile?.localDisclosure).toBe(true);
    runtime.stop();
  });

  it('offers to set up a basic desktop on a headless Linux box, and advertises remote desktop once it is up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-linux-headless-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    await writeFile(workerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const remoteDesktopWorker = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const sockets: MockSocket[] = [];
    let displayUp = false;
    const provision = vi.fn(async () => {
      displayUp = true;
      return { ok: true as const, user: 'ai' };
    });
    const repairMissingRemoteDesktopWorker = vi.fn();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const next = new MockSocket();
      sockets.push(next);
      return next;
    }, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => displayUp,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    const socket = sockets[0]!;
    socket.open();

    // No screen to capture: no remote desktop that would only fail at
    // session start -- the one-click install instead.
    const before = JSON.parse(socket.sent[0]!) as { capabilities: string[] };
    expect(resolveRemoteDesktopSessionProfile(before.capabilities)).toBeNull();
    expect(before.capabilities).toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);

    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledOnce());
    // The worker itself is present: this is a desktop install, not a worker repair.
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();

    // Capabilities travel only in the auth frame, so the change reconnects
    // and the new connection advertises a working remote desktop.
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 10_000 });
    const reconnect = sockets.at(-1)!;
    reconnect.open();
    const after = JSON.parse(reconnect.sent[0]!) as { capabilities: string[] };
    expect(resolveRemoteDesktopSessionProfile(after.capabilities)?.capture).toBe('linux_x11');
    expect(after.capabilities).not.toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    runtime.stop();
  });

  it('advertises REMOTE_DESKTOP_CONFIGURING_CAPABILITY while Linux desktop provisioning is in flight and reverts on failure or transitions to ready', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-linux-configuring-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    await writeFile(workerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const remoteDesktopWorker = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const sockets: MockSocket[] = [];
    let displayUp = false;
    let resolveProvision: ((res: { ok: true; user: string } | { ok: false; reason: 'install_failed'; detail: string }) => void) | null = null;
    const provision = vi.fn(() => new Promise<{ ok: true; user: string } | { ok: false; reason: 'install_failed'; detail: string }>((resolve) => {
      resolveProvision = resolve;
    }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const next = new MockSocket();
      sockets.push(next);
      return next;
    }, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => displayUp,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    sockets[0]!.open();
    const initial = JSON.parse(sockets[0]!.sent[0]!) as { capabilities: string[] };
    expect(initial.capabilities).toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    expect(initial.capabilities).not.toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);

    // Trigger provisioning; holds open across the configuring republish debounce.
    sockets[0]!.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    const configuringSocket = sockets.at(-1)!;
    configuringSocket.open();
    const configuringAuth = JSON.parse(configuringSocket.sent[0]!) as { capabilities: string[] };
    expect(configuringAuth.capabilities).toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);
    expect(configuringAuth.capabilities).not.toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    expect(resolveRemoteDesktopSessionProfile(configuringAuth.capabilities)).toBeNull();

    // Duplicate click while configuring stays idempotent (no second provision call).
    configuringSocket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await new Promise((r) => setTimeout(r, 30));
    expect(provision).toHaveBeenCalledTimes(1);

    // If provisioning fails, configuring clears in finally and reverts to installable.
    const countBeforeFail = sockets.length;
    resolveProvision!({ ok: false, reason: 'install_failed', detail: 'apt_failed' });
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(countBeforeFail), { timeout: 5_000 });
    const failedSocket = sockets.at(-1)!;
    failedSocket.open();
    const revertedAuth = JSON.parse(failedSocket.sent[0]!) as { capabilities: string[] };
    expect(revertedAuth.capabilities).toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    expect(revertedAuth.capabilities).not.toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);

    // Second attempt succeeds -> transitions cleanly from configuring to ready linux_x11.
    const countBeforeSecond = sockets.length;
    failedSocket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(countBeforeSecond), { timeout: 5_000 });
    const configuring2 = sockets.at(-1)!;
    configuring2.open();
    expect((JSON.parse(configuring2.sent[0]!) as { capabilities: string[] }).capabilities)
      .toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);

    const countBeforeReady = sockets.length;
    displayUp = true;
    resolveProvision!({ ok: true, user: 'ai' });
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(countBeforeReady), { timeout: 5_000 });
    const readySocket = sockets.at(-1)!;
    readySocket.open();
    const readyAuth = JSON.parse(readySocket.sent[0]!) as { capabilities: string[] };
    expect(readyAuth.capabilities).not.toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);
    expect(readyAuth.capabilities).not.toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    expect(resolveRemoteDesktopSessionProfile(readyAuth.capabilities)?.capture).toBe('linux_x11');
    runtime.stop();
  });

  it('advertises REMOTE_DESKTOP_CONFIGURING_CAPABILITY while Windows missing-worker repair is in flight and reverts if repair fails', async () => {
    const sockets: MockSocket[] = [];
    let resolveRepair: ((res: { ok: false; reason: string }) => void) | null = null;
    const repairMissingRemoteDesktopWorker = vi.fn(() => new Promise<{ ok: false; reason: string }>((resolve) => {
      resolveRepair = resolve;
    }));
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const next = new MockSocket();
      sockets.push(next);
      return next;
    }, {
      platform: 'win32',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
    });
    runtime.start();
    sockets[0]!.open();
    sockets[0]!.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    const cfgSocket = sockets.at(-1)!;
    cfgSocket.open();
    const cfgAuth = JSON.parse(cfgSocket.sent[0]!) as { capabilities: string[] };
    expect(cfgAuth.capabilities).toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);
    expect(cfgAuth.capabilities).not.toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);

    const beforeFail = sockets.length;
    resolveRepair!({ ok: false, reason: 'download_failed' });
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(beforeFail), { timeout: 5_000 });
    const revSocket = sockets.at(-1)!;
    revSocket.open();
    const revAuth = JSON.parse(revSocket.sent[0]!) as { capabilities: string[] };
    expect(revAuth.capabilities).toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    expect(revAuth.capabilities).not.toContain(REMOTE_DESKTOP_CONFIGURING_CAPABILITY);
    runtime.stop();
  });

  it('repairs missing worker binary instead of re-installing Linux desktop when display is already available', async () => {
    const socket = new MockSocket();
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      librariesAvailable: vi.fn(() => false),
      sessionCapabilities: vi.fn(() => []),
      adapterCapabilities: vi.fn(() => []),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const provision = vi.fn();
    const repairMissingRemoteDesktopWorker = vi.fn(async () => ({
      ok: true as const,
      targetVersion: 'current',
      artifactSha256: 'c'.repeat(64),
    }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => true,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    socket.open();

    const auth = JSON.parse(socket.sent[0]!) as { capabilities: string[] };
    expect(auth.capabilities).toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);

    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    expect(provision).not.toHaveBeenCalled();
    runtime.stop();
  });

  it('auto-provisions headless Linux desktop after auth grace when elevated and respects cooldown backoff', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-linux-autoprovision-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    await writeFile(workerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const remoteDesktopWorker = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const sockets: MockSocket[] = [];
    let now = 50_000;
    let displayUp = false;
    const provision = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, reason: 'install_failed' as const, detail: 'transient' })
      .mockImplementationOnce(async () => {
        displayUp = true;
        return { ok: true as const, user: 'dev' };
      });
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const next = new MockSocket();
      sockets.push(next);
      return next;
    }, {
      platform: 'linux',
      arch: 'x64',
      now: () => now,
      remoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => displayUp,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    sockets[0]!.open();
    await Promise.resolve();

    // First ack sets auth grace (10s); must NOT trigger yet.
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 9_999;
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(provision).not.toHaveBeenCalled();

    // Passing auth grace triggers once, even if repeated acks arrive during cooldown.
    now += 1;
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledOnce());
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(provision).toHaveBeenCalledOnce();

    // After 5m retry cooldown elapses, next ack retries cleanly and upgrades capabilities.
    now += 5 * 60_000;
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 10_000 });
    sockets.at(-1)!.open();
    const after = JSON.parse(sockets.at(-1)!.sent[0]!) as { capabilities: string[] };
    expect(resolveRemoteDesktopSessionProfile(after.capabilities)?.capture).toBe('linux_x11');
    runtime.stop();
  });

  it('does not auto-provision Linux desktop when sudo is required, checkElevation throws, or upgrade is in flight', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-linux-nosudo-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    await writeFile(workerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // 1. checkElevation resolves false -> advertises SUDO_REQUIRED, never auto-provisions.
    let now = 10_000;
    const socketsSudo: MockSocket[] = [];
    const provisionSudo = vi.fn();
    const workerSudo = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const runtimeSudo = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const s = new MockSocket();
      socketsSudo.push(s);
      return s;
    }, {
      platform: 'linux',
      arch: 'x64',
      now: () => now,
      remoteDesktopWorker: workerSudo,
      linuxDesktop: {
        displayAvailable: () => false,
        provisionSupported: () => true,
        provision: provisionSudo,
        checkElevation: vi.fn(async () => false),
      },
    });
    runtimeSudo.start();
    socketsSudo[0]!.open();
    await vi.waitFor(() => expect(socketsSudo.length).toBeGreaterThanOrEqual(2));
    const republishSudo = JSON.parse(socketsSudo.at(-1)!.sent[0] ?? 'null');
    socketsSudo.at(-1)!.open();
    const latestCaps = JSON.parse(socketsSudo.at(-1)!.sent[0]!) as { capabilities: string[] };
    expect(latestCaps.capabilities).toContain(REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY);
    void republishSudo;
    socketsSudo.at(-1)!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 20_000;
    socketsSudo.at(-1)!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(provisionSudo).not.toHaveBeenCalled();
    runtimeSudo.stop();

    // 2. checkElevation throws -> fails closed to sudo required, never auto-provisions.
    let nowErr = 10_000;
    const socketsErr: MockSocket[] = [];
    const provisionErr = vi.fn();
    const workerErr = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const runtimeErr = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const s = new MockSocket();
      socketsErr.push(s);
      return s;
    }, {
      platform: 'linux',
      arch: 'x64',
      now: () => nowErr,
      remoteDesktopWorker: workerErr,
      linuxDesktop: {
        displayAvailable: () => false,
        provisionSupported: () => true,
        provision: provisionErr,
        checkElevation: vi.fn(async () => { throw new Error('elevation probe failed'); }),
      },
    });
    runtimeErr.start();
    socketsErr[0]!.open();
    await Promise.resolve();
    socketsErr.at(-1)!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    nowErr += 20_000;
    socketsErr.at(-1)!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(provisionErr).not.toHaveBeenCalled();
    runtimeErr.stop();

    // 3. Worker missing (repair claims upgradeInFlight = true) -> skips desktop auto-provision until repair finishes.
    let nowUpg = 10_000;
    const sockUpg = new MockSocket();
    const provisionUpg = vi.fn();
    const repairMock = vi.fn(async () => ({ ok: true as const, targetVersion: DAEMON_VERSION }));
    const runtimeUpg = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => sockUpg, {
      platform: 'linux',
      arch: 'x64',
      now: () => nowUpg,
      remoteDesktopWorker: {
        available: vi.fn(() => false),
        handle: vi.fn(async () => false),
        applyAutoUnlockSecret: vi.fn(async () => false),
        autoUnlockConfigured: vi.fn(async () => false),
        close: vi.fn(),
      },
      repairMissingRemoteDesktopWorker: repairMock,
      linuxDesktop: {
        displayAvailable: () => false,
        provisionSupported: () => true,
        provision: provisionUpg,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtimeUpg.start();
    sockUpg.open();
    await Promise.resolve();
    sockUpg.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    nowUpg += 10_000;
    sockUpg.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(repairMock).toHaveBeenCalledOnce());
    expect(provisionUpg).not.toHaveBeenCalled();
    runtimeUpg.stop();
  });

  it('serializes DAEMON_UPGRADE behind pending Linux desktop provisioning and launches it once after provision settles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-linux-upgrade-mutex-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    await writeFile(workerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const remoteDesktopWorker = new LinuxRemoteDesktopWorkerHost(() => {}, { workerPath });
    const socket = new MockSocket();
    let now = 10_000;
    let displayUp = false;
    let resolveProvision!: (value: { ok: true; user: string }) => void;
    const provision = vi.fn(() => new Promise<{ ok: true; user: string }>((resolve) => {
      resolveProvision = resolve;
    }));
    const startSelfUpgrade = vi.fn(async () => ({ ok: true as const, targetVersion: '2026.12.1', artifactSha256: 'c'.repeat(64) }));
    const repairMissingRemoteDesktopWorker = vi.fn(async () => ({ ok: true as const, targetVersion: DAEMON_VERSION }));

    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      now: () => now,
      remoteDesktopWorker,
      startSelfUpgrade,
      repairMissingRemoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => displayUp,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    socket.open();
    await Promise.resolve();

    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledOnce());

    // While provision is still pending, both DAEMON_UPGRADE and extra heartbeat_acks must defer cleanly.
    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      targetVersion: '2026.12.1',
    }));
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(startSelfUpgrade).not.toHaveBeenCalled();
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual(expect.objectContaining({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS,
      targetVersion: '2026.12.1',
    }));

    // Once provisioning finishes, deferred upgrade starts exactly once.
    displayUp = true;
    resolveProvision({ ok: true, user: 'dev' });
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledOnce());
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(startSelfUpgrade).toHaveBeenCalledOnce();
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();
    runtime.stop();
  });

  it('defers worker repair during Linux desktop provisioning and runs post-provision repair only after releasing provision flag', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    let provisionSettled = false;
    let resolveProvision!: (value: { ok: true; user: string }) => void;
    const provision = vi.fn(() => new Promise<{ ok: true; user: string }>((resolve) => {
      resolveProvision = resolve;
    }));
    let sawRepairWhileProvisionActive = false;
    const repairMissingRemoteDesktopWorker = vi.fn(async () => {
      if (!provisionSettled) sawRepairWhileProvisionActive = true;
      return { ok: true as const, targetVersion: DAEMON_VERSION };
    });

    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      now: () => now,
      remoteDesktopWorker: {
        available: vi.fn(() => false),
        handle: vi.fn(async () => false),
        applyAutoUnlockSecret: vi.fn(async () => false),
        autoUnlockConfigured: vi.fn(async () => false),
        close: vi.fn(),
      },
      repairMissingRemoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => false,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    runtime.start();
    socket.open();
    await Promise.resolve();

    // First ack sets auth grace; trigger manual desktop install before grace elapses.
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(provision).toHaveBeenCalledOnce());

    // Even after repair auth grace passes, worker repair must NOT start while provision is in flight.
    now += 20_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();

    // After provision finishes and clears linuxDesktopProvisionInFlight, post-provision repair runs once.
    provisionSettled = true;
    resolveProvision({ ok: true, user: 'dev' });
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    expect(sawRepairWhileProvisionActive).toBe(false);
    runtime.stop();
  });

  it('backs off a failed missing-worker repair and retries on a later authenticated heartbeat', async () => {
    const socket = new MockSocket();
    let now = 10_000;
    const repairMissingRemoteDesktopWorker = vi.fn()
      .mockRejectedValueOnce(new Error('artifact temporarily unavailable'))
      .mockResolvedValueOnce({ ok: true, targetVersion: 'current', artifactSha256: 'b'.repeat(64) });
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      now: () => now,
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    now += 10_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce();

    now += 5 * 60_000;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledTimes(2));
    runtime.stop();
  });

  it('lets an exact quick-install request bypass repair backoff without widening the command', async () => {
    const socket = new MockSocket();
    let rejectFirst!: (error: Error) => void;
    const repairMissingRemoteDesktopWorker = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ ok: true, targetVersion: DAEMON_VERSION });
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => false),
      applyAutoUnlockSecret: vi.fn(async () => false),
      autoUnlockConfigured: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
      now: () => 10_000,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce());
    rejectFirst(new Error('temporary'));
    await Promise.resolve();

    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST,
      targetVersion: 'attacker-controlled',
    }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledOnce();

    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await vi.waitFor(() => expect(repairMissingRemoteDesktopWorker).toHaveBeenCalledTimes(2));
    expect(repairMissingRemoteDesktopWorker).toHaveBeenLastCalledWith(DAEMON_VERSION);
    runtime.stop();
  });

  it('keeps heartbeat, exec, and file transfer available when the remote-desktop kill switch is off', async () => {
    process.env.IMCODES_REMOTE_DESKTOP_ENABLED = '0';
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-node-rd-disabled-'));
    temporaryDirs.push(dir);
    const filePath = join(dir, 'still-available.txt');
    await writeFile(filePath, 'available');
    const socket = new MockSocket();
    const repairMissingRemoteDesktopWorker = vi.fn(async () => ({ ok: true as const }));
    const remoteDesktopWorker = {
      available: vi.fn(() => false),
      handle: vi.fn(async () => true),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      remoteDesktopWorker,
      repairMissingRemoteDesktopWorker,
    });
    runtime.start();
    socket.open();
    const authFrame = JSON.parse(socket.sent[0]!);
    expect(authFrame.capabilities).not.toContain(REMOTE_DESKTOP_CAPABILITY);
    expect(authFrame.capabilities).not.toContain(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY);
    expect(authFrame.capabilities).not.toContain(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
    expect(authFrame.capabilities).toEqual(expect.arrayContaining([
      FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
      FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
      FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
    ]));
    expect(JSON.parse(socket.sent[1]!)).toMatchObject({ type: 'heartbeat' });
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(repairMissingRemoteDesktopWorker).not.toHaveBeenCalled();

    const prepare = {
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    };
    socket.emit('message', JSON.stringify(prepare));
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        reason: 'capability_unavailable',
      }),
    ));
    expect(remoteDesktopWorker.handle).not.toHaveBeenCalled();

    socket.emit('message', JSON.stringify({
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'path-kill-switch',
      path: filePath,
    }));
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({
        type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
        requestId: 'path-kill-switch',
      }),
    ));
    const execCommand = process.platform === 'win32' ? "[Console]::Write('ok')" : 'printf ok';
    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.MACHINE_EXEC,
      correlationId: 'exec-kill-switch',
      idempotencyKey: 'exec-kill-switch',
      command: execCommand,
    }));
    await vi.waitFor(() => expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({
        type: DAEMON_MSG.MACHINE_EXEC_RESULT,
        correlationId: 'exec-kill-switch',
        ok: true,
      }),
    ), { timeout: 5_000 });
    runtime.stop();
  });

  it('handles an explicit file path without enabling directory browsing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-node-file-'));
    temporaryDirs.push(dir);
    const filePath = join(dir, 'report.txt');
    await writeFile(filePath, 'report');
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket);
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'path-1',
      path: filePath,
    }));
    await vi.waitFor(() => {
      const frames = socket.sent.map((raw) => JSON.parse(raw));
      expect(frames).toContainEqual(expect.objectContaining({
        type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
        requestId: 'path-1',
        attachment: expect.objectContaining({ daemonPath: expect.stringMatching(/report\.txt$/), size: 6 }),
      }));
    });
    socket.emit('message', JSON.stringify({ type: 'fs.list', requestId: 'forbidden', path: dir }));
    expect(socket.sent.some((raw) => raw.includes('forbidden'))).toBe(false);
    runtime.stop();
  });

  it('strictly validates machine-direct control and refreshes authority from the controlled-node clock', async () => {
    const receivedAt = Date.parse('2026-08-03T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(receivedAt);
    receiveMachineDirectUploadMock.mockResolvedValue({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      requestId: 'r'.repeat(32),
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.CONNECT_FAILED,
    });
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket);
    runtime.start();
    socket.open();
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: 'r'.repeat(32),
      clientUploadId: 'c'.repeat(32),
      capability: 'A'.repeat(43),
      candidates: [{ host: '192.168.2.145', port: 45123 }],
      originalName: 'clock-skewed.txt',
      size: 1,
      expiresAt: receivedAt - 30 * 86_400_000,
    };
    const before = socket.sent.length;
    socket.emit('message', JSON.stringify({ ...request, injected: true }));
    await Promise.resolve();
    expect(socket.sent).toHaveLength(before);

    socket.emit('message', JSON.stringify(request));
    await vi.waitFor(() => expect(receiveMachineDirectUploadMock).toHaveBeenCalledOnce());
    expect(receiveMachineDirectUploadMock).toHaveBeenCalledWith(expect.objectContaining({
      requestId: request.requestId,
      expiresAt: receivedAt + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    }));
    expect(socket.sent.slice(before).map((raw) => JSON.parse(raw))).toContainEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      requestId: request.requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.CONNECT_FAILED,
    });
    runtime.stop();
  });

  it('advertises reverse direct fetch and refreshes its authority before outbound sending', async () => {
    const receivedAt = Date.parse('2026-08-03T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(receivedAt);
    const requestId = 'f'.repeat(32);
    sendMachineDirectFetchMock.mockResolvedValue({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId,
      size: 4,
    });
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket);
    runtime.start();
    socket.open();
    expect(JSON.parse(socket.sent[0]!).capabilities).toContain(MACHINE_DIRECT_FILE_FETCH_CAPABILITY);
    socket.emit('message', JSON.stringify({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId,
      capability: 'B'.repeat(43),
      candidates: [{ host: '10.20.30.211', port: 45125 }],
      sourcePath: '/tmp/source.bin',
      expiresAt: receivedAt - 30 * 86_400_000,
    }));
    await vi.waitFor(() => expect(sendMachineDirectFetchMock).toHaveBeenCalledOnce());
    expect(sendMachineDirectFetchMock).toHaveBeenCalledWith(expect.objectContaining({
      requestId,
      expiresAt: receivedAt + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    }));
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId,
      size: 4,
    });
    runtime.stop();
  });

  it('keeps the process alive while a disconnected controlled node waits to reconnect', () => {
    const firstSocket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => firstSocket);

    runtime.start();
    firstSocket.close();

    const reconnectTimer = (runtime as unknown as {
      reconnectTimer: NodeJS.Timeout | null;
    }).reconnectTimer;
    expect(reconnectTimer).not.toBeNull();
    expect(reconnectTimer?.hasRef()).toBe(true);
    runtime.stop();
  });

  it('persists service_registered -> service_healthy after heartbeat authentication proof', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-service-healthy-'));
    temporaryDirs.push(dir);
    const journalPath = join(dir, 'install-journal.json');
    const servicePath = process.platform === 'win32' ? 'C:\\ProgramData\\imcodes-node\\imcodes-node.exe' : '/tmp/imcodes-node';
    const serviceDefinitionPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32\\Tasks\\imcodes-node'
      : (process.platform === 'darwin' ? '/Library/LaunchDaemons/imcodes-node.plist' : '/etc/systemd/system/imcodes-node.service');
    const servicePrincipal = process.platform === 'win32' ? 'S-1-5-18' : 'root';
    const serviceRestartPolicy = process.platform === 'darwin'
      ? 'keepalive'
      : process.platform === 'linux'
        ? 'always'
        : 'on-failure';
    const onAuthenticationError = vi.fn();
    await writeFile(journalPath, JSON.stringify({
      version: 1,
      phase: 'service_registered',
      updatedAt: 6,
      installId: 'install-1',
      nodeTokenHash: 'a'.repeat(64),
      sourceExePath: `${servicePath}.download`,
      sourceArtifact: { sha256: 'a'.repeat(64), size: 2048 },
      stagedExePath: servicePath,
      serverId: 'controlled-1',
      serviceName: 'imcodes-node',
      serviceReceipt: {
        name: 'imcodes-node',
        platform: process.platform,
        definitionPath: serviceDefinitionPath,
        definitionSha256: 'b'.repeat(64),
        action: servicePath,
      },
      cleanupStatus: 'cleaned',
    }), 'utf8');
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      installMacosRemoteDesktopComponents: async () => false,
      pruneMacosRemoteDesktopReleases: async () => undefined,
      onAuthenticationError,
      onAuthenticated: () => markServiceHealthy(journalPath, 7, {
        isStableRuntime: () => true,
        inspectServiceState: async () => ({
          installed: true,
          action: servicePath,
          effectiveAction: servicePath,
          loadedActionMatches: true,
          loaded: true,
          bootEnabled: true,
          principal: servicePrincipal,
          restartPolicy: serviceRestartPolicy,
          observedDefinitionSha256: 'b'.repeat(64),
          definitionMatches: true,
          runState: 'running',
          errors: [],
          raw: 'ActiveState=active',
        }),
      }),
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({ type: 'auth_ok' }));
    expect((await loadInstallJournal(journalPath)).phase).toBe('service_registered');
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));

    await vi.waitFor(async () => {
      if (onAuthenticationError.mock.calls.length > 0) {
        throw onAuthenticationError.mock.calls[0]![0];
      }
      expect(await loadInstallJournal(journalPath)).toMatchObject({
        phase: 'service_healthy',
        serviceStartRequestedAt: 7,
        healthyAt: 7,
      });
    }, { timeout: 3_000 });
    runtime.stop();
  });

  it.each([
    ['not loaded', { loaded: false }],
    ['not boot enabled', { bootEnabled: false }],
    ['wrong principal', { principal: 'nobody' }],
    ['wrong restart policy', { restartPolicy: 'no' }],
  ] as const)('refuses service_healthy when manager posture is %s', async (_label, override) => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-service-posture-'));
    temporaryDirs.push(dir);
    const journalPath = join(dir, 'install-journal.json');
    await writeFile(journalPath, JSON.stringify({
      version: 1,
      phase: 'service_start_requested',
      updatedAt: 6,
      installId: 'install-1',
      nodeTokenHash: 'a'.repeat(64),
      sourceExePath: '/tmp/imcodes-node-download',
      sourceArtifact: { sha256: 'a'.repeat(64), size: 2048 },
      stagedExePath: '/tmp/imcodes-node',
      serverId: 'controlled-1',
      serviceName: 'imcodes-node',
      serviceStartRequestedAt: 6,
      serviceReceipt: {
        name: 'imcodes-node',
        platform: 'linux',
        definitionPath: '/etc/systemd/system/imcodes-node.service',
        definitionSha256: 'b'.repeat(64),
        action: '/tmp/imcodes-node',
      },
    }), 'utf8');
    const inspection = {
      installed: true,
      action: '/tmp/imcodes-node',
      effectiveAction: '/tmp/imcodes-node',
      loadedActionMatches: true,
      loaded: true,
      bootEnabled: true,
      principal: 'root',
      restartPolicy: 'always',
      observedDefinitionSha256: 'b'.repeat(64),
      definitionMatches: true,
      runState: 'running' as const,
      errors: [],
      raw: 'loaded',
      ...override,
    };
    await expect(markServiceHealthy(journalPath, 7, {
      isStableRuntime: () => true,
      inspectServiceState: async () => inspection,
    })).rejects.toThrow(/service_healthy refused/);
    expect((await loadInstallJournal(journalPath)).phase).toBe('service_start_requested');
  });

  it('retries a failed healthy write without overlap and deduplicates after success', async () => {
    let rejectFirst!: (error: Error) => void;
    const firstWrite = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    let resolveSecond!: () => void;
    const secondWrite = new Promise<void>((resolve) => { resolveSecond = resolve; });
    const persistHealthy = vi.fn()
      .mockReturnValueOnce(firstWrite)
      .mockReturnValueOnce(secondWrite);
    const onAuthenticationError = vi.fn();
    const firstSocket = new MockSocket();
    const secondSocket = new MockSocket();
    const sockets = [firstSocket, secondSocket];
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => sockets.shift()!, {
      platform: 'linux',
      arch: 'x64',
      onAuthenticated: persistHealthy,
      onAuthenticationError,
      installMacosRemoteDesktopComponents: async () => false,
      pruneMacosRemoteDesktopReleases: async () => undefined,
    });
    runtime.start();
    firstSocket.open();

    firstSocket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    firstSocket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(persistHealthy).toHaveBeenCalledOnce();

    rejectFirst(new Error('journal fsync failed'));
    await vi.waitFor(() => expect(onAuthenticationError).toHaveBeenCalledOnce());
    await Promise.resolve();
    runtime.stop();
    runtime.start();
    secondSocket.open();
    secondSocket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    secondSocket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    expect(persistHealthy).toHaveBeenCalledTimes(2);

    resolveSecond();
    await secondWrite;
    await Promise.resolve();
    secondSocket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await Promise.resolve();
    expect(persistHealthy).toHaveBeenCalledTimes(2);
    runtime.stop();
  });
});

describe('recovered upgrade failure reporting', () => {
  it('reports one durable restart-health rollback for its exact target after authentication', async () => {
    const socket = new MockSocket();
    const readPreviousUpgradeFailure = vi.fn(async () => ({ targetVersion: '2026.9.4544-dev.5197' }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { platform: 'win32', readPreviousUpgradeFailure });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
      targetVersion: '2026.9.4544-dev.5197',
    }));
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(readPreviousUpgradeFailure).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it.each(['linux', 'darwin'] as const)('reports a rolled-back upgrade on %s too (the POSIX upgrade script writes the same durable record)', async (platform) => {
    const socket = new MockSocket();
    const readPreviousUpgradeFailure = vi.fn(async () => ({ targetVersion: '2026.9.4544-dev.5197' }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform,
      readPreviousUpgradeFailure,
      installMacosRemoteDesktopComponents: async () => false,
      pruneMacosRemoteDesktopReleases: async () => undefined,
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
      targetVersion: '2026.9.4544-dev.5197',
    }));
    runtime.stop();
  });

  it('intercepts both macOS install and release-store prune hooks on darwin heartbeat_ack', async () => {
    const socket = new MockSocket();
    const installMacosRemoteDesktopComponents = vi.fn(async () => false);
    const pruneMacosRemoteDesktopReleases = vi.fn(async () => ({ removed: 0 }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'darwin',
      arch: 'arm64',
      installMacosRemoteDesktopComponents,
      pruneMacosRemoteDesktopReleases,
      cleanupLegacyUpgradeRescue: async () => {},
    });
    try {
      runtime.start();
      socket.open();
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      await vi.waitFor(() => {
        expect(installMacosRemoteDesktopComponents).toHaveBeenCalledTimes(1);
        expect(pruneMacosRemoteDesktopReleases).toHaveBeenCalledTimes(1);
      });
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      await new Promise((resolve) => setImmediate(resolve));
      expect(pruneMacosRemoteDesktopReleases).toHaveBeenCalledTimes(1);
    } finally {
      runtime.stop();
    }
  });

  it.each([
    DAEMON_UPGRADE_BLOCK_REASON.ROLLBACK_INTERRUPTED,
    DAEMON_UPGRADE_BLOCK_REASON.ROLLBACK_FAILED,
  ])('reports an abandoned or failed rollback under its own reason (%s), not as a plain install failure', async (reason) => {
    const socket = new MockSocket();
    const readPreviousUpgradeFailure = vi.fn(async () => ({ targetVersion: '2026.9.4544-dev.5197', reason }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example', serverId: 'controlled-1', token: 'secret', nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, { platform: 'win32', readPreviousUpgradeFailure });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason,
      targetVersion: '2026.9.4544-dev.5197',
    }));
    runtime.stop();
  });
});

describe('compat runtime headless and old-peer profile handling', () => {
  it('keeps core capabilities and ACK health but never probes, launches or installs desktop components', async () => {
    const socket = new MockSocket();
    const remoteDesktopWorker = { available: vi.fn(() => true), handle: vi.fn(async () => true), close: vi.fn() };
    const linuxDesktop = { displayAvailable: vi.fn(() => false), provisionSupported: vi.fn(() => true), provision: vi.fn() };
    const repair = vi.fn();
    const onAuthenticated = vi.fn();
    const runtime = createControlledNodeRuntime({ serverUrl: 'https://im.example', serverId: 'abi-test', token: 'scoped',
      nodeRole: NODE_ROLE.CONTROLLED, abiProfile: CONTROLLED_NODE_ABI_GLIBC217,
    }, () => socket, { platform: 'linux', arch: 'x64', remoteDesktopWorker, linuxDesktop,
      repairMissingRemoteDesktopWorker: repair, onAuthenticated });
    try {
      runtime.start(); socket.open();
      const auth = JSON.parse(socket.sent[0]!);
      expect(auth[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_GLIBC217);
      expect(auth.capabilities).toContain(FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY);
      expect(auth.capabilities).toContain(CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY);
      expect(auth.capabilities.filter((capability: string) => capability.startsWith('remote_desktop'))).toEqual([]);
      // Old servers omit the ACK field. Preserve this healthy node's immutable profile;
      // download/header fencing, not loss of heartbeat, rejects incompatible old-server upgrades.
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      await vi.waitFor(() => expect(onAuthenticated).toHaveBeenCalledOnce());
      expect(remoteDesktopWorker.available).not.toHaveBeenCalled();
      expect(linuxDesktop.displayAvailable).not.toHaveBeenCalled();
      expect(linuxDesktop.provision).not.toHaveBeenCalled();
      expect(repair).not.toHaveBeenCalled();
    } finally { runtime.stop(); }
  });
  it.each(['unknown', null, [], 'modern'])('never authenticates explicit wrong ACK profile %j', async (profile) => {
    const socket = new MockSocket();
    const onAuthenticated = vi.fn();
    const onHeartbeatAck = vi.fn();
    const runtime = createControlledNodeRuntime({ serverUrl: 'https://im.example', serverId: 'abi-test', token: 'scoped',
      nodeRole: NODE_ROLE.CONTROLLED, abiProfile: CONTROLLED_NODE_ABI_GLIBC217,
    }, () => socket, { platform: 'linux', arch: 'x64', onAuthenticated, onHeartbeatAck });
    try {
      runtime.start(); socket.open();
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack', [CONTROLLED_NODE_ABI_PROFILE_FIELD]: profile }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(onHeartbeatAck).not.toHaveBeenCalled();
    } finally { runtime.stop(); }
  });
});

describe('controlled runtime Remote Desktop disconnect survival & deferred upgrade', () => {
  it('keeps active RD sessions across WS disconnect, sends activeRemoteDesktopRoutes in auth on reconnect, and notifies worker on ack', async () => {
    const sockets: MockSocket[] = [];
    const activeRoute = {
      requestId: 'request_reconnect_1',
      sessionId: 'session_reconnect_1',
      capability: 'r'.repeat(43),
      expiresAt: Date.now() + 180_000,
      leaseExpiresAt: Date.now() + 45_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      routeGeneration: 7,
      peerConnected: true,
      state: 'direct' as const,
    };
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => [{}]),
      hasTrackedSessions: vi.fn(() => true),
      activeRouteAuthorities: vi.fn(() => [activeRoute]),
      handle: vi.fn(async () => true),
      onDaemonDisconnected: vi.fn(),
      onDaemonReconnected: vi.fn(),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const sock = new MockSocket();
      sockets.push(sock);
      return sock;
    }, { platform: 'win32', arch: 'x64', remoteDesktopWorker });
    try {
      runtime.start();
      sockets[0]!.open();
      expect(JSON.parse(sockets[0]!.sent[0]!).activeRemoteDesktopRoutes).toEqual([activeRoute]);
      sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack', serverTime: Date.now() }));
      await vi.waitFor(() => expect(remoteDesktopWorker.onDaemonReconnected).toHaveBeenCalledTimes(1));

      // Drop transport -> triggers bounded disconnect handler, not close()
      sockets[0]!.close();
      expect(remoteDesktopWorker.onDaemonDisconnected).toHaveBeenCalledTimes(1);
      expect(remoteDesktopWorker.close).not.toHaveBeenCalled();

      // Wait for reconnect socket & verify auth carries live route summary and ack notifies reconnected
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2));
      sockets[1]!.open();
      expect(JSON.parse(sockets[1]!.sent[0]!).activeRemoteDesktopRoutes).toEqual([activeRoute]);
      sockets[1]!.emit('message', JSON.stringify({ type: 'heartbeat_ack', serverTime: Date.now() }));
      await vi.waitFor(() => expect(remoteDesktopWorker.onDaemonReconnected).toHaveBeenCalledTimes(2));
    } finally {
      runtime.stop();
    }
  });

  it('defers daemon.upgrade while RD session is in pre-peerConnected tracked state and automatically upgrades after TERMINAL closes last session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-rd-runtime-upgrade-'));
    temporaryDirs.push(dir);
    const workerPath = join(dir, 'imcodes-linux-remote-desktop-worker');
    const terminalTriggerPath = join(dir, 'emit-terminal');
    const requestId = 'request_pre_peer_1';
    const sessionId = 'session_pre_peer_1';
    const capability = 'u'.repeat(43);
    const terminalLine = JSON.stringify({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId,
      sessionId,
      capability,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
    });
    await writeFile(workerPath, [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'process.stdin.resume();',
      `const trigger = ${JSON.stringify(terminalTriggerPath)};`,
      `const line = ${JSON.stringify(terminalLine)};`,
      'const timer = setInterval(() => {',
      '  if (fs.existsSync(trigger)) {',
      '    try { fs.unlinkSync(trigger); } catch {}',
      '    process.stdout.write(line + "\\n");',
      '    clearInterval(timer);',
      '  }',
      '}, 20);',
    ].join('\n'));
    await chmod(workerPath, 0o755);

    const sockets: MockSocket[] = [];
    const startSelfUpgrade = vi.fn(async () => ({
      ok: true as const, targetVersion: '2026.9.9999', artifactSha256: 'e'.repeat(64),
    }));
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const sock = new MockSocket();
      sockets.push(sock);
      queueMicrotask(() => sock.open());
      return sock;
    }, {
      platform: 'linux',
      arch: 'x64',
      linuxRemoteDesktopWorker: {
        workerPath,
        checkLibraries: () => true,
      },
      linuxDesktop: {
        displayAvailable: () => true,
        provisionSupported: () => true,
        provision: vi.fn(),
        checkElevation: vi.fn(async () => true),
      },
      startSelfUpgrade,
    });
    try {
      runtime.start();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      const socket = sockets[0]!;
      await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(1));
      socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
      socket.emit('message', JSON.stringify({
        type: REMOTE_DESKTOP_MSG.PREPARE,
        requestId,
        sessionId,
        capability,
        expiresAt: Date.now() + 180_000,
        leaseExpiresAt: Date.now() + 45_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        iceServers: [],
      }));
      await new Promise<void>((resolve) => setTimeout(resolve, 40));

      // Before peerConnected (no STATUS received yet), upgrade must still be deferred!
      socket.emit('message', JSON.stringify({ type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE, targetVersion: '2026.9.9999' }));
      await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual(expect.objectContaining({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      })), { timeout: 3_000 });
      expect(startSelfUpgrade).not.toHaveBeenCalled();

      // Worker disconnects last RD session via TERMINAL -> triggers deferred upgrade check automatically
      await writeFile(terminalTriggerPath, 'go');
      await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledOnce(), { timeout: 3_000 });
    } finally {
      runtime.stop();
    }
  });

  it('aborts self-upgrade handoff via canHandoff if remote desktop becomes active mid-download, emits SESSION_BUSY, and replays on disconnect', async () => {
    const socket = new MockSocket();
    let rdActive = false;
    let releaseDownload!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let resolveDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      resolveDownload = resolve;
    });
    let firstAttempt = true;
    const startSelfUpgrade = vi.fn(async (_cred, targetVersion, deps) => {
      if (firstAttempt) {
        firstAttempt = false;
        releaseDownload();
        await downloadGate;
        if (deps?.canHandoff && !deps.canHandoff()) {
          return { ok: false as const, deferred: true, reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY, targetVersion };
        }
      }
      return { ok: true as const, targetVersion, artifactSha256: 'f'.repeat(64) };
    });
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      activeConnections: vi.fn(() => rdActive ? [{}] : []),
      handle: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-toctou',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'win32',
      arch: 'x64',
      remoteDesktopWorker,
      startSelfUpgrade,
    });
    runtime.start();
    socket.open();

    socket.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      targetVersion: '2026.9.9999',
    }));
    await downloadStarted;
    rdActive = true; // RD connects while download is in flight
    resolveDownload();

    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      targetVersion: '2026.9.9999',
    }));
    expect(socket.sent.map(JSON.parse).some((f) => f.type === DAEMON_MSG.UPGRADING)).toBe(false);

    // RD ends -> deferred upgrade replays cleanly!
    rdActive = false;
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(startSelfUpgrade).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(socket.sent.map(JSON.parse)).toContainEqual(expect.objectContaining({
      type: DAEMON_MSG.UPGRADING,
      targetVersion: '2026.9.9999',
    })));
    runtime.stop();
  });

  it('refuses Linux desktop provision while remote desktop is busy and skips reload/startup if RD becomes busy during provision', async () => {
    const socket = new MockSocket();
    let rdActive = true;
    let displayAvailable = false;
    let finishProvision!: () => void;
    const provisionGate = new Promise<void>((r) => { finishProvision = r; });
    const provision = vi.fn(async () => {
      await provisionGate;
      displayAvailable = true;
      return { ok: true as const, user: 'imcodes-desktop' };
    });
    const reloadFromDisk = vi.fn(() => true);
    const remoteDesktopWorker = {
      available: vi.fn(() => true),
      librariesAvailable: vi.fn(() => true),
      reloadFromDisk,
      activeConnections: vi.fn(() => rdActive ? [{}] : []),
      handle: vi.fn(async () => false),
      close: vi.fn(),
    };
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-linux-prov',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'linux',
      arch: 'x64',
      remoteDesktopWorker,
      linuxDesktop: {
        displayAvailable: () => displayAvailable,
        provisionSupported: () => true,
        provision,
        checkElevation: vi.fn(async () => true),
      },
    });
    try {
      runtime.start();
      socket.open();

      // 1) Busy at entry -> refuses provisionLinuxDesktop
      socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
      await new Promise((r) => setTimeout(r, 30));
      expect(provision).not.toHaveBeenCalled();

      // 2) Idle at entry, becomes busy during await provision() -> skips reloadFromDisk
      expect(socket.readyState).toBe(1);
      rdActive = false;
      socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
      await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      rdActive = true;
      finishProvision();
      await new Promise((r) => setTimeout(r, 40));
      expect(reloadFromDisk).not.toHaveBeenCalled();
    } finally {
      finishProvision();
      runtime.stop();
    }
  });
});
