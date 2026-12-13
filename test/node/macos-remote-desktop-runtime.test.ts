import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  type RemoteDesktopDaemonCommand,
} from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
  REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
  REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  REMOTE_DESKTOP_LOCK_SCREEN_CAPABILITY,
} from '../../shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import type { VerifiedMacosRemoteDesktopArtifact } from '../../src/node/macos-remote-desktop-artifact.js';
import type { MacosRemoteDesktopIpcServerOptions } from '../../src/node/macos-remote-desktop-ipc-server.js';
import type {
  MacosRemoteDesktopLaunchAgentSupervisorDependencies,
} from '../../src/node/macos-remote-desktop-launch-agent.js';
import {
  createControlledNodeRuntime,
  createPlatformRemoteDesktopWorkerHost,
  translateServerDeadlines,
} from '../../src/node/runtime.js';
import { ServerClockEstimator } from '../../shared/clock-sync.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '../../shared/controlled-node-auto-unlock.js';
import { REMOTE_DESKTOP_INSTALL_MSG, REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY } from '../../shared/remote-desktop-install.js';
import { CONTROLLED_NODE_WORKER_REFRESH_MSG } from '../../shared/controlled-node-worker-refresh.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import type { AuthenticatedWebSocketLike } from '../../src/transport/authenticated-websocket.js';

const USER = {
  name: 'desktop-user', uid: 501, gid: 20,
  home: '/Users/desktop-user', tempDir: '/private/var/folders/test/T/',
} as const;
const TEAM_ID = 'ABCDE12345';
const BUNDLE_ID = 'cc.imcodes.node.remote-desktop-agent';
const WORKER_BUNDLE_ID = 'cc.imcodes.node.remote-desktop-worker';
const WORKER_REQUIREMENT = `identifier "${WORKER_BUNDLE_ID}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = ${TEAM_ID}`;
const REQUIREMENT = `identifier "${BUNDLE_ID}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = ${TEAM_ID}`;

class MockSocket extends EventEmitter implements AuthenticatedWebSocketLike {
  readyState = 0;
  sent: string[] = [];
  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = 3; this.emit('close'); }
  open(): void { this.readyState = 1; this.emit('open'); }
}

/** The auth frame's own `capabilities`, which is the only thing the server ever reads. */
function authCapabilities(socket: MockSocket): string[] {
  const auth = socket.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'auth');
  return (auth?.capabilities ?? []) as string[];
}

function verifiedArtifact(): VerifiedMacosRemoteDesktopArtifact {
  return {
    artifactDirectory: '/verified/release',
    manifestPath: '/verified/release/imcodes-remote-desktop.manifest.json',
    setSha256: 'a'.repeat(64),
    components: {
      worker: {
        kind: 'worker',
        executablePath: '/verified/release/imcodes-remote-desktop-worker',
        fileName: 'imcodes-remote-desktop-worker',
        size: 1,
        sha256: 'c'.repeat(64),
        bundleIdentifier: WORKER_BUNDLE_ID,
        designatedRequirement: WORKER_REQUIREMENT,
      } as never,
      disclosure: {} as never,
      launchAgent: {
        kind: 'launchAgent',
        executablePath: '/verified/release/imcodes-remote-desktop-launch-agent',
        fileName: 'imcodes-remote-desktop-launch-agent',
        size: 1,
        sha256: 'b'.repeat(64),
        bundleIdentifier: BUNDLE_ID,
        designatedRequirement: REQUIREMENT,
      },
    },
    manifest: {
      os: 'darwin',
      arch: 'arm64',
      codeSignature: {
        teamId: TEAM_ID,
        bundles: {
          // The per-user worker is the IPC peer, so its identity is required.
          worker: {
            bundleIdentifier: WORKER_BUNDLE_ID,
            designatedRequirement: WORKER_REQUIREMENT,
            hardenedRuntime: true,
          },
          disclosure: {} as never,
          launchAgent: {
            bundleIdentifier: BUNDLE_ID,
            designatedRequirement: REQUIREMENT,
            hardenedRuntime: true,
          },
        },
      },
    } as never,
  };
}

