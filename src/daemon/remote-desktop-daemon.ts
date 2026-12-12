import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_TERMINAL_REASON,
  isRemoteDesktopMessageType,
} from '../../shared/remote-desktop.js';
import { isRemoteDesktopFeatureEnabled } from '../../shared/remote-desktop-feature.js';
import {
  REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
  REMOTE_DESKTOP_WORKER_FILENAME,
  REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX,
} from '../../shared/remote-desktop-worker.js';
import {
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_INSTALL_ERROR,
  REMOTE_DESKTOP_INSTALL_MSG,
  REMOTE_DESKTOP_INSTALL_STATE,
  type RemoteDesktopInstallError,
  type RemoteDesktopInstallState,
} from '../../shared/remote-desktop-install.js';
import {
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_OS_WIN,
} from '../../shared/controlled-node-artifacts.js';
import { compareImcodesVersions } from '../../shared/imcodes-version.js';
import {
  REMOTE_DESKTOP_LOGIN_SCREEN_ERROR,
  REMOTE_DESKTOP_LOGIN_SCREEN_MSG,
  REMOTE_DESKTOP_LOGIN_SCREEN_STATE,
  controlledNodeInstallHereCapability,
  readRemoteDesktopLoginScreenInstallCode,
  readRemoteDesktopLoginScreenTicket,
  type RemoteDesktopLoginScreenError,
  type RemoteDesktopLoginScreenState,
} from '../../shared/remote-desktop-login-screen.js';
import { dispatchRemoteDesktopCommand } from '../node/remote-desktop-dispatch.js';
import { installLoginScreenControl } from './remote-desktop-login-screen.js';
import { controlledNodeInstallHereTarget, installControlledNodeHere } from './controlled-node-install-here.js';
import {
  REMOTE_DESKTOP_COMPILED_SIGNER_SHA256,
  RemoteDesktopWorkerHost,
  verifyRemoteDesktopWorkerArtifact,
  type RemoteDesktopWorkerHostOptions,
  type VerifiedRemoteDesktopWorkerArtifact,
} from '../node/remote-desktop-worker-host.js';
import { launchWindowsWorkerInCurrentSession } from '../node/windows-user-session.js';
import type { RemoteDesktopCommandTarget } from '../node/remote-desktop-dispatch.js';
import {
  downloadControlledNodeRemoteDesktopWorker,
  extractWindowsRemoteDesktopVirtualDisplay,
} from '../node/self-upgrade.js';
import { loadDaemonCredential, type DaemonCredential } from './machine-mcp-deps.js';
import logger from '../util/logger.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';

const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * Where a normal daemon keeps the worker bundle.
 *
 * Deliberately NOT one of the paths `resolveRemoteDesktopWorkerArtifact()`
 * searches: those are consulted by the controlled node too, which runs as
 * SYSTEM, and a per-user-writable directory has no business in a SYSTEM
 * process's search order. The daemon runs as the user who owns this directory,
 * so it passes the artifact in explicitly instead.
 */
export function daemonRemoteDesktopRoot(home?: string): string {
  return home ? join(home, '.imcodes') : imcodesStateDir();
}

function workerExecutablePath(root: string): string {
  return join(root, 'remote-desktop-worker', 'win32-x64', REMOTE_DESKTOP_WORKER_FILENAME);
}

/** The part of the native worker host this class depends on. */
export interface RemoteDesktopWorkerLike extends RemoteDesktopCommandTarget {
  close(): void;
  activeConnections?(): readonly unknown[];
  hasTrackedSessions?(): boolean;
}

