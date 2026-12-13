import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
  REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
} from '../../shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_TERMINAL_REASON,
  type RemoteDesktopDaemonCommand,
  type RemoteDesktopDaemonMessage,
  type RemoteDesktopPrepare,
} from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME,
  REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
  REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME,
  REMOTE_DESKTOP_MACOS_WORKER_ARTIFACT_KIND,
  REMOTE_DESKTOP_MACOS_WORKER_FILENAME,
  REMOTE_DESKTOP_MACOS_WORKER_MANIFEST_VERSION,
  REMOTE_DESKTOP_WORKER_IPC_VERSION,
  type RemoteDesktopMacosWorkerManifest,
} from '../../shared/remote-desktop-worker.js';
import type { VerifiedMacosRemoteDesktopArtifact } from '../../src/node/macos-remote-desktop-artifact.js';
import { markMacosReadinessUnverified } from '../../src/node/macos-remote-desktop-readiness.js';
import type {
  MacosRemoteDesktopIpcLaunch,
  MacosRemoteDesktopExpectedCodeIdentity,
  MacosRemoteDesktopIpcPrincipalBinding,
  MacosRemoteDesktopIpcSession,
} from '../../src/node/macos-remote-desktop-ipc.js';
import type { MacosRemoteDesktopIpcServerOptions } from '../../src/node/macos-remote-desktop-ipc-server.js';
import type { MacosRemoteDesktopIpcDisconnectReason } from '../../src/node/macos-remote-desktop-ipc-server.js';
import type {
  MacosRemoteDesktopLaunchAgentSnapshot,
  MacosRemoteDesktopLaunchAgentSupervisorDependencies,
  MacosRemoteDesktopLifecycleEvent,
  MacosRemoteDesktopLifecycleSource,
} from '../../src/node/macos-remote-desktop-launch-agent.js';
import { MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_IDENTITY } from '../../src/node/macos-user-session.js';
import {
  WORKER_PRIVACY_FRAME,
  parseWorkerPrivacyFrame,
  type WorkerPrivacyInboundFrame,
} from '../../src/node/remote-desktop-privacy-ipc.js';
import {
  MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON,
  MACOS_REMOTE_DESKTOP_HOST_CLEANUP_TIMEOUT_MS,
  MacosRemoteDesktopWorkerHost,
  type MacosRemoteDesktopWorkerHostOptions,
} from '../../src/node/macos-remote-desktop-worker-host.js';
import type {
  MacosRemoteDesktopGraphicalSessionAuthority,
  MacosUserSession,
} from '../../src/node/user-session-launcher.js';

const NOW = 1_800_000_000_000;
const TEAM_ID = 'ABCDE12345';
const REQUEST_ID = 'request_123456789';
const SESSION_ID = 'session_123456789';
const CAPABILITY = 'capability_12345678901234567890123456789012';
const USER: MacosUserSession = {
  name: 'desktop-user', uid: 501, gid: 20,
  home: '/Users/desktop-user', tempDir: '/private/var/folders/test/T/',
};
const LOGINWINDOW: MacosRemoteDesktopGraphicalSessionAuthority = Object.freeze({
  kind: 'loginwindow_bootstrap',
  sessionType: 'LoginWindow',
  uid: 88,
  auditSessionId: 100_004,
  pidVersion: 7,
});

function requirement(bundleIdentifier: string): string {
  return `identifier "${bundleIdentifier}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = ${TEAM_ID}`;
}

function artifact(): VerifiedMacosRemoteDesktopArtifact {
  const artifactDirectory = '/Library/Application Support/IM.codes/remote-desktop/release';
  const manifest: RemoteDesktopMacosWorkerManifest = {
    manifestVersion: REMOTE_DESKTOP_MACOS_WORKER_MANIFEST_VERSION,
    artifactKind: REMOTE_DESKTOP_MACOS_WORKER_ARTIFACT_KIND,
    workerVersion: '2026.8.5000',
    protocolVersion: 2,
    ipcVersion: REMOTE_DESKTOP_WORKER_IPC_VERSION,
    os: 'darwin', arch: 'arm64',
    components: {
      worker: { fileName: REMOTE_DESKTOP_MACOS_WORKER_FILENAME, size: 10, sha256: 'a'.repeat(64), notarization: { status: 'accepted', submissionId: '123e4567-e89b-42d3-a456-426614174000', ticketSha256: 'a'.repeat(64), stapled: true, stapleValidated: true } },
      launchAgent: { fileName: REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME, size: 11, sha256: 'b'.repeat(64), notarization: { status: 'accepted', submissionId: '123e4567-e89b-42d3-a456-426614174000', ticketSha256: 'b'.repeat(64), stapled: true, stapleValidated: true } },
      disclosure: { fileName: REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME, size: 12, sha256: 'c'.repeat(64), notarization: { status: 'accepted', submissionId: '123e4567-e89b-42d3-a456-426614174000', ticketSha256: 'c'.repeat(64), stapled: true, stapleValidated: true } },
    },
    libwebrtcRevision: 'branch-heads/7390@{#1}', minimumOsVersion: '12.3',
    codeSignature: {
      teamId: TEAM_ID,
      bundles: {
        worker: { bundleIdentifier: 'cc.imcodes.node.remote-desktop-worker', designatedRequirement: requirement('cc.imcodes.node.remote-desktop-worker'), hardenedRuntime: true },
        launchAgent: { bundleIdentifier: MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_IDENTITY.bundleIdentifier, designatedRequirement: requirement(MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_IDENTITY.bundleIdentifier), hardenedRuntime: true },
        disclosure: { bundleIdentifier: 'cc.imcodes.node.remote-desktop-disclosure', designatedRequirement: requirement('cc.imcodes.node.remote-desktop-disclosure'), hardenedRuntime: true },
      },
    },
    toolchain: { xcode: '16.4', macosSdk: '15.5', clang: '17.0.0' },
  };
  const component = (kind: 'worker' | 'launchAgent' | 'disclosure') => ({
    kind,
    executablePath: `${artifactDirectory}/${manifest.components[kind].fileName}`,
    fileName: manifest.components[kind].fileName,
    size: manifest.components[kind].size,
    sha256: manifest.components[kind].sha256,
    bundleIdentifier: manifest.codeSignature.bundles[kind].bundleIdentifier,
    designatedRequirement: manifest.codeSignature.bundles[kind].designatedRequirement,
  });
  return {
    artifactDirectory,
    manifestPath: `${artifactDirectory}/${REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME}`,
    manifest,
    components: { worker: component('worker'), launchAgent: component('launchAgent'), disclosure: component('disclosure') },
    setSha256: 'd'.repeat(64), releaseName: `sha256-${'d'.repeat(64)}`,
  };
}

function prepare(overrides: Partial<RemoteDesktopPrepare> = {}): RemoteDesktopPrepare {
  return {
    type: REMOTE_DESKTOP_MSG.PREPARE,
    requestId: REQUEST_ID, sessionId: SESSION_ID, capability: CAPABILITY,
    expiresAt: NOW + 120_000, leaseExpiresAt: NOW + 60_000,
    daemonGeneration: 7, routeGeneration: 11,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL, inputEpoch: 3,
    iceServers: [],
    ...overrides,
  };
}

class Lifecycle implements MacosRemoteDesktopLifecycleSource {
  private listener: ((event: MacosRemoteDesktopLifecycleEvent) => void) | null = null;
  subscribe(listener: (event: MacosRemoteDesktopLifecycleEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = null; };
  }
  active(): boolean { return this.listener !== null; }
  emit(event: MacosRemoteDesktopLifecycleEvent): void { this.listener?.(event); }
}

interface Harness {
  host: MacosRemoteDesktopWorkerHost;
  sent: RemoteDesktopDaemonCommand[];
  messages: RemoteDesktopDaemonMessage[];
  authenticate(
    overrides?: Partial<MacosRemoteDesktopIpcPrincipalBinding>,
    sessionOverrides?: Partial<MacosRemoteDesktopIpcSession>,
  ): boolean;
  workerMessage(message: RemoteDesktopDaemonMessage): void;
  disconnect(reason: MacosRemoteDesktopIpcDisconnectReason, error?: Error): void;
  lifecycle: Lifecycle;
  stopped: ReturnType<typeof vi.fn>;
  serverStarts: ReturnType<typeof vi.fn>;
  /** Everything written to the worker, in order: `command:<type>` or `privacy:<shield>`. */
  outbound: string[];
  privacyRequests: Array<{ requestId: number; shield: boolean; workerGeneration: number }>;
  privacyReply(
    requestId: number,
    reply: { shielded: boolean; inputReleased?: boolean; realFrameGeneration: number },
  ): void;
}