function macosRuntimeOptions(
  sent: RemoteDesktopDaemonCommand[],
  readiness: { disclosure: boolean; accessibility: boolean },
  errors: unknown[] = [],
) {
  let serverOptions: MacosRemoteDesktopIpcServerOptions | null = null;
  const launch = {
    workerGeneration: 1,
    challenge: 'A'.repeat(43),
    socketPath: '/private/var/run/imcodes/501/remote-desktop.sock',
  } as const;
  return {
    resolveVerifiedArtifact: async () => verifiedArtifact(),
    capturePrivacy: true,
    resolveUserSession: async () => USER,
    inspectReadiness: async () => ({
      screenRecording: true,
      encoder: true,
      accessibility: readiness.accessibility,
      clipboard: true,
      disclosure: readiness.disclosure,
    }),
    inspectPeerUid: async (_socket: Socket) => USER.uid,
    verifyPeerCodeIdentity: async (_socket: Socket, expected: {
      bundleIdentifier: string;
      teamId: string;
      designatedRequirement: string;
    }) => expected,
    createIpcServer: (options: MacosRemoteDesktopIpcServerOptions) => {
      serverOptions = options;
      return {
        start: async () => launch,
        sendCommand: async (command: RemoteDesktopDaemonCommand) => { sent.push(command); },
        stop: async () => undefined,
      };
    },
    createLaunchAgentSupervisor: (
      dependencies: MacosRemoteDesktopLaunchAgentSupervisorDependencies,
    ) => ({
      start: async () => {
        dependencies.markAuthorityUnavailable('start');
        const active = dependencies.beginIpcLaunch();
        queueMicrotask(() => serverOptions?.onPeerAuthenticated?.(active));
        return {
          user: USER,
          workerGeneration: active.workerGeneration,
          serviceTarget: 'gui/501/cc.imcodes.node.remote-desktop',
          socketPath: active.socketPath,
        };
      },
      stop: async () => undefined,
    }),
    onBackgroundError: (error: unknown) => errors.push(error),
  };
}