export interface DaemonRemoteDesktopDeps {
  /** Send a message to the server (relayed on to the browser). */
  send(message: Record<string, unknown>): void;
  /** Re-advertise capabilities after the install state changes. */
  onCapabilityChange?(): void;
  platform?: NodeJS.Platform;
  arch?: string;
  root?: string;
  /** Compiled release trust anchor; empty in a build that has none. */
  trustedSignerSha256?: string;
  loadCredential?: () => Promise<DaemonCredential | null>;
  downloadWorker?: typeof downloadControlledNodeRemoteDesktopWorker;
  fetchImpl?: typeof fetch;
  /** Extract the signed virtual-display archive next to the worker. */
  extractVirtualDisplay?: (archivePath: string, destination: string) => Promise<void>;
  resolveArtifact?: (
    executablePath: string,
    trustedSignerSha256: string,
  ) => VerifiedRemoteDesktopWorkerArtifact | null;
  /** The publisher the installed bundle declares for itself. */
  readInstalledSigner?: (executablePath: string) => string;
  createHost?: (
    artifact: VerifiedRemoteDesktopWorkerArtifact,
    onMessage: (message: Record<string, unknown>) => void,
  ) => RemoteDesktopWorkerLike;
  installLoginScreen?: typeof installLoginScreenControl;
  installHere?: typeof installControlledNodeHere;
}

/**
 * Remote desktop on a normal (FULL) daemon.
 *
 * A controlled node ships the native worker with its runtime; a daemon is
 * installed from npm and has none, so it advertises that it *could* serve
 * remote control, downloads the same signed bundle when asked, and only then
 * advertises the capability itself. Everything downstream — signalling,
 * authority, media, input — is the controlled node's code path unchanged.
 */
export class DaemonRemoteDesktop {
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly root: string;
  private readonly trustedSignerSha256: string;
  /** The anchor that actually validated the installed bundle. */
  private artifactSigner = '';
  private host: RemoteDesktopWorkerLike | null = null;
  private artifact: VerifiedRemoteDesktopWorkerArtifact | null = null;
  private installing: Promise<void> | null = null;
  private installingLoginScreen: Promise<void> | null = null;
  private pendingAutoUpdate = false;
  private prepareInFlight = 0;
  private upgradeCommitFenceDepth = 0;

