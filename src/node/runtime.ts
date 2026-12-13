import type { RemoteDesktopTrafficHistory } from '../../shared/remote-desktop-traffic.js';
import {
  CONTROLLED_NODE_ABI_GLIBC217, CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD, normalizeControlledNodeAbiProfile,
} from '../../shared/controlled-node-abi.js';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTROLLED_NODE_ARTIFACT_ASSETS, CONTROLLED_NODE_OS_MAC } from '../../shared/controlled-node-artifacts.js';
import { CONTROLLED_NODE_LOCAL_DAEMONS_RESCAN_MS } from '../../shared/controlled-node-host-link.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  QR_AUTH_MSG,
  SERVER_CLAIM_STATE,
  type DaemonClaimUpdatedMessage,
} from '../../shared/anonymous-qr-auth.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY,
  CONTROLLED_NODE_WORKER_REFRESH_MSG,
  CONTROLLED_NODE_WORKER_REFRESH_PHASE,
} from '../../shared/controlled-node-worker-refresh.js';
import {
  CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS,
  DAEMON_UPGRADE_BLOCK_REASON,
  DAEMON_UPGRADE_TARGET_LATEST,
} from '../../shared/daemon-upgrade.js';
import { compareImcodesVersions } from '../../shared/imcodes-version.js';
import { DAEMON_VERSION } from '../util/version.js';
import {
  AuthenticatedWebSocketClient,
  type AuthenticatedWebSocketFactory,
  type AuthenticatedWebSocketOptions,
} from '../transport/authenticated-websocket.js';
import { discoverLocalDaemonServerIds } from './local-daemon-discovery.js';
import { MachineExecWorker } from './machine-exec-worker.js';
import { ComputerUseWorker } from './computer-use-worker.js';
import {
  getStartupDiagnosticsLog,
  STARTUP_DIAGNOSTIC_EVENT,
  STARTUP_DIAGNOSTICS_HEALTH_LEASE_TIMEOUT_MS,
  type StartupDiagnosticsLog,
} from './startup-diagnostics.js';
import {
  downloadControlledNodeMacosRemoteDesktopComponentSet,
  probeControlledNodeArtifactMetadata,
  refreshControlledNodeRemoteDesktopWorker,
  startControlledNodeUpgradeScavenger,
  startControlledNodeSelfUpgrade,
  type ControlledNodeRemoteDesktopWorkerCommitFence,
  type ControlledNodeRemoteDesktopWorkerRefreshContext,
  type ControlledNodeRemoteDesktopWorkerRefreshResult,
} from './self-upgrade.js';
import {
  promoteMacosRemoteDesktopArtifact,
  pruneMacosRemoteDesktopArtifactStoreBacklog,
  selectMacosRemoteDesktopArtifact,
  type VerifiedMacosRemoteDesktopArtifact,
} from './macos-remote-desktop-artifact.js';
import { defaultMacosRemoteDesktopArtifactStoreRoot } from './macos-remote-desktop-production.js';
import type { ControlledNodeCredential } from './enrollment.js';
import {
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_MSG,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  validateControlledFileTransferRequest,
  validateControlledFileTransferResponse,
} from '../../shared/transport/file-transfer.js';
import {
  handleFileDownload,
  handleFileDownloadStream,
  handleFileDirectoryList,
  handleFilePathHandle,
  handleFileUploadFetch,
  handleFileDelete,
  handleMacosOpenFullDiskAccess,
  type FileTransferSender,
} from '../daemon/file-transfer-handler.js';
import {
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_ERROR,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  refreshMachineDirectUploadAuthority,
  refreshMachineDirectFetchAuthority,
  validateMachineDirectFetchRequest,
  validateMachineDirectUploadRequest,
} from '../../shared/machine-direct-file-transfer.js';
import { receiveMachineDirectUpload, sendMachineDirectFetch } from '../daemon/machine-direct-transfer.js';
import { isPortForwardMessageType } from '../../shared/port-forward.js';
import { PortForwardEngine } from '../daemon/port-forward-engine.js';
import {
  controlledNodePortForwardStateDir,
  PORT_FORWARD_IDENTITY_BASENAME,
  PORT_FORWARD_TRUSTED_PEERS_BASENAME,
} from '../daemon/port-forward-trust-cli.js';
import { defaultCredentialPath } from './enrollment.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_TERMINAL_REASON,
  hasRemoteDesktopIndependentRouteGeneration,
  isRemoteDesktopMessageType,
  validateRemoteDesktopDaemonCommand,
  type RemoteDesktopActiveRouteSummary,
  type RemoteDesktopDaemonCommand,
  type RemoteDesktopDaemonMessage,
} from '../../shared/remote-desktop.js';
import {
  RemoteDesktopWorkerHost,
  type RemoteDesktopWorkerHostOptions,
} from './remote-desktop-worker-host.js';
import {
  MacosRemoteDesktopWorkerHost,
  type MacosRemoteDesktopWorkerHostOptions,
} from './macos-remote-desktop-worker-host.js';
import {
  LinuxRemoteDesktopWorkerHost,
  type LinuxRemoteDesktopWorkerHostOptions,
} from './linux-remote-desktop-worker-host.js';
import {
  REMOTE_DESKTOP_SESSION_PROFILE_CAPABILITIES,
  resolveRemoteDesktopSessionProfile,
} from '../../shared/remote-desktop-platform.js';
import { dispatchRemoteDesktopCommand } from './remote-desktop-dispatch.js';
import { isRemoteDesktopFeatureEnabled } from '../../shared/remote-desktop-feature.js';
import {
  REMOTE_DESKTOP_LOCAL_MANAGEMENT,
  REMOTE_DESKTOP_LOCAL_PERMISSION_STATE,
  type RemoteDesktopLocalConnection,
  type RemoteDesktopLocalExtras,
  type RemoteDesktopLocalPermissionState,
} from '../../shared/remote-desktop-local-management.js';
import { buildLocalPanelExtras } from './local-panel-extras.js';
import { probeMacosAppFullDiskAccess } from './macos-fs-delegate-client.js';
import { CLOCK_SYNC_FIELD, ServerClockEstimator } from '../../shared/clock-sync.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY,
  REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_PERMISSION_MSG,
  REMOTE_DESKTOP_INSTALL_MSG,
} from '../../shared/remote-desktop-install.js';
import { CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY } from '../../shared/controlled-node-service.js';
import { cleanupLegacyWindowsUpgradeRescue } from './legacy-upgrade-rescue.js';
import {
  CONTROLLED_NODE_AUTO_UNLOCK_ACTION,
  CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY,
  CONTROLLED_NODE_AUTO_UNLOCK_ERROR,
  validateControlledNodeAutoUnlockCommand,
  type ControlledNodeAutoUnlockError,
} from '../../shared/controlled-node-auto-unlock.js';
import { incrementCounter } from '../util/metrics.js';
import logger from '../util/logger.js';
import { ControlledNodeConnectionTracker, type ControlledNodeConnectionStatus } from './connection-status.js';
import type { ControlledNodeEndpointSelector } from './server-endpoints.js';
import {
  REMOTE_DESKTOP_ADAPTER_CAPABILITIES,
  REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
  REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY,
  REMOTE_DESKTOP_RELAY_CAP_CAPABILITY,
  REMOTE_DESKTOP_CONSENT_MSG,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  REMOTE_DESKTOP_NODE_CONTEXT_MSG,
  REMOTE_DESKTOP_PRIVACY_MSG,
  REMOTE_DESKTOP_SHELL_MSG,
  REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY,
  validateRemoteDesktopNodeAuthorityContext,
  validateRemoteDesktopShellMessage,
  type RemoteDesktopAdapterCapability,
} from '../../shared/remote-desktop-access.js';
import { assignedIdentityOfAck } from './controlled-node-id-adoption.js';
import {
  LocalRemoteDesktopConsentProvider,
} from '../daemon/remote-desktop-consent-provider.js';
import {
  RemoteDesktopPrivacyBarrier,
} from './remote-desktop-privacy-ipc.js';
import {
  WorkerConsentUi,
  type WorkerConsentInboundFrame,
} from './remote-desktop-consent-ipc.js';
import type { WorkerPrivacyInboundFrame } from './remote-desktop-privacy-ipc.js';
import { refreshX11DisplayProbe, x11DisplayProbeIsStale } from './linux-x11-display.js';
import {
  checkLinuxPasswordlessSudo,
  isLinuxRootUser,
  linuxDesktopProvisionSupported,
  linuxGraphicalDisplayAvailable,
  provisionLinuxDesktopEnvironment,
  type LinuxDesktopProvisionResult,
} from './linux-desktop-environment.js';
import {
  RemoteDesktopSignedShellController,
  type RemoteDesktopSignedShellLauncher,
} from './remote-desktop-shell-launch.js';

/** Server → controlled node: auth succeeded; connection is live (bridge.ts heartbeat path). */
const CONTROLLED_NODE_AUTH_ACK_TYPE = 'heartbeat_ack' as const;