describe('macOS controlled-node remote-desktop runtime', () => {
  it('never falls back to the Windows host without native macOS verification seams', () => {
    const selected = createPlatformRemoteDesktopWorkerHost({
      platform: 'darwin',
      arch: 'arm64',
      onMessage: () => undefined,
    });
    expect(selected.startup).toBeUndefined();
    expect(selected.worker.available()).toBe(false);
    expect(selected.worker.sessionCapabilities?.()).toEqual([]);
    expect('applyAutoUnlockSecret' in selected.worker).toBe(false);
  });

  it('waits for verified IPC readiness before advertising the macOS profile', async () => {
    const socket = new MockSocket();
    const createSocket = vi.fn(() => socket);
    const sent: RemoteDesktopDaemonCommand[] = [];
    const errors: unknown[] = [];
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'CONTROLLED_NODE_SECRET',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, createSocket, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: macosRuntimeOptions(sent, {
        disclosure: true,
        accessibility: true,
      }, errors),
    });

    runtime.start();
    expect(createSocket).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(createSocket).toHaveBeenCalledOnce());
    expect(errors).toEqual([]);
    socket.open();
    const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
    expect(advertised).toEqual(expect.arrayContaining([
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
    ]));
    expect(advertised).not.toContain(REMOTE_DESKTOP_CAPABILITY);
    // Control reaches the lock screen: the session survives the Mac locking.
    expect(advertised).toContain(REMOTE_DESKTOP_LOCK_SCREEN_CAPABILITY);
    // The macOS worker host implements the privacy frame channel and shields
    // every later route by default; the Windows-only signed shell stays out.
    expect(advertised).toContain(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY);
    expect(advertised).toContain(REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY);

    const prepare = {
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      routeGeneration: 11,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 3,
      iceServers: [],
    } as const;
    socket.emit('message', JSON.stringify(prepare));
    await vi.waitFor(() => expect(sent).toEqual([prepare]));
    expect(JSON.stringify(sent)).not.toContain('CONTROLLED_NODE_SECRET');
    runtime.stop();
  });

  it('never starts the previous release\'s components ahead of installing this one', async () => {
    // Node m3: right after an upgrade the store still selected the previous
    // release, the worker started from it before the new set was installed,
    // and that old worker served the first session -- a fixed crash came back
    // once per upgrade.
    const socket = new MockSocket();
    const createSocket = vi.fn(() => socket);
    const options = macosRuntimeOptions([], { disclosure: true, accessibility: true });
    let launchAgentStarts = 0;
    const createSupervisor = options.createLaunchAgentSupervisor;
    options.createLaunchAgentSupervisor = (dependencies) => {
      const supervisor = createSupervisor(dependencies);
      return {
        ...supervisor,
        start: async () => {
          launchAgentStarts += 1;
          return supervisor.start();
        },
      };
    };
    let installedForThisRelease = false;
    const install = vi.fn(async () => {
      installedForThisRelease = true;
      return true;
    });
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, createSocket, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => installedForThisRelease,
      installMacosRemoteDesktopComponents: install,
      macosRemoteDesktopWorker: options,
    });

    runtime.start();
    await vi.waitFor(() => expect(createSocket).toHaveBeenCalledOnce());
    expect(launchAgentStarts).toBe(0);

    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    // What was just installed is what starts.
    await vi.waitFor(() => expect(launchAgentStarts).toBe(1));
    runtime.stop();
  });

  it('advertises no macOS route when local disclosure is unavailable', async () => {
    const socket = new MockSocket();
    const createSocket = vi.fn(() => socket);
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, createSocket, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: macosRuntimeOptions([], {
        disclosure: false,
        accessibility: true,
      }),
    });
    runtime.start();
    await vi.waitFor(() => expect(createSocket).toHaveBeenCalledOnce());
    socket.open();
    const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
    expect(advertised).not.toContain(REMOTE_DESKTOP_SESSION_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS);
    expect(advertised).not.toContain(REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY);
    runtime.stop();
  });

  it('advertises macOS auto unlock only with a host that can keep the secret', () => {
    for (const supportsAutoUnlock of [true, false]) {
      const socket = new MockSocket();
      const runtime = createControlledNodeRuntime({
        serverUrl: 'https://im.example',
        serverId: 'controlled-1',
        token: 'secret',
        nodeRole: NODE_ROLE.CONTROLLED,
      }, () => socket, {
        platform: 'darwin',
        arch: 'arm64',
        remoteDesktopWorker: {
          available: () => true,
          sessionCapabilities: () => [
            REMOTE_DESKTOP_SESSION_CAPABILITY,
            REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
            REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
            REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
          ],
          adapterCapabilities: () => [
            REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
            REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
            REMOTE_DESKTOP_INPUT_CAPABILITY,
          ],
          supportsAutoUnlock: () => supportsAutoUnlock,
          applyAutoUnlockSecret: async () => true,
          autoUnlockConfigured: async () => false,
          handle: async () => true,
          close: () => undefined,
        },
      });
      runtime.start();
      socket.open();
      const advertised = JSON.parse(socket.sent[0]!).capabilities as string[];
      if (supportsAutoUnlock) expect(advertised).toContain(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY);
      else expect(advertised).not.toContain(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY);
      runtime.stop();
    }
  });

  it('re-samples a narrowed macOS profile for the next WebSocket generation', async () => {
    const first = new MockSocket();
    const second = new MockSocket();
    const sockets = [first, second];
    let control = true;
    const onDaemonDisconnected = vi.fn();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, vi.fn(() => sockets.shift()!), {
      platform: 'darwin',
      arch: 'arm64',
      remoteDesktopWorker: {
        available: () => true,
        sessionCapabilities: () => [
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
          REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
          REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        ],
        adapterCapabilities: () => [
          REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
          REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
          ...(control ? [REMOTE_DESKTOP_INPUT_CAPABILITY] : []),
        ],
        handle: async () => true,
        onDaemonDisconnected,
        close: () => undefined,
      },
    });
    runtime.start();
    first.open();
    expect(JSON.parse(first.sent[0]!).capabilities).toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);

    control = false;
    first.close();
    expect(onDaemonDisconnected).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(second.listenerCount('open')).toBeGreaterThan(0), {
      timeout: 1_500,
    });
    second.open();
    const advertised = JSON.parse(second.sent[0]!).capabilities as string[];
    expect(advertised).toContain(REMOTE_DESKTOP_SESSION_CAPABILITY);
    expect(advertised).not.toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);
    runtime.stop();
  });

  it('stops proactively restarting a macOS worker once it has proven itself available, and starts it lazily for a real PREPARE', async () => {
    // Live evidence on node m3 (mac): every ~60-90s a brand new
    // aidesk-agent/worker/disclosure process chain appeared, each one
    // unconditionally claiming "1 viewing" the instant it started, with
    // nobody ever connecting. The worker's own generation was already fixed
    // not to respawn itself on a no-real-session disconnect (see
    // macos-remote-desktop-worker-host.test.ts); this proves the OTHER half:
    // the daemon's own heartbeat-driven keepalive must not bring an idle,
    // already-proven-healthy worker back up on its own, while a REAL PREPARE
    // still starts it (lazily, on demand) rather than failing worker_failed.
    // A GENUINE capability change (e.g. component set install/uninstall) is
    // only ever seen by the server through a fresh auth frame, and still
    // opens a new socket -- exactly like "tells the server once installed
    // components change what the node can do" above. What must NOT open one
    // is this worker's own routine generation turnover: once proven
    // available, `ready`/`installable` fall back to the last proven session
    // capabilities for exactly this gap (see runtime.ts's own
    // macosRemoteDesktopProvenSessionCapabilities), so nothing the server
    // reads actually changes and this machine never flashes "please install
    // remote desktop" between one generation closing and the next
    // authenticating -- confirmed live on two real, fully-installed,
    // actively-used machines (m3, mini-2) each doing exactly that, every
    // ~60s, before this fix.
    const sockets: MockSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new MockSocket();
      sockets.push(socket);
      return socket;
    });
    let serverOptions: MacosRemoteDesktopIpcServerOptions | null = null;
    let workerGeneration = 0;
    let launchAgentStarts = 0;
    let now = Date.now();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, createSocket, {
      platform: 'darwin',
      arch: 'arm64',
      now: () => now,
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: {
        resolveVerifiedArtifact: async () => verifiedArtifact(),
        capturePrivacy: true,
        resolveUserSession: async () => USER,
        inspectReadiness: async () => ({
          screenRecording: true, encoder: true, accessibility: true, clipboard: true, disclosure: true,
        }),
        inspectPeerUid: async (_socket: Socket) => USER.uid,
        verifyPeerCodeIdentity: async (_socket: Socket, expected) => expected,
        createIpcServer: (options: MacosRemoteDesktopIpcServerOptions) => {
          serverOptions = options;
          return {
            start: async () => {
              workerGeneration += 1;
              return {
                workerGeneration,
                challenge: 'A'.repeat(43),
                socketPath: '/private/var/run/imcodes/501/remote-desktop.sock',
              };
            },
            sendCommand: async () => undefined,
            stop: async () => undefined,
          };
        },
        createLaunchAgentSupervisor: (
          dependencies: MacosRemoteDesktopLaunchAgentSupervisorDependencies,
        ) => ({
          start: async () => {
            launchAgentStarts += 1;
            dependencies.markAuthorityUnavailable('start');
            const active = dependencies.beginIpcLaunch();
            queueMicrotask(() => serverOptions?.onPeerAuthenticated?.(active));
            return {
              user: USER,
              workerGeneration: active.workerGeneration,
              serviceTarget: 'gui/501/cc.imcodes.node.remote-desktop',
              socketPath: active.socketPath,
            };
          },
          stop: async () => undefined,
        }),
      },
    });
    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.open();

    // The initial connect starts the worker once and it authenticates.
    await vi.waitFor(() => expect(launchAgentStarts).toBe(1));
    const readyCapabilities = authCapabilities(sockets[0]!);
    expect(readyCapabilities).toContain(REMOTE_DESKTOP_SESSION_CAPABILITY);
    expect(readyCapabilities).not.toContain(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY);

    // Nothing real ever asked for it. Its own "connection_never_established"
    // watchdog closes it with zero tracked authorities -- an authenticated
    // peer disconnecting with no real session in progress. This is the
    // ORDINARY, expected gap the fix is about: no second socket, and the
    // capabilities the server already has on file are still accurate --
    // still ready, still not "please install" -- even though no worker
    // process is live right now.
    serverOptions?.onDisconnect?.('peer_disconnected');
    // Longer than AuthenticatedWebSocketClient's own 500ms initial reconnect
    // backoff (src/transport/authenticated-websocket.ts), so this genuinely
    // proves no reconnect was even scheduled -- not just that one hadn't
    // fired yet.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(sockets).toHaveLength(1);
    const duringGapCapabilities = authCapabilities(sockets[0]!);
    expect(duringGapCapabilities).toContain(REMOTE_DESKTOP_SESSION_CAPABILITY);
    expect(duringGapCapabilities).not.toContain(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY);

    now += 31_000; // past the 30s heartbeat retry throttle
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Proven healthy once already: the heartbeat must not keep respawning it
    // purely to idle again -- that is the endless "1 viewing" flash. Still
    // one socket, still one launch: nothing restarted.
    expect(launchAgentStarts).toBe(1);
    expect(sockets).toHaveLength(1);

    // A real PREPARE is real demand arriving right now: it must still start
    // the worker lazily rather than leave the feature silently unavailable.
    const prepare = {
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      routeGeneration: 11,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 3,
      iceServers: [],
    } as const;
    sockets[0]!.emit('message', JSON.stringify(prepare));
    await vi.waitFor(() => expect(launchAgentStarts).toBe(2));
    runtime.stop();
  });

  it('holds a reconnect\'s offer and ICE behind its PREPARE while the replacement worker starts', async () => {
    // Live evidence on node mini-2: a reconnect sent within a couple of
    // seconds of a stop always failed twice before it connected. Its PREPARE
    // waited here for the replacement worker, while its OFFER and ICE -- sent
    // by the Server right behind it -- were dispatched meanwhile, found no
    // live session and were answered worker_failed, which ended the
    // browser's attempt. The PREPARE then still reached the new worker and
    // left it holding a session nobody would ever offer to.
    const sockets: MockSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new MockSocket();
      sockets.push(socket);
      return socket;
    });
    let serverOptions: MacosRemoteDesktopIpcServerOptions | null = null;
    let workerGeneration = 0;
    let launchAgentStarts = 0;
    let authenticateReplacement: (() => void) | null = null;
    const commands: RemoteDesktopDaemonCommand[] = [];
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, createSocket, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: {
        resolveVerifiedArtifact: async () => verifiedArtifact(),
        capturePrivacy: true,
        resolveUserSession: async () => USER,
        inspectReadiness: async () => ({
          screenRecording: true, encoder: true, accessibility: true, clipboard: true, disclosure: true,
        }),
        inspectPeerUid: async (_socket: Socket) => USER.uid,
        verifyPeerCodeIdentity: async (_socket: Socket, expected) => expected,
        createIpcServer: (options: MacosRemoteDesktopIpcServerOptions) => {
          serverOptions = options;
          return {
            start: async () => {
              workerGeneration += 1;
              return {
                workerGeneration,
                challenge: 'A'.repeat(43),
                socketPath: '/private/var/run/imcodes/501/remote-desktop.sock',
              };
            },
            sendCommand: async (command: RemoteDesktopDaemonCommand) => { commands.push(command); },
            stop: async () => undefined,
          };
        },
        createLaunchAgentSupervisor: (
          dependencies: MacosRemoteDesktopLaunchAgentSupervisorDependencies,
        ) => ({
          start: async () => {
            launchAgentStarts += 1;
            dependencies.markAuthorityUnavailable('start');
            const active = dependencies.beginIpcLaunch();
            const authenticate = (): void => { serverOptions?.onPeerAuthenticated?.(active); };
            // The first worker comes up at once; its replacement is still
            // launching when the reconnect's commands arrive.
            if (launchAgentStarts === 1) queueMicrotask(authenticate);
            else authenticateReplacement = authenticate;
            return {
              user: USER,
              workerGeneration: active.workerGeneration,
              serviceTarget: 'gui/501/cc.imcodes.node.remote-desktop',
              socketPath: active.socketPath,
            };
          },
          stop: async () => undefined,
        }),
      },
    });
    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0]!;
    socket.open();
    await vi.waitFor(() => expect(authCapabilities(socket)).toContain(REMOTE_DESKTOP_SESSION_CAPABILITY));

    // The previous worker is gone and no replacement is up yet.
    serverOptions!.onDisconnect?.('peer_disconnected');

    const route = {
      requestId: 'request_12345678',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
    } as const;
    const prepare = {
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...route,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 15_000,
      daemonGeneration: 7,
      routeGeneration: 11,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 3,
      iceServers: [],
    } as const;
    socket.emit('message', JSON.stringify(prepare));
    socket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_MSG.OFFER, ...route, sdp: 'v=0' }));
    socket.emit('message', JSON.stringify({
      type: REMOTE_DESKTOP_MSG.ICE, ...route, candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', mid: '0',
    }));
    await vi.waitFor(() => expect(authenticateReplacement).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const terminals = (): unknown[] => socket.sent
      .map((frame) => JSON.parse(frame) as { type?: unknown })
      .filter((frame) => frame.type === REMOTE_DESKTOP_MSG.TERMINAL);
    expect(terminals()).toEqual([]);
    expect(commands).toEqual([]);

    authenticateReplacement!();
    await vi.waitFor(() => expect(commands.map((command) => command.type)).toEqual([
      REMOTE_DESKTOP_MSG.PREPARE,
      REMOTE_DESKTOP_MSG.OFFER,
      REMOTE_DESKTOP_MSG.ICE,
    ]));
    expect(terminals()).toEqual([]);
    runtime.stop();
  });

  it('never claims ready for a machine that has not actually proven itself, even once the store reports it installed', async () => {
    // The fallback above must only ever widen an already-PROVEN machine. A
    // node whose worker has never once actually connected successfully --
    // whether genuinely never installed, or claiming installed but broken --
    // has no proven session capabilities to fall back to, and so must keep
    // reporting exactly what it could before this fix: installable, not
    // ready. `macosRemoteDesktopComponentsInstalled` alone is deliberately
    // NOT sufficient on its own; this proves the cache-emptiness guard.
    const socket = new MockSocket();
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => socket, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => true,
      // No macosRemoteDesktopWorker: the worker can never actually connect,
      // so it can never become proven, no matter what the store reports.
    });
    runtime.start();
    socket.open();
    socket.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const capabilities = authCapabilities(socket);
    expect(capabilities).toContain(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY);
    expect(capabilities).not.toContain(REMOTE_DESKTOP_SESSION_CAPABILITY);
    runtime.stop();
  });

  it('falls back to starting verified installed components when a new release fails notarization, republishes capabilities, and still retries upgrade later', async () => {
    const sockets: MockSocket[] = [];
    const options = macosRuntimeOptions([], { disclosure: true, accessibility: true });
    let launchAgentStarts = 0;
    const createSupervisor = options.createLaunchAgentSupervisor;
    options.createLaunchAgentSupervisor = (dependencies) => {
      const supervisor = createSupervisor(dependencies);
      return {
        ...supervisor,
        start: async () => {
          launchAgentStarts += 1;
          return supervisor.start();
        },
      };
    };
    let now = 1_000_000;
    let notarizationFixed = false;
    let installedForThisRelease = false;
    const install = vi.fn(async () => {
      if (!notarizationFixed) {
        throw new Error('macos_remote_desktop_artifact_notarization_rejected');
      }
      installedForThisRelease = true;
      return true;
    });

    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const socket = new MockSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket;
    }, {
      platform: 'darwin',
      arch: 'arm64',
      now: () => now,
      macosRemoteDesktopComponentsInstalled: async () => installedForThisRelease,
      installMacosRemoteDesktopComponents: install,
      macosRemoteDesktopWorker: options,
    });

    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    // Upgrade-first ordering preserved: startup skips the older worker before attempting install.
    expect(launchAgentStarts).toBe(0);
    expect(authCapabilities(sockets[0]!)).toContain(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY);

    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    // Truthful FAILED status emitted for the notarization rejection.
    await vi.waitFor(() => {
      const statuses = sockets[0]!.sent
        .map((raw) => JSON.parse(raw))
        .filter((frame) => frame.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.at(-1)).toEqual(expect.objectContaining({
        phase: 'failed',
        reason: 'macos_remote_desktop_artifact_notarization_rejected',
      }));
    });
    // Verified existing components started as fallback and capabilities republished without installable flag.
    await vi.waitFor(() => expect(launchAgentStarts).toBe(1));
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    await vi.waitFor(() => expect(authCapabilities(sockets.at(-1)!)).toContain(REMOTE_DESKTOP_SESSION_CAPABILITY));
    expect(authCapabilities(sockets.at(-1)!)).not.toContain(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY);

    // Next retry window while worker is already available: failure must NOT restart the running worker.
    now += 5 * 60_000 + 1_000;
    sockets.at(-1)!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    expect(launchAgentStarts).toBe(1);

    // Once notarization succeeds in the next retry window, the upgrade proceeds normally.
    notarizationFixed = true;
    now += 5 * 60_000 + 1_000;
    sockets.at(-1)!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => {
      const statuses = sockets.at(-1)!.sent
        .map((raw) => JSON.parse(raw))
        .filter((frame) => frame.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS);
      expect(statuses.at(-1)).toEqual(expect.objectContaining({ phase: 'succeeded' }));
    });
    runtime.stop();
  });

  it('reads daemonFullDiskAccess from readDaemonFullDiskAccess rather than controlled-node probeFullDiskAccess', async () => {
    let daemonFda: 'granted' | 'denied' | 'unknown' = 'denied';
    const sockets: MockSocket[] = [];
    const options = macosRuntimeOptions(
      [REMOTE_DESKTOP_CAPTURE_CAPABILITY.SCREEN, REMOTE_DESKTOP_ENCODER_CAPABILITY.VIDEOTOOLBOX, REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS],
      { screenRecording: true, encoder: true, accessibility: true, clipboard: false, disclosure: true },
    );
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-extras-fda-split',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const socket = new MockSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket;
    }, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: options,
      readDaemonFullDiskAccess: async () => daemonFda,
    });
    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.remoteDesktopLocalExtras().daemonFullDiskAccess).toBe('denied'));
    expect(['unknown', 'granted', 'denied']).toContain(runtime.remoteDesktopLocalExtras().permissions?.fullDiskAccess);
    runtime.stop();
  });

  it('reports real macOS accessibility denied (VIEW profile / readiness) and cached FDA probe states via remoteDesktopLocalExtras', async () => {
    let now = 10_000;
    let probeCalls = 0;
    let nextFda: 'granted' | 'denied' = 'denied';
    let nextDaemonFda: 'granted' | 'denied' = 'denied';
    const options = macosRuntimeOptions(
      [REMOTE_DESKTOP_CAPTURE_CAPABILITY.SCREEN, REMOTE_DESKTOP_ENCODER_CAPABILITY.VIDEOTOOLBOX, REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS],
      { screenRecording: true, encoder: true, accessibility: false, clipboard: false, disclosure: true },
    );
    const sockets: MockSocket[] = [];
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-extras-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const socket = new MockSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket;
    }, {
      platform: 'darwin',
      arch: 'arm64',
      now: () => now,
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: options,
      probeMacosPermissions: async () => {
        probeCalls += 1;
        return { fullDiskAccess: nextFda, daemonFullDiskAccess: nextDaemonFda };
      },
    });
    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(probeCalls).toBe(1));
    const initial = runtime.remoteDesktopLocalExtras();
    expect(initial.permissions).toEqual({
      screenRecording: 'granted',
      accessibility: 'denied',
      fullDiskAccess: 'denied',
    });
    expect(initial.daemonFullDiskAccess).toBe('denied');
    // Cached within 4s window.
    expect(runtime.remoteDesktopLocalExtras().permissions?.fullDiskAccess).toBe('denied');
    expect(probeCalls).toBe(1);

    // Advance past 4s missing TTL -> next poll refreshes FDA asynchronously.
    now += 5_000;
    nextFda = 'granted';
    nextDaemonFda = 'granted';
    runtime.remoteDesktopLocalExtras();
    await vi.waitFor(() => expect(probeCalls).toBe(2));
    expect(runtime.remoteDesktopLocalExtras().permissions?.fullDiskAccess).toBe('granted');
    expect(runtime.remoteDesktopLocalExtras().daemonFullDiskAccess).toBe('granted');
    runtime.stop();
  });

  it('restarts verified fallback components on explicit force request when worker is down, while truly uninstalled Macs stay installable on failure', async () => {
    const sockets: MockSocket[] = [];
    const options = macosRuntimeOptions([], { disclosure: true, accessibility: true });
    let launchAgentStarts = 0;
    let capturedServerOptions: MacosRemoteDesktopIpcServerOptions | null = null;
    let supervisorStop: (() => Promise<void>) | null = null;
    const createIpc = options.createIpcServer;
    options.createIpcServer = (ipcOpts) => {
      capturedServerOptions = ipcOpts;
      return createIpc(ipcOpts);
    };
    const createSupervisor = options.createLaunchAgentSupervisor;
    options.createLaunchAgentSupervisor = (dependencies) => {
      const supervisor = createSupervisor(dependencies);
      supervisorStop = () => {
        capturedServerOptions?.onDisconnect?.('peer_disconnected');
        return supervisor.stop();
      };
      return {
        ...supervisor,
        start: async () => {
          launchAgentStarts += 1;
          return supervisor.start();
        },
      };
    };
    let hasArtifact = true;
    options.resolveVerifiedArtifact = async () => (hasArtifact ? verifiedArtifact() : null);

    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-1',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const socket = new MockSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket;
    }, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => false,
      installMacosRemoteDesktopComponents: async () => false,
      macosRemoteDesktopWorker: options,
    });

    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(sockets[0]!.readyState).toBe(1));
    sockets[0]!.emit('message', JSON.stringify({ type: 'heartbeat_ack' }));
    await vi.waitFor(() => expect(launchAgentStarts).toBe(1));
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    await vi.waitFor(() => expect(sockets.at(-1)!.readyState).toBe(1));

    // Simulate worker going idle/down, then explicit manual refresh request (`force = true`).
    await (supervisorStop as (() => Promise<void>) | null)?.();
    sockets.at(-1)!.emit('message', JSON.stringify({ type: CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST }));
    await vi.waitFor(() => expect(launchAgentStarts).toBe(2));

    // Truly uninstalled Mac (no verified artifact): install failure must NOT start worker or hide installable.
    hasArtifact = false;
    await (supervisorStop as (() => Promise<void>) | null)?.();
    const freshSocket = new MockSocket();
    const createFreshSocket = vi.fn(() => freshSocket);
    let freshStarts = 0;
    const freshOptions = macosRuntimeOptions([], { disclosure: true, accessibility: true });
    const freshCreateSupervisor = freshOptions.createLaunchAgentSupervisor;
    freshOptions.createLaunchAgentSupervisor = (dependencies) => {
      const supervisor = freshCreateSupervisor(dependencies);
      return {
        ...supervisor,
        start: async () => {
          freshStarts += 1;
          return supervisor.start();
        },
      };
    };
    freshOptions.resolveVerifiedArtifact = async () => null;
    const freshRuntime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-fresh',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, createFreshSocket, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => false,
      installMacosRemoteDesktopComponents: async () => {
        throw new Error('macos_remote_desktop_artifact_notarization_rejected');
      },
      macosRemoteDesktopWorker: freshOptions,
    });
    freshRuntime.start();
    await vi.waitFor(() => expect(createFreshSocket).toHaveBeenCalledOnce());
    freshSocket.open();
    freshSocket.emit('message', JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    expect(freshStarts).toBe(0);
    expect(authCapabilities(freshSocket)).toContain(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY);

    freshRuntime.stop();
    runtime.stop();
  });

  it('keeps View capabilities advertised while slow readiness probe is in flight, and flips runtime extras permissions to unknown once probe times out/fails unverified', async () => {
    let callCount = 0;
    let resolveSlow!: (r: { screenRecording: boolean; encoder: boolean; accessibility: boolean; clipboard: boolean; disclosure: boolean }) => void;
    const options = macosRuntimeOptions(
      [REMOTE_DESKTOP_CAPTURE_CAPABILITY.SCREEN, REMOTE_DESKTOP_ENCODER_CAPABILITY.VIDEOTOOLBOX, REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS],
      { screenRecording: true, encoder: true, accessibility: false, clipboard: false, disclosure: true },
    );
    options.readinessPollMs = 100;
    options.inspectReadiness = async () => {
      callCount += 1;
      if (callCount === 1) {
        return { screenRecording: true, encoder: true, accessibility: false, clipboard: false, disclosure: true };
      }
      return await new Promise((resolve) => {
        resolveSlow = resolve;
      });
    };
    const sockets: MockSocket[] = [];
    const runtime = createControlledNodeRuntime({
      serverUrl: 'https://im.example',
      serverId: 'controlled-view-unknown',
      token: 'secret',
      nodeRole: NODE_ROLE.CONTROLLED,
    }, () => {
      const socket = new MockSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket;
    }, {
      platform: 'darwin',
      arch: 'arm64',
      macosRemoteDesktopComponentsInstalled: async () => true,
      macosRemoteDesktopWorker: options,
    });
    runtime.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.remoteDesktopLocalExtras().permissions).toEqual({
      screenRecording: 'granted',
      accessibility: 'denied',
      fullDiskAccess: expect.any(String),
    }));

    // Wait for readinessPollMs to kick off probe #2 (in-flight): still retains last trusted View sample!
    await vi.waitFor(() => expect(callCount).toBe(2), { timeout: 2_000 });
    expect(runtime.remoteDesktopLocalExtras().permissions?.screenRecording).toBe('granted');
    expect(runtime.remoteDesktopLocalExtras().permissions?.accessibility).toBe('denied');

    // Probe #2 finishes as unverified timeout/error -> localPermissionReadiness becomes null and extras MUST say unknown (not infer View granted/denied from capabilities).
    const { markMacosReadinessUnverified } = await import('../../src/node/macos-remote-desktop-readiness.js');
    resolveSlow(markMacosReadinessUnverified({
      screenRecording: false,
      encoder: false,
      accessibility: false,
      clipboard: false,
      disclosure: false,
    }));
    await vi.waitFor(() => {
      const perms = runtime.remoteDesktopLocalExtras().permissions;
      expect(perms?.screenRecording).toBe('unknown');
      expect(perms?.accessibility).toBe('unknown');
    }, { timeout: 2_000 });
    runtime.stop();
  });
});

describe('translateServerDeadlines', () => {
  it('leaves messages untouched before the clock is synchronized', () => {
    const message = { type: 'x', expiresAt: 5_000_000, leaseExpiresAt: 6_000_000 };
    expect(translateServerDeadlines(message, new ServerClockEstimator())).toBe(message);
  });

  it('moves Server deadlines onto the local clock when the Mac is minutes behind', () => {
    const clock = new ServerClockEstimator();
    clock.addSample(1_000, 1_050 + 180_000, 1_100);
    const message = { type: 'x', expiresAt: 5_000_000, leaseExpiresAt: 6_000_000, other: 7 };
    const translated = translateServerDeadlines(message, clock);
    expect(translated).toEqual({ type: 'x', expiresAt: 4_820_000, leaseExpiresAt: 5_820_000, other: 7 });
    expect(message.expiresAt).toBe(5_000_000);
  });

  it('ignores absent or malformed deadline fields', () => {
    const clock = new ServerClockEstimator();
    clock.addSample(1_000, 1_050 + 1_000, 1_100);
    const message = { type: 'x', expiresAt: 'soon', leaseExpiresAt: -1 };
    expect(translateServerDeadlines(message, clock)).toBe(message);
  });
});