function harness(overrides: Partial<MacosRemoteDesktopWorkerHostOptions> = {}): Harness {
  const lifecycle = new Lifecycle();
  const sent: RemoteDesktopDaemonCommand[] = [];
  const messages: RemoteDesktopDaemonMessage[] = [];
  const outbound: string[] = [];
  const privacyRequests: Harness['privacyRequests'] = [];
  const stopped = vi.fn(async () => undefined);
  let serverOptions: MacosRemoteDesktopIpcServerOptions | null = null;
  let activeLaunch: MacosRemoteDesktopIpcLaunch | null = null;
  let workerGeneration = 0;
  const serverStarts = vi.fn(async () => {
    activeLaunch = {
      workerGeneration: ++workerGeneration,
      challenge: String.fromCharCode(64 + workerGeneration).repeat(43),
      socketPath: '/private/var/run/imcodes/501/remote-desktop.sock',
    };
    return activeLaunch;
  });
  const expectedPeer = (expected: MacosRemoteDesktopExpectedCodeIdentity) => ({
    bundleIdentifier: expected.bundleIdentifier,
    teamId: expected.teamId,
    designatedRequirement: expected.designatedRequirement,
  });
  const options: MacosRemoteDesktopWorkerHostOptions = {
    runtime: { platform: 'darwin', arch: 'arm64' },
    capturePrivacy: true,
    resolveVerifiedArtifact: async () => artifact(),
    resolveUserSession: async () => USER,
    inspectReadiness: async () => ({
      screenRecording: true, encoder: true, accessibility: true,
      clipboard: true, disclosure: true,
    }),
    inspectPeerUid: async () => USER.uid,
    verifyPeerCodeIdentity: async (_socket: Socket, expected) => expectedPeer(expected),
    lifecycleSource: lifecycle,
    authenticationTimeoutMs: 1_000,
    createIpcServer: (createdOptions) => {
      serverOptions = createdOptions;
      return {
        start: serverStarts,
        sendCommand: async (command) => {
          sent.push(command);
          outbound.push(`command:${command.type}`);
        },
        sendPrivacyRequest: async (requestId, shield) => {
          privacyRequests.push({
            requestId, shield, workerGeneration: activeLaunch?.workerGeneration ?? 0,
          });
          outbound.push(`privacy:${String(shield)}`);
        },
        stop: stopped,
      };
    },
    createLaunchAgentSupervisor: (dependencies: MacosRemoteDesktopLaunchAgentSupervisorDependencies) => ({
      start: async (): Promise<MacosRemoteDesktopLaunchAgentSnapshot> => {
        dependencies.markAuthorityUnavailable('start');
        const ipcLaunch = dependencies.beginIpcLaunch();
        return { user: USER, workerGeneration: ipcLaunch.workerGeneration, serviceTarget: 'gui/501/cc.imcodes.node.remote-desktop', socketPath: ipcLaunch.socketPath };
      },
      stop: stopped,
    }),
    ...overrides,
  };
  const host = new MacosRemoteDesktopWorkerHost((message) => messages.push(message), options);
  return {
    host, sent, messages, lifecycle, stopped, serverStarts, outbound, privacyRequests,
    privacyReply: (requestId, reply) => {
      const request = privacyRequests.find((entry) => entry.requestId === requestId);
      void serverOptions?.onPrivacyReply?.({
        workerGeneration: request?.workerGeneration ?? 0,
        requestId,
        shielded: reply.shielded,
        inputReleased: reply.inputReleased ?? true,
        realFrameGeneration: reply.realFrameGeneration,
      });
    },
    authenticate: (overrides = {}, sessionOverrides = {}) => {
      if (!serverOptions || !activeLaunch) return false;
      const explicit = serverOptions.principal;
      const principal: MacosRemoteDesktopIpcPrincipalBinding = explicit
        ? {
          kind: explicit.kind,
          sessionType: explicit.sessionType,
          uid: explicit.kind === 'aqua_user' ? explicit.user.uid : explicit.uid,
          auditSessionId: explicit.auditSessionId,
          pidVersion: explicit.pidVersion,
          ...overrides,
        }
        : {
          kind: 'aqua_user',
          sessionType: 'Aqua',
          uid: serverOptions.user!.uid,
          auditSessionId: 100_003,
          pidVersion: 5,
          ...overrides,
        };
      const session = {
        workerGeneration: activeLaunch.workerGeneration,
        socketPath: activeLaunch.socketPath,
        principal,
        launchNonce: activeLaunch.challenge,
        ...sessionOverrides,
      };
      if (explicit?.kind === 'loginwindow_bootstrap') {
        void Promise.resolve(serverOptions.onGraphicalReadinessAttestation?.(
          'authenticated-readiness',
          activeLaunch,
          session,
        )).then(() => serverOptions?.onPeerAuthenticated?.(activeLaunch!, session));
      } else {
        serverOptions.onPeerAuthenticated?.(activeLaunch, session);
      }
      return true;
    },
    workerMessage: (message) => { void serverOptions?.onWorkerMessage(message); },
    disconnect: (reason, error) => { void serverOptions?.onDisconnect?.(reason, error); },
  };
}

async function startAuthenticated(value: Harness): Promise<void> {
  const starting = value.host.start();
  await vi.waitFor(() => expect(value.authenticate()).toBe(true));
  await starting;
}