export function controlledNodeWebSocketUrl(serverUrl: string, serverId: string): string {
  const url = new URL(`/api/server/${encodeURIComponent(serverId)}/ws`, serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/**
 * Rewrite the absolute Server times a remote-desktop command carries onto the
 * local clock. Only the two authority deadlines; everything else is untouched,
 * and without a clock sample nothing changes.
 */
export function translateServerDeadlines<T extends Record<string, unknown>>(
  message: T,
  clock: Pick<ServerClockEstimator, 'synchronized' | 'serverToLocal'>,
): T {
  if (!clock.synchronized) return message;
  let translated: Record<string, unknown> | null = null;
  for (const key of ['expiresAt', 'leaseExpiresAt'] as const) {
    const value = message[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) continue;
    translated ??= { ...message };
    translated[key] = clock.serverToLocal(value);
  }
  return (translated ?? message) as T;
}

export function isControlledNodeAuthAck(message: Record<string, unknown>): boolean {
  return message.type === CONTROLLED_NODE_AUTH_ACK_TYPE;
}

export interface ControlledNodeRemoteDesktopWorker {
  available(): boolean;
  librariesAvailable?(): boolean;
  /** Reload a newly published sidecar after an atomic on-disk swap. */
  reloadFromDisk?(): boolean;
  sessionCapabilities?(): readonly string[];
  adapterCapabilities?(): readonly RemoteDesktopAdapterCapability[];
  localPermissionReadiness?(): { screenRecording: boolean; accessibility: boolean } | null;
  sendConsentFrame?(frame: Record<string, unknown>): Promise<boolean> | boolean;
  sendPrivacyFrame?(frame: Record<string, unknown>): Promise<boolean> | boolean;
  onConsentFrame?(handler: (frame: WorkerConsentInboundFrame) => void): () => void;
  onPrivacyFrame?(handler: (frame: WorkerPrivacyInboundFrame) => void): () => void;
  supportsDefaultShieldedRoute?(): boolean;
  handle(message: RemoteDesktopDaemonCommand): Promise<boolean>;
  trafficStatus?(): RemoteDesktopTrafficHistory;
  activeConnections?(): readonly RemoteDesktopLocalConnection[];
  stopConnection?(publicId: string): Promise<boolean>;
  stopAllConnections?(): Promise<void>;
  setAccessPaused?(paused: boolean): Promise<void> | void;
  applyAutoUnlockSecret?(secret: string | null): Promise<boolean>;
  /** macOS: whether this host has somewhere to keep a sign-in secret. */
  supportsAutoUnlock?(): boolean;
  autoUnlockConfigured?(): Promise<boolean>;
  /** Retire connection-scoped routes while keeping a verified sidecar warm. */
  onDaemonDisconnected?(): void;
  /** Clear disconnect-grace timers once the Relay WebSocket re-authenticates. */
  onDaemonReconnected?(): void;
  /** True while any session authority is tracked (including pre-peerConnected handshake). */
  hasTrackedSessions?(): boolean;
  /** Active sessions held by this worker so a restarted Relay can re-attach them. */
  activeRouteAuthorities?(): readonly RemoteDesktopActiveRouteSummary[];
  close(): void;
}

export interface PlatformRemoteDesktopWorkerSelection {
  worker: ControlledNodeRemoteDesktopWorker;
  /** Only macOS needs an authenticated GUI-sidecar before capability sampling. */
  startup?: () => Promise<void>;
}

class UnavailableRemoteDesktopWorkerHost implements ControlledNodeRemoteDesktopWorker {
  available(): boolean { return false; }
  sessionCapabilities(): readonly string[] { return []; }
  adapterCapabilities(): readonly RemoteDesktopAdapterCapability[] { return []; }
  async handle(): Promise<boolean> { return false; }
  activeConnections(): readonly RemoteDesktopLocalConnection[] { return []; }
  async stopConnection(): Promise<boolean> { return false; }
  async stopAllConnections(): Promise<void> {}
  close(): void {}
}

/**
 * Platform-discriminated production boundary. macOS is selectable only when
 * the caller supplies native peer-identity/readiness dependencies; without
 * those non-inferable proofs the daemon remains unavailable rather than
 * falling back to the Windows host.
 */
export function createPlatformRemoteDesktopWorkerHost(input: {
  platform: NodeJS.Platform;
  arch: string;
  onMessage(message: RemoteDesktopDaemonMessage): void;
  windows?: RemoteDesktopWorkerHostOptions;
  macos?: MacosRemoteDesktopWorkerHostOptions;
  linux?: LinuxRemoteDesktopWorkerHostOptions;
  headless?: boolean;
  trafficStorePath?: string;
}): PlatformRemoteDesktopWorkerSelection {
  if (input.headless) return { worker: new UnavailableRemoteDesktopWorkerHost() };
  if (input.platform === 'win32') {
    const worker = new RemoteDesktopWorkerHost(input.onMessage, { ...input.windows, trafficStorePath: input.trafficStorePath ?? input.windows?.trafficStorePath });
    return worker.available()
      ? { worker, startup: () => worker.start() }
      : { worker };
  }
  if (input.platform === 'darwin'
    && (input.arch === 'arm64' || input.arch === 'x64')
    && input.macos) {
    const worker = new MacosRemoteDesktopWorkerHost(input.onMessage, {
      ...input.macos,
      trafficStorePath: input.trafficStorePath ?? input.macos.trafficStorePath,
      runtime: { platform: input.platform, arch: input.arch },
    });
    return { worker, startup: () => worker.start() };
  }
  if (input.platform === 'linux' && input.arch === 'x64') {
    const worker = new LinuxRemoteDesktopWorkerHost(input.onMessage, { ...input.linux, trafficStorePath: input.trafficStorePath ?? input.linux?.trafficStorePath });
    return worker.available()
      ? {
        worker,
        startup: async () => {
          if (!worker.librariesAvailable()) return;
          await worker.start();
        },
      }
      : { worker };
  }
  return { worker: new UnavailableRemoteDesktopWorkerHost() };
}

class StartupGatedAuthenticatedWebSocketClient extends AuthenticatedWebSocketClient {
  private startRequested = false;
  private cancelled = false;

  constructor(
    options: AuthenticatedWebSocketOptions,
    private readonly prepare: () => Promise<void>,
    private readonly onCancelled: () => void,
  ) {
    super(options);
  }

  override start(): void {
    if (this.startRequested || this.cancelled) return;
    this.startRequested = true;
    const connect = (): void => {
      if (!this.cancelled) super.start();
    };
    void this.prepare().then(connect, connect);
  }

  override stop(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.onCancelled();
    super.stop();
  }
}

class FinalizingAuthenticatedWebSocketClient extends AuthenticatedWebSocketClient {
  private finalized = false;

  constructor(
    options: AuthenticatedWebSocketOptions,
    private readonly finalize: () => void,
  ) {
    super(options);
  }

  override stop(): void {
    if (!this.finalized) {
      this.finalized = true;
      this.finalize();
    }
    super.stop();
  }
}

export interface ControlledNodeRuntimeOptions {
  remoteDesktopTrafficStorePath?: string;
  /**
   * Injected so the install path can be exercised without a server, a notary
   * and four signed binaries. The default implementation downloads this
   * release's component set and promotes it.
   */
  installMacosRemoteDesktopComponents?: () => Promise<boolean | {
    installedVersion?: string;
    targetVersion?: string;
    artifactSha256?: string;
    reason?: string;
  }>;
  /** Test seam: the Server clock estimate used to translate deadlines. */
  serverClock?: ServerClockEstimator;
  /** Test seam: whether the store already holds a verified set for this release. */
  macosRemoteDesktopComponentsInstalled?: () => Promise<boolean>;
  /** Test seam: the removal of old macOS worker releases (default: the store's bounded prune, drained over short passes). */
  pruneMacosRemoteDesktopReleases?: (input: { isBusy: () => boolean }) => Promise<unknown>;
  /** Injected for the same reason: raising a real TCC prompt needs a real Mac. */
  requestMacosRemoteDesktopPermissions?: () => Promise<boolean>;
  onAuthenticated?: () => void | Promise<void>;
  /**
   * Called with the identity the server puts in every authenticated heartbeat ack. Wired only for a node whose credential has no public
   * ID (a pre-migration enrollment), so a modern node pays nothing; the callee must never throw into the ack path.
   */
  onAssignedIdentity?: (identity: { nodeId: unknown; serverId: unknown }) => void | Promise<void>;
  onClaimUpdated?: (message: DaemonClaimUpdatedMessage) => void | Promise<void>;
  onAuthenticationError?: (error: unknown) => void;
  /** Called for every authenticated server heartbeat acknowledgement. */
  onHeartbeatAck?: () => void | Promise<void>;
  /**
   * Called whenever the connection machinery does something: a connection attempt, an opened socket, a failure, a
   * scheduled retry. It is the node's proof of life while the server cannot be reached (see
   * CONTROLLED_NODE_LIVENESS_*): an outage keeps producing these, a wedged process does not.
   */
  onConnectionActivity?: (kind?: string) => void;
  /**
   * The addresses this node may dial: its credential's origin first, then root-pinned and server-advertised alternates, with
   * rotation after repeated failures (src/node/server-endpoints.ts). Absent = the credential's origin only.
   */
  endpoints?: ControlledNodeEndpointSelector | null;
  /** Reads one durable failed Windows one-shot upgrade after rollback. */
  readPreviousUpgradeFailure?: () => Promise<{ targetVersion: string; reason?: string } | null>;
  /**
   * Pure observability seam (test injection only in production it always
   * defaults to the process-wide singleton). Never used for any
   * upgrade/rollback/fencing decision.
   */
  diagnostics?: StartupDiagnosticsLog;
  /**
   * Test seam: the daemons bound on this computer (serverIds only). Defaults to
   * reading each user's `.imcodes/server.json`; see local-daemon-discovery.ts.
   */
  discoverLocalDaemons?: () => Promise<string[]>;
  remoteDesktopWorker?: ControlledNodeRemoteDesktopWorker;
  /**
   * Native macOS production dependencies. Omission is deliberately unavailable:
   * uid/code-signing/TCC/disclosure evidence cannot be inferred in TypeScript.
  */
  macosRemoteDesktopWorker?: MacosRemoteDesktopWorkerHostOptions;
  /**
   * Separately verified account-shell sidecar. Absence keeps the signed-shell
   * capability unadvertised even when the capture Worker is available.
   */
  remoteDesktopSignedShell?: {
    available(): boolean;
    executablePath: string;
    launcher: RemoteDesktopSignedShellLauncher;
  };
  cleanupLegacyUpgradeRescue?: () => Promise<void>;
  /**
   * First-install repair seam. The downloadable node executable is a single
   * file, so a freshly enrolled Windows node may initially have no native
   * worker beside it even when its main version already matches the Server.
   */
  repairMissingRemoteDesktopWorker?: (targetVersion: string) => ReturnType<typeof startControlledNodeSelfUpgrade>;
  /** Refresh an already-installed worker independently of daemon upgrades. */
  refreshRemoteDesktopWorker?: (
    context: ControlledNodeRemoteDesktopWorkerRefreshContext,
  ) => Promise<ControlledNodeRemoteDesktopWorkerRefreshResult>;
  /** Test seam for a Linux box with no graphical session (see linux-desktop-environment.ts). */
  linuxDesktop?: {
    displayAvailable(): boolean;
    provisionSupported(): boolean;
    provision(): Promise<LinuxDesktopProvisionResult>;
    checkElevation?(): Promise<boolean>;
  };
  linuxRemoteDesktopWorker?: LinuxRemoteDesktopWorkerHostOptions;
  /** Test seam for the normal Server-requested upgrade path. */
  startSelfUpgrade?: typeof startControlledNodeSelfUpgrade;
  /** Test seam for crash-left self-upgrade staging recovery at process start. */
  upgradeStagingRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Persisted before construction; the runtime owns enforcement, not storage. */
  remoteDesktopAccessPaused?: boolean;
  credentialPath?: string;
  portForwardStateDir?: string;
  probeMacosPermissions?: () => Promise<{
    fullDiskAccess: RemoteDesktopLocalPermissionState;
    daemonFullDiskAccess?: RemoteDesktopLocalPermissionState;
  }>;
  /** Reads the active Coding Daemon process's own verified macOS FDA status (`fda-status.json`), never this node's FDA. */
  readDaemonFullDiskAccess?: () => Promise<RemoteDesktopLocalPermissionState>;
}

export interface ControlledNodeRuntimeClient extends AuthenticatedWebSocketClient {
  remoteDesktopAccessStatus(): { paused: boolean; connections: readonly RemoteDesktopLocalConnection[]; traffic?: RemoteDesktopTrafficHistory };
  /** Host name and (macOS) permission state for the local panel; read off state the node already keeps, never probed. */
  remoteDesktopLocalExtras(): RemoteDesktopLocalExtras;
  /** Which server address the node dials and, when it cannot reach it, why. No secret. */
  connectionStatus(): ControlledNodeConnectionStatus;
  setRemoteDesktopAccessPaused(paused: boolean): Promise<void>;
  stopAllRemoteDesktopConnections(): Promise<void>;
  stopRemoteDesktopConnection(publicId: string): Promise<boolean>;
}

const REMOTE_DESKTOP_WORKER_REPAIR_RETRY_MS = 5 * 60_000;
const REMOTE_DESKTOP_WORKER_CURRENT_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const MACOS_REMOTE_DESKTOP_INSTALL_RETRY_MS = 5 * 60_000;
const MACOS_REMOTE_DESKTOP_CURRENT_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * How soon components that ARE installed but did not start are started again.
 * Much shorter than the install back-off because the usual cause is a state a
 * person changes in seconds -- the screen was locked when the node started --
 * and nothing else would ever run start-up again.
 */
const MACOS_REMOTE_DESKTOP_START_RETRY_MS = 30_000;
export { CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS };
// Server-side version convergence is deliberately scheduled five seconds after
// authentication. Wait through that window before attempting a same-version
// repair so an actually stale node performs one atomic upgrade, not two.
const REMOTE_DESKTOP_WORKER_REPAIR_AUTH_GRACE_MS = 10_000;

export function createControlledNodeRuntime(
  credential: ControlledNodeCredential,
  createSocket: AuthenticatedWebSocketFactory = (url) => new WebSocket(url),
  options: ControlledNodeRuntimeOptions = {},
): ControlledNodeRuntimeClient {
  const worker = new MachineExecWorker();
  const computerUseWorker = new ComputerUseWorker(credential);
  let client!: AuthenticatedWebSocketClient;
  let onMacosRemoteDesktopProfileChanged = (): void => undefined;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  startControlledNodeUpgradeScavenger(options.upgradeStagingRoot);
  // Pure observability: records what this startup actually observed. See
  // ./startup-diagnostics.ts. Armed once, for the lifetime of THIS process,
  // against the same 120s window the Server's restart_health gate enforces —
  // not re-armed per reconnect, so a process that keeps reconnecting every
  // few seconds without ever publishing a lease still reports the timeout
  // instead of resetting it forever.
  const diagnostics = options.diagnostics ?? getStartupDiagnosticsLog();
  let authAckObservedOnce = false;
  let healthLeasePublishObservedOnce = false;
  diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.PROCESS_START, { platform, arch, pid: process.pid });
  diagnostics.armHealthLeaseTimeout(STARTUP_DIAGNOSTICS_HEALTH_LEASE_TIMEOUT_MS);
  const headlessProfile = normalizeControlledNodeAbiProfile(credential.abiProfile) === CONTROLLED_NODE_ABI_GLIBC217;
  const platformWorker: PlatformRemoteDesktopWorkerSelection = headlessProfile ? { worker: new UnavailableRemoteDesktopWorkerHost() } : options.remoteDesktopWorker
    ? { worker: options.remoteDesktopWorker }
    : createPlatformRemoteDesktopWorkerHost({
      trafficStorePath: options.remoteDesktopTrafficStorePath,
      platform,
      arch,
      onMessage: (message) => {
        logger.debug({
          type: (message as { type?: unknown }).type,
          reason: (message as { reason?: unknown }).reason,
        }, 'remote-desktop worker message forwarded');
        if ((message as { type?: unknown }).type === REMOTE_DESKTOP_MSG.TERMINAL
          && typeof (message as { sessionId?: unknown }).sessionId === 'string') {
          legacyRemoteDesktopSessions.delete((message as { sessionId: string }).sessionId);
        }
        client.send(message);
        if ((message as { type?: unknown }).type === REMOTE_DESKTOP_MSG.TERMINAL) {
          queueMicrotask(() => checkDeferredDaemonUpgrade());
        }
      },
      macos: options.macosRemoteDesktopWorker ? {
        ...options.macosRemoteDesktopWorker,
        onLifecycleNotice: (notice) => {
          options.macosRemoteDesktopWorker?.onLifecycleNotice?.(notice);
          logger.info(notice, 'macOS remote-desktop lifecycle transition');
        },
        onProfileChanged: () => {
          options.macosRemoteDesktopWorker?.onProfileChanged?.();
          onMacosRemoteDesktopProfileChanged();
        },
      } : undefined,
      linux: options.linuxRemoteDesktopWorker,
      windows: {
        platform,
        onWorkerCrash: (crash) => {
      // A native fault would otherwise reach the browser as a bare
      // `worker_failed`, indistinguishable from an ordinary disconnect.
          incrementCounter('remote_desktop.worker_crash', {
            exception: `0x${crash.exceptionCode.toString(16)}`,
            module: crash.module,
          });
          logger.warn({
            pid: crash.pid,
            exceptionCode: `0x${crash.exceptionCode.toString(16)}`,
            module: crash.module,
            moduleOffset: crash.moduleOffset,
          }, 'remote desktop worker crashed');
        },
        onPrepareTimeout: () => {
          // No session/capability/desktop detail is logged. This exists to
          // distinguish a native pre-offer wedge from ordinary ICE negotiation
          // failures while the host recycles the authenticated worker.
          incrementCounter('remote_desktop.prepare_timeout');
          logger.warn('remote desktop worker did not complete prepare; recycling');
        },
        onOfferTimeout: () => {
          incrementCounter('remote_desktop.offer_timeout');
          logger.warn('remote desktop worker did not answer offer; recycling');
        },
      },
    });
  const remoteDesktopWorker = platformWorker.worker;
  const remoteDesktopWorkerStartup = platformWorker.startup;
  const remoteDesktopFeatureEnabled = !headlessProfile && isRemoteDesktopFeatureEnabled(
    process.env.IMCODES_REMOTE_DESKTOP_ENABLED,
    process.env.NODE_ENV,
  );
  let remoteDesktopWorkerAvailable = false;
  let workerAdapterCapabilities: readonly RemoteDesktopAdapterCapability[] = [];
  let workerSessionCapabilities: readonly string[] = [];
  let remoteDesktopEnabled = false;
  let remoteDesktopAccessPaused = options.remoteDesktopAccessPaused === true;
  let remoteDesktopAutoUnlockAvailable = false;
  let defaultShieldedRouteAvailable = false;
  let signedShellAvailable = false;
  let advertisedAdapterCapabilities: readonly RemoteDesktopAdapterCapability[] = [];
  /**
   * A macOS worker that is running and authenticated but lacks Screen
   * Recording advertises its capture-less profile, and nothing more. That set
   * cannot open a session -- no capture capability, and `remoteDesktopEnabled`
   * stays false -- but it is exactly what the browser reads as "one grant away"
   * and turns into the 申请权限 button. Advertising nothing in this state is what
   * left a Mac with a working worker showing no remote-desktop button at all.
   */
  let permissionRequiredCapabilities: readonly string[] = [];
  /**
   * Linux: the worker is installed but the box has no X server at all (a
   * plain server). Advertising remote desktop there only fails at session
   * start, so the node instead offers the install that sets up a basic
   * desktop, and runs it when the owner clicks 启用远程控制.
   */
  const linuxDesktop = options.linuxDesktop ?? {
    displayAvailable: () => linuxGraphicalDisplayAvailable(),
    provisionSupported: () => linuxDesktopProvisionSupported(),
    provision: () => provisionLinuxDesktopEnvironment(),
    checkElevation: async () => isLinuxRootUser() || await checkLinuxPasswordlessSudo(),
  };
  let linuxDesktopMissing = false;
  let linuxDesktopProvisionInFlight = false;
  let linuxSudoRequired = false;
  let linuxSudoKnown = false;
  let linuxDesktopAutoProvisionNextAttemptAt = 0;
  let autoProvisionLinuxDesktopIfReady = (): boolean => false;
  const refreshLinuxElevationState = async (): Promise<void> => {
    if (platform !== 'linux') return;
    try {
      const canElevate = await (linuxDesktop.checkElevation?.()
        ?? (isLinuxRootUser() || await checkLinuxPasswordlessSudo()));
      const nextRequired = !canElevate;
      linuxSudoKnown = true;
      if (linuxSudoRequired !== nextRequired) {
        linuxSudoRequired = nextRequired;
        refreshRemoteDesktopCapabilityState();
        republishCapabilitiesIfChanged();
      }
      autoProvisionLinuxDesktopIfReady();
    } catch {
      linuxSudoKnown = true;
      if (!linuxSudoRequired) {
        linuxSudoRequired = true;
        refreshRemoteDesktopCapabilityState();
        republishCapabilitiesIfChanged();
      }
    }
  };
  /**
   * A display socket is not a usable display (a Wayland desktop's or login
   * greeter's Xwayland rejects the worker), so on Linux the node probes each
   * socket and re-publishes when the set of openable displays changes. The
   * injected test seam is hermetic and never probes the real machine.
   */
  const linuxDisplayProbeEnabled = !headlessProfile && platform === 'linux' && !options.linuxDesktop;
  const refreshLinuxDisplayProbe = (): void => {
    if (!linuxDisplayProbeEnabled || !x11DisplayProbeIsStale()) return;
    void refreshX11DisplayProbe().then((changed) => {
      if (!changed) return;
      refreshRemoteDesktopCapabilityState();
      republishCapabilitiesIfChanged();
    }).catch((error) => {
      logger.warn({ err: error }, 'linux X11 display probe failed');
    });
  };
  /**
   * Set once this node's worker has become available at least once.
   *
   * The 30s retry below exists to recover a start that FAILED (the usual cause
   * is a state a person changes in seconds, like an unlocked screen) -- not to
   * keep an already-proven-healthy worker perpetually alive. Once it has
   * authenticated at least one generation, a later idle worker closing itself
   * (nobody ever asked for it) is not a failure to retry: forcing it back up
   * every 30s only respawns a fresh disclosure overlay -- unconditionally
   * visible the instant its process starts, real peer or not -- to idle for a
   * minute and repeat, an endless user-visible "1 viewing" flash. A real,
   * later PREPARE still starts the worker on demand (see the lazy-start guard
   * around `dispatchRemoteDesktopCommand` below).
   *
   * Declared here (not lower, where it used to live) so `refreshRemote
   * DesktopCapabilityState` below can read it on its very first call.
   */
  let macosRemoteDesktopEverAvailable = false;
  /**
   * macOS only: the component set's own on-disk installed-and-verified state
   * for this exact release (see `isInstalledForThisRelease` inside
   * `installMacosRemoteDesktopComponents`, which is what actually sets this).
   * Independent of `macosRemoteDesktopEverAvailable`: a machine can be fully
   * installed while its worker has not yet live-started even once this run
   * (the code above's own locked-screen example), and this signal still
   * proves it in that gap.
   */
  let macosRemoteDesktopInstalledForRelease = false;
  /**
   * macOS only: the session/adapter capabilities a live connection most
   * recently proved this machine can actually serve. `available()` on
   * `src/node/macos-remote-desktop-worker-host.ts` is keyed to
   * `authenticated` -- true only while a worker's control socket happens to
   * be connected RIGHT NOW, false the instant it disconnects, including the
   * ordinary, expected gap between one worker generation closing and the
   * next one authenticating (`onDisconnect`'s own restart there, unrelated to
   * and not changed by this fix). Without this cache, that transient,
   * entirely normal gap made a fully-installed, actively-used machine
   * advertise itself as "please install remote desktop" every time the
   * capability snapshot was read during it -- confirmed live on two
   * real machines (m3, mini-2), each flipping to that wrong state on a
   * ~60s cycle. `ready` and `installable` must reflect whether this
   * machine's component set is installed and has been proven to work, not
   * whether a worker process happens to be connected at this exact instant.
   */
  let macosRemoteDesktopProvenSessionCapabilities: readonly string[] = [];
  let macosRemoteDesktopProvenAdapterCapabilities: readonly RemoteDesktopAdapterCapability[] = [];

  const refreshRemoteDesktopCapabilityState = (): void => {
    refreshLinuxDisplayProbe();
    let remoteDesktopWorkerAvailableNow = false;
    try {
      remoteDesktopWorkerAvailableNow = remoteDesktopWorker.available();
    } catch {
      remoteDesktopWorkerAvailableNow = false;
    }
    let declaredAdapterCapabilities: readonly RemoteDesktopAdapterCapability[] = [];
    try {
      declaredAdapterCapabilities = remoteDesktopWorker.adapterCapabilities?.() ?? [];
    } catch {
      // A broken feature probe cannot widen the node's advertisement.
    }
    const filteredAdapterCapabilities = remoteDesktopWorkerAvailableNow && remoteDesktopFeatureEnabled
      ? [...new Set(declaredAdapterCapabilities)].filter((capability) => {
        if (!(REMOTE_DESKTOP_ADAPTER_CAPABILITIES as readonly string[]).includes(capability)) return false;
        if (capability === REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY) {
          return typeof remoteDesktopWorker.sendConsentFrame === 'function'
            && typeof remoteDesktopWorker.onConsentFrame === 'function';
        }
        if (capability === REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY) {
          return typeof remoteDesktopWorker.sendPrivacyFrame === 'function'
            && typeof remoteDesktopWorker.onPrivacyFrame === 'function';
        }
        return true;
      })
      : [];
    let declaredSessionCapabilities: readonly string[] = [REMOTE_DESKTOP_CAPABILITY];
    try {
      declaredSessionCapabilities = remoteDesktopWorker.sessionCapabilities?.()
        ?? [REMOTE_DESKTOP_CAPABILITY];
    } catch {
      declaredSessionCapabilities = [];
    }
    const filteredSessionCapabilities = remoteDesktopWorkerAvailableNow && remoteDesktopFeatureEnabled
      ? [...new Set(declaredSessionCapabilities)].filter((capability) => (
        capability === REMOTE_DESKTOP_CAPABILITY
        || (REMOTE_DESKTOP_SESSION_PROFILE_CAPABILITIES as readonly string[]).includes(capability)
      ))
      : [];
    if (remoteDesktopWorkerAvailableNow && filteredSessionCapabilities.length > 0) {
      // Remember exactly what a live connection just proved this machine can
      // do, so the ordinary gap before the next worker generation
      // authenticates (see macos-remote-desktop-worker-host.ts's own
      // onDisconnect restart -- unrelated to and unchanged by this fix) has
      // something real to fall back to instead of nothing.
      macosRemoteDesktopProvenSessionCapabilities = filteredSessionCapabilities;
      macosRemoteDesktopProvenAdapterCapabilities = filteredAdapterCapabilities;
    }
    // macOS only: a worker proven to work at least once this run, or whose
    // component set is independently verified installed for this release
    // (macosRemoteDesktopInstalledForRelease covers the gap before that first
    // proof -- e.g. a locked screen at daemon start), is READY even while
    // genuinely disconnected between generations. That gap is the worker's
    // own connection lifecycle, not this machine's install state, and the
    // two must not be conflated -- every other platform's `available()`
    // already means exactly "ready" with nothing to fall back to, so this
    // only ever widens macOS, and only when there is a real proven profile to
    // widen it with.
    const macosProvenReady = platform === 'darwin'
      && (macosRemoteDesktopEverAvailable || macosRemoteDesktopInstalledForRelease)
      && macosRemoteDesktopProvenSessionCapabilities.length > 0;
    remoteDesktopWorkerAvailable = remoteDesktopWorkerAvailableNow || macosProvenReady;
    workerAdapterCapabilities = remoteDesktopWorkerAvailable && remoteDesktopFeatureEnabled
      ? (remoteDesktopWorkerAvailableNow ? filteredAdapterCapabilities : macosRemoteDesktopProvenAdapterCapabilities)
      : [];
    workerSessionCapabilities = remoteDesktopWorkerAvailable && remoteDesktopFeatureEnabled
      ? (remoteDesktopWorkerAvailableNow ? filteredSessionCapabilities : macosRemoteDesktopProvenSessionCapabilities)
      : [];
    const profile = resolveRemoteDesktopSessionProfile([
      ...workerSessionCapabilities,
      ...workerAdapterCapabilities,
    ]);
    remoteDesktopEnabled = remoteDesktopWorkerAvailable
      && remoteDesktopFeatureEnabled
      && profile !== null;
    const linuxWorkerMissingLibraries = platform === 'linux'
      && remoteDesktopWorkerAvailableNow
      && !(remoteDesktopWorker.librariesAvailable?.() ?? true);
    linuxDesktopMissing = platform === 'linux'
      && remoteDesktopFeatureEnabled
      && (!linuxDesktop.displayAvailable() || linuxWorkerMissingLibraries);
    if (linuxDesktopMissing) remoteDesktopEnabled = false;
    const captureCapabilities = Object.values(REMOTE_DESKTOP_CAPTURE_CAPABILITY) as readonly string[];
    permissionRequiredCapabilities = remoteDesktopWorkerAvailable
      && remoteDesktopFeatureEnabled
      && profile === null
      && workerSessionCapabilities.includes(REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS)
      && !workerSessionCapabilities.some((capability) => captureCapabilities.includes(capability))
      ? [
        ...workerSessionCapabilities,
        ...workerAdapterCapabilities.filter((capability) => capability === REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY),
      ]
      : [];
    const enabledAdapters = remoteDesktopEnabled ? workerAdapterCapabilities : [];
    // Windows keeps the secret in its SYSTEM worker; macOS in the root node, so
    // it additionally needs a host that actually has a store to keep it in.
    remoteDesktopAutoUnlockAvailable = remoteDesktopEnabled
      && (profile?.platform === 'windows'
        || (profile?.platform === 'macos'
          && (remoteDesktopWorker.supportsAutoUnlock?.() ?? false)));
    try {
      defaultShieldedRouteAvailable = remoteDesktopEnabled
        && enabledAdapters.includes(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY)
        && typeof remoteDesktopWorker.sendPrivacyFrame === 'function'
        && typeof remoteDesktopWorker.onPrivacyFrame === 'function'
        && (remoteDesktopWorker.supportsDefaultShieldedRoute?.() ?? false);
    } catch {
      defaultShieldedRouteAvailable = false;
    }
    try {
      // The signed account shell is a Windows sidecar. A macOS profile that
      // claimed it would be refused whole by the shared profile resolver.
      signedShellAvailable = remoteDesktopEnabled
        && profile?.platform !== 'macos'
        && enabledAdapters.includes(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY)
        && defaultShieldedRouteAvailable
        && (options.remoteDesktopSignedShell?.available() ?? false);
    } catch {
      signedShellAvailable = false;
    }
    advertisedAdapterCapabilities = [
      ...enabledAdapters.filter((capability) => (
        capability !== REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY
      )),
      ...(signedShellAvailable ? [REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY] : []),
    ];
  };
  refreshRemoteDesktopCapabilityState();
  const remoteDesktopWorkerNeedsRepair = (): boolean => (platform === 'win32' || platform === 'linux')
    && arch === 'x64'
    && remoteDesktopFeatureEnabled
    && !remoteDesktopWorkerAvailable;
  // PREPARE admission and sidecar replacement share one synchronous fence.
  // A PREPARE that has entered the handler before refresh starts is counted
  // before its first await, so refresh cannot pass its final commit check
  // while that session is still being admitted. A PREPARE arriving after the
  // final fence is claimed is rejected until the new worker is active.
  let remoteDesktopPrepareInFlight = 0;
  // Compatibility fallback for legacy worker adapters that do not expose
  // activeConnections(). Legacy worker adapters do not expose a connection
  // list, so keep a small
  // lease-indexed fence for sessions admitted through those adapters so a
  // refresh cannot replace a worker while a route is live, but also so a lost
  // STOP/CANCEL edge cannot starve every later refresh forever.  LEASE extends
  // the deadline; expiry is the protocol's authoritative teardown boundary.
  const legacyRemoteDesktopSessions = new Map<string, number>();
  const pruneLegacyRemoteDesktopSessions = (now: number): void => {
    for (const [sessionId, leaseExpiresAt] of legacyRemoteDesktopSessions) {
      if (leaseExpiresAt < now) legacyRemoteDesktopSessions.delete(sessionId);
    }
  };
  let remoteDesktopWorkerCommitFenceHeld = false;
  const remoteDesktopWorkerHasActiveConnections = (): boolean => {
    try {
      if (!remoteDesktopWorker.available()) return false;
      if (remoteDesktopWorker.hasTrackedSessions?.()) return true;
      // Older worker adapters predate activeConnections(). Their absence must
      // not turn every reconnect into a permanently busy refresh. Production
      // hosts expose the method; legacy adapters are fenced by the synchronous
      // PREPARE counter below and continue with an observable refresh result.
      if (!remoteDesktopWorker.activeConnections) {
        pruneLegacyRemoteDesktopSessions(options.now?.() ?? Date.now());
        return legacyRemoteDesktopSessions.size > 0;
      }
      return remoteDesktopWorker.activeConnections().length > 0;
    }
    catch { return true; }
  };
  const remoteDesktopWorkerBusy = (): boolean => remoteDesktopPrepareInFlight > 0
    || remoteDesktopWorkerHasActiveConnections();
  const nodeUpgradeBlockedByRdOrCommit = (): boolean => remoteDesktopWorkerBusy()
    || remoteDesktopWorkerCommitFenceHeld;
  const remoteDesktopCommitFence: ControlledNodeRemoteDesktopWorkerCommitFence = {
    acquire: () => {
      if (remoteDesktopWorkerCommitFenceHeld || upgradeInFlight || remoteDesktopWorkerBusy()) return null;
      remoteDesktopWorkerCommitFenceHeld = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        remoteDesktopWorkerCommitFenceHeld = false;
        queueMicrotask(() => checkDeferredDaemonUpgrade());
      };
    },
  };
  // macOS advertises the same intent under its own name and installs by a
  // different mechanism: the components are published into a store with
  // rollback and a last-known-good selector, so nothing replaces the running
  // executable and the process does not restart. Recomputed rather than
  // captured, because a successful install must stop offering itself without
  // waiting for a reconnect.
  const macosRemoteDesktopComponentsInstallable = (): boolean => platform === 'darwin'
    && (arch === 'arm64' || arch === 'x64')
    && remoteDesktopFeatureEnabled
    && !remoteDesktopWorkerAvailable;
  // What `installMacosRemoteDesktopComponents` itself gates on, which is
  // deliberately wider than `macosRemoteDesktopComponentsInstallable` above:
  // that function ALSO drives the browser's "Install" affordance and the
  // manual-request fallback to Windows-style repair, so it stops once a
  // worker exists. But `installMacosRemoteDesktopComponents` already makes
  // its own safe, idempotent, version-aware decision of whether anything
  // needs to change -- `isInstalledForThisRelease` below no-ops when the
  // installed release's workerVersion already matches this daemon's. Reusing
  // the narrower check as this function's OWN entry gate meant a Mac that
  // received its first release ever could not receive a second one: once any
  // worker was installed, `remoteDesktopWorkerAvailable` stayed true forever,
  // this function returned false before it ever asked the store a question,
  // and every later daemon version -- including one carrying a real fix for
  // this exact adapter -- went undelivered, silently, on every reconnect.
  const macosRemoteDesktopUpdateCheckEligible = (): boolean => platform === 'darwin'
    && (arch === 'arm64' || arch === 'x64')
    && remoteDesktopFeatureEnabled;
  let macosRemoteDesktopInstallInFlight = false;
  let macosRemoteDesktopConfiguring = false;
  let macosRemoteDesktopInstallNextAttemptAt = 0;
  let macosRemoteDesktopStartNextAttemptAt = 0;
  let pendingMacosRemoteDesktopRefresh = false;
  let pendingMacosRemoteDesktopRefreshForce = false;
  // macosRemoteDesktopEverAvailable now declared above, alongside
  // refreshRemoteDesktopCapabilityState, which reads it on its first call.
  let upgradeInFlight = false;
  let missingWorkerRepairInFlight = false;
  let pendingDaemonUpgradeTarget: string | undefined;
  let upgradeHandoffDeadlineAt: number | null = null;
  const isRemoteDesktopConfiguring = (): boolean => !remoteDesktopEnabled
    && !remoteDesktopAccessPaused
    && (linuxDesktopProvisionInFlight || macosRemoteDesktopConfiguring || missingWorkerRepairInFlight);
  const armUpgradeHandoffWatchdog = (): void => {
    if (platform !== 'win32') return;
    upgradeHandoffDeadlineAt = (options.now?.() ?? Date.now())
      + CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS;
  };
  const clearUpgradeGate = (): void => {
    upgradeInFlight = false;
    missingWorkerRepairInFlight = false;
    clearConfiguringRepublishTimer();
    upgradeHandoffDeadlineAt = null;
  };
  const reportStalledUpgradeHandoff = (): void => {
    if (!upgradeInFlight || upgradeHandoffDeadlineAt === null) return;
    if ((options.now?.() ?? Date.now()) < upgradeHandoffDeadlineAt) return;
    if (!client.send({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS,
    })) return;
    // One generation emits this recovery edge once. Keep the upgrade gate
    // claimed until the Server's signed rescue restarts the process.
    upgradeHandoffDeadlineAt = null;
    logger.warn('controlled node upgrade handoff timed out; requesting signed rescue');
  };
  // Attended consent. The UI lives in the signed worker, so the provider can
  // only ask while that worker is usable; `surfaceState()` re-probes per
  // request rather than trusting a value cached at startup.
  const consentUi = new WorkerConsentUi({
    // A worker double without a consent channel yields "cannot ask", which the
    // provider turns into a cancel -- never into an approval.
    send: (frame) => remoteDesktopWorker.sendConsentFrame?.(frame) ?? false,
    subscribe: (handler) => remoteDesktopWorker.onConsentFrame?.(handler) ?? (() => {}),
  }, { now: () => options.now?.() ?? Date.now() });
  // Authority is connection-generation bound: every reconnect invalidates the
  // approvals minted under the previous one.
  let authoritativeHostId = '';
  let daemonGeneration = -1;
  const consentProvider = new LocalRemoteDesktopConsentProvider({
    ui: consentUi,
    daemonGeneration: () => daemonGeneration,
    hostId: () => authoritativeHostId,
    now: () => options.now?.() ?? Date.now(),
    onTeardownFailure: (approvalId) => {
      // A prompt stuck on the local user's screen is its own hazard, even
      // though the decision it carried was already reported.
      incrementCounter('remote_desktop.consent_teardown_failed');
      logger.warn({ approvalId }, 'remote desktop consent prompt teardown failed');
    },
  });

  // Management privacy rides the SAME authenticated node channel as everything
  // else. No second credential or nonce: a barrier that needed its own secret
  // would just be one more thing to steal, and this channel is already the
  // authority boundary for every other privileged operation here.
  const privacyBarrier = new RemoteDesktopPrivacyBarrier({
    transport: {
      send: (frame) => remoteDesktopWorker.sendPrivacyFrame?.(frame) ?? false,
      subscribe: (handler) => remoteDesktopWorker.onPrivacyFrame?.(handler) ?? (() => {}),
    },
    // The endpoint credential identifies the authenticated transport, not the
    // canonical physical host. Privacy/consent both stay closed until the
    // Server supplies the current canonical context explicitly.
    hostId: () => authoritativeHostId,
    daemonGeneration: () => daemonGeneration,
    now: () => options.now?.() ?? Date.now(),
    // A replacement PREPARE follows BEGIN. Native re-emits its complete
    // actual route set after every route change; forward those later proofs so
    // the Server can compare against its durable authoritative snapshot.
    onShieldedUpdate: (ack) => client.send(ack as unknown as Record<string, unknown>),
    onRecoveryRequired: (reason) => {
      incrementCounter('remote_desktop.privacy_recovery_required', { reason });
      logger.warn({ reason }, 'remote desktop privacy recovery required');
    },
  });
  let signedShellController: RemoteDesktopSignedShellController | null = null;
  const ensureSignedShellController = (): void => {
    if (signedShellController || !signedShellAvailable || !options.remoteDesktopSignedShell) return;
    signedShellController = new RemoteDesktopSignedShellController({
      executablePath: options.remoteDesktopSignedShell.executablePath,
      serverOrigin: credential.serverUrl,
      launcher: options.remoteDesktopSignedShell.launcher,
      expectedContext: () => (
        authoritativeHostId && daemonGeneration >= 0
          ? { hostId: authoritativeHostId, endpointGeneration: daemonGeneration }
          : null
      ),
      now: () => options.now?.() ?? Date.now(),
      onRecoveryRequired: (reason) => {
        const epochId = privacyBarrier.activeEpochId();
        if (!epochId || !authoritativeHostId || daemonGeneration < 0) return;
        const recovery = validateRemoteDesktopShellMessage({
          type: REMOTE_DESKTOP_SHELL_MSG.RECOVERY_REQUIRED,
          hostId: authoritativeHostId,
          epochId,
          endpointGeneration: daemonGeneration,
          reason,
        });
        if (recovery.ok) client.send(recovery.value as unknown as Record<string, unknown>);
      },
    });
  };
  ensureSignedShellController();

  let checkDeferredDaemonUpgrade: () => void = () => {};
  let remoteDesktopWorkerRepairEligibleAt: number | null = null;
  let remoteDesktopWorkerRepairNextAttemptAt = 0;
  let remoteDesktopWorkerRefreshNextAttemptAt = 0;
  let remoteDesktopWorkerRefreshInFlight = false;
  let authenticationPersisted = false;
  let authenticationPersistenceInFlight = false;
  let legacyUpgradeRescueCleanupStarted = false;
  let previousUpgradeFailureReported = false;
  const activeMachineDirectTransfers = new Set<string>();
  const portForwardStateDir = options.portForwardStateDir
    ?? controlledNodePortForwardStateDir(options.credentialPath ?? defaultCredentialPath());
  const portForwardEngine = new PortForwardEngine({
    sendWs: (msg) => client.send(msg),
    getWsBufferedAmount: () => client.getBufferedAmount(),
    identityFilePath: join(portForwardStateDir, PORT_FORWARD_IDENTITY_BASENAME),
    trustedPeersFilePath: join(portForwardStateDir, PORT_FORWARD_TRUSTED_PEERS_BASENAME),
  });
  const reportAuthenticationError = (error: unknown) => {
    try {
      options.onAuthenticationError?.(error);
    } catch {
      // Error reporting must not strand the retry gate or create a rejection.
    }
  };
  const reportPreviousUpgradeFailure = (): void => {
    if (previousUpgradeFailureReported || !options.readPreviousUpgradeFailure) return;
    previousUpgradeFailureReported = true;
    void options.readPreviousUpgradeFailure().then((failure) => {
      if (!failure) return;
      client.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: failure.reason ?? DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
        targetVersion: failure.targetVersion,
      });
    }).catch(() => {
      // The persisted diagnostic is optional: a read failure must never affect a live node.
    });
  };

  const persistAuthentication = () => {
    if (authenticationPersisted || authenticationPersistenceInFlight) return;
    authenticationPersistenceInFlight = true;
    let result: void | Promise<void>;
    try {
      result = options.onAuthenticated?.();
    } catch (error) {
      authenticationPersistenceInFlight = false;
      reportAuthenticationError(error);
      return;
    }
    void Promise.resolve(result).then(
      () => { authenticationPersisted = true; },
      reportAuthenticationError,
    ).finally(() => {
      authenticationPersistenceInFlight = false;
    });
  };
  const componentArch = arch === 'arm64' ? 'arm64' : 'x64';
  const storeRoot = defaultMacosRemoteDesktopArtifactStoreRoot(componentArch);
  /**
   * Old worker releases are removed from the store: every worker build publishes a new 15-17 MB release directory and nothing
   * removed one (334 of them, 4.9 GB, on one Mac). Once at start (the first authenticated heartbeat) and after every promotion;
   * never while an install is running, short bounded passes, a failure is logged and changes nothing.
   */
  let macosReleasePruneInFlight = false;
  let macosReleasePruneStartedOnce = false;
  const pruneMacosRemoteDesktopReleases = (): void => {
    if (platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64') || macosReleasePruneInFlight) return;
    macosReleasePruneInFlight = true;
    const isBusy = (): boolean => macosRemoteDesktopInstallInFlight;
    void Promise.resolve()
      .then(() => (options.pruneMacosRemoteDesktopReleases ?? ((input: { isBusy: () => boolean }) =>
        pruneMacosRemoteDesktopArtifactStoreBacklog(storeRoot, { runtime: { platform, arch: componentArch }, isBusy })))({ isBusy }))
      .then((summary) => {
        const removed = (summary as { removed?: number } | undefined)?.removed ?? 0;
        if (removed > 0) logger.info({ summary }, 'removed old macOS remote-desktop worker releases');
      })
      .catch((error) => { logger.warn({ err: error }, 'macOS remote-desktop worker release cleanup failed'); })
      .finally(() => { macosReleasePruneInFlight = false; });
  };
  /** Whether the store's selected macOS component set is THIS release's. */
  const isInstalledForThisRelease = options.macosRemoteDesktopComponentsInstalled
    ?? (options.installMacosRemoteDesktopComponents ? async () => false : async () => {
      const selected = await selectMacosRemoteDesktopArtifact(storeRoot, 'current', {
        runtime: { platform, arch: componentArch },
      }).catch(() => null);
      return selected?.manifest.workerVersion === DAEMON_VERSION;
    });
  /**
   * Fetch this release's macOS component set and publish it.
   *
   * Unlike the Windows repair below, nothing restarts: the components live in
   * their own store and the running executable is untouched. Promotion is
   * transactional -- it verifies the staged set with the same Apple checks the
   * daemon applies on a user's Mac, and a failure leaves the previous
   * selectors exactly as they were.
   *
   * The staging directory is temporary and removed either way. A half-written
   * set left beside the store is a set some later code might mistake for a
   * release.
   */
  const installMacosRemoteDesktopComponents = async (force = false): Promise<boolean> => {
    if (macosRemoteDesktopInstallInFlight || upgradeInFlight || !macosRemoteDesktopUpdateCheckEligible()) return false;
    const refreshAttemptId = randomUUID();
    const emitMacRefreshStatus = (
      phase: typeof CONTROLLED_NODE_WORKER_REFRESH_PHASE[keyof typeof CONTROLLED_NODE_WORKER_REFRESH_PHASE],
      fields: Record<string, string> = {},
    ): void => {
      client.send({
        type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
        attemptId: refreshAttemptId,
        phase,
        recordedAt: Date.now(),
        ...fields,
      });
    };
    const markMacosRefreshDeferred = (): void => {
      pendingMacosRemoteDesktopRefresh = true;
      pendingMacosRemoteDesktopRefreshForce = pendingMacosRemoteDesktopRefreshForce || force;
      macosRemoteDesktopStartNextAttemptAt = 0;
      macosRemoteDesktopInstallNextAttemptAt = 0;
    };
    if (remoteDesktopWorkerBusy()) {
      markMacosRefreshDeferred();
      emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED, { reason: 'worker_busy' });
      return false;
    }
    // A failed automatic attempt waits before trying again. Without this every
    // reconnect re-downloads, and a server that cannot serve the set turns a
    // flapping link into a request loop. An explicit click ignores the delay:
    // the person asking has new information the node does not.
    const now = options.now?.() ?? Date.now();
    // Already installed for THIS release: fetching it again cannot help. The
    // components are present and not running, which is a start-up failure --
    // most often a screen that was locked when the node started. Start-up ran
    // once and never again, so the Mac stayed unoffered after it was unlocked,
    // while the node re-downloaded the release every window and flipped the
    // selector back over whatever set was installed.
    if (force || now >= macosRemoteDesktopStartNextAttemptAt) {
      // Claimed before the check: verifying the store is not free, and this
      // runs on every heartbeat.
      macosRemoteDesktopStartNextAttemptAt = now + MACOS_REMOTE_DESKTOP_START_RETRY_MS;
      macosRemoteDesktopInstallInFlight = true;
      let installedForThisRelease = false;
      try {
        installedForThisRelease = await isInstalledForThisRelease();
        // The capability computation's own persistent, connection-lifecycle-
        // independent "is this machine set up" signal -- see
        // macosRemoteDesktopInstalledForRelease's own doc comment.
        macosRemoteDesktopInstalledForRelease = installedForThisRelease;
        if (installedForThisRelease) {
          // Retry the START itself only until it first succeeds (or on an
          // explicit force). After that this worker has proven it CAN come up;
          // an idle close from here on is real demand disappearing, not a
          // start-up failure, and forcing it back up every retry window would
          // only be an endless respawn -- see macosRemoteDesktopEverAvailable.
          if (force || !macosRemoteDesktopEverAvailable) {
            const releaseStartupFence = remoteDesktopCommitFence.acquire();
            if (!releaseStartupFence) {
              if (remoteDesktopWorkerBusy()) {
                markMacosRefreshDeferred();
                emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED, { reason: 'worker_busy' });
              }
              return false;
            }
            try {
              try {
                await remoteDesktopWorkerStartup?.();
              } catch (error) {
                logger.warn({ err: error }, 'installed macOS remote-desktop components did not start');
              }
              try {
                macosRemoteDesktopEverAvailable = macosRemoteDesktopEverAvailable
                  || remoteDesktopWorker.available();
              } catch {
                // Leave the flag as-is; a broken availability probe is not proof
                // of either state.
              }
            } finally {
              releaseStartupFence();
            }
          }
          republishCapabilitiesIfChanged();
        }
      } finally {
        macosRemoteDesktopInstallInFlight = false;
      }
      // A custom installer is already version-aware in its owning host and
      // keeps the historical no-download behaviour. The production installer
      // must still check the hosted sidecar release independently: the daemon
      // version can remain old while the worker has a newer signed target.
      if (installedForThisRelease && options.installMacosRemoteDesktopComponents) return false;
    } else {
      return false;
    }
    let resolvedCurrentAttempted = false;
    let resolvedCurrentArtifact: VerifiedMacosRemoteDesktopArtifact | null = null;
    const resolveCurrentArtifactOnce = async (): Promise<VerifiedMacosRemoteDesktopArtifact | null> => {
      if (!resolvedCurrentAttempted) {
        resolvedCurrentAttempted = true;
        resolvedCurrentArtifact = await selectMacosRemoteDesktopArtifact(storeRoot, 'current', {
          runtime: { platform, arch: componentArch },
        }).catch(() => null);
      }
      return resolvedCurrentArtifact;
    };
    const hasVerifiedInstalledMacosComponents = async (): Promise<boolean> => {
      if (options.installMacosRemoteDesktopComponents && options.macosRemoteDesktopWorker?.resolveVerifiedArtifact) {
        const verified = await options.macosRemoteDesktopWorker.resolveVerifiedArtifact().catch(() => null);
        return Boolean(verified);
      }
      const currentArtifact = await resolveCurrentArtifactOnce();
      if (currentArtifact) return true;
      const lastKnownGood = await selectMacosRemoteDesktopArtifact(storeRoot, 'lastKnownGood', {
        runtime: { platform, arch: componentArch },
      }).catch(() => null);
      if (lastKnownGood) return true;
      if (options.macosRemoteDesktopWorker?.resolveVerifiedArtifact) {
        const verified = await options.macosRemoteDesktopWorker.resolveVerifiedArtifact().catch(() => null);
        return Boolean(verified);
      }
      return false;
    };
    const isRemoteDesktopWorkerAvailableNow = (): boolean => {
      try {
        return remoteDesktopWorker.available();
      } catch {
        return false;
      }
    };
    const canAttemptInstalledMacosWorkerFallback = (allowWhenEverAvailable: boolean): boolean => Boolean(
      remoteDesktopWorkerStartup
      && !isRemoteDesktopWorkerAvailableNow()
      && (allowWhenEverAvailable || !macosRemoteDesktopEverAvailable),
    );
    const tryStartInstalledMacosWorkerFallback = async (allowWhenEverAvailable: boolean): Promise<void> => {
      if (!canAttemptInstalledMacosWorkerFallback(allowWhenEverAvailable)) return;
      if (!await hasVerifiedInstalledMacosComponents()) return;
      const releaseFallbackFence = remoteDesktopCommitFence.acquire();
      if (!releaseFallbackFence) return;
      try {
        try {
          await remoteDesktopWorkerStartup!();
          await remoteDesktopWorker.setAccessPaused?.(remoteDesktopAccessPaused);
        } catch (error) {
          logger.warn({ err: error }, 'installed macOS remote-desktop fallback components did not start');
        }
        try {
          macosRemoteDesktopEverAvailable = macosRemoteDesktopEverAvailable
            || remoteDesktopWorker.available();
        } catch {
          // Leave the flag as-is; a broken availability probe is not proof
          // of either state.
        }
        republishCapabilitiesIfChanged();
      } finally {
        releaseFallbackFence();
      }
    };
    if (!force && now < macosRemoteDesktopInstallNextAttemptAt) {
      if (canAttemptInstalledMacosWorkerFallback(false)) {
        macosRemoteDesktopInstallInFlight = true;
        try {
          await tryStartInstalledMacosWorkerFallback(false);
        } finally {
          macosRemoteDesktopInstallInFlight = false;
        }
      }
      return false;
    }
    macosRemoteDesktopInstallNextAttemptAt = now + MACOS_REMOTE_DESKTOP_INSTALL_RETRY_MS;
    macosRemoteDesktopInstallInFlight = true;
    macosRemoteDesktopConfiguring = true;
    republishConfiguringAfterMicrotask();
    emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED);
    let installedCurrentVersion: string | undefined;
    let installedTargetVersion: string | undefined;
    let installFailureReason: string | undefined;
    let installedArtifactSha256: string | undefined;
    let macosCommitRelease: (() => void) | null = null;
    const releaseMacosCommitFence = (): void => {
      macosCommitRelease?.();
      macosCommitRelease = null;
    };
    const install = options.installMacosRemoteDesktopComponents ?? (async () => {
      const fetchImpl = options.fetchImpl ?? fetch;
      const current = await resolveCurrentArtifactOnce();
      if (current?.manifest.workerVersion) {
        installedCurrentVersion = current.manifest.workerVersion;
        const probe = await probeControlledNodeArtifactMetadata({
          credential,
          target: { os: CONTROLLED_NODE_OS_MAC, arch: componentArch },
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET,
          runtimeArch: componentArch,
          fetchImpl,
        });
        if (probe.status === 'ok' && probe.version) {
          installedTargetVersion = probe.version;
          if (probe.sha256) installedArtifactSha256 = probe.sha256;
          const order = compareImcodesVersions(current.manifest.workerVersion, probe.version);
          if (order === null) {
            installFailureReason = 'worker_version_unparseable';
            return false;
          }
          if (order >= 0) {
            installFailureReason = order === 0 ? 'worker_current' : 'worker_downgrade_rejected';
            return false;
          }
        } else if (probe.status === 'unavailable') {
          logger.warn(
            { daemonVersion: DAEMON_VERSION, arch: componentArch },
            'macOS remote-desktop component set unavailable from the hosted release '
            + '(auto-install will retry)',
          );
          return false;
        }
      }
      const staging = await mkdtemp(join(tmpdir(), 'imcodes-macos-rd-install-'));
      try {
        const downloaded = await downloadControlledNodeMacosRemoteDesktopComponentSet({
          credential,
          target: { os: CONTROLLED_NODE_OS_MAC, arch: componentArch },
          dir: staging,
          fetchImpl,
        });
        if (!downloaded) {
          // The server has no signed macOS component set for THIS daemon
          // release (403/404/503). A worker release is allowed to advance
          // independently of the daemon carrier, so an older node can still
          // converge on the current signed component set. It used to pin this
          // request to DAEMON_VERSION, which made every stale Mac retry a
          // release that the server no longer published.
          logger.warn(
            { daemonVersion: DAEMON_VERSION, arch: componentArch },
            'macOS remote-desktop component set unavailable from the hosted release '
            + '(auto-install will retry)',
          );
          return false;
        }
        const manifest = await readFile(downloaded.manifestPath, 'utf8');
        const targetVersion = (() => {
          try {
            const parsed = JSON.parse(manifest) as { workerVersion?: unknown };
            return typeof parsed.workerVersion === 'string' ? parsed.workerVersion : undefined;
          } catch {
            return undefined;
          }
        })();
        if (!targetVersion) {
          installFailureReason = 'worker_version_missing';
          logger.warn({ arch: componentArch }, 'macOS remote-desktop component set has no worker version');
          return false;
        }
        installedTargetVersion = targetVersion;
        if (current?.manifest.workerVersion) {
          installedCurrentVersion = current.manifest.workerVersion;
          const order = compareImcodesVersions(current.manifest.workerVersion, targetVersion);
          if (order === null) {
            installFailureReason = 'worker_version_unparseable';
            return false;
          }
          if (order >= 0) {
            installFailureReason = order === 0 ? 'worker_current' : 'worker_downgrade_rejected';
            return false;
          }
        }
        macosCommitRelease = remoteDesktopCommitFence.acquire();
        if (!macosCommitRelease) {
          installFailureReason = 'worker_busy';
          return false;
        }
        const promoted = await promoteMacosRemoteDesktopArtifact({
          artifactDirectory: downloaded.componentDirectory,
          manifestPath: downloaded.manifestPath,
          storeRoot,
        });
        installedArtifactSha256 = promoted.setSha256 || downloaded.artifactSha256;
        return true;
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    });
    try {
      const installResult = await install();
      const installed = typeof installResult === 'boolean' ? installResult : !installResult.reason;
      if (typeof installResult !== 'boolean') {
        installedCurrentVersion = installResult.installedVersion ?? installedCurrentVersion;
        installedTargetVersion = installResult.targetVersion ?? installResult.installedVersion ?? installedTargetVersion;
        installedArtifactSha256 = installResult.artifactSha256 ?? installedArtifactSha256;
        installFailureReason = installResult.reason ?? installFailureReason;
      }
      if (installed) {
        if (!macosCommitRelease) {
          macosCommitRelease = remoteDesktopCommitFence.acquire();
          if (!macosCommitRelease) {
            if (remoteDesktopWorkerBusy()) {
              markMacosRefreshDeferred();
            }
            macosRemoteDesktopInstallNextAttemptAt = 0;
            macosRemoteDesktopInstallInFlight = false;
            emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED, {
              ...(installedCurrentVersion ? { installedVersion: installedCurrentVersion } : {}),
              ...(installedTargetVersion ? { targetVersion: installedTargetVersion } : {}),
              ...(installedArtifactSha256 ? { artifactSha256: installedArtifactSha256 } : {}),
              reason: 'worker_busy',
            });
            return false;
          }
        }
        macosRemoteDesktopInstallNextAttemptAt = (options.now?.() ?? Date.now()) + MACOS_REMOTE_DESKTOP_CURRENT_CHECK_INTERVAL_MS;
        logger.info('installed the macOS remote-desktop component set');
        macosRemoteDesktopInstalledForRelease = true;
        pruneMacosRemoteDesktopReleases();
        // START what was just installed. The adapter's startup runs once,
        // before the socket connects -- on a machine installing for the first
        // time that is exactly when there is nothing to start, so it failed,
        // and nothing ever ran it again. The components then sat verified in
        // the store while the node kept reporting them missing and fetching
        // them again every retry window, with the button in the browser
        // unchanged no matter how often it was pressed.
        try {
          await remoteDesktopWorkerStartup?.();
        } catch (error) {
          logger.warn({ err: error }, 'installed macOS remote-desktop components did not start');
        }
        releaseMacosCommitFence();
        try {
          macosRemoteDesktopEverAvailable = macosRemoteDesktopEverAvailable
            || remoteDesktopWorker.available();
        } catch {
          // Leave the flag as-is; a broken availability probe is not proof of
          // either state.
        }
        // Re-read rather than assume: starting does not imply readiness, and
        // screen recording may not be granted yet. Emit telemetry before
        // reconnecting so the status frame goes out on the live socket.
        macosRemoteDesktopConfiguring = false;
        macosRemoteDesktopInstallInFlight = false;
        clearConfiguringRepublishTimer();
        emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED, {
          installedVersion: installedTargetVersion ?? DAEMON_VERSION,
          targetVersion: installedTargetVersion ?? DAEMON_VERSION,
          ...(installedArtifactSha256 ? { artifactSha256: installedArtifactSha256 } : {}),
        });
        republishCapabilitiesIfChanged();
      } else if (installFailureReason === 'worker_busy') {
        if (remoteDesktopWorkerBusy()) {
          markMacosRefreshDeferred();
        }
        macosRemoteDesktopInstallNextAttemptAt = 0;
        macosRemoteDesktopInstallInFlight = false;
        emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED, {
          ...(installedCurrentVersion ? { installedVersion: installedCurrentVersion } : {}),
          ...(installedTargetVersion ? { targetVersion: installedTargetVersion } : {}),
          ...(installedArtifactSha256 ? { artifactSha256: installedArtifactSha256 } : {}),
          reason: 'worker_busy',
        });
      } else if (installFailureReason === 'worker_current') {
        macosRemoteDesktopInstallNextAttemptAt = (options.now?.() ?? Date.now()) + MACOS_REMOTE_DESKTOP_CURRENT_CHECK_INTERVAL_MS;
        const shouldFallback = canAttemptInstalledMacosWorkerFallback(force);
        if (!shouldFallback) macosRemoteDesktopInstallInFlight = false;
        emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED, {
          installedVersion: installedCurrentVersion ?? installedTargetVersion ?? DAEMON_VERSION,
          targetVersion: installedTargetVersion ?? installedCurrentVersion ?? DAEMON_VERSION,
          ...(installedArtifactSha256 ? { artifactSha256: installedArtifactSha256 } : {}),
          reason: installFailureReason,
        });
        if (shouldFallback) {
          releaseMacosCommitFence();
          await tryStartInstalledMacosWorkerFallback(force);
          macosRemoteDesktopInstallInFlight = false;
        }
      } else {
        if (installFailureReason === 'worker_downgrade_rejected') {
          macosRemoteDesktopInstallNextAttemptAt = (options.now?.() ?? Date.now()) + MACOS_REMOTE_DESKTOP_CURRENT_CHECK_INTERVAL_MS;
        }
        const shouldFallback = canAttemptInstalledMacosWorkerFallback(force);
        if (!shouldFallback) macosRemoteDesktopInstallInFlight = false;
        emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, {
          ...(installedTargetVersion ? { targetVersion: installedTargetVersion } : {}),
          reason: installFailureReason ?? 'worker_not_available',
        });
        if (shouldFallback) {
          releaseMacosCommitFence();
          await tryStartInstalledMacosWorkerFallback(force);
          macosRemoteDesktopInstallInFlight = false;
        }
      }
      return installed;
    } catch (error) {
      releaseMacosCommitFence();
      const shouldFallback = canAttemptInstalledMacosWorkerFallback(force);
      if (!shouldFallback) macosRemoteDesktopInstallInFlight = false;
      logger.warn({ err: error }, 'macOS remote-desktop component install failed');
      emitMacRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, {
        reason: error instanceof Error ? error.message : 'worker_refresh_failed',
      });
      if (shouldFallback) {
        await tryStartInstalledMacosWorkerFallback(force);
        macosRemoteDesktopInstallInFlight = false;
      }
      return false;
    } finally {
      releaseMacosCommitFence();
      macosRemoteDesktopConfiguring = false;
      macosRemoteDesktopInstallInFlight = false;
      clearConfiguringRepublishTimer();
      republishCapabilitiesIfChanged();
    }
  };
  const linuxDesktopInstallable = (): boolean => linuxDesktopMissing && linuxDesktop.provisionSupported();
  const provisionLinuxDesktop = async (): Promise<void> => {
    if (headlessProfile || linuxDesktopProvisionInFlight || upgradeInFlight || remoteDesktopWorkerBusy()) return;
    linuxDesktopProvisionInFlight = true;
    republishConfiguringAfterMicrotask();
    let needsPostProvisionWorkerRepair = false;
    logger.info('installing a basic desktop environment for remote desktop on this headless Linux box');
    try {
      const result = await linuxDesktop.provision();
      if (result.ok) {
        logger.info({ user: result.user }, 'basic desktop environment installed');
        const releaseCommit = remoteDesktopCommitFence.acquire();
        if (!releaseCommit) {
          logger.info('remote desktop became busy or upgrade started during linux desktop provision; skipping worker reload/start');
        } else {
          try {
            remoteDesktopWorker.reloadFromDisk?.();
            if (linuxDisplayProbeEnabled) {
              try {
                await refreshX11DisplayProbe(undefined, undefined, undefined, { force: true });
              } catch (error) {
                logger.warn({ err: error }, 'linux X11 display probe failed after desktop provision');
              }
            }
            if (remoteDesktopWorker.available() && linuxDesktop.displayAvailable() && (remoteDesktopWorker.librariesAvailable?.() ?? true)) {
              try {
                await remoteDesktopWorkerStartup?.();
                await remoteDesktopWorker.setAccessPaused?.(remoteDesktopAccessPaused);
              } catch (error) {
                logger.warn({ err: error }, 'failed to start worker after desktop provision');
              }
            } else if (!remoteDesktopWorker.available()) {
              needsPostProvisionWorkerRepair = true;
            }
          } finally {
            releaseCommit();
          }
        }
      } else {
        logger.warn({ reason: result.reason, detail: result.detail }, 'basic desktop environment install failed');
      }
    } catch (error) {
      logger.warn({ err: error }, 'basic desktop environment install failed');
    } finally {
      linuxDesktopProvisionInFlight = false;
      clearConfiguringRepublishTimer();
      void refreshLinuxElevationState();
      // A display that came up turns this into an ordinary enabled remote
      // desktop; one that did not keeps offering the (idempotent) install.
      refreshRemoteDesktopCapabilityState();
      republishCapabilitiesIfChanged();
      // Replay any daemon upgrade deferred while desktop install held the gate
      // BEFORE attempting same-version worker repair, so we do not launch two
      // overlapping self-upgrade tasks after provisioning completes.
      checkDeferredDaemonUpgrade();
      if (needsPostProvisionWorkerRepair) {
        repairMissingRemoteDesktopWorker(true);
      }
    }
  };
  autoProvisionLinuxDesktopIfReady = (): boolean => {
    if (platform !== 'linux' || headlessProfile) return false;
    if (!linuxDesktopInstallable()) return false;
    if (!linuxSudoKnown || linuxSudoRequired) return false;
    if (upgradeInFlight || linuxDesktopProvisionInFlight || remoteDesktopWorkerBusy()) return false;
    const now = options.now?.() ?? Date.now();
    if (remoteDesktopWorkerRepairEligibleAt === null
      || now < remoteDesktopWorkerRepairEligibleAt
      || now < linuxDesktopAutoProvisionNextAttemptAt) {
      return false;
    }
    linuxDesktopAutoProvisionNextAttemptAt = now + REMOTE_DESKTOP_WORKER_REPAIR_RETRY_MS;
    void provisionLinuxDesktop();
    return true;
  };
  const repairMissingRemoteDesktopWorker = (force = false) => {
    if (!remoteDesktopWorkerNeedsRepair() || upgradeInFlight || linuxDesktopProvisionInFlight || nodeUpgradeBlockedByRdOrCommit()) return false;
    const now = options.now?.() ?? Date.now();
    if (!force && (remoteDesktopWorkerRepairEligibleAt === null
      || now < remoteDesktopWorkerRepairEligibleAt)) return false;
    if (!force && now < remoteDesktopWorkerRepairNextAttemptAt) return false;
    // Claim the shared upgrade gate synchronously so a simultaneous Server
    // version upgrade and this same-version repair cannot stage two tasks.
    upgradeInFlight = true;
    missingWorkerRepairInFlight = true;
    republishConfiguringAfterMicrotask();
    remoteDesktopWorkerRepairNextAttemptAt = now + REMOTE_DESKTOP_WORKER_REPAIR_RETRY_MS;
    const repair = options.repairMissingRemoteDesktopWorker
      ?? ((targetVersion: string) => startControlledNodeSelfUpgrade(credential, targetVersion, {
        canHandoff: () => !nodeUpgradeBlockedByRdOrCommit(),
      }));
    void repair(DAEMON_VERSION).then((result) => {
      if (result.alreadyCurrent) {
        clearUpgradeGate();
        refreshRemoteDesktopCapabilityState();
        republishCapabilitiesIfChanged();
        logger.info({ targetVersion: result.targetVersion }, 'controlled node release artifacts already match disk; skipping repair handoff');
        return;
      }
      if (result.deferred || result.reason === DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY) {
        clearUpgradeGate();
        republishCapabilitiesIfChanged();
        logger.info({ reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY }, 'missing remote desktop worker repair deferred because remote desktop became busy');
        return;
      }
      if (result.ok) {
        client.send({
          type: DAEMON_MSG.UPGRADING,
          targetVersion: DAEMON_VERSION,
          ...(result.artifactSha256 ? { artifactSha256: result.artifactSha256 } : {}),
        });
        logger.info('staged same-version controlled-node repair for missing remote desktop worker');
        armUpgradeHandoffWatchdog();
        // Keep the gate claimed. The detached upgrade task replaces the
        // artifact set and restarts this process; clearing it here could admit
        // a second task during that handoff window.
        return;
      }
      clearUpgradeGate();
      republishCapabilitiesIfChanged();
      logger.warn({ reason: result.reason }, 'could not stage missing remote desktop worker repair');
    }, (error) => {
      clearUpgradeGate();
      republishCapabilitiesIfChanged();
      logger.warn({ err: error }, 'missing remote desktop worker repair failed; will retry');
    });
    return true;
  };
  const refreshRemoteDesktopWorkerIfDue = (force = false): boolean => {
    if (platform !== 'win32' && platform !== 'linux') return false;
    if (arch !== 'x64' || !remoteDesktopFeatureEnabled || !remoteDesktopWorkerAvailable) return false;
    if (remoteDesktopWorkerRefreshInFlight || upgradeInFlight || linuxDesktopProvisionInFlight) return false;
    const now = options.now?.() ?? Date.now();
    if (!force && (remoteDesktopWorkerRepairEligibleAt === null
      || now < remoteDesktopWorkerRepairEligibleAt
      || now < remoteDesktopWorkerRefreshNextAttemptAt)) return false;
    const attemptId = randomUUID();
    const emitRefreshStatus = (phase: typeof CONTROLLED_NODE_WORKER_REFRESH_PHASE[keyof typeof CONTROLLED_NODE_WORKER_REFRESH_PHASE], result: Partial<ControlledNodeRemoteDesktopWorkerRefreshResult> = {}): void => {
      client.send({
        type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
        attemptId,
        phase,
        recordedAt: Date.now(),
        ...(result.installedVersion ? { installedVersion: result.installedVersion } : {}),
        // The remote-desktop worker is released independently from the
        // daemon. Never substitute the daemon release for an unknown worker
        // target: doing so makes the UI report a version that was never
        // downloaded or installed.
        ...(result.targetVersion ? { targetVersion: result.targetVersion } : {}),
        ...(result.artifactSha256 ? { artifactSha256: result.artifactSha256 } : {}),
        ...(result.reason ? { reason: result.reason.slice(0, 256) } : {}),
      });
    };
    if (remoteDesktopWorkerBusy()) {
      emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED, { reason: 'worker_busy' });
      return false;
    }
    remoteDesktopWorkerRefreshNextAttemptAt = now + REMOTE_DESKTOP_WORKER_REPAIR_RETRY_MS;
    remoteDesktopWorkerRefreshInFlight = true;
    emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED);
    let refreshActivationFailureReason: string | undefined;
    const refresh = options.refreshRemoteDesktopWorker
      ?? ((context: ControlledNodeRemoteDesktopWorkerRefreshContext) => refreshControlledNodeRemoteDesktopWorker({
        credential,
        platform,
        arch,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        canCommit: () => !upgradeInFlight
          && remoteDesktopPrepareInFlight === 0
          && !remoteDesktopWorkerHasActiveConnections(),
        commitFence: context.commitFence,
        afterCommit: async (targetVersion) => {
          const reloaded = remoteDesktopWorker.reloadFromDisk
            ? remoteDesktopWorker.reloadFromDisk()
            : (remoteDesktopWorker.close(), true);
          if (!reloaded) {
            logger.warn({ targetVersion }, 'remote-desktop worker refresh was not loadable');
            refreshActivationFailureReason = 'worker_reload_failed';
            return;
          }
          try {
            await remoteDesktopWorkerStartup?.();
          } catch (error) {
            logger.warn({ err: error }, 'refreshed remote-desktop worker did not start');
          }
          refreshRemoteDesktopCapabilityState();
          republishCapabilitiesIfChanged();
        },
      }));
    const refreshContext: ControlledNodeRemoteDesktopWorkerRefreshContext = {
      commitFence: remoteDesktopCommitFence,
    };
    void (async () => {
      try {
        const result = await refresh(refreshContext);
        if (!result.updated) {
          if (result.reason === 'worker_current') {
            remoteDesktopWorkerRefreshNextAttemptAt = (options.now?.() ?? Date.now()) + REMOTE_DESKTOP_WORKER_CURRENT_CHECK_INTERVAL_MS;
            remoteDesktopWorkerRefreshInFlight = false;
            emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED, result);
            return;
          }
          if (result.reason === 'worker_downgrade_rejected') {
            remoteDesktopWorkerRefreshNextAttemptAt = (options.now?.() ?? Date.now()) + REMOTE_DESKTOP_WORKER_CURRENT_CHECK_INTERVAL_MS;
          }
          remoteDesktopWorkerRefreshInFlight = false;
          emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, result);
          return;
        }
        if (refreshActivationFailureReason) {
          remoteDesktopWorkerRefreshInFlight = false;
          emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, {
            ...result,
            reason: refreshActivationFailureReason,
          });
          return;
        }
        // Custom test/integration refreshers may perform the swap themselves.
        // Keep activation behind the same fence unless they explicitly report
        // that activation already happened under it.
        if (!result.activated) {
          const release = remoteDesktopCommitFence.acquire();
          if (!release) {
            logger.warn({ targetVersion: result.targetVersion }, 'remote-desktop worker refresh activation was busy');
            remoteDesktopWorkerRefreshInFlight = false;
            emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, {
              ...result,
              reason: 'worker_reload_busy',
            });
            return;
          }
          try {
            const reloaded = remoteDesktopWorker.reloadFromDisk
              ? remoteDesktopWorker.reloadFromDisk()
              : (remoteDesktopWorker.close(), true);
            if (!reloaded) {
              logger.warn({ targetVersion: result.targetVersion }, 'remote-desktop worker refresh was not loadable');
              remoteDesktopWorkerRefreshInFlight = false;
              emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, {
                ...result,
                reason: 'worker_reload_failed',
              });
              return;
            }
            try {
              await remoteDesktopWorkerStartup?.();
            } catch (error) {
              logger.warn({ err: error }, 'refreshed remote-desktop worker did not start');
            }
            refreshRemoteDesktopCapabilityState();
            republishCapabilitiesIfChanged();
          } finally {
            release();
          }
        }
        remoteDesktopWorkerRefreshNextAttemptAt = (options.now?.() ?? Date.now()) + REMOTE_DESKTOP_WORKER_CURRENT_CHECK_INTERVAL_MS;
        remoteDesktopWorkerRefreshInFlight = false;
        logger.info({ targetVersion: result.targetVersion }, 'refreshed remote-desktop worker independently of daemon version');
        emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED, result);
      } catch (error) {
        remoteDesktopWorkerRefreshInFlight = false;
        logger.warn({ err: error }, 'remote-desktop worker refresh attempt failed');
        emitRefreshStatus(CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED, {
          reason: error instanceof Error ? error.message : 'worker_refresh_failed',
        });
      } finally {
        remoteDesktopWorkerRefreshInFlight = false;
      }
    })();
    return true;
  };
  const startDeferredDaemonUpgrade = (targetVersion: string): boolean => {
    if (upgradeInFlight || linuxDesktopProvisionInFlight || nodeUpgradeBlockedByRdOrCommit()) return false;
    upgradeInFlight = true;
    pendingDaemonUpgradeTarget = undefined;
    const startSelfUpgrade = options.startSelfUpgrade ?? startControlledNodeSelfUpgrade;
    void startSelfUpgrade(credential, targetVersion, {
      canHandoff: () => !nodeUpgradeBlockedByRdOrCommit(),
    }).then((result) => {
      if (result.alreadyCurrent) {
        clearUpgradeGate();
        refreshRemoteDesktopCapabilityState();
        republishCapabilitiesIfChanged();
        logger.info({ targetVersion: result.targetVersion, artifactSha256: result.artifactSha256 }, 'controlled node release artifacts already match disk; skipping self-upgrade handoff');
        return;
      }
      if (result.deferred || result.reason === DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY) {
        clearUpgradeGate();
        if (!pendingDaemonUpgradeTarget) pendingDaemonUpgradeTarget = targetVersion;
        logger.info({ targetVersion, reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY }, 'controlled node self-upgrade deferred before handoff because remote desktop is busy');
        client.send({
          type: DAEMON_MSG.UPGRADE_BLOCKED,
          reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
          targetVersion,
        });
        return;
      }
      if (result.ok) {
        client.send({ type: DAEMON_MSG.UPGRADING, targetVersion: result.targetVersion, artifactSha256: result.artifactSha256 });
        armUpgradeHandoffWatchdog();
        return;
      }
      const reason = result.reason ?? 'controlled_node_upgrade_failed';
      clearUpgradeGate();
      logger.warn({ targetVersion, reason }, 'controlled node self-upgrade failed');
      client.send({ type: DAEMON_MSG.UPGRADE_BLOCKED, reason });
    }, (error) => {
      const reason = error instanceof Error ? error.message : 'controlled_node_upgrade_failed';
      clearUpgradeGate();
      logger.warn({ targetVersion, reason, err: error }, 'controlled node self-upgrade failed');
      client.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason,
      });
    });
    return true;
  };
  checkDeferredDaemonUpgrade = (): void => {
    if (pendingDaemonUpgradeTarget && !upgradeInFlight && !linuxDesktopProvisionInFlight && !nodeUpgradeBlockedByRdOrCommit()) {
      startDeferredDaemonUpgrade(pendingDaemonUpgradeTarget);
    }
    if (pendingMacosRemoteDesktopRefresh
      && !macosRemoteDesktopInstallInFlight
      && !upgradeInFlight
      && !remoteDesktopWorkerBusy()) {
      const savedForce = pendingMacosRemoteDesktopRefreshForce;
      pendingMacosRemoteDesktopRefresh = false;
      pendingMacosRemoteDesktopRefreshForce = false;
      void installMacosRemoteDesktopComponents(savedForce);
    }
  };
  const activeRemoteDesktopRoutesForAuth = (): RemoteDesktopActiveRouteSummary[] => {
    try {
      const routes = remoteDesktopWorker.activeRouteAuthorities?.() ?? [];
      if (routes.length === 0) return [];
      const offset = serverClock.offsetMs();
      return routes.map((route) => {
        const expiresAt = Math.max(1, Math.round(route.expiresAt + offset));
        const leaseExpiresAt = Math.min(expiresAt, Math.max(1, Math.round(route.leaseExpiresAt + offset)));
        return {
          ...route,
          expiresAt,
          leaseExpiresAt,
        };
      });
    } catch {
      return [];
    }
  };
  const fileSender: FileTransferSender = {
    send(message: unknown): boolean {
      let candidate = message;
      const raw = message && typeof message === 'object' && !Array.isArray(message)
        ? message as Record<string, unknown>
        : null;
      const checked = validateControlledFileTransferResponse(candidate);
      if (!checked.ok && raw?.type === 'file.upload_error' && typeof raw.uploadId === 'string') {
        candidate = { type: 'file.upload_error', uploadId: raw.uploadId, message: 'upload_failed' };
      } else if (!checked.ok && raw?.type === 'file.download_error' && typeof raw.downloadId === 'string') {
        candidate = { type: 'file.download_error', downloadId: raw.downloadId, message: 'download_failed' };
      }
      const normalized = validateControlledFileTransferResponse(candidate);
      return normalized.ok ? client.send(normalized.value) : false;
    },
  };
  const authFrame: Record<string, unknown> & { capabilities: string[] } = {
    type: 'auth',
    serverId: credential.serverId,
    token: credential.token,
    daemonVersion: DAEMON_VERSION,
    ...(credential.abiProfile !== undefined && credential.abiProfile !== CONTROLLED_NODE_ABI_MODERN
      ? { [CONTROLLED_NODE_ABI_PROFILE_FIELD]: credential.abiProfile } : {}),
    // The architecture this process is ACTUALLY running as, which the row
    // recorded at enrollment may not be. The macOS executable is universal,
    // so enrollment recorded whichever slice ran the installer -- under
    // Rosetta that is `x64` on an Apple Silicon Mac, and nothing corrected it
    // afterwards, leaving the machine mislabelled everywhere it was shown.
    runtimeArch: arch,
    capabilities: [],
  };
  const refreshAuthCapabilities = (): void => {
    authFrame.capabilities = [
      FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
      FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
      FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
      FILE_TRANSFER_DIRECTORY_CAPABILITY,
      FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
      MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
      MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
      CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY,
      ...(remoteDesktopEnabled && !remoteDesktopAccessPaused
        ? [
          ...workerSessionCapabilities,
          ...(arch === 'x64' && (platform === 'win32' || platform === 'linux')
            ? [CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY]
            : []),
          ...(remoteDesktopAutoUnlockAvailable ? [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY] : []),
          // Workers shipped with this node accept PREPARE's relay ceiling.
          REMOTE_DESKTOP_RELAY_CAP_CAPABILITY,
        ]
        : remoteDesktopAccessPaused ? [] : permissionRequiredCapabilities),
      ...(remoteDesktopAccessPaused
        ? [REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY]
        : []),
      ...(isRemoteDesktopConfiguring()
        ? [REMOTE_DESKTOP_CONFIGURING_CAPABILITY]
        : [
          ...(remoteDesktopWorkerNeedsRepair() || linuxDesktopInstallable()
            ? [
              REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
              ...(linuxDesktopInstallable() && linuxSudoRequired
                ? [REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY]
                : []),
            ]
            : []),
          ...(macosRemoteDesktopComponentsInstallable()
            ? [REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY]
            : []),
        ]),
      ...advertisedAdapterCapabilities,
      ...(defaultShieldedRouteAvailable
        ? [REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY]
        : []),
    ];
  };
  /**
   * What the CURRENT connection authenticated with. Capabilities reach the
   * server only in the auth frame, so anything that changes them afterwards
   * has to start a new connection or it is never seen.
   */
  let authenticatedCapabilities = '';
  const serverClock = options.serverClock ?? new ServerClockEstimator();
  const republishCapabilitiesIfChanged = (): void => {
    refreshRemoteDesktopCapabilityState();
    refreshAuthCapabilities();
    // Only on a real change. A readiness poll that finds nothing new must not
    // cost a reconnect, and the reconnect itself re-samples and records the
    // new set, so this cannot loop.
    if (JSON.stringify(authFrame.capabilities) === authenticatedCapabilities) return;
    // Named, because this is the only moment the server -- and so the browser
    // -- learns what remote desktop this node can do. When a working worker
    // never turned into a button, there was no line anywhere saying what had
    // been offered.
    logger.info({
      remoteDesktopAvailable: remoteDesktopWorkerAvailable,
      capabilities: (authFrame.capabilities ?? []).filter((capability) => capability.startsWith('remote')),
    }, 'remote-desktop capabilities changed; reconnecting to publish them');
    client.reconnect();
  };
  const CONFIGURING_REPUBLISH_DEBOUNCE_MS = 200;
  let configuringRepublishTimer: ReturnType<typeof setTimeout> | null = null;
  function clearConfiguringRepublishTimer(): void {
    if (configuringRepublishTimer !== null) {
      clearTimeout(configuringRepublishTimer);
      configuringRepublishTimer = null;
    }
  }
  function republishConfiguringAfterMicrotask(): void {
    clearConfiguringRepublishTimer();
    configuringRepublishTimer = setTimeout(() => {
      configuringRepublishTimer = null;
      if (isRemoteDesktopConfiguring()) republishCapabilitiesIfChanged();
    }, CONFIGURING_REPUBLISH_DEBOUNCE_MS);
    configuringRepublishTimer.unref?.();
  }
  onMacosRemoteDesktopProfileChanged = () => {
    // A permission granted at the machine surfaces here, through the
    // adapter's readiness poll. Refreshing only the local frame meant the grant
    // was invisible to the server -- and so to the browser -- until something
    // else happened to reconnect.
    republishCapabilitiesIfChanged();
  };
  // Tell the server which daemons are bound on this computer, so the daemon's
  // remote-desktop button can open this node. Rescanned on a slow clock to catch
  // a daemon installed after this node; sent only when the answer changes, and
  // always once more after a reconnect (the server may have restarted).
  let localDaemonsReported: string | null = null;
  let localDaemonsScannedAt = Number.NEGATIVE_INFINITY;
  let localDaemonsScanInFlight = false;
  const reportLocalDaemonsIfDue = (): void => {
    const now = options.now?.() ?? Date.now();
    if (localDaemonsScanInFlight
      || now - localDaemonsScannedAt < CONTROLLED_NODE_LOCAL_DAEMONS_RESCAN_MS) return;
    localDaemonsScannedAt = now;
    localDaemonsScanInFlight = true;
    const discover = options.discoverLocalDaemons ?? (() => discoverLocalDaemonServerIds());
    void discover()
      .then((serverIds) => {
        const key = JSON.stringify(serverIds);
        if (serverIds.length === 0 || key === localDaemonsReported) return;
        if (client.send({ type: DAEMON_MSG.CONTROLLED_NODE_LOCAL_DAEMONS, serverIds })) {
          localDaemonsReported = key;
        }
      })
      .catch(() => {})
      .finally(() => { localDaemonsScanInFlight = false; });
  };
  refreshAuthCapabilities();

  // Remote-desktop commands for one session are dispatched strictly in order.
  // A PREPARE can wait below for a macOS worker to (re)start; its OFFER and
  // ICE arrive on the same socket a moment later and used to be dispatched
  // meanwhile, found no live worker and were answered worker_failed -- failing
  // the browser's attempt -- while the held PREPARE still reached the new
  // worker afterwards and left it holding a session nobody would ever offer
  // to. A Mac worker serves one session, so the browser's retry was then
  // refused by that worker too (measured on node mini-2: every reconnect
  // within a couple of seconds of a stop took three attempts and ~20 s).
  // Different sessions stay independent of each other.
  const remoteDesktopSessionOrder = new Map<string, Promise<void>>();
  const inRemoteDesktopSessionOrder = (
    sessionId: string | undefined,
    task: () => Promise<void>,
  ): Promise<void> => {
    if (!sessionId) return task();
    const previous = remoteDesktopSessionOrder.get(sessionId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    remoteDesktopSessionOrder.set(sessionId, tail);
    void tail.then(() => {
      if (remoteDesktopSessionOrder.get(sessionId) === tail) remoteDesktopSessionOrder.delete(sessionId);
    });
    return run;
  };
  const connection = new ControlledNodeConnectionTracker({
    primary: credential.serverUrl,
    serverId: credential.serverId,
    selector: options.endpoints ?? null,
    log: logger,
  });
  const clientOptions: AuthenticatedWebSocketOptions = {
    // Evaluated for every attempt: after repeated failures the node moves on to the next trusted origin.
    url: () => controlledNodeWebSocketUrl(connection.currentOrigin(), credential.serverId),
    auth: authFrame,
    heartbeatMessage: () => ({
      type: 'heartbeat',
      daemonVersion: DAEMON_VERSION,
      [CLOCK_SYNC_FIELD.SENT_AT]: Date.now(),
    }),
    heartbeatMs: 5_000,
    silenceTimeoutMs: 30_000,
    onDiagnostic: (event) => {
      options.onConnectionActivity?.(event.type);
      connection.onDiagnostic(event);
      if (event.type === 'socket_opened') {
        logger.info({ lifecycle: event.type }, 'controlled-node transport connected');
        // The auth frame is sent synchronously by AuthenticatedWebSocketClient
        // immediately before it emits `socket_opened` (see
        // src/transport/authenticated-websocket.ts): by the time this fires,
        // `auth` has already gone out. Never log the frame itself (it carries
        // `token`) — only the fact and timing of the two events.
        diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.WS_CONNECT_ESTABLISHED, {});
        diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.AUTH_SENT, {});
      } else if (event.type === 'reconnect_scheduled') {
        logger.info({ lifecycle: event.type, delayMs: event.delayMs }, 'controlled-node transport reconnect scheduled');
      } else {
        // Deliberately exclude URL, auth frames and message bodies. This is
        // safe to collect from an affected laptop without exposing secrets.
        logger.warn({ lifecycle: event.type, reason: event.reason }, 'controlled-node transport disconnected');
        diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.WS_CONNECT_FAILED, { reason: event.reason });
      }
    },
    createSocket: (url) => {
      options.onConnectionActivity?.('attempt');
      // Auth is connection-generation scoped. Re-sample immediately before
      // each socket so a readiness downgrade cannot reconnect as stale Control.
      refreshRemoteDesktopCapabilityState();
      ensureSignedShellController();
      refreshAuthCapabilities();
      const activeRoutes = activeRemoteDesktopRoutesForAuth();
      if (activeRoutes.length > 0) {
        authFrame.activeRemoteDesktopRoutes = activeRoutes;
      } else {
        delete authFrame.activeRemoteDesktopRoutes;
      }
      authenticatedCapabilities = JSON.stringify(authFrame.capabilities);
      diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.WS_CONNECT_ATTEMPT, {});
      return createSocket(url);
    },
    onOpen: () => {
      client.send({ type: 'heartbeat', daemonVersion: DAEMON_VERSION, [CLOCK_SYNC_FIELD.SENT_AT]: Date.now() });
      localDaemonsReported = null;
      localDaemonsScannedAt = Number.NEGATIVE_INFINITY;
    },
    onClose: () => {
      clearConfiguringRepublishTimer();
      worker.abortAll();
      portForwardEngine.closeAll('daemon_disconnected');
      pruneLegacyRemoteDesktopSessions(options.now?.() ?? Date.now());
      // Keep live P2P Remote Desktop peers alive across transient Relay WS
      // reconnects within each host's bounded grace/lease window.
      if (remoteDesktopWorker.onDaemonDisconnected) {
        remoteDesktopWorker.onDaemonDisconnected();
      } else {
        remoteDesktopWorker.close();
      }
      // Every open prompt dies with the authority it would have been granted
      // under; a reconnect mints a new generation.
      privacyBarrier.onDaemonDisconnected();
      signedShellController?.markLogoutUncertain();
      void signedShellController?.terminate().catch(() => {});
      authoritativeHostId = '';
      daemonGeneration = -1;
      void consentProvider.cancelAll('daemon_generation_changed');
      // Keep Computer Use warm across daemon websocket reconnects. The helper owns
      // long-lived OCU/MCP and fast-click subprocesses after first use; closing it
      // here would make every transient network reconnect pay the cold-start cost.
    },
    onMessage: async (raw) => {
      let message: Record<string, unknown>;
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        message = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (isControlledNodeAuthAck(message)) {
        // Missing metadata on an old peer never changes the credential's last-good
        // ABI. Its artifact responses still must explicitly acknowledge compat.
        if (Object.hasOwn(message, CONTROLLED_NODE_ABI_PROFILE_FIELD)
          && normalizeControlledNodeAbiProfile(message[CONTROLLED_NODE_ABI_PROFILE_FIELD])
            !== normalizeControlledNodeAbiProfile(credential.abiProfile)) {
          logger.warn('controlled node: rejected acknowledgement with mismatched ABI profile');
          client.reconnect();
          return;
        }
        // An ack that names another server ID does not authenticate this node here: nothing below runs (no lease, no
        // "service healthy", no adoption) and the socket is dropped; the address is not used again for a day.
        if (!connection.onAuthenticatedAck(message)) {
          logger.warn({ target: connection.status().target }, 'controlled node: the server answered as a different server ID; dropping this connection');
          client.reconnect();
          return;
        }
        // `heartbeat_ack` doubles as the auth-ack signal and repeats every
        // 5s for the life of the connection. Diagnostics only cares about the
        // FIRST one (the startup handshake); recording every repeat would
        // flood and rotate away the actual startup evidence during a long
        // healthy run.
        if (!authAckObservedOnce) {
          authAckObservedOnce = true;
          diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.AUTH_ACK, {});
        }
        // Every ack from a clock-aware Server is one round-trip sample. Older
        // Servers send neither field and the offset stays 0 (local clock).
        serverClock.addSample(message[CLOCK_SYNC_FIELD.SENT_AT], message[CLOCK_SYNC_FIELD.SERVER_TIME], Date.now());
        remoteDesktopWorker.onDaemonReconnected?.();
        reportStalledUpgradeHandoff();
        reportPreviousUpgradeFailure();
        persistAuthentication();
        if (options.onAssignedIdentity) {
          void Promise.resolve(options.onAssignedIdentity(assignedIdentityOfAck(message))).catch(() => {
            // The adopter reports its own failures; an ack must always be processed to the end.
          });
        }
        reportLocalDaemonsIfDue();
        if (remoteDesktopWorkerRepairEligibleAt === null) {
          remoteDesktopWorkerRepairEligibleAt = (options.now?.() ?? Date.now())
            + REMOTE_DESKTOP_WORKER_REPAIR_AUTH_GRACE_MS;
        }
        repairMissingRemoteDesktopWorker();
        refreshRemoteDesktopWorkerIfDue();
        autoProvisionLinuxDesktopIfReady();
        checkDeferredDaemonUpgrade();
        // macOS installs itself. The components are part of this release, the
        // node already knows it has none, and making a human click a button to
        // fetch them is asking them to do what the node can do unprompted. The
        // manual request remains as a retry for when this fails.
        void installMacosRemoteDesktopComponents();
        if (!macosReleasePruneStartedOnce) {
          macosReleasePruneStartedOnce = true;
          pruneMacosRemoteDesktopReleases();
        }
        try {
          void Promise.resolve(options.onHeartbeatAck?.()).then(async () => {
            // `onHeartbeatAck` is what triggers the health-lease publisher's
            // (fire-and-forget) durable write — see src/node/health-lease.ts
            // `recordAuthenticatedHeartbeat`. This process has no visibility
            // into whether that specific disk write later succeeds or fails;
            // recording the first callback invocation is the closest signal
            // available from here, and is exactly the trigger the real
            // restart_health incident needed evidence of.
            if (!healthLeasePublishObservedOnce) {
              healthLeasePublishObservedOnce = true;
              diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.HEALTH_LEASE_PUBLISHED, {});
            }
            if (legacyUpgradeRescueCleanupStarted) return;
            legacyUpgradeRescueCleanupStarted = true;
            try {
              await (options.cleanupLegacyUpgradeRescue ?? cleanupLegacyWindowsUpgradeRescue)();
            } catch (error) {
              legacyUpgradeRescueCleanupStarted = false;
              throw error;
            }
          }).catch(reportAuthenticationError);
        } catch (error) {
          reportAuthenticationError(error);
        }
      }
      const nodeContext = validateRemoteDesktopNodeAuthorityContext(message);
      if (nodeContext.ok) {
        if (nodeContext.value.type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.UNAVAILABLE) {
          const replaced = authoritativeHostId !== ''
            || daemonGeneration !== nodeContext.value.daemonGeneration;
          authoritativeHostId = '';
          daemonGeneration = nodeContext.value.daemonGeneration;
          if (replaced) void consentProvider.cancelAll('daemon_generation_changed');
          return;
        }
        const replaced = authoritativeHostId !== nodeContext.value.hostId
          || daemonGeneration !== nodeContext.value.daemonGeneration;
        authoritativeHostId = nodeContext.value.hostId;
        daemonGeneration = nodeContext.value.daemonGeneration;
        if (replaced) {
          // A context replacement invalidates every prompt opened under the
          // previous canonical host or Server connection generation.
          void consentProvider.cancelAll('daemon_generation_changed');
          // Bootstrap carries only the canonical host and public HTTPS origin.
          // It grants no management authority; after native Owner sign-in the
          // Server dispatches the real one-use context over this node channel.
          void signedShellController?.startBootstrap().catch(() => {});
        }
        return;
      }
      if (message.type === QR_AUTH_MSG.CLAIMED) {
        const claimState = message.claimState;
        const serverId = typeof message.serverId === 'string' ? message.serverId : '';
        const nodeId = typeof message.nodeId === 'string' ? message.nodeId : undefined;
        if (
          claimState === SERVER_CLAIM_STATE.CLAIMED
          && serverId === credential.serverId
          && (!nodeId || !credential.nodeId || nodeId === credential.nodeId)
        ) {
          void Promise.resolve(
            options.onClaimUpdated?.(message as unknown as DaemonClaimUpdatedMessage),
          ).catch((err) => {
            logger.warn({ err }, 'failed to handle daemon.claim_updated');
          });
        }
        return;
      }
      if (message.type === DAEMON_COMMAND_TYPES.DAEMON_UPGRADE) {
        if (upgradeInFlight) {
          client.send({
            type: DAEMON_MSG.UPGRADE_BLOCKED,
            reason: DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS,
          });
          return;
        }
        const targetVersion = typeof message.targetVersion === 'string'
          ? message.targetVersion
          : DAEMON_UPGRADE_TARGET_LATEST;
        if (!startDeferredDaemonUpgrade(targetVersion)) {
          pendingDaemonUpgradeTarget = targetVersion;
          client.send({
            type: DAEMON_MSG.UPGRADE_BLOCKED,
            reason: nodeUpgradeBlockedByRdOrCommit()
              ? DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY
              : DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS,
            targetVersion,
          });
        }
        return;
      }
      if (message.type === DAEMON_COMMAND_TYPES.COMPUTER_USE) {
        const reply = await computerUseWorker.handle(message);
        if (reply) client.send({ type: DAEMON_MSG.COMPUTER_USE_RESULT, ...reply });
        return;
      }
      if (isPortForwardMessageType(message.type)) {
        await portForwardEngine.handleMessage(message);
        return;
      }
      if (message.type === REMOTE_DESKTOP_PERMISSION_MSG.REQUEST) {
        // No caller-controlled fields, for the same reason the install request
        // has none: there is exactly one thing to ask for, and a parameterised
        // version is a way to make a controlled node launch something chosen
        // from a browser.
        if (Object.keys(message).length !== 1) return;
        const request = options.requestMacosRemoteDesktopPermissions
          ?? options.macosRemoteDesktopWorker?.requestPermissions;
        if (!request) {
          logger.warn('no macOS remote-desktop adapter to raise a permission prompt');
          return;
        }
        void Promise.resolve(request()).then((asked) => {
          // BOTH outcomes are logged. Only logging success meant a refusal --
          // including "the components exist but cannot be executed" -- left no
          // trace at all, which is exactly how this went unexplained while the
          // operator clicked the button again.
          if (asked) {
            logger.info('asked the machine to raise its remote-desktop permission prompt');
          } else {
            logger.warn('the macOS adapter declined to raise the permission prompt');
          }
        }, (error) => {
          logger.warn({ err: error }, 'could not raise the remote-desktop permission prompt');
        });
        return;
      }
      if (message.type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST) {
        // The request deliberately has no caller-controlled fields. Exactness
        // prevents this from becoming a generic upgrade endpoint.
        if (Object.keys(message).length !== 1) return;
        if (isRemoteDesktopConfiguring()) {
          republishCapabilitiesIfChanged();
          return;
        }
        if (macosRemoteDesktopComponentsInstallable()) {
          void installMacosRemoteDesktopComponents(true);
          return;
        }
        if (linuxDesktopInstallable()) {
          void provisionLinuxDesktop();
          return;
        }
        repairMissingRemoteDesktopWorker(true);
        refreshRemoteDesktopWorkerIfDue(true);
        return;
      }
      if (message.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST) {
        // This command has no target or artifact fields: the runtime resolves
        // the independently published release and keeps all signature/hash,
        // version, busy-session, and atomic-commit fences local.
        if (Object.keys(message).length !== 1) return;
        if (platform === 'darwin') {
          void installMacosRemoteDesktopComponents(true);
          return;
        }
        refreshRemoteDesktopWorkerIfDue(true);
        return;
      }
      if (message.type === REMOTE_DESKTOP_PRIVACY_MSG.BEGIN
        || message.type === REMOTE_DESKTOP_PRIVACY_MSG.END) {
        // Only the management privacy frame is forwarded, and only after the
        // shared validator has proven it carries no account session, token or
        // password -- exact-key validation rejects an implementation that
        // tries to attach one rather than trusting and logging it.
        const ack = message.type === REMOTE_DESKTOP_PRIVACY_MSG.BEGIN
          ? await privacyBarrier.begin(message)
          : await privacyBarrier.end(message);
        // No ack means the barrier could not be proven. Staying silent lets
        // the Server's own deadline fail the epoch closed; inventing an ack
        // would enable secret UI over unshielded pixels.
        if (ack) client.send(ack as unknown as Record<string, unknown>);
        return;
      }
      if (message.type === REMOTE_DESKTOP_SHELL_MSG.LAUNCH
        || message.type === REMOTE_DESKTOP_SHELL_MSG.RECOVERY_REQUIRED) {
        const shellMessage = validateRemoteDesktopShellMessage(message);
        if (shellMessage.ok
          && shellMessage.value.type === REMOTE_DESKTOP_SHELL_MSG.LAUNCH
          && signedShellController
          && advertisedAdapterCapabilities.includes(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY)) {
          await signedShellController.start(shellMessage.value.context);
        }
        return;
      }
      if (message.type === REMOTE_DESKTOP_CONSENT_MSG.REQUEST) {
        // The provider validates the payload again itself; this branch only
        // decides who answers. Its reply is always a result or an enumerated
        // cancel, so the Server never waits on silence.
        const outcome = await consentProvider.request(message);
        client.send(outcome as unknown as Record<string, unknown>);
        return;
      }
      if (message.type === REMOTE_DESKTOP_CONSENT_MSG.CANCEL) {
        const approvalId = typeof message.approvalId === 'string' ? message.approvalId : '';
        const reason = typeof message.reason === 'string' ? message.reason : '';
        if (approvalId && reason) {
          await consentProvider.cancelPending(approvalId, reason as never);
        }
        return;
      }
      if (isRemoteDesktopMessageType(message.type)) {
        // Server-stamped deadlines onto this host's clock BEFORE anything
        // compares them: the worker host, the IPC authority and the native
        // worker all check them against local time.
        message = translateServerDeadlines(message, serverClock);
        // One line per command -- type and route only, never SDP, candidates or
        // capabilities. A session that sat on "connecting" forever left no
        // trace of whether its prepare ever reached this node.
        logger.info({
          type: message.type,
          sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
          remoteDesktopEnabled,
        }, 'remote-desktop command received');
        const requiresIndependentRouteGeneration = remoteDesktopEnabled
          && advertisedAdapterCapabilities.includes(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY)
          && (message.type === REMOTE_DESKTOP_MSG.PREPARE || message.type === REMOTE_DESKTOP_MSG.LEASE);
        if (requiresIndependentRouteGeneration
          && !hasRemoteDesktopIndependentRouteGeneration(message)) {
          const messageWithoutRouteGeneration = { ...message };
          delete messageWithoutRouteGeneration.routeGeneration;
          const legacyParsed = validateRemoteDesktopDaemonCommand(messageWithoutRouteGeneration);
          if (legacyParsed.ok
            && (legacyParsed.value.type === REMOTE_DESKTOP_MSG.PREPARE
              || legacyParsed.value.type === REMOTE_DESKTOP_MSG.LEASE)) {
            client.send({
              type: REMOTE_DESKTOP_MSG.TERMINAL,
              requestId: legacyParsed.value.requestId,
              sessionId: legacyParsed.value.sessionId,
              capability: legacyParsed.value.capability,
              reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE,
            });
          }
          return;
        }
        const command: Record<string, unknown> = message;
        const rejectFencedRemoteDesktopCommand = (): boolean => {
          if (!remoteDesktopWorkerCommitFenceHeld
            || (command.type !== REMOTE_DESKTOP_MSG.PREPARE && command.type !== REMOTE_DESKTOP_MSG.LEASE)) return false;
          const fenced = validateRemoteDesktopDaemonCommand(command);
          if (fenced.ok) {
            client.send({
              type: REMOTE_DESKTOP_MSG.TERMINAL,
              requestId: fenced.value.requestId,
              sessionId: fenced.value.sessionId,
              capability: fenced.value.capability,
              reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE,
            });
          }
          return true;
        };
        if (rejectFencedRemoteDesktopCommand()) return;
        await inRemoteDesktopSessionOrder(
          typeof command.sessionId === 'string' ? command.sessionId : undefined,
          async () => {
            const isPrepare = command.type === REMOTE_DESKTOP_MSG.PREPARE;
            // The command may have been queued behind another command for the
            // same session after the outer check. Recheck at admission so a
            // newly acquired commit fence cannot be bypassed by ordering.
            if (rejectFencedRemoteDesktopCommand()) return;
            if (isPrepare) {
              // Claim admission synchronously before any startup await. A
              // refresh that is already downloading must see this counter and
              // defer its final commit instead of replacing this session's
              // worker underneath it.
              remoteDesktopPrepareInFlight += 1;
              if (typeof command.sessionId === 'string' && !remoteDesktopWorker.activeConnections) {
                const leaseExpiresAt = typeof command.leaseExpiresAt === 'number'
                  ? command.leaseExpiresAt
                  : 0;
                if (leaseExpiresAt > (options.now?.() ?? Date.now())) {
                  legacyRemoteDesktopSessions.set(command.sessionId, leaseExpiresAt);
                }
              }
            } else if (command.type === REMOTE_DESKTOP_MSG.LEASE
              && typeof command.sessionId === 'string'
              && !remoteDesktopWorker.activeConnections
              && typeof command.leaseExpiresAt === 'number') {
              // A legacy worker has no connection list to consult, so mirror
              // each lease edge and let the expiry prune a stale route.
              legacyRemoteDesktopSessions.set(command.sessionId, command.leaseExpiresAt);
            }
            try {
            // A macOS worker that idled itself down after nobody used it (see
            // macosRemoteDesktopEverAvailable above) is no longer kept warm by the
            // heartbeat poller on purpose. A real PREPARE is real demand arriving
            // right now, so start it lazily, on this request, instead of forcing
            // dispatch to answer worker_failed for a worker that would have
            // started fine a moment later. Best-effort: dispatch below still
            // answers a bounded terminal frame if this does not bring it up.
            if (command.type === REMOTE_DESKTOP_MSG.PREPARE && remoteDesktopWorkerStartup) {
              let currentlyAvailable = false;
              try {
                currentlyAvailable = remoteDesktopWorker.available();
              } catch {
                currentlyAvailable = false;
              }
              if (!currentlyAvailable) {
                try {
                  await remoteDesktopWorkerStartup();
                } catch (error) {
                  logger.warn({ err: error }, 'remote-desktop worker did not start for an incoming PREPARE');
                }
              }
            }
            await dispatchRemoteDesktopCommand({
              message: command,
              enabled: remoteDesktopEnabled && !remoteDesktopAccessPaused,
              target: remoteDesktopWorker,
              send: (reply) => {
                if (reply.type === REMOTE_DESKTOP_MSG.TERMINAL
                  && typeof command.sessionId === 'string') {
                  legacyRemoteDesktopSessions.delete(command.sessionId);
                }
                logger.info({
                  type: (reply as { type?: unknown }).type,
                  reason: (reply as { reason?: unknown }).reason,
                }, 'remote-desktop reply sent');
                client.send(reply);
              },
            });
            if (pendingDaemonUpgradeTarget && !upgradeInFlight && !nodeUpgradeBlockedByRdOrCommit()) {
              startDeferredDaemonUpgrade(pendingDaemonUpgradeTarget);
            }
            } finally {
              if (isPrepare) remoteDesktopPrepareInFlight -= 1;
              if ((command.type === REMOTE_DESKTOP_MSG.STOP || command.type === REMOTE_DESKTOP_MSG.CANCEL)
                && typeof command.sessionId === 'string') {
                legacyRemoteDesktopSessions.delete(command.sessionId);
              }
              queueMicrotask(() => checkDeferredDaemonUpgrade());
            }
          },
        );
        return;
      }
      if (message.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST) {
        const parsed = validateMachineDirectUploadRequest(message);
        if (!parsed.ok) return;
        if (activeMachineDirectTransfers.size >= MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONCURRENT_RECEIVERS
          || activeMachineDirectTransfers.has(parsed.value.requestId)) {
          client.send({
            type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
            requestId: parsed.value.requestId,
            error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED,
          });
          return;
        }
        activeMachineDirectTransfers.add(parsed.value.requestId);
        try {
          // This authenticated Server message is fresh. Re-mint the deadline
          // from the controlled node's clock so Server/target skew cannot turn
          // a valid direct request into an EXPIRED fallback.
          client.send(await receiveMachineDirectUpload(refreshMachineDirectUploadAuthority(parsed.value)));
        } finally {
          activeMachineDirectTransfers.delete(parsed.value.requestId);
        }
        return;
      }
      if (message.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST) {
        const parsed = validateMachineDirectFetchRequest(message);
        if (!parsed.ok) return;
        if (activeMachineDirectTransfers.size >= MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONCURRENT_RECEIVERS
          || activeMachineDirectTransfers.has(parsed.value.requestId)) {
          client.send({
            type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_ERROR,
            requestId: parsed.value.requestId,
            error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED,
          });
          return;
        }
        activeMachineDirectTransfers.add(parsed.value.requestId);
        try {
          client.send(await sendMachineDirectFetch(refreshMachineDirectFetchAuthority(parsed.value)));
        } finally {
          activeMachineDirectTransfers.delete(parsed.value.requestId);
        }
        return;
      }
      if (message.type === 'file.upload_fetch'
        || message.type === 'file.download'
        || message.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM
        || message.type === FILE_TRANSFER_MSG.DIRECTORY_LIST
        || message.type === FILE_TRANSFER_MSG.PATH_HANDLE
        || message.type === FILE_TRANSFER_MSG.DELETE
        || message.type === FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS) {
        const parsed = validateControlledFileTransferRequest(message);
        if (!parsed.ok) return;
        const relayUrl = parsed.value.type === 'file.upload_fetch'
          ? parsed.value.downloadUrl
          : parsed.value.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM
            ? parsed.value.uploadUrl
            : undefined;
        if (relayUrl) {
          try {
            if (new URL(relayUrl).origin !== new URL(credential.serverUrl).origin) return;
          } catch {
            return;
          }
        }
        if (parsed.value.type === 'file.upload_fetch') {
          await handleFileUploadFetch(parsed.value as unknown as Record<string, unknown>, fileSender);
        } else if (parsed.value.type === 'file.download') {
          await handleFileDownload(parsed.value as unknown as Record<string, unknown>, fileSender);
        } else if (parsed.value.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM) {
          await handleFileDownloadStream(parsed.value as unknown as Record<string, unknown>, fileSender);
        } else if (parsed.value.type === FILE_TRANSFER_MSG.DELETE) {
          await handleFileDelete(parsed.value as unknown as Record<string, unknown>, fileSender);
        } else if (parsed.value.type === FILE_TRANSFER_MSG.DIRECTORY_LIST) {
          await handleFileDirectoryList(parsed.value as unknown as Record<string, unknown>, fileSender);
        } else if (parsed.value.type === FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS) {
          await handleMacosOpenFullDiskAccess(parsed.value as unknown as Record<string, unknown>, fileSender);
        } else {
          await handleFilePathHandle(parsed.value as unknown as Record<string, unknown>, fileSender);
        }
        return;
      }
      if (message.type === DAEMON_COMMAND_TYPES.CONTROLLED_NODE_AUTO_UNLOCK) {
        const command = validateControlledNodeAutoUnlockCommand(
          message,
          DAEMON_COMMAND_TYPES.CONTROLLED_NODE_AUTO_UNLOCK,
        );
        if (!command) return;
        // The secret exists in this process only for the length of this call
        // and only to reach the worker's stdin; nothing here logs or keeps it.
        let ok = false;
        let error: ControlledNodeAutoUnlockError | undefined;
        try {
          if (!remoteDesktopAutoUnlockAvailable
            || !remoteDesktopWorker.available()
            || typeof remoteDesktopWorker.applyAutoUnlockSecret !== 'function') {
            error = CONTROLLED_NODE_AUTO_UNLOCK_ERROR.UNSUPPORTED_PLATFORM;
          } else {
            ok = await remoteDesktopWorker.applyAutoUnlockSecret!(
              command.action === CONTROLLED_NODE_AUTO_UNLOCK_ACTION.SET
                ? command.secret ?? ''
                : null,
            );
            if (!ok) error = CONTROLLED_NODE_AUTO_UNLOCK_ERROR.STORE_FAILED;
          }
        } catch {
          error = CONTROLLED_NODE_AUTO_UNLOCK_ERROR.STORE_FAILED;
        }
        const configured = ok
          ? command.action === CONTROLLED_NODE_AUTO_UNLOCK_ACTION.SET
          : await remoteDesktopWorker.autoUnlockConfigured?.().catch(() => false) ?? false;
        client.send({
          type: DAEMON_MSG.CONTROLLED_NODE_AUTO_UNLOCK_RESULT,
          requestId: command.requestId,
          ok,
          configured,
          ...(error === undefined ? {} : { error }),
        });
        return;
      }
      if (message.type !== DAEMON_COMMAND_TYPES.MACHINE_EXEC) return;
      const correlationId = typeof message.correlationId === 'string' ? message.correlationId : '';
      const reply = await worker.handle(message, (chunk) => {
        if (!correlationId) return;
        client.send({ type: DAEMON_MSG.MACHINE_EXEC_CHUNK, correlationId, ...chunk });
      });
      if (reply) client.send({ type: DAEMON_MSG.MACHINE_EXEC_RESULT, ...reply });
    },
  };
  const MACOS_FDA_PROBE_CACHE_GRANTED_MS = 30_000;
  const MACOS_FDA_PROBE_CACHE_MISSING_MS = 4_000;
  let cachedMacosFda: {
    fullDiskAccess: RemoteDesktopLocalPermissionState;
    daemonFullDiskAccess?: RemoteDesktopLocalPermissionState;
    updatedAt: number;
  } | null = null;
  let macosFdaProbeInFlight: Promise<void> | null = null;
  let runtimeDisposed = false;
  const canProbeMacosFda = (): boolean => (
    platform === 'darwin'
    && remoteDesktopFeatureEnabled
    && !runtimeDisposed
    && (options.macosRemoteDesktopWorker !== undefined || options.probeMacosPermissions !== undefined)
  );
  const refreshMacosFdaProbe = (force = false): void => {
    if (!canProbeMacosFda() || macosFdaProbeInFlight) return;
    const nowMs = (options.now ?? Date.now)();
    if (!force && cachedMacosFda) {
      const ttl = cachedMacosFda.fullDiskAccess === REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.GRANTED
        && cachedMacosFda.daemonFullDiskAccess !== REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.DENIED
        ? MACOS_FDA_PROBE_CACHE_GRANTED_MS
        : MACOS_FDA_PROBE_CACHE_MISSING_MS;
      if (nowMs - cachedMacosFda.updatedAt < ttl) return;
    }
    let probe: Promise<void> | null = null;
    probe = (async (): Promise<void> => {
      try {
        const result = options.probeMacosPermissions
          ? await options.probeMacosPermissions()
          : {
            fullDiskAccess: await probeMacosAppFullDiskAccess(),
            daemonFullDiskAccess: options.readDaemonFullDiskAccess
              ? await options.readDaemonFullDiskAccess()
              : REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.UNKNOWN,
          };
        if (runtimeDisposed) return;
        cachedMacosFda = {
          fullDiskAccess: result.fullDiskAccess,
          ...(result.daemonFullDiskAccess ? { daemonFullDiskAccess: result.daemonFullDiskAccess } : {}),
          updatedAt: (options.now ?? Date.now)(),
        };
      } catch {
        // Best-effort probe; keep last cached state or default unknown.
      } finally {
        if (macosFdaProbeInFlight === probe) macosFdaProbeInFlight = null;
      }
    })();
    macosFdaProbeInFlight = probe;
  };
  if (remoteDesktopWorkerStartup) {
    client = new StartupGatedAuthenticatedWebSocketClient(clientOptions, async () => {
      // Only a set installed for THIS release is started here. Right after an
      // upgrade the store still selects the previous release until this node
      // installs the new one, and a worker started from it kept serving until
      // its first session ended -- so every upgrade brought a fixed worker bug
      // back for one session (node m3). Installing starts the new set itself.
      if (platform !== 'darwin' || await isInstalledForThisRelease().catch(() => false)) {
        if (platform === 'linux' && (!linuxDesktop.displayAvailable() || !(remoteDesktopWorker.librariesAvailable?.() ?? true))) {
          logger.info('headless or missing worker libraries on Linux; deferring remote desktop worker startup');
        } else {
          try {
            await remoteDesktopWorkerStartup();
            await remoteDesktopWorker.setAccessPaused?.(remoteDesktopAccessPaused);
          } catch (error) {
            reportAuthenticationError(error);
          }
        }
      }
      // This gated startup runs exactly once, before the first socket -- the
      // only call site that starts the macOS worker outside
      // installMacosRemoteDesktopComponents's own throttled retry. Record a
      // success here too, or the very first heartbeat after this one still
      // finds macosRemoteDesktopEverAvailable false and restarts the worker a
      // second time immediately, defeating the guard below entirely.
      try {
        macosRemoteDesktopEverAvailable = macosRemoteDesktopEverAvailable
          || remoteDesktopWorker.available();
      } catch {
        // Leave the flag as-is; a broken availability probe is not proof of
        // either state.
      }
      refreshRemoteDesktopCapabilityState();
      ensureSignedShellController();
      refreshAuthCapabilities();
      if (options.probeMacosPermissions || remoteDesktopWorker.available()) {
        refreshMacosFdaProbe();
      }
    }, () => {
      runtimeDisposed = true;
      remoteDesktopWorker.close();
    });
  } else if (remoteDesktopWorker.onDaemonDisconnected) {
    client = new FinalizingAuthenticatedWebSocketClient(
      clientOptions,
      () => {
        runtimeDisposed = true;
        remoteDesktopWorker.close();
      },
    );
  } else {
    client = new AuthenticatedWebSocketClient(clientOptions);
  }
  const baseStop = client.stop.bind(client);
  client.stop = () => {
    runtimeDisposed = true;
    baseStop();
  };
  void refreshLinuxElevationState();
  const runtimeClient = client as ControlledNodeRuntimeClient;
  runtimeClient.connectionStatus = () => connection.status();
  runtimeClient.remoteDesktopAccessStatus = () => ({
    paused: remoteDesktopAccessPaused,
    traffic: remoteDesktopWorker.trafficStatus?.(),
    connections: remoteDesktopWorker.activeConnections?.() ?? [],
  });
  runtimeClient.remoteDesktopLocalExtras = () => {
    refreshMacosFdaProbe(false);
    return buildLocalPanelExtras({
      platform,
      remoteDesktopEnabled,
      screenRecordingRequired: permissionRequiredCapabilities.length > 0,
      inputAvailable: advertisedAdapterCapabilities.includes(REMOTE_DESKTOP_INPUT_CAPABILITY),
      macosPermissionReadiness: remoteDesktopWorker.localPermissionReadiness
        ? remoteDesktopWorker.localPermissionReadiness()
        : undefined,
      fullDiskAccess: cachedMacosFda?.fullDiskAccess,
      daemonFullDiskAccess: cachedMacosFda?.daemonFullDiskAccess,
    });
  };
  runtimeClient.stopAllRemoteDesktopConnections = async () => {
    await remoteDesktopWorker.stopAllConnections?.();
  };
  runtimeClient.stopRemoteDesktopConnection = async (publicId: string) => (
    await remoteDesktopWorker.stopConnection?.(publicId) ?? false
  );
  runtimeClient.setRemoteDesktopAccessPaused = async (paused: boolean) => {
    if (paused) {
      const conns = remoteDesktopWorker.activeConnections?.() ?? [];
      if (conns.some((c) => c.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL)) {
        throw new Error('remote_control_locked');
      }
    }
    if (remoteDesktopAccessPaused === paused) return;
    remoteDesktopAccessPaused = paused;
    if (paused) await remoteDesktopWorker.stopAllConnections?.();
    await remoteDesktopWorker.setAccessPaused?.(paused);
    republishCapabilitiesIfChanged();
  };
  return runtimeClient;
}