  constructor(private readonly deps: DaemonRemoteDesktopDeps) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.root = deps.root ?? daemonRemoteDesktopRoot();
    this.trustedSignerSha256 = deps.trustedSignerSha256 ?? REMOTE_DESKTOP_COMPILED_SIGNER_SHA256;
    this.artifact = this.supported() ? this.resolveArtifact() : null;
  }

  /** Synchronously fence new RD PREPARE admissions during final upgrade handoff. */
  tryAcquireUpgradeCommitFence(): (() => void) | null {
    if (this.hasActiveConnections()) return null;
    this.upgradeCommitFenceDepth += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.upgradeCommitFenceDepth = Math.max(0, this.upgradeCommitFenceDepth - 1);
    };
  }

  /** Whether this host could serve remote control at all. */
  supported(): boolean {
    return this.platform === 'win32'
      && this.arch === 'x64'
      && isRemoteDesktopFeatureEnabled(
        process.env.IMCODES_REMOTE_DESKTOP_ENABLED,
        process.env.NODE_ENV,
      );
  }

  /** Whether a verified worker is installed right now. */
  available(): boolean {
    return this.artifact !== null;
  }

  /**
   * Capabilities to advertise in `daemon.hello`. `INSTALLABLE` is advertised
   * whenever the platform supports remote control, so the browser can tell
   * "this machine cannot do it" apart from "this machine needs one download".
   */
  capabilities(): readonly string[] {
    const installHere = this.installHereTarget();
    if (installHere) return [controlledNodeInstallHereCapability(installHere)];
    if (!this.supported()) return [];
    return this.available()
      ? [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_CAPABILITY]
      : [REMOTE_DESKTOP_INSTALLABLE_CAPABILITY];
  }

  /**
   * Linux and macOS: remote desktop there is the controlled node, which this
   * daemon can install on its own computer when the owner asks.
   */
  private installHereTarget() {
    if (!isRemoteDesktopFeatureEnabled(process.env.IMCODES_REMOTE_DESKTOP_ENABLED, process.env.NODE_ENV)) {
      return null;
    }
    return controlledNodeInstallHereTarget(this.platform, this.arch);
  }

  installState(): RemoteDesktopInstallState {
    if (!this.supported()) return REMOTE_DESKTOP_INSTALL_STATE.UNSUPPORTED;
    if (this.installing) return REMOTE_DESKTOP_INSTALL_STATE.DOWNLOADING;
    return this.available()
      ? REMOTE_DESKTOP_INSTALL_STATE.INSTALLED
      : REMOTE_DESKTOP_INSTALL_STATE.MISSING;
  }

  /** Consume a remote-desktop message. Returns false when it is not ours. */
  async handle(message: Record<string, unknown>): Promise<boolean> {
    if (message.type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST) {
      await this.install();
      return true;
    }
    if (message.type === REMOTE_DESKTOP_LOGIN_SCREEN_MSG.REQUEST) {
      if (this.installHereTarget()) {
        await this.installNodeHere(readRemoteDesktopLoginScreenInstallCode(message));
      } else {
        await this.installLoginScreen(readRemoteDesktopLoginScreenTicket(message));
      }
      return true;
    }
    if (typeof message.type !== 'string' || !isRemoteDesktopMessageType(message.type)) return false;
    const isPrepare = message.type === REMOTE_DESKTOP_MSG.PREPARE;
    if (isPrepare && this.upgradeCommitFenceDepth > 0) {
      if (
        typeof message.requestId === 'string'
        && typeof message.sessionId === 'string'
        && typeof message.capability === 'string'
      ) {
        this.deps.send({
          type: REMOTE_DESKTOP_MSG.TERMINAL,
          requestId: message.requestId,
          sessionId: message.sessionId,
          capability: message.capability,
          reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE,
        });
      }
      return true;
    }
    const host = this.host ?? this.startHost();
    if (isPrepare) this.prepareInFlight += 1;
    try {
      await dispatchRemoteDesktopCommand({
        message,
        enabled: host !== null,
        // `enabled: false` short-circuits before the target is consulted, so the
        // placeholder below is never reached with a missing worker.
        target: host ?? { handle: async () => false },
        send: (reply) => this.deps.send(reply),
      });
    } finally {
      if (isPrepare) this.prepareInFlight -= 1;
    }
    if (this.pendingAutoUpdate && !this.workerBusy()) void this.install({ checkLatest: true });
    return true;
  }

  /** Re-check the independently released worker at reconnect/idle boundaries. */
  async refresh(): Promise<void> {
    if (this.available()) await this.install({ checkLatest: true });
  }

  /**
   * Download and install the worker bundle. Concurrent requests join the
   * in-flight install rather than racing a second download into the same
   * directory, which would break the exact-entry verification.
   */
  async install(options: { checkLatest?: boolean } = {}): Promise<void> {
    if (!this.supported()) {
      this.publish(
        REMOTE_DESKTOP_INSTALL_STATE.UNSUPPORTED,
        REMOTE_DESKTOP_INSTALL_ERROR.UNSUPPORTED_PLATFORM,
      );
      return;
    }
    if (this.available() && !options.checkLatest) {
      this.publish(REMOTE_DESKTOP_INSTALL_STATE.INSTALLED);
      return;
    }
    if (this.available() && this.workerBusy()) {
      this.pendingAutoUpdate = true;
      return;
    }
    if (this.installing) return this.installing;
    const replacing = this.available();
    this.pendingAutoUpdate = false;
    this.publish(REMOTE_DESKTOP_INSTALL_STATE.DOWNLOADING);
    this.installing = this.runInstall(replacing).finally(() => { this.installing = null; });
    return this.installing;
  }

  private async runInstall(replacing: boolean): Promise<void> {
    // A normal daemon's state root already exists; the existence check also
    // keeps injected test roots on the legacy direct path without creating
    // arbitrary absolute directories.
    let stagingRoot: string | null = null;
    const cleanup = async (): Promise<void> => {
      if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    };
    try {
      stagingRoot = replacing && existsSync(this.root)
        ? await mkdtemp(join(this.root, '.remote-desktop-worker-update-'))
        : null;
      const credential = await (this.deps.loadCredential ?? loadDaemonCredential)();
      if (!credential) {
        this.publish(REMOTE_DESKTOP_INSTALL_STATE.FAILED, REMOTE_DESKTOP_INSTALL_ERROR.NOT_BOUND);
        return;
      }
      const downloaded = await (this.deps.downloadWorker ?? downloadControlledNodeRemoteDesktopWorker)({
        credential,
        target: { os: CONTROLLED_NODE_OS_WIN, arch: CONTROLLED_NODE_ARCH_X64 },
        dir: stagingRoot ?? this.root,
        fetchImpl: this.deps.fetchImpl ?? fetch,
      });
      if (!downloaded) {
        this.publish(
          REMOTE_DESKTOP_INSTALL_STATE.FAILED,
          REMOTE_DESKTOP_INSTALL_ERROR.NOT_AVAILABLE,
        );
        return;
      }
      // The controlled node's upgrade script expands this archive; a daemon has
      // no such script, so it does the same step here. The extracted files are
      // then hash- and signer-verified by the shared artifact verifier below,
      // and again by Authenticode at launch.
      await (this.deps.extractVirtualDisplay ?? extractWindowsRemoteDesktopVirtualDisplay)(
        join(downloaded.workerDir, REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME),
        join(downloaded.workerDir, 'virtual-display'),
      );
    } catch (err) {
      logger.warn({ err }, 'remote desktop worker install failed');
      this.publish(
        REMOTE_DESKTOP_INSTALL_STATE.FAILED,
        REMOTE_DESKTOP_INSTALL_ERROR.DOWNLOAD_FAILED,
      );
      await cleanup();
      return;
    }
    // The bundle landed; it is only an install once the shared verifier accepts
    // its hashes, manifest and pinned signer.
    const artifact = this.resolveArtifact(
      stagingRoot ? workerExecutablePath(stagingRoot) : workerExecutablePath(this.root),
    );
    if (!artifact) {
      this.publish(
        REMOTE_DESKTOP_INSTALL_STATE.FAILED,
        REMOTE_DESKTOP_INSTALL_ERROR.VERIFICATION_FAILED,
      );
      await cleanup();
      return;
    }
    // Worker releases are independent of the daemon release. A reconnect
    // check downloads the signed latest manifest, then skips the atomic swap
    // when the worker generation is already identical.
    if (replacing) {
      const installedVersion = this.artifact?.manifest.workerVersion;
      const targetVersion = artifact.manifest.workerVersion;
      const releaseOrder = typeof installedVersion === 'string'
        && typeof targetVersion === 'string'
        ? compareImcodesVersions(installedVersion, targetVersion)
        : null;
      // A worker manifest is trusted for integrity, not for release ordering.
      // Never replace a known-good worker when either side is unparseable or
      // the downloaded bundle is not strictly newer. This keeps downgrade,
      // malformed and missing-version releases fail-closed while preserving
      // the old worker for service and a bounded, observable failure state.
      if (releaseOrder === null || releaseOrder >= 0) {
        this.publish(
          releaseOrder === 0
            ? REMOTE_DESKTOP_INSTALL_STATE.INSTALLED
            : REMOTE_DESKTOP_INSTALL_STATE.FAILED,
          releaseOrder === 0 ? undefined : REMOTE_DESKTOP_INSTALL_ERROR.VERIFICATION_FAILED,
        );
        await cleanup();
        return;
      }
    }
    // A connection may have started while the release was downloading. Do
    // not tear it down after the initial idle check; leave the staged bundle
    // for the next idle edge instead.
    if (replacing && this.workerBusy()) {
      this.pendingAutoUpdate = true;
      this.publish(REMOTE_DESKTOP_INSTALL_STATE.INSTALLED);
      await cleanup();
      return;
    }
    try {
      if (stagingRoot) {
        this.close();
        const stagedPlatform = join(stagingRoot, 'remote-desktop-worker', 'win32-x64');
        const finalPlatform = join(this.root, 'remote-desktop-worker', 'win32-x64');
        const backupPlatform = `${finalPlatform}.previous`;
        await mkdir(join(this.root, 'remote-desktop-worker'), { recursive: true });
        await rm(backupPlatform, { recursive: true, force: true });
        await rename(finalPlatform, backupPlatform);
        try {
          await rename(stagedPlatform, finalPlatform);
          const published = this.resolveArtifact();
          if (!published) throw new Error('remote_desktop_worker_publish_verification_failed');
          this.artifact = published;
        } catch (error) {
          await rm(finalPlatform, { recursive: true, force: true }).catch(() => {});
          await rename(backupPlatform, finalPlatform).catch(() => {});
          throw error;
        }
        await rm(backupPlatform, { recursive: true, force: true });
      } else {
        this.artifact = artifact;
      }
      this.publish(REMOTE_DESKTOP_INSTALL_STATE.INSTALLED);
      // Only now does this daemon claim it can serve remote control.
      this.deps.onCapabilityChange?.();
    } catch (err) {
      logger.warn({ err }, 'remote desktop worker publication failed; retaining previous worker');
      this.publish(REMOTE_DESKTOP_INSTALL_STATE.FAILED, REMOTE_DESKTOP_INSTALL_ERROR.VERIFICATION_FAILED);
    } finally {
      await cleanup();
    }
  }

  hasActiveConnections(): boolean {
    try {
      if (this.prepareInFlight > 0) return true;
      if (!this.host) return false;
      if (this.host.hasTrackedSessions?.()) return true;
      if (!this.host.activeConnections) return true;
      return this.host.activeConnections().length > 0;
    } catch { return true; }
  }

  private workerBusy(): boolean {
    return this.hasActiveConnections();
  }

  /**
   * Verify what is installed, anchoring on the bundle's own declared signer when
   * this build has no compiled pin.
   *
   * A release SEA pins the publisher at compile time and keeps doing so. A
   * daemon installed from npm has no such pin, and requiring one would only
   * disable the feature: the bundle comes from the very server that already
   * drives this machine's agent sessions, so a compile-time pin adds no boundary
   * that server could not already cross. Every other check still runs — exact
   * directory contents, manifest and per-file hashes, one consistent signer
   * across worker, driver and catalogue, and a real Authenticode verification of
   * all three at launch.
   */
  private resolveArtifact(executablePath = workerExecutablePath(this.root)): VerifiedRemoteDesktopWorkerArtifact | null {
    const signer = SHA256_RE.test(this.trustedSignerSha256)
      ? this.trustedSignerSha256
      : (this.deps.readInstalledSigner ?? installedWorkerSigner)(executablePath);
    if (!SHA256_RE.test(signer)) return null;
    try {
      const artifact = (this.deps.resolveArtifact ?? verifyRemoteDesktopWorkerArtifact)(
        executablePath,
        signer,
      );
      if (artifact) this.artifactSigner = signer;
      return artifact;
    } catch {
      return null;
    }
  }

  private startHost(): RemoteDesktopWorkerLike | null {
    const artifact = this.artifact;
    if (!artifact) return null;
    const onMessage = (message: Record<string, unknown>): void => { this.deps.send(message); };
    this.host = this.deps.createHost
      ? this.deps.createHost(artifact, onMessage)
      : new RemoteDesktopWorkerHost(
        (message) => onMessage(message as unknown as Record<string, unknown>),
        {
          artifact,
          platform: this.platform,
          trustedSignerSha256: this.artifactSigner,
          ...daemonWorkerLaunchOptions(),
        },
      );
    return this.host;
  }

  private publish(state: RemoteDesktopInstallState, error?: RemoteDesktopInstallError): void {
    this.deps.send({
      type: REMOTE_DESKTOP_INSTALL_MSG.STATE,
      state,
      ...(error ? { error } : {}),
    });
  }

  /**
   * Install the controlled node on this machine so it can serve the sign-in and
   * lock screen, which a daemon running as the interactive user cannot.
   *
   * Concurrent requests join the attempt in flight rather than raising a second
   * UAC prompt on the machine's screen.
   */
  async installLoginScreen(ticket: string | null): Promise<void> {
    if (!this.supported()) {
      this.publishLoginScreen(
        REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED,
        REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.UNSUPPORTED_PLATFORM,
      );
      return;
    }
    if (!ticket) {
      this.publishLoginScreen(
        REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED,
        REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED,
      );
      return;
    }
    return this.runNodeInstall((onState) => (this.deps.installLoginScreen ?? installLoginScreenControl)({
      ticket,
      root: this.root,
      loadCredential: this.deps.loadCredential ?? loadDaemonCredential,
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      onState,
    }));
  }

  /**
   * Install the controlled node on this Linux or macOS computer with the install
   * code the owner minted for this daemon. Joins an attempt already in flight,
   * like the Windows install, rather than prompting twice.
   */
  private async installNodeHere(installCode: string | null): Promise<void> {
    if (!installCode) {
      this.publishLoginScreen(
        REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED,
        REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED,
      );
      return;
    }
    return this.runNodeInstall((onState) => (this.deps.installHere ?? installControlledNodeHere)({
      installCode,
      platform: this.platform,
      root: this.root,
      loadCredential: this.deps.loadCredential ?? loadDaemonCredential,
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      onState,
    }));
  }

  private runNodeInstall(
    install: (onState: (state: 'downloading' | 'elevating') => void) => Promise<RemoteDesktopLoginScreenError | null>,
  ): Promise<void> {
    if (this.installingLoginScreen) return this.installingLoginScreen;
    const attempt = async (): Promise<void> => {
      let failure: RemoteDesktopLoginScreenError | null;
      try {
        failure = await install((state) => this.publishLoginScreen(
          state === 'downloading'
            ? REMOTE_DESKTOP_LOGIN_SCREEN_STATE.DOWNLOADING
            : REMOTE_DESKTOP_LOGIN_SCREEN_STATE.ELEVATING,
        ));
      } catch (err) {
        logger.warn({ err }, 'controlled node install from the daemon failed');
        failure = REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
      }
      this.publishLoginScreen(
        failure ? REMOTE_DESKTOP_LOGIN_SCREEN_STATE.FAILED : REMOTE_DESKTOP_LOGIN_SCREEN_STATE.COMPLETED,
        failure ?? undefined,
      );
    };
    this.installingLoginScreen = attempt().finally(() => { this.installingLoginScreen = null; });
    return this.installingLoginScreen;
  }

  private publishLoginScreen(
    state: RemoteDesktopLoginScreenState,
    error?: RemoteDesktopLoginScreenError,
  ): void {
    this.deps.send({
      type: REMOTE_DESKTOP_LOGIN_SCREEN_MSG.STATE,
      state,
      ...(error ? { error } : {}),
    });
  }

  close(): void {
    this.host?.close();
    this.host = null;
  }
}