describe('macOS remote-desktop worker host', () => {
  it('delivers LoginWindow generation/nonce through the explicit principal path without Aqua data', async () => {
    const resolveUserSession = vi.fn(async () => USER);
    const graphicalLaunches: unknown[] = [];
    const value = harness({
      resolveUserSession,
      resolveGraphicalSessionAuthority: async () => LOGINWINDOW,
      inspectGraphicalReadiness: async (_artifact, principal) => {
        expect(principal).toBe(LOGINWINDOW);
        return {
          screenRecording: true,
          encoder: true,
          accessibility: true,
          clipboard: false,
          disclosure: true,
        };
      },
      onGraphicalIpcLaunch: (principal, launch) => {
        graphicalLaunches.push({ principal, launch });
      },
      inspectPeerGraphicalSession: async () => ({
        kind: 'loginwindow_bootstrap',
        sessionType: 'LoginWindow',
      }),
    });

    await startAuthenticated(value);

    expect(resolveUserSession).not.toHaveBeenCalled();
    expect(graphicalLaunches).toHaveLength(1);
    expect(graphicalLaunches[0]).toMatchObject({
      principal: LOGINWINDOW,
      launch: {
        workerGeneration: 1,
        challenge: 'A'.repeat(43),
      },
    });
    expect(JSON.stringify(graphicalLaunches)).not.toMatch(/name|HOME|TMPDIR|Users\//u);
    expect(value.host.available()).toBe(true);
  });

  it.each([
    ['stale predecessor', { auditSessionId: LOGINWINDOW.auditSessionId - 1 }, {}],
    ['successor session', { auditSessionId: LOGINWINDOW.auditSessionId + 1 }, {}],
    ['replayed process generation', { pidVersion: LOGINWINDOW.pidVersion - 1 }, {}],
    ['stale worker generation', {}, { workerGeneration: 99 }],
    ['replayed launch nonce', {}, { launchNonce: 'Z'.repeat(43) }],
  ])('refuses a %s session returned by the IPC boundary', async (
    _label,
    mismatch,
    sessionMismatch,
  ) => {
    const errors: unknown[] = [];
    const value = harness({
      resolveGraphicalSessionAuthority: async () => LOGINWINDOW,
      inspectGraphicalReadiness: async () => ({
        screenRecording: true,
        encoder: true,
        accessibility: true,
        clipboard: false,
        disclosure: true,
      }),
      onGraphicalIpcLaunch: () => undefined,
      inspectPeerGraphicalSession: async () => ({
        kind: 'loginwindow_bootstrap',
        sessionType: 'LoginWindow',
      }),
      onBackgroundError: (error) => errors.push(error),
    });
    const starting = value.host.start();
    await vi.waitFor(() => expect(value.authenticate(mismatch, sessionMismatch)).toBe(true));
    await starting;
    expect(value.host.available()).toBe(false);
    expect(errors).toContainEqual(expect.objectContaining({
      message: 'macos_remote_desktop_worker_host_graphical_principal_mismatch',
    }));
  });

  it('fails closed when an explicit graphical principal has no independent observer', async () => {
    const errors: unknown[] = [];
    const value = harness({
      resolveGraphicalSessionAuthority: async () => LOGINWINDOW,
      inspectGraphicalReadiness: async () => ({
        screenRecording: true,
        encoder: true,
        accessibility: true,
        clipboard: false,
        disclosure: true,
      }),
      onGraphicalIpcLaunch: () => undefined,
      onBackgroundError: (error) => errors.push(error),
    });

    await value.host.start();

    expect(value.host.available()).toBe(false);
    expect(value.serverStarts).not.toHaveBeenCalled();
    expect(errors).toContainEqual(expect.objectContaining({
      message: 'macos_remote_desktop_worker_host_graphical_peer_observer_unavailable',
    }));
  });

  it.each([
    ['artifact', { resolveVerifiedArtifact: async () => null }],
    ['active user', { resolveUserSession: async () => { throw new Error('no_aqua_user'); } }],
    ['screen recording', { inspectReadiness: async () => ({ screenRecording: false, encoder: true, accessibility: true, clipboard: true, disclosure: true }) }],
    ['encoder', { inspectReadiness: async () => ({ screenRecording: true, encoder: false, accessibility: true, clipboard: true, disclosure: true }) }],
    ['disclosure', { inspectReadiness: async () => ({ screenRecording: true, encoder: true, accessibility: true, clipboard: true, disclosure: false }) }],
  ] as const)('fails closed when %s is unavailable', async (_label, override) => {
    const value = harness(override);
    await value.host.start();
    expect(value.host.available()).toBe(false);
    expect(value.host.sessionCapabilities()).toEqual([]);
    expect(value.host.adapterCapabilities()).toEqual([]);
    expect(await value.host.handle(prepare())).toBe(false);
    expect(value.sent).toEqual([]);
  });

  it('exposes View then Control capabilities only after authenticated IPC', async () => {
    const view = harness({ inspectReadiness: async () => ({ screenRecording: true, encoder: true, accessibility: false, clipboard: true, disclosure: true }) });
    const viewStart = view.host.start();
    expect(view.host.available()).toBe(false);
    expect(await view.host.handle(prepare())).toBe(false);
    expect(view.sent).toEqual([]);
    await vi.waitFor(() => expect(view.authenticate()).toBe(true));
    await viewStart;
    expect(view.host.sessionCapabilities()).toEqual([
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
    ]);
    expect(view.host.adapterCapabilities()).toEqual([
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_CANONICAL_BRANDING_CAPABILITY,
      REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
    ]);
    expect(await view.host.handle(prepare())).toBe(false);
    expect(await view.host.handle(prepare({
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    }))).toBe(true);

    const control = harness();
    await startAuthenticated(control);
    expect(control.host.adapterCapabilities()).toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);
    expect(control.host.sessionCapabilities()).toContain(REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY);
  });

  it('rejects an artifact for a different runtime architecture', async () => {
    const value = harness({ runtime: { platform: 'darwin', arch: 'x64' } });
    await value.host.start();
    expect(value.host.available()).toBe(false);
    expect(value.host.sessionCapabilities()).toEqual([]);
    expect(value.sent).toEqual([]);
  });

  it('downgrades Control to View when Accessibility is lost', async () => {
    let accessibility = true;
    const releaseInput = vi.fn();
    const value = harness({
      releaseInput,
      inspectReadiness: async () => ({
        screenRecording: true,
        encoder: true,
        accessibility,
        clipboard: true,
        disclosure: true,
      }),
    });
    await startAuthenticated(value);
    expect(await value.host.handle(prepare())).toBe(true);

    accessibility = false;
    const view = prepare({
      requestId: 'request_222222222',
      sessionId: 'session_222222222',
      capability: 'b'.repeat(43),
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    });
    // A capability narrowing retires the old IPC generation; the rejected
    // command cannot race across that boundary.
    expect(await value.host.handle(view)).toBe(false);
    await vi.waitFor(() => {
      value.authenticate();
      expect(value.host.available()).toBe(true);
    });
    expect(await value.host.handle(view)).toBe(true);
    expect(value.host.available()).toBe(true);
    expect(value.host.adapterCapabilities()).not.toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);
    expect(value.host.sessionCapabilities()).not.toContain(REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY);
    expect(releaseInput).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });
    expect(value.messages).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      sessionId: SESSION_ID,
    }));
    expect(await value.host.handle(prepare({
      requestId: 'request_333333333',
      sessionId: 'session_333333333',
      capability: 'c'.repeat(43),
    }))).toBe(false);
  });

  it('retires the generation when disclosure readiness disappears', async () => {
    let disclosure = true;
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({
      releaseInput,
      stopCapture,
      inspectReadiness: async () => ({
        screenRecording: true,
        encoder: true,
        accessibility: true,
        clipboard: true,
        disclosure,
      }),
    });
    await startAuthenticated(value);
    expect(await value.host.handle(prepare())).toBe(true);

    disclosure = false;
    expect(await value.host.handle(prepare({
      requestId: 'request_444444444',
      sessionId: 'session_444444444',
      capability: 'd'.repeat(43),
    }))).toBe(false);
    expect(value.host.available()).toBe(false);
    expect(value.host.sessionCapabilities()).toEqual([]);
    expect(value.host.adapterCapabilities()).toEqual([]);
    expect(releaseInput).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });
    expect(stopCapture).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });
  });

  it('polls readiness so permission loss tears down an idle active generation', async () => {
    let screenRecording = true;
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({
      readinessPollMs: 100,
      releaseInput,
      stopCapture,
      inspectReadiness: async () => ({
        screenRecording,
        encoder: true,
        accessibility: true,
        clipboard: true,
        disclosure: true,
      }),
    });
    await startAuthenticated(value);
    screenRecording = false;

    await vi.waitFor(() => expect(value.host.available()).toBe(false), { timeout: 500 });
    expect(releaseInput).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });
    expect(stopCapture).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });
  });

  it('forwards route commands only after IPC authentication', async () => {
    const value = harness();
    const starting = value.host.start();
    expect(await value.host.handle(prepare())).toBe(false);
    expect(value.sent).toEqual([]);
    await vi.waitFor(() => expect(value.authenticate()).toBe(true));
    await starting;
    expect(await value.host.handle(prepare())).toBe(true);
    expect(value.sent).toEqual([prepare()]);
  });

  it('fences stale generations and clears routes on close', async () => {
    const value = harness();
    await startAuthenticated(value);
    expect(await value.host.handle(prepare())).toBe(true);
    value.host.close();
    expect(value.host.available()).toBe(false);
    expect(value.host.sessionCapabilities()).toEqual([]);
    expect(await value.host.handle(prepare())).toBe(false);
    expect(value.messages).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
    }));
    expect(value.messages.filter((message) => message.type === REMOTE_DESKTOP_MSG.TERMINAL))
      .toHaveLength(1);
    value.authenticate();
    expect(value.host.available()).toBe(false);
    await vi.waitFor(() => expect(value.stopped).toHaveBeenCalled());
  });

  it('synchronously invalidates capability and authority on lifecycle loss', async () => {
    const errors: unknown[] = [];
    const value = harness({
      releaseInput: () => { throw new Error('release_failed'); },
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);
    await value.host.handle(prepare());
    value.lifecycle.emit({ type: 'lock' });
    expect(value.host.available()).toBe(false);
    expect(value.host.adapterCapabilities()).toEqual([]);
    expect(await value.host.handle(prepare())).toBe(false);
    expect(value.messages).toContainEqual(expect.objectContaining({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      sessionId: SESSION_ID,
    }));
    expect(errors).toContainEqual(expect.objectContaining({ message: 'release_failed' }));
  });

  it('cancels an unauthenticated generation immediately on lifecycle loss', async () => {
    const value = harness({ authenticationTimeoutMs: 10_000 });
    const starting = value.host.start();
    await vi.waitFor(() => expect(value.lifecycle.active()).toBe(true));
    value.lifecycle.emit({ type: 'sleep' });
    await expect(starting).resolves.toBeUndefined();
    expect(value.host.available()).toBe(false);
    expect(value.sent).toEqual([]);
    value.authenticate();
    expect(value.host.available()).toBe(false);
  });

  it('cancels the authentication deadline when launch setup fails early', async () => {
    const backgroundErrors: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const value = harness({
        authenticationTimeoutMs: 10,
        onBackgroundError: (error) => backgroundErrors.push(error),
        createIpcServer: () => ({
          start: async () => { throw new Error('ipc_start_failed'); },
          sendCommand: async () => undefined,
          stop: async () => undefined,
        }),
      });

      await value.host.start();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(value.host.available()).toBe(false);
      expect(backgroundErrors).toContainEqual(expect.objectContaining({
        message: 'ipc_start_failed',
      }));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps the worker and control socket alive until both cleanups settle', async () => {
    let releaseSettle: (() => void) | null = null;
    let stopSettle: (() => void) | null = null;
    const releaseInput = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => {
      releaseSettle = () => resolve({ ok: true });
    }));
    const stopCapture = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => {
      stopSettle = () => resolve({ ok: true });
    }));
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);
    value.stopped.mockClear();

    value.lifecycle.emit({ type: 'lock' });
    // Both cleanups are dispatched with the live generation...
    expect(releaseInput).toHaveBeenCalledWith(
      { reason: { type: 'lock' }, workerGeneration: expect.any(Number) },
    );
    expect(releaseInput.mock.calls[0]![0].workerGeneration).toBeGreaterThan(0);
    await Promise.resolve();
    await Promise.resolve();
    // ...and nothing may stop the supervisor or the IPC server while they are
    // still in flight: doing so removes the control socket the freshly spawned
    // cleanup still has to connect to.
    expect(value.stopped).not.toHaveBeenCalled();

    releaseSettle!();
    stopSettle!();
    await vi.waitFor(() => expect(value.stopped).toHaveBeenCalled());
  });

  it('tears down after the bound when a cleanup never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const releaseInput = vi.fn(() => new Promise<{ ok: boolean }>(() => {}));
      const stopCapture = vi.fn(async () => ({ ok: true }));
      const backgroundErrors: unknown[] = [];
      const value = harness({
        releaseInput,
        stopCapture,
        onBackgroundError: (error: unknown) => backgroundErrors.push(error),
      });
      const starting = value.host.start();
      await vi.waitFor(() => expect(value.authenticate()).toBe(true));
      await starting;
      value.stopped.mockClear();

      value.lifecycle.emit({ type: 'lock' });
      await vi.advanceTimersByTimeAsync(
        MACOS_REMOTE_DESKTOP_HOST_CLEANUP_TIMEOUT_MS - 1,
      );
      expect(value.stopped).not.toHaveBeenCalled();

      // A wedged worker must not be able to block teardown forever.
      await vi.advanceTimersByTimeAsync(2);
      await vi.waitFor(() => expect(value.stopped).toHaveBeenCalled());
      expect(backgroundErrors.some((error) => (error as Error)?.message
        === 'macos_remote_desktop_host_cleanup_timeout')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts into a fresh worker generation after unlock and service generation changes', async () => {
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);
    expect(value.serverStarts).toHaveBeenCalledTimes(1);

    value.lifecycle.emit({ type: 'lock' });
    expect(value.host.available()).toBe(false);
    expect(releaseInput).toHaveBeenCalledWith({ reason: { type: 'lock' }, workerGeneration: expect.any(Number) });
    expect(stopCapture).toHaveBeenCalledWith({ reason: { type: 'lock' }, workerGeneration: expect.any(Number) });

    value.lifecycle.emit({ type: 'unlock' });
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));

    value.lifecycle.emit({ type: 'service_generation', serviceGeneration: 4 });
    value.lifecycle.emit({ type: 'service_generation', serviceGeneration: 4 });
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(3));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));
    expect(value.serverStarts).toHaveBeenCalledTimes(3);
  });

  it('stops restarting after repeated agent_crash events instead of looping forever', async () => {
    // Reproduces the observed production failure: a resident agent whose
    // worker keeps exiting almost immediately (a CoreMedia/ScreenCaptureKit
    // setup failure) reported 'agent_crash' every ~1.3s, and each one used to
    // unconditionally call start() again -- forever, since a fresh
    // MacosRemoteDesktopLaunchAgentSupervisor is constructed on every start()
    // and so never accumulates enough crash history to trip its OWN breaker.
    // This host now keeps its own crash window and must give up after
    // MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_LIMITS.defaultMaxCrashRestarts (3).
    const value = harness();
    await startAuthenticated(value);
    expect(value.serverStarts).toHaveBeenCalledTimes(1);

    // Crashes 1-3: each is within budget and restarts into a fresh generation.
    for (let crash = 1; crash <= 3; crash += 1) {
      value.lifecycle.emit({ type: 'agent_crash', workerGeneration: crash });
      await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(crash + 1));
      expect(value.authenticate()).toBe(true);
      await vi.waitFor(() => expect(value.host.available()).toBe(true));
    }

    // Crash 4: budget exhausted. No further restart -- serverStarts must not
    // advance again, and the host must not spin retrying.
    value.lifecycle.emit({ type: 'agent_crash', workerGeneration: 4 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(value.serverStarts).toHaveBeenCalledTimes(4);
    expect(value.host.available()).toBe(false);
  });

  it('stops restarting after repeated peer_disconnected failures instead of looping forever', async () => {
    // Live evidence on node mini-2: an authenticated worker with a real
    // tracked session (so `restart` below was already true, same as a
    // genuine peer going away) that instead fails during its OWN encoder/
    // CoreMedia setup disconnects with 'peer_disconnected' -- a completely
    // different trigger from 'agent_crash' above, one the earlier fix's
    // (then agent_crash-only) counter never saw. Three fresh worker
    // processes were observed spawning within about a second before the
    // browser ever received a terminal frame. This path shares the same
    // host-level budget as 'agent_crash' (see `autoRestartTimes`'s own doc
    // comment) and must give up after
    // MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_LIMITS.defaultMaxCrashRestarts (3).
    const value = harness();
    await startAuthenticated(value);
    await value.host.handle(prepare());
    expect(value.serverStarts).toHaveBeenCalledTimes(1);

    // Disconnects 1-3: each is within budget and restarts into a fresh
    // generation, exactly like a real, rare failure always has.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      value.disconnect('peer_disconnected');
      await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(attempt + 1));
      expect(value.authenticate()).toBe(true);
      await vi.waitFor(() => expect(value.host.available()).toBe(true));
      await value.host.handle(prepare());
    }

    // Disconnect 4: budget exhausted. No further restart -- serverStarts
    // must not advance again, and the host must not spin retrying.
    value.disconnect('peer_disconnected');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(value.serverStarts).toHaveBeenCalledTimes(4);
    expect(value.host.available()).toBe(false);
  });

  it('shares one restart budget across agent_crash and peer_disconnected, not one each', async () => {
    // The two triggers mean the exact same thing to an operator -- "this
    // host just auto-restarted a worker that failed on its own" -- so they
    // must not each get their own independent 3-per-window allowance (which
    // would let a flapping worker restart up to 6 times before either
    // throttle noticed).
    const value = harness();
    await startAuthenticated(value);
    await value.host.handle(prepare());
    expect(value.serverStarts).toHaveBeenCalledTimes(1);

    value.lifecycle.emit({ type: 'agent_crash', workerGeneration: 1 });
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));
    await value.host.handle(prepare());

    value.disconnect('peer_disconnected');
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(3));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));
    await value.host.handle(prepare());

    value.lifecycle.emit({ type: 'agent_crash', workerGeneration: 3 });
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(4));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));
    await value.host.handle(prepare());

    // 4th auto-restart total (2 agent_crash + 2 peer_disconnected would be
    // needed if the budgets were separate) -- this one must be refused.
    value.disconnect('peer_disconnected');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(value.serverStarts).toHaveBeenCalledTimes(4);
    expect(value.host.available()).toBe(false);
  });

  it('retires a changed Control profile and relaunches View-only before accepting a new route', async () => {
    let accessibility = true;
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const onProfileChanged = vi.fn();
    const value = harness({
      releaseInput,
      stopCapture,
      onProfileChanged,
      inspectReadiness: async () => ({
        screenRecording: true,
        encoder: true,
        accessibility,
        clipboard: true,
        disclosure: true,
      }),
    });
    await startAuthenticated(value);
    expect(value.host.adapterCapabilities()).toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);

    accessibility = false;
    expect(await value.host.handle(prepare())).toBe(false);
    expect(value.host.available()).toBe(false);
    expect(releaseInput).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });
    expect(stopCapture).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.READINESS_CHANGED,
        workerGeneration: expect.any(Number),
    });

    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));
    expect(value.host.adapterCapabilities()).not.toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);
    expect(onProfileChanged).toHaveBeenCalledTimes(3);
    expect(await value.host.handle(prepare())).toBe(false);
    expect(await value.host.handle(prepare({
      sessionId: 'session_view_123456789',
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    }))).toBe(true);
  });

  it('uses the verified LaunchAgent executable for the supported native fd-3 verifier seam', async () => {
    const createPeerVerificationSeams = vi.fn(() => ({
      inspectPeerUid: async () => USER.uid,
      verifyPeerCodeIdentity: async (
        _socket: Socket,
        expected: MacosRemoteDesktopExpectedCodeIdentity,
      ) => ({ ...expected }),
    }));
    const value = harness({
      inspectPeerUid: undefined,
      verifyPeerCodeIdentity: undefined,
      createPeerVerificationSeams,
    });
    await startAuthenticated(value);

    expect(createPeerVerificationSeams).toHaveBeenCalledWith({
      executablePath: artifact().components.launchAgent.executablePath,
      expectedUid: USER.uid,
      expectedCodeIdentity: {
        bundleIdentifier: MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_IDENTITY.bundleIdentifier,
        teamId: TEAM_ID,
        designatedRequirement: requirement(
          MACOS_REMOTE_DESKTOP_LAUNCH_AGENT_IDENTITY.bundleIdentifier,
        ),
      },
    });
  });

  it('holds an OFFER that arrives while PREPARE is still re-checking readiness', async () => {
    // The browser sends its OFFER the moment it is authorized, while PREPARE is
    // still inside a readiness re-check that launches a native process. With no
    // preparing marker yet, the OFFER found no session and failed the route.
    let slow = false;
    const value = harness({
      inspectReadiness: async () => {
        if (slow) await new Promise((resolve) => { setTimeout(resolve, 50); });
        return { screenRecording: true, encoder: true, accessibility: true, clipboard: true, disclosure: true };
      },
    });
    await startAuthenticated(value);
    slow = true;
    const preparing = value.host.handle(prepare());
    const offering = value.host.handle({
      type: REMOTE_DESKTOP_MSG.OFFER,
      requestId: REQUEST_ID, sessionId: SESSION_ID, capability: CAPABILITY,
      sdp: 'v=0',
    });
    expect(await preparing).toBe(true);
    expect(await offering).toBe(true);
    expect(value.sent.map((command) => command.type)).toEqual([
      REMOTE_DESKTOP_MSG.PREPARE,
      REMOTE_DESKTOP_MSG.OFFER,
    ]);
  });

  it('leaves an idle worker untouched when the Server link reconnects', async () => {
    // Stop-capture sent to a worker with no session running stopped its session
    // object for good, so the next PREPARE was refused; and every capability
    // change reconnects the link, so every session after the first failed.
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);

    value.host.onDaemonDisconnected();

    expect(value.host.available()).toBe(true);
    expect(releaseInput).not.toHaveBeenCalled();
    expect(stopCapture).not.toHaveBeenCalled();
  });

  it('keeps the capability profile stable across a terminal-proven worker exit and restart', async () => {
    const onProfileChanged = vi.fn();
    const notices: unknown[] = [];
    const errors: unknown[] = [];
    const value = harness({
      onProfileChanged,
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);
    expect(onProfileChanged).toHaveBeenCalledTimes(1);
    await value.host.handle(prepare());
    expect(await value.host.handle({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
    })).toBe(true);
    expect(await value.host.handle({
      type: REMOTE_DESKTOP_MSG.OFFER,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      sdp: 'v=0',
    })).toBe(false);

    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
    });
    value.disconnect('peer_disconnected');

    expect(value.host.available()).toBe(true);
    expect(value.host.adapterCapabilities()).toContain(REMOTE_DESKTOP_INPUT_CAPABILITY);
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));
    // No unavailable profile was published between the two authenticated
    // workers, so the controlled-node socket does not reconnect/flicker.
    expect(onProfileChanged).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(notices).toContainEqual({
      kind: 'expected_worker_exit',
      workerGeneration: 1,
    });
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.host.available()).toBe(true));
    expect(onProfileChanged).toHaveBeenCalledTimes(1);
  });

  it('holds a route that arrives while the replacement worker is still launching', async () => {
    // Live evidence on node mini-2: a browser reconnecting 1.5 s after a stop
    // reached the node 7 ms after the replacement worker's agent launched,
    // before it authenticated, and was refused as worker_failed on the spot.
    const value = harness();
    await startAuthenticated(value);
    await value.host.handle(prepare());
    await value.host.handle({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
    });
    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
    });
    value.disconnect('peer_disconnected');
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));

    const route = {
      requestId: 'request_session_b_123456789',
      sessionId: 'session_b_123456789',
      capability: 'e'.repeat(43),
    };
    let prepared: boolean | undefined;
    const preparing = value.host.handle(prepare(route)).then((ok) => { prepared = ok; });
    const offering = value.host.handle({ type: REMOTE_DESKTOP_MSG.OFFER, ...route, sdp: 'v=0' });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(prepared).toBeUndefined();

    expect(value.authenticate()).toBe(true);
    await preparing;
    expect(prepared).toBe(true);
    expect(await offering).toBe(true);
    expect(value.sent.slice(-2).map((command) => [command.type, command.sessionId])).toEqual([
      [REMOTE_DESKTOP_MSG.PREPARE, route.sessionId],
      [REMOTE_DESKTOP_MSG.OFFER, route.sessionId],
    ]);
  });

  it('stops holding a route once the host closes', async () => {
    const value = harness();
    await startAuthenticated(value);
    await value.host.handle(prepare());
    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
    });
    value.disconnect('peer_disconnected');
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));

    const waiting = value.host.handle(prepare({
      requestId: 'request_session_b_123456789',
      sessionId: 'session_b_123456789',
      capability: 'e'.repeat(43),
    }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    value.host.close();
    expect(await waiting).toBe(false);
  });

  it('withdraws capability and reports an unproven or faulty worker disconnect', async () => {
    for (const reason of ['peer_disconnected', 'write_failed'] as const) {
      const onProfileChanged = vi.fn();
      const errors: unknown[] = [];
      const value = harness({
        onProfileChanged,
        onBackgroundError: (error) => errors.push(error),
      });
      await startAuthenticated(value);
      value.disconnect(reason);
      expect(value.host.available()).toBe(false);
      expect(onProfileChanged).toHaveBeenCalledTimes(2);
      expect(errors).toContainEqual(expect.objectContaining({
        message: `macos_remote_desktop_worker_disconnected:${reason}`,
      }));
    }
  });

  it('does not respawn a worker generation that never carried a real tracked session', async () => {
    // Live evidence on node m3 (mac): a worker authenticates, its disclosure
    // overlay claims "1 viewing" immediately, nobody ever sends a real
    // PREPARE, its own 60s "connection_never_established" watchdog closes it
    // (a socket close with no TERMINAL frame -- see
    // WorkerTransportSink::SignalTerminal, which is a no-op without a bound
    // authority), and the OLD restart-on-authenticated-disconnect logic
    // immediately spun up a fresh generation to repeat the exact same cycle
    // forever: an endless, user-visible "1 viewing" flash with nobody ever
    // connected. This asserts the fix: no PREPARE was ever tracked, so the
    // disconnect must not respawn a successor generation.
    const onProfileChanged = vi.fn();
    const errors: unknown[] = [];
    const value = harness({
      onProfileChanged,
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);
    expect(value.serverStarts).toHaveBeenCalledTimes(1);
    value.disconnect('peer_disconnected');
    expect(value.host.available()).toBe(false);
    // Real-timer settle, not a microtask flush: the old code's restart was
    // `teardown.then(() => this.start())`, and start() itself chains several
    // more awaited mocks (artifact/user resolution, IPC authority, the mock
    // server's own start()) before it would call serverStarts() again -- long
    // enough that a couple of `await Promise.resolve()` ticks does not prove
    // the restart's absence. A mutant that drops the authorities-size guard
    // (restoring the old unconditional restart) reaches serverStarts() a
    // second time well within this window -- verified live against this same
    // assertion while preparing this fix.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(value.serverStarts).toHaveBeenCalledTimes(1);
  });

  it('withdraws a retained profile when the proven-exit replacement cannot become ready', async () => {
    let encoder = true;
    const onProfileChanged = vi.fn();
    const value = harness({
      onProfileChanged,
      inspectReadiness: async () => ({
        screenRecording: true,
        encoder,
        accessibility: true,
        clipboard: true,
        disclosure: true,
      }),
    });
    await startAuthenticated(value);
    await value.host.handle(prepare());
    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
    });
    encoder = false;
    value.disconnect('peer_disconnected');

    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(onProfileChanged).toHaveBeenCalledTimes(2));
    expect(value.host.available()).toBe(false);
  });

  it('degrades no-active cleanup only after exact-generation termination proof', async () => {
    const errors: unknown[] = [];
    const notices: unknown[] = [];
    const noActive = () => ({
      ok: false,
      reason: 'no_active_generation' as const,
      error: new Error('native_no_active'),
    });
    const value = harness({
      releaseInput: noActive,
      stopCapture: noActive,
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);
    await value.host.handle(prepare());

    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
    });
    value.lifecycle.emit({ type: 'lock' });
    await vi.waitFor(() => expect(notices).toHaveLength(2));

    expect(errors.map((error) => (error as Error).message)).toEqual([
      'macos_remote_desktop_lifecycle_event:lock',
    ]);
    expect(notices).toEqual([
      expect.objectContaining({
        kind: 'cleanup_no_active_generation',
        workerGeneration: 1,
        operation: 'release_input',
      }),
      expect.objectContaining({
        kind: 'cleanup_no_active_generation',
        workerGeneration: 1,
        operation: 'stop_capture',
      }),
    ]);
  });

  it('invalidates a TERMINAL proof when the same worker generation tracks a new PREPARE', async () => {
    const errors: unknown[] = [];
    const notices: unknown[] = [];
    const cleanup = vi.fn(() => ({
      ok: false,
      reason: 'no_active_generation' as const,
      error: new Error('active_generation_reported_absent'),
    }));
    const value = harness({
      releaseInput: cleanup,
      stopCapture: cleanup,
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);

    // Session A ends and establishes a generation-local proof.
    await value.host.handle(prepare());
    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
    });

    // The same worker (generation 1) accepts session B without a restart.
    // That new authority makes A's TERMINAL insufficient evidence that the
    // generation is still ended.
    expect(await value.host.handle(prepare({
      requestId: 'request_session_b_123456789',
      sessionId: 'session_b_123456789',
      capability: 'e'.repeat(43),
    }))).toBe(true);
    value.lifecycle.emit({ type: 'lock' });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(errors).toHaveLength(3));

    // Causal mutant: deleting markWorkerActive would turn both cleanup errors
    // into degraded notices, so these assertions fail compile-clean mutants.
    expect(notices).toEqual([]);
    expect(errors.map((error) => (error as Error).message)).toEqual([
      'macos_remote_desktop_lifecycle_event:lock',
      'active_generation_reported_absent',
      'active_generation_reported_absent',
    ]);
  });

  it('does not treat session A TERMINAL as generation proof while session B is still tracked', async () => {
    const errors: unknown[] = [];
    const notices: unknown[] = [];
    const cleanup = vi.fn(() => ({
      ok: false,
      reason: 'no_active_generation' as const,
      error: new Error('concurrent_generation_reported_absent'),
    }));
    const value = harness({
      releaseInput: cleanup,
      stopCapture: cleanup,
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);

    const sessionB = prepare({
      requestId: 'request_concurrent_b_123456789',
      sessionId: 'session_concurrent_b_123456789',
      capability: 'f'.repeat(43),
    });
    expect(await value.host.handle(prepare())).toBe(true);
    expect(await value.host.handle(sessionB)).toBe(true);
    expect(value.serverStarts).toHaveBeenCalledTimes(1);

    value.workerMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      capability: CAPABILITY,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
    });
    value.lifecycle.emit({ type: 'lock' });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(errors).toHaveLength(3));

    // Causal mutant: removing the zero-authority half of
    // hasWorkerTerminationProof downgrades both failures and fails this test.
    expect(notices).toEqual([]);
    expect(errors.map((error) => (error as Error).message)).toEqual([
      'macos_remote_desktop_lifecycle_event:lock',
      'concurrent_generation_reported_absent',
      'concurrent_generation_reported_absent',
    ]);
  });

  it('uses a matching agent-crash event as termination proof but rejects a stale generation', async () => {
    const errors: unknown[] = [];
    const notices: unknown[] = [];
    const cleanup = vi.fn(() => ({
      ok: false,
      reason: 'no_active_generation' as const,
      error: new Error('crashed_generation_absent'),
    }));
    const value = harness({
      releaseInput: cleanup,
      stopCapture: cleanup,
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);

    value.lifecycle.emit({ type: 'agent_crash', workerGeneration: 99 });
    expect(cleanup).not.toHaveBeenCalled();
    value.lifecycle.emit({ type: 'agent_crash', workerGeneration: 1 });
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(errors.map((error) => (error as Error).message)).toEqual([
      'macos_remote_desktop_lifecycle_event:agent_crash',
      'macos_remote_desktop_lifecycle_event:agent_crash',
    ]);
  });

  it('retains no-active cleanup as a failure while that generation may still be live', async () => {
    const errors: unknown[] = [];
    const notices: unknown[] = [];
    const value = harness({
      releaseInput: () => ({
        ok: false,
        reason: 'no_active_generation',
        error: new Error('release_no_active'),
      }),
      stopCapture: () => ({
        ok: false,
        reason: 'no_active_generation',
        error: new Error('stop_no_active'),
      }),
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);
    await value.host.handle(prepare());
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      value.host.onDaemonDisconnected();
      expect(errors).toEqual([]);
      expect(value.host.hasTrackedSessions()).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(errors).toHaveLength(2);
      expect(notices).toEqual([]);
      expect(errors.map((error) => (error as Error).message)).toEqual([
        'release_no_active',
        'stop_no_active',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats duplicate same-generation release as degraded only when exact stop proves teardown', async () => {
    const errors: unknown[] = [];
    const notices: unknown[] = [];
    const value = harness({
      releaseInput: () => ({
        ok: false,
        reason: 'no_active_generation',
        error: new Error('duplicate_release'),
      }),
      stopCapture: () => ({ ok: true }),
      onLifecycleNotice: (notice) => notices.push(notice),
      onBackgroundError: (error) => errors.push(error),
    });
    await startAuthenticated(value);
    await value.host.handle(prepare());
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      value.host.onDaemonDisconnected();
      expect(notices).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(notices).toHaveLength(1);
      expect(errors).toEqual([]);
      expect(notices).toEqual([expect.objectContaining({
        kind: 'cleanup_no_active_generation',
        workerGeneration: 1,
        operation: 'release_input',
        lifecycleReason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.DAEMON_DISCONNECTED,
      })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for cleanup of generation N before starting N+1 and never retargets it', async () => {
    let settleStop!: (outcome: { ok: boolean }) => void;
    const stopCapture = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => {
      settleStop = resolve;
    }));
    const releaseInput = vi.fn(async () => ({ ok: true }));
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);
    await value.host.handle(prepare());
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      value.host.onDaemonDisconnected();
      expect(stopCapture).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(stopCapture).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.DAEMON_DISCONNECTED,
        workerGeneration: 1,
      });
      expect(value.serverStarts).toHaveBeenCalledTimes(1);
      settleStop({ ok: true });
      await vi.advanceTimersByTimeAsync(10);
      expect(value.serverStarts).toHaveBeenCalledTimes(2);
      expect(value.authenticate()).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(value.host.available()).toBe(true);
      expect(stopCapture).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires open routes on Server disconnect after grace expires and replaces the worker whose session was stopped', async () => {
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);
    await value.host.handle(prepare());

    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      value.host.onDaemonDisconnected();
      expect(releaseInput).not.toHaveBeenCalled();
      expect(stopCapture).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(releaseInput).toHaveBeenCalledWith({
          reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.DAEMON_DISCONNECTED,
          workerGeneration: expect.any(Number),
      });
      expect(stopCapture).toHaveBeenCalledWith({
          reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.DAEMON_DISCONNECTED,
          workerGeneration: expect.any(Number),
      });
      expect(value.messages).toContainEqual(expect.objectContaining({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        sessionId: SESSION_ID,
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves open macOS routes across transient daemon disconnect/reconnect and translates renewed LEASE daemonGeneration', async () => {
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);
    await value.host.handle(prepare({ daemonGeneration: 7 }));

    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      value.host.onDaemonDisconnected();
      expect(value.host.hasTrackedSessions()).toBe(true);
      expect(value.host.activeRouteAuthorities()).toEqual([
        expect.objectContaining({
          requestId: REQUEST_ID,
          sessionId: SESSION_ID,
          capability: CAPABILITY,
          routeGeneration: 11,
        }),
      ]);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(stopCapture).not.toHaveBeenCalled();
      expect(releaseInput).not.toHaveBeenCalled();

      value.host.onDaemonReconnected();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(stopCapture).not.toHaveBeenCalled();

      // Relayed LEASE after server restart arrives with a new daemonGeneration (1),
      // which the host translates back to the worker's PREPARE daemonGeneration (7).
      await expect(value.host.handle({
        type: REMOTE_DESKTOP_MSG.LEASE,
        requestId: REQUEST_ID,
        sessionId: SESSION_ID,
        capability: CAPABILITY,
        leaseExpiresAt: NOW + 180_000,
        daemonGeneration: 1,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 3,
      })).resolves.toBe(true);
      expect(value.sent.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.LEASE,
        sessionId: SESSION_ID,
        daemonGeneration: 7,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires multi-session macOS leases individually during disconnect grace without tearing down live sessions and enforces global 5-minute deadline without reset', async () => {
    const releaseInput = vi.fn();
    const stopCapture = vi.fn();
    const value = harness({ releaseInput, stopCapture });
    await startAuthenticated(value);
    const capA = 'a'.repeat(43);
    const capB = 'b'.repeat(43);
    const capC = 'c'.repeat(43);
    await value.host.handle(prepare({
      requestId: 'request_mac_a_01',
      sessionId: 'session_mac_a_01',
      capability: capA,
      expiresAt: NOW + 10_000,
      leaseExpiresAt: NOW + 10_000,
    }));
    await value.host.handle(prepare({
      requestId: 'request_mac_b_01',
      sessionId: 'session_mac_b_01',
      capability: capB,
      expiresAt: NOW + 60_000,
      leaseExpiresAt: NOW + 60_000,
    }));
    await value.host.handle(prepare({
      requestId: 'request_mac_c_01',
      sessionId: 'session_mac_c_01',
      capability: capC,
      expiresAt: NOW + 600_000,
      leaseExpiresAt: NOW + 600_000,
    }));
    for (const [reqId, sessId, cap] of [
      ['request_mac_a_01', 'session_mac_a_01', capA],
      ['request_mac_b_01', 'session_mac_b_01', capB],
      ['request_mac_c_01', 'session_mac_c_01', capC],
    ] as const) {
      value.workerMessage({
        type: REMOTE_DESKTOP_MSG.MODE_STATE,
        requestId: reqId,
        sessionId: sessId,
        capability: cap,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 3,
        reason: 'initial',
      });
    }

    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      value.host.onDaemonDisconnected();

      // Advance +10s: only A expires; B and C stay live with zero local teardown.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(value.messages.filter((m) => m.type === REMOTE_DESKTOP_MSG.TERMINAL)).toEqual([{
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: 'request_mac_a_01',
        sessionId: 'session_mac_a_01',
        capability: capA,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.LEASE_EXPIRED,
      }]);
      expect(value.sent.filter((c) => c.type === REMOTE_DESKTOP_MSG.STOP)).toEqual([{
        type: REMOTE_DESKTOP_MSG.STOP,
        requestId: 'request_mac_a_01',
        sessionId: 'session_mac_a_01',
        capability: capA,
      }]);
      expect(stopCapture).not.toHaveBeenCalled();
      expect(releaseInput).not.toHaveBeenCalled();
      expect(value.host.hasTrackedSessions()).toBe(true);
      expect(value.host.activeRouteAuthorities().map((r) => r.sessionId)).toEqual(['session_mac_b_01', 'session_mac_c_01']);

      // Advance to +60s: only B expires; C stays live.
      await vi.advanceTimersByTimeAsync(50_000);
      expect(value.messages.filter((m) => m.type === REMOTE_DESKTOP_MSG.TERMINAL).map((m) => m.sessionId)).toEqual([
        'session_mac_a_01',
        'session_mac_b_01',
      ]);
      expect(stopCapture).not.toHaveBeenCalled();
      expect(value.host.hasTrackedSessions()).toBe(true);
      expect(value.host.activeRouteAuthorities().map((r) => r.sessionId)).toEqual(['session_mac_c_01']);

      // Re-arming disconnect before reconnect must NOT reset the global 5-minute deadline.
      value.host.onDaemonDisconnected();
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS - 60_000);
      expect(value.messages.filter((m) => m.type === REMOTE_DESKTOP_MSG.TERMINAL).map((m) => m.sessionId)).toEqual([
        'session_mac_a_01',
        'session_mac_b_01',
        'session_mac_c_01',
      ]);
      expect(stopCapture).toHaveBeenCalledWith({
        reason: MACOS_REMOTE_DESKTOP_HOST_CLEANUP_REASON.DAEMON_DISCONNECTED,
        workerGeneration: expect.any(Number),
      });
      expect(value.host.hasTrackedSessions()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('has no Windows-style worker-side secret mode: unlock support comes only from a node store', () => {
    // Windows hands the secret to its SYSTEM worker binary. macOS never does:
    // without the root store the host reports no support at all.
    const value = harness();
    expect('spawnUnlockSecret' in (value.host as unknown as Record<string, unknown>)).toBe(false);
    expect(value.host.supportsAutoUnlock()).toBe(false);
  });
});

describe('macOS worker host auto unlock', () => {
  it('keeps the sign-in secret in the injected root store and hands it to the IPC server', async () => {
    let kept: string | null = null;
    const unlockSecretStore = {
      configured: async () => kept !== null,
      reveal: async () => kept,
      store: async (value: string) => { kept = value; return true; },
      clear: async () => { kept = null; return true; },
    };
    const { host } = harness({ unlockSecretStore });
    expect(host.supportsAutoUnlock()).toBe(true);
    expect(await host.autoUnlockConfigured()).toBe(false);
    expect(await host.applyAutoUnlockSecret('hunter2')).toBe(true);
    expect(await host.autoUnlockConfigured()).toBe(true);
    expect(await host.applyAutoUnlockSecret(null)).toBe(true);
    expect(await host.autoUnlockConfigured()).toBe(false);
    host.close();
  });

  it('offers no auto unlock without a store', async () => {
    const { host } = harness();
    expect(host.supportsAutoUnlock()).toBe(false);
    expect(await host.applyAutoUnlockSecret('hunter2')).toBe(false);
    expect(await host.autoUnlockConfigured()).toBe(false);
    host.close();
  });
});

describe('macOS worker host management privacy', () => {
  const EPOCH_ID = 'epoch_1234567890abcdef';
  const shieldFrame = (revision = 1) => ({
    type: WORKER_PRIVACY_FRAME.SHIELD,
    epochId: EPOCH_ID,
    revision,
    presentationSource: 'opaque',
    routes: [],
  });
  const releaseFrame = (revision = 1) => ({
    type: WORKER_PRIVACY_FRAME.RELEASE,
    epochId: EPOCH_ID,
    revision,
  });
  const collect = (host: MacosRemoteDesktopWorkerHost): WorkerPrivacyInboundFrame[] => {
    const frames: WorkerPrivacyInboundFrame[] = [];
    host.onPrivacyFrame((frame) => {
      // Every emitted frame must be one the barrier itself would parse.
      expect(parseWorkerPrivacyFrame(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
      frames.push(frame);
    });
    return frames;
  };

  it('advertises capture privacy with a default-shielded route', async () => {
    const value = harness();
    await startAuthenticated(value);
    expect(value.host.adapterCapabilities()).toContain(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY);
    expect(value.host.supportsDefaultShieldedRoute()).toBe(true);
  });

  it('shields the connected worker, reports its authorized routes, and releases on a newer real frame', async () => {
    const value = harness();
    await startAuthenticated(value);
    expect(await value.host.handle(prepare())).toBe(true);
    const frames = collect(value.host);

    const shielding = value.host.sendPrivacyFrame(shieldFrame());
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(1));
    expect(value.privacyRequests[0]).toMatchObject({ shield: true, workerGeneration: 1 });
    // Nothing is claimed before the worker answers.
    expect(frames).toEqual([]);
    value.privacyReply(value.privacyRequests[0]!.requestId, {
      shielded: true, realFrameGeneration: 4,
    });
    expect(await shielding).toBe(true);
    expect(frames).toEqual([{
      type: WORKER_PRIVACY_FRAME.SHIELDED,
      epochId: EPOCH_ID,
      revision: 1,
      workerGeneration: 5,
      inputReleased: true,
      routes: [{ routeId: SESSION_ID, routeGeneration: 11 }],
    }]);

    // A route added under the shield is reported as a complete new set.
    expect(await value.host.handle(prepare({
      requestId: 'request_222222222',
      sessionId: 'session_222222222',
      capability: 'b'.repeat(43),
      routeGeneration: 12,
    }))).toBe(true);
    expect(frames[1]).toEqual({
      type: WORKER_PRIVACY_FRAME.SHIELDED,
      epochId: EPOCH_ID,
      revision: 1,
      workerGeneration: 5,
      inputReleased: true,
      routes: [
        { routeId: SESSION_ID, routeGeneration: 11 },
        { routeId: 'session_222222222', routeGeneration: 12 },
      ],
    });

    // A release for another epoch is not honoured.
    expect(await value.host.sendPrivacyFrame({ ...releaseFrame(), epochId: 'epoch_9999999999999999' }))
      .toBe(false);
    const releasing = value.host.sendPrivacyFrame(releaseFrame());
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(2));
    expect(value.privacyRequests[1]).toMatchObject({ shield: false });
    value.privacyReply(value.privacyRequests[1]!.requestId, {
      shielded: false, realFrameGeneration: 6,
    });
    expect(await releasing).toBe(true);
    expect(frames[2]).toEqual({
      type: WORKER_PRIVACY_FRAME.RELEASED,
      epochId: EPOCH_ID,
      secretCleanupComplete: true,
      freshFrameWorkerGeneration: 7,
    });
    expect(frames).toHaveLength(3);
  });

  it('shields immediately with no routes when no worker is connected', async () => {
    const value = harness();
    const frames = collect(value.host);
    expect(await value.host.sendPrivacyFrame(shieldFrame())).toBe(true);
    expect(value.privacyRequests).toEqual([]);
    expect(frames).toEqual([{
      type: WORKER_PRIVACY_FRAME.SHIELDED,
      epochId: EPOCH_ID,
      revision: 1,
      workerGeneration: 0,
      inputReleased: true,
      routes: [],
    }]);
    expect(await value.host.sendPrivacyFrame(releaseFrame())).toBe(true);
    expect(frames[1]).toEqual({
      type: WORKER_PRIVACY_FRAME.RELEASED,
      epochId: EPOCH_ID,
      secretCleanupComplete: true,
      freshFrameWorkerGeneration: 1,
    });
  });

  it('shields a newly admitted worker before forwarding any command to it', async () => {
    const value = harness();
    const frames = collect(value.host);
    expect(await value.host.sendPrivacyFrame(shieldFrame())).toBe(true);

    const starting = value.host.start();
    await vi.waitFor(() => expect(value.authenticate()).toBe(true));
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(1));
    expect(value.privacyRequests[0]).toMatchObject({ shield: true, workerGeneration: 1 });
    // Held: the worker is not admitted until its shield is acknowledged.
    expect(value.host.available()).toBe(false);
    expect(await value.host.handle(prepare())).toBe(false);
    expect(value.sent).toEqual([]);

    value.privacyReply(value.privacyRequests[0]!.requestId, {
      shielded: true, realFrameGeneration: 0,
    });
    await starting;
    expect(value.host.available()).toBe(true);
    expect(await value.host.handle(prepare())).toBe(true);
    expect(value.outbound).toEqual(['privacy:true', `command:${REMOTE_DESKTOP_MSG.PREPARE}`]);
    expect(frames.at(-1)).toEqual({
      type: WORKER_PRIVACY_FRAME.SHIELDED,
      epochId: EPOCH_ID,
      revision: 1,
      workerGeneration: 1,
      inputReleased: true,
      routes: [{ routeId: SESSION_ID, routeGeneration: 11 }],
    });
  });

  it('never emits SHIELDED when the worker reply is missing or contradictory', async () => {
    const value = harness({ privacyReplyTimeoutMs: 20 });
    await startAuthenticated(value);
    const frames = collect(value.host);

    expect(await value.host.sendPrivacyFrame(shieldFrame())).toBe(false);
    expect(value.privacyRequests).toHaveLength(1);

    const contradictory = value.host.sendPrivacyFrame(shieldFrame(2));
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(2));
    value.privacyReply(value.privacyRequests[1]!.requestId, {
      shielded: false, realFrameGeneration: 3,
    });
    expect(await contradictory).toBe(false);
    expect(frames).toEqual([]);
    // Unconfirmed epochs cannot be released either.
    expect(await value.host.sendPrivacyFrame(releaseFrame(2))).toBe(false);
  });

  it('tears the generation down when a shielded admission is not acknowledged', async () => {
    const errors: unknown[] = [];
    const value = harness({
      privacyReplyTimeoutMs: 20,
      onBackgroundError: (error) => errors.push(error),
    });
    expect(await value.host.sendPrivacyFrame(shieldFrame())).toBe(true);
    const starting = value.host.start();
    await vi.waitFor(() => expect(value.authenticate()).toBe(true));
    await starting;
    expect(value.host.available()).toBe(false);
    expect(value.sent).toEqual([]);
    expect(errors).toContainEqual(expect.objectContaining({
      message: 'macos_remote_desktop_worker_host_privacy_shield_failed',
    }));
  });

  it('keeps the frame generation monotonic across a worker restart', async () => {
    const value = harness();
    await startAuthenticated(value);
    const frames = collect(value.host);
    const shielding = value.host.sendPrivacyFrame(shieldFrame());
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(1));
    value.privacyReply(value.privacyRequests[0]!.requestId, {
      shielded: true, realFrameGeneration: 10,
    });
    expect(await shielding).toBe(true);
    expect(frames[0]).toMatchObject({ workerGeneration: 11 });

    value.lifecycle.emit({ type: 'lock' });
    value.lifecycle.emit({ type: 'unlock' });
    await vi.waitFor(() => expect(value.serverStarts).toHaveBeenCalledTimes(2));
    expect(value.authenticate()).toBe(true);
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(2));
    expect(value.privacyRequests[1]).toMatchObject({ shield: true, workerGeneration: 2 });
    // The fresh worker counts from zero again.
    value.privacyReply(value.privacyRequests[1]!.requestId, {
      shielded: true, realFrameGeneration: 0,
    });
    await vi.waitFor(() => expect(value.host.available()).toBe(true));

    const releasing = value.host.sendPrivacyFrame(releaseFrame());
    await vi.waitFor(() => expect(value.privacyRequests).toHaveLength(3));
    value.privacyReply(value.privacyRequests[2]!.requestId, {
      shielded: false, realFrameGeneration: 1,
    });
    expect(await releasing).toBe(true);
    const released = frames.at(-1)!;
    expect(released).toMatchObject({ type: WORKER_PRIVACY_FRAME.RELEASED });
    expect((released as { freshFrameWorkerGeneration: number }).freshFrameWorkerGeneration)
      .toBeGreaterThan(11);
  });

  it('coalesces overlapping readiness poll and PREPARE probes within the same generation', async () => {
    let calls = 0;
    let resolveProbe!: (readiness: {
      screenRecording: boolean;
      encoder: boolean;
      accessibility: boolean;
      clipboard: boolean;
      disclosure: boolean;
    }) => void;
    const value = harness({
      readinessPollMs: 100,
      inspectReadiness: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            screenRecording: true,
            encoder: true,
            accessibility: true,
            clipboard: true,
            disclosure: true,
          };
        }
        return await new Promise((resolve) => {
          resolveProbe = resolve;
        });
      },
    });
    await startAuthenticated(value);
    expect(calls).toBe(1);

    // Wait for the periodic poll to kick off probe #2.
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 500 });

    // A PREPARE arriving while poll #2 is in-flight shares the active probe
    // instead of spawning a concurrent readiness subprocess.
    const preparePromise = value.host.handle(prepare());
    expect(calls).toBe(2);

    resolveProbe({
      screenRecording: true,
      encoder: true,
      accessibility: true,
      clipboard: true,
      disclosure: true,
    });
    expect(await preparePromise).toBe(true);
    expect(calls).toBe(2);
    value.host.close();
  });

  it('keeps localPermissionReadiness null (unknown) when inspectReadiness returns unverified fallback or throws, while reflecting genuine denied', async () => {
    const failedStartup = harness({
      inspectReadiness: async () => markMacosReadinessUnverified({
        screenRecording: false,
        encoder: false,
        accessibility: false,
        clipboard: false,
        disclosure: false,
      }),
    });
    await failedStartup.host.start();
    expect(failedStartup.host.localPermissionReadiness()).toBeNull();
    failedStartup.host.close();

    // Genuine VIEW-only readiness (screenRecording granted, accessibility denied) starts and exposes real booleans.
    const deniedHost = harness({
      inspectReadiness: async () => ({
        screenRecording: true,
        encoder: true,
        accessibility: false,
        clipboard: false,
        disclosure: true,
      }),
    });
    await startAuthenticated(deniedHost);
    expect(deniedHost.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: false,
    });
    deniedHost.host.close();

    // Runtime transition into unverified fallback clears cached booleans back to null.
    let failMode: 'ready' | 'unverified' = 'ready';
    const value = harness({
      inspectReadiness: async () => {
        if (failMode === 'unverified') {
          return markMacosReadinessUnverified({
            screenRecording: false,
            encoder: false,
            accessibility: false,
            clipboard: false,
            disclosure: false,
          });
        }
        return {
          screenRecording: true,
          encoder: true,
          accessibility: true,
          clipboard: true,
          disclosure: true,
        };
      },
    });
    await startAuthenticated(value);
    expect(value.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: true,
    });
    failMode = 'unverified';
    await value.host.handle(prepare());
    expect(value.host.localPermissionReadiness()).toBeNull();
    value.host.close();

    // Runtime exception inside inspectReadiness also clears cached booleans back to null.
    let shouldThrow = false;
    const throwingHost = harness({
      inspectReadiness: async () => {
        if (shouldThrow) throw new Error('worker crashed');
        return {
          screenRecording: true,
          encoder: true,
          accessibility: true,
          clipboard: true,
          disclosure: true,
        };
      },
    });
    await startAuthenticated(throwingHost);
    expect(throwingHost.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: true,
    });
    shouldThrow = true;
    await throwingHost.host.handle(prepare());
    expect(throwingHost.host.localPermissionReadiness()).toBeNull();
    throwingHost.host.close();
  });

  it('retains the last trusted VIEW readiness sample while an async refresh for the same session is in flight, then drops to unknown on failure or subject change', async () => {
    let probeCount = 0;
    let releaseSlowProbe!: (r: { screenRecording: boolean; encoder: boolean; accessibility: boolean; clipboard: boolean; disclosure: boolean }) => void;
    let activeUser = USER;
    const viewHost = harness({
      resolveUserSession: async () => activeUser,
      inspectReadiness: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          return {
            screenRecording: true,
            encoder: true,
            accessibility: false,
            clipboard: false,
            disclosure: true,
          };
        }
        return await new Promise((resolve) => {
          releaseSlowProbe = resolve;
        });
      },
    });
    await startAuthenticated(viewHost);
    expect(viewHost.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: false,
    });

    // While refresh probe #2 is in-flight for the SAME session, cached sample stays available instead of flashing unknown.
    const slowPrepare = viewHost.host.handle(prepare());
    await vi.waitFor(() => expect(probeCount).toBe(2));
    expect(viewHost.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: false,
    });

    // Unverified fallback settles -> drops cached sample back to null (unknown).
    releaseSlowProbe(markMacosReadinessUnverified({
      screenRecording: false,
      encoder: false,
      accessibility: false,
      clipboard: false,
      disclosure: false,
    }));
    await slowPrepare;
    expect(viewHost.host.localPermissionReadiness()).toBeNull();
    viewHost.host.close();
  });

  it('prevents stale delayed probes from an invalidated generation (fast_user_switch) from overwriting or clearing the new user readiness', async () => {
    const userB: MacosUserSession = {
      name: 'other-user',
      uid: 502,
      gid: 20,
      home: '/Users/other-user',
      tempDir: '/private/var/folders/test/T2/',
    };
    let currentUser = USER;
    let probeCalls = 0;
    let settleStaleSuccess!: (r: { screenRecording: boolean; encoder: boolean; accessibility: boolean; clipboard: boolean; disclosure: boolean }) => void;
    let settleStaleFailure!: (err: Error) => void;

    // 1) Stale delayed success from user A cannot overwrite user B's verified readiness.
    const hostA = harness({
      readinessPollMs: 100,
      resolveUserSession: async () => currentUser,
      inspectReadiness: async (_artifact, user) => {
        probeCalls += 1;
        if (user.uid === USER.uid) {
          if (probeCalls === 1) {
            return { screenRecording: true, encoder: true, accessibility: false, clipboard: false, disclosure: true };
          }
          return await new Promise((resolve) => {
            settleStaleSuccess = resolve;
          });
        }
        return { screenRecording: true, encoder: true, accessibility: true, clipboard: true, disclosure: true };
      },
    });
    await startAuthenticated(hostA);
    expect(hostA.host.localPermissionReadiness()).toEqual({ screenRecording: true, accessibility: false });

    // Trigger poll #2 (in-flight for User A), then switch to User B before poll #2 returns.
    await vi.waitFor(() => expect(probeCalls).toBe(2), { timeout: 1_000 });
    currentUser = userB;
    hostA.lifecycle.emit({ type: 'fast_user_switch' });
    // Switching user clears stale User A readiness synchronously before User B authenticates.
    expect(hostA.host.localPermissionReadiness()).toBeNull();

    // Wait for User B's generation to authenticate and publish its own readiness.
    await vi.waitFor(() => expect(hostA.authenticate()).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(hostA.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: true,
    }), { timeout: 1_000 });

    // Stale delayed response from User A settles with outdated denied/unverified flags -> MUST be ignored!
    settleStaleSuccess({ screenRecording: false, encoder: false, accessibility: false, clipboard: false, disclosure: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(hostA.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: true,
    });
    hostA.host.close();

    // 2) Stale delayed failure/rejection from old user also cannot clear new user's readiness.
    currentUser = USER;
    let callsB = 0;
    const hostB = harness({
      readinessPollMs: 100,
      resolveUserSession: async () => currentUser,
      inspectReadiness: async (_artifact, user) => {
        callsB += 1;
        if (user.uid === USER.uid) {
          if (callsB === 1) {
            return { screenRecording: true, encoder: true, accessibility: true, clipboard: true, disclosure: true };
          }
          return await new Promise((_resolve, reject) => {
            settleStaleFailure = reject;
          });
        }
        return { screenRecording: true, encoder: true, accessibility: false, clipboard: false, disclosure: true };
      },
    });
    await startAuthenticated(hostB);
    await vi.waitFor(() => expect(callsB).toBe(2), { timeout: 1_000 });
    currentUser = userB;
    hostB.lifecycle.emit({ type: 'fast_user_switch' });
    await vi.waitFor(() => expect(hostB.authenticate()).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(hostB.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: false,
    }), { timeout: 1_000 });

    settleStaleFailure(new Error('old_user_probe_timed_out'));
    await new Promise((r) => setTimeout(r, 20));
    expect(hostB.host.localPermissionReadiness()).toEqual({
      screenRecording: true,
      accessibility: false,
    });
    hostB.host.close();
  });
});