/**
 * How a daemon starts and reaches its worker, as opposed to a controlled node.
 *
 * Both defaults in the worker host assume the controlled node's shape: it runs
 * as LocalSystem in session 0, so it launches the worker across the session
 * boundary and widens the pipe ACL so the child — running as a different user,
 * in a different session — can connect back. A daemon is already running as the
 * interactive user, in the session being captured. It cannot take the first
 * path (the launcher refuses anything but LocalSystem, and the privilege it
 * needs is not held) and does not need the second (the pipe's default owner ACL
 * already admits this process's own child).
 */
export function daemonWorkerLaunchOptions(
  launchWorker = launchWindowsWorkerInCurrentSession,
): Pick<RemoteDesktopWorkerHostOptions, 'launch' | 'allowPipeClients'> {
  return {
    launch: (executable, _argsLine, _forceSecureConsole, args) => {
      launchWorker(executable, args ?? []);
    },
    allowPipeClients: () => {},
  };
}

/**
 * The publisher the installed bundle declares for itself.
 *
 * This is not proof on its own — it is the value every other check is then held
 * against: the virtual-display package must declare the same signer, and the
 * launch path verifies the real Authenticode signature of the worker, driver and
 * catalogue against it.
 */
function installedWorkerSigner(executablePath: string): string {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(`${executablePath}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`, 'utf8'),
    );
    const signer = (manifest as { authenticodeSignerSha256?: unknown }).authenticodeSignerSha256;
    return typeof signer === 'string' ? signer.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Expand the signed virtual-display archive. PowerShell is the only unzip this
 * project can rely on, and this path is Windows-only by construction.
 */
