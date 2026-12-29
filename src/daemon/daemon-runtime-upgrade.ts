import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_ARTIFACT_HEADERS,
  CONTROLLED_NODE_ARTIFACT_UPGRADE_PATH,
  controlledNodeDaemonRuntimeTarget,
} from '../../shared/controlled-node-artifacts.js';
import {
  DESKTOP_RELEASE_MANIFEST_FILENAME,
  daemonRuntimeManifestFilename,
  desktopReleaseTargetManifestFilename,
  releaseTargetFromRuntime,
  validateDaemonRuntimeManifest,
  validateDesktopReleaseManifest,
  verifyDesktopReleaseComponentIdentity,
  type DaemonRuntimeManifest,
  type DaemonRuntimeManifestFileEntry,
  type DesktopReleaseManifest,
  type DesktopReleaseTarget,
} from '../../shared/desktop-release-manifest.js';
import { compareImcodesVersions } from '../../shared/imcodes-version.js';
import { xmlEscapeText } from '../../shared/macos-daemon-launch.js';
import { isPathInsideGitCheckout } from '../node/desktop-installer-probe.js';
import { windowsSchtasksExecutablePath } from '../node/installer.js';
import {
  WINDOWS_COMPILED_RELEASE_SIGNER_SHA256,
  verifyWindowsAuthenticodeSigners,
} from '../node/windows-artifact-trust.js';
import {
  isTrustedWindowsSignerManifestEntry,
  isValidWindowsSignerIdentity,
  isValidWindowsSignerSha256,
} from '../../shared/windows-artifact-publisher.js';
import { execFileOffMain } from '../util/exec-helper.js';
import { fetchAndVerifyControlledNodeArtifactWithOriginFallback } from '../util/external-artifact-fetch.js';
import { imcodesStateDir, imcodesStateDirForHome, IMCODES_HOME_ENV } from '../util/imcodes-state-dir.js';
import { renderSystemdExecStart } from '../util/launch-target.js';
import { selectManagedMacosLaunchAgent } from '../util/macos-launch-agent.js';
import { resolvePosixDaemonServicePaths } from '../util/posix-daemon-service.js';
import { imcodesHomeHash } from '../util/windows-daemon-lock.js';
import { windowsTaskName } from '../util/windows-daemon-watchdog.mjs';
import {
  encodeWindowsDaemonScheduledTaskXml,
  renderWatchdogCmd,
  resolveWindowsDaemonTaskUserId,
} from '../util/windows-launch-artifacts.js';
import {
  DAEMON_RUNTIME_LOCK_DIR_NAME,
  DAEMON_RUNTIME_LOCK_OWNER_FILE,
  DAEMON_RUNTIME_PREVIOUS_STATE_FILE,
  DAEMON_RUNTIME_STAGING_PREFIX,
  DAEMON_RUNTIME_SWITCH_STATE_FILE,
  UPGRADE_COOLDOWN_SENTINEL_FILE,
  acquireRuntimeUpgradeLock,
  cancelHandoffRuntimeUpgradeLock,
  claimHandoffRuntimeUpgradeLock,
  extractSystemdExecStart,
  extractWindowsTaskExec,
  isManagedSystemdUnitContent,
  markRuntimeUpgradeHandoffUncertain,
  prepareServiceLaunchTarget,
  pruneOldDaemonRuntimeReleases,
  readCurrentPointerTarget,
  readHandoffDecisionRecord,
  readPackageVersionSync,
  readRuntimeUpgradeLockOwner,
  readVerifiedDaemonIdentity,
  recoverInterruptedDaemonRuntimeSwitch,
  releaseRuntimeUpgradeLock,
  restartDaemonService,
  restoreServiceLaunchTarget,
  rollbackDaemonRuntimeCurrentPointer,
  stopVerifiedDaemon,
  switchDaemonRuntimeCurrentPointer,
  transferRuntimeUpgradeLock,
  tryFenceHandoffDecision,
  waitForHealthyTargetDaemon,
  writeSwitchStateRecord,
  writeUpgradeCooldownSentinel,
  type DaemonRuntimePlatform,
  type ServiceLaunchBackup,
  type ServiceLaunchTargetSpec,
} from './daemon-runtime-switch-helper.mjs';

export {
  DAEMON_RUNTIME_LOCK_DIR_NAME,
  DAEMON_RUNTIME_LOCK_OWNER_FILE,
  DAEMON_RUNTIME_PREVIOUS_STATE_FILE,
  DAEMON_RUNTIME_STAGING_PREFIX,
  DAEMON_RUNTIME_SWITCH_STATE_FILE,
  UPGRADE_COOLDOWN_SENTINEL_FILE,
  acquireRuntimeUpgradeLock,
  cancelHandoffRuntimeUpgradeLock,
  claimHandoffRuntimeUpgradeLock,
  prepareServiceLaunchTarget,
  pruneOldDaemonRuntimeReleases,
  readCurrentPointerTarget,
  readHandoffDecisionRecord,
  readRuntimeUpgradeLockOwner,
  readVerifiedDaemonIdentity,
  recoverInterruptedDaemonRuntimeSwitch,
  releaseRuntimeUpgradeLock,
  restartDaemonService,
  restoreServiceLaunchTarget,
  rollbackDaemonRuntimeCurrentPointer,
  stopVerifiedDaemon,
  switchDaemonRuntimeCurrentPointer,
  transferRuntimeUpgradeLock,
  validateDaemonRuntimeManifest,
  waitForHealthyTargetDaemon,
  writeUpgradeCooldownSentinel,
  type DaemonRuntimeManifest,
  type DaemonRuntimePlatform,
};

export const DAEMON_RUNTIME_FILES_FILENAME = 'daemon-runtime.files.json';
export const DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS = [
  'package/package.json',
  'package/config/default.yaml',
  'package/dist/src/index.js',
  'package/dist/src/cli.js',
  'package/dist/src/daemon/memory-mcp-bootstrap.js',
  'package/dist/src/context/embedding-worker-bootstrap.mjs',
  'package/dist/src/store/context-store-worker-bootstrap.mjs',
] as const;

const SHA256_RE = /^[a-f0-9]{64}$/;

export type DaemonRuntimeExecutionMode = 'dev_exempt' | 'bundled' | 'legacy_cli';
export type WritableRuntimeRootKind = 'in_place' | 'user_fallback';
export type SwitchRunnerIsolationMode =
  | 'linux_systemd_run'
  | 'win32_schtasks'
  | 'darwin_launchd'
  | 'detached_process'
  | 'custom';

export type SwitchRunnerHostExecutor = (
  file: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface DaemonRuntimeModeInspection {
  mode: DaemonRuntimeExecutionMode;
  reason: string;
  activeRoot?: string;
  activeLayout?: string;
  devCheckoutPath?: string;
}

export interface WritableDaemonRuntimeResolution {
  targetRoot: string;
  writableRootKind: WritableRuntimeRootKind;
  activeRoot: string;
}

export type DaemonRuntimeArtifactSource =
  | {
      kind: 'server';
      serverUrl: string;
      serverId: string;
      token: string;
      fetchImpl?: typeof fetch;
    }
  | {
      kind: 'local';
      dir: string;
    };

export interface DaemonRuntimeRestartContext {
  platform: DaemonRuntimePlatform;
  runtimeRoot: string;
  releaseDir: string;
  targetVersion: string;
  previousVersion?: string;
  previousTarget?: string;
}

export interface DaemonRuntimeHealthCheckContext {
  phase: 'pre_switch' | 'post_restart';
  platform: DaemonRuntimePlatform;
  runtimeRoot: string;
  releaseDir: string;
  nodePath: string;
  entryPath: string;
  expectedVersion: string;
}

export interface DaemonRuntimeUpgradeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  currentVersion: string;
  targetVersion?: string;
  execPath?: string;
  entryScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  runtimeRootOverride?: string;
  source?: DaemonRuntimeArtifactSource;
  allowLegacyCliFallback?: boolean;
  /**
   * Opt-in migration for non-dev, non-npm `legacy_cli` installs (such as standalone/SEA
   * binaries hitting `legacy_npm_cli_missing`) into the writable user `daemon-runtime` root.
   * Never bypasses `dev_symlink_exempt`.
   */
  allowLegacyMigrationToUserRuntime?: boolean;
  requireFullEntries?: boolean;
  healthCheckTimeoutMs?: number;
  settleMs?: number;
  detachedHandoff?: boolean;
  wasRunning?: boolean;
  requireIsolatedHost?: boolean;
  switchRunnerHostExecutor?: SwitchRunnerHostExecutor;
  /** Optional custom extractor (primarily for deterministic unit testing). */
  extractArchive?: (input: {
    archivePath: string;
    format: 'tar.gz' | 'zip';
    destDir: string;
    platform: DaemonRuntimePlatform;
  }) => Promise<void> | void;
  /** Optional health check hook overriding default process probes. */
  healthCheck?: (ctx: DaemonRuntimeHealthCheckContext) => Promise<void> | void;
  /** Optional service restart hook; default executes platform restart command when detached or requested. */
  restartService?: (ctx: DaemonRuntimeRestartContext) => Promise<void> | void;
  /** Custom detached runner spawner (used in daemon-handler integration & tests). */
  spawnDetachedRunner?: (scriptPath: string, args: string[], scriptDir: string) => void;
  /** Synchronous final gate checked immediately before launching the detached switch runner. */
  canHandoff?: () => boolean;
  /** Async final commit hook (after download/staging, right before lock handoff & spawn). */
  beforeDetachedHandoff?: () => Promise<{ ok: true } | { ok: false; reason: string; detail?: string }>
    | { ok: true }
    | { ok: false; reason: string; detail?: string };
  /** Called ONLY when detached handoff definitively aborts before any runner is spawned. */
  onDetachedHandoffAborted?: () => void;
  /** Compiled/configured Windows release trust anchor override for tests; defaults to running runtime's sealed anchor. */
  trustedWindowsSignerSha256?: string;
  /** Override directory containing `windows-release-anchor.json` (defaults to this module's directory). */
  windowsReleaseAnchorDir?: string;
  /** PowerShell Authenticode verifier override for tests; defaults to verifyWindowsAuthenticodeSigners. */
  verifyWindowsSigners?: typeof verifyWindowsAuthenticodeSigners;
  /** Optional override checking macOS LaunchAgent registration during migration alignment (defaults to real launchctl on darwin). */
  launchAgentRegistered?: (label: string, path: string) => boolean;
  /** Optional override inspecting an existing Windows scheduled task XML during migration alignment. */
  windowsTaskInspector?: (taskName: string) => { exists: boolean; xml?: string; error?: string };
  /** Optional override for the Windows `schtasks` executable path used by `windows_task_xml` updates/rollbacks. */
  windowsTaskSchtasksExe?: string;
  now?: () => number;
}

export class DaemonRuntimeHandoffDeferredError extends Error {
  constructor(message = 'Daemon runtime upgrade deferred before handoff: remote desktop session active') {
    super(message);
    this.name = 'DaemonRuntimeHandoffDeferredError';
  }
}

export type HandoffFailureUncertainty = 'definite_refusal' | 'uncertain' | 'claimed';

export class DaemonRuntimeIsolatedHandoffError extends Error {
  readonly stage: string;
  readonly uncertainty: HandoffFailureUncertainty;
  readonly isolationMode: SwitchRunnerIsolationMode;
  readonly runnerId: string;
  readonly scriptDir: string;
  readonly resultFile: string;
  readonly decisionFile: string;
  readonly errorCode?: string;

  constructor(
    message: string,
    details: {
      stage: string;
      uncertainty: HandoffFailureUncertainty;
      isolationMode: SwitchRunnerIsolationMode;
      runnerId: string;
      scriptDir: string;
      resultFile: string;
      decisionFile: string;
      errorCode?: string;
      cause?: unknown;
    },
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'DaemonRuntimeIsolatedHandoffError';
    this.stage = details.stage;
    this.uncertainty = details.uncertainty;
    this.isolationMode = details.isolationMode;
    this.runnerId = details.runnerId;
    this.scriptDir = details.scriptDir;
    this.resultFile = details.resultFile;
    this.decisionFile = details.decisionFile;
    this.errorCode = details.errorCode;
  }
}

export type DaemonRuntimeUpgradeResult =
  | {
      status: 'upgraded';
      targetVersion: string;
      previousVersion?: string;
      previousTarget?: string;
      runtimeRoot: string;
      releaseDir: string;
      currentLink: string;
      writableRootKind: WritableRuntimeRootKind;
      rolledBack: false;
      detachedScriptDir?: string;
      detachedResultFile?: string;
      detachedIsolationMode?: SwitchRunnerIsolationMode;
      runnerId?: string;
    }
  | {
      status: 'handoff_uncertain';
      handoffState: 'claimed' | 'uncertain';
      targetVersion: string;
      previousVersion?: string;
      previousTarget?: string;
      runtimeRoot: string;
      releaseDir: string;
      currentLink: string;
      writableRootKind: WritableRuntimeRootKind;
      detachedScriptDir: string;
      detachedIsolationMode: SwitchRunnerIsolationMode;
      runnerId: string;
      dispatchStage: string;
      errorCode?: string;
      message: string;
      cause?: unknown;
    }
  | {
      status: 'rolled_back';
      targetVersion: string;
      previousVersion?: string;
      restoredTarget?: string;
      runtimeRoot: string;
      reason: string;
      rolledBack: true;
      rollbackVerified?: boolean;
      rollbackError?: string;
    }
  | {
      status: 'up_to_date';
      currentVersion: string;
      targetVersion?: string;
    }
  | {
      status: 'blocked';
      reason:
        | 'dev_symlink_exempt'
        | 'downgrade_refused'
        | 'isolated_handoff_unavailable'
        | 'launcher_alignment_unavailable'
        | 'master_compaction_active'
        | 'native_quiesce_failed'
        | 'no_writable_runtime_root'
        | 'session_busy'
        | 'version_mismatch';
      message: string;
    }
  | {
      status: 'fallback_legacy_cli';
      reason: string;
    };

export interface DaemonServerCredential {
  serverUrl: string;
  serverId: string;
  token: string;
}

export type LegacyNpmCliFallbackResolution =
  | {
      eligible: true;
      pkgDir: string;
      prefixDir: string;
      nodeBin: string;
      cliEntry: string;
    }
  | {
      eligible: false;
      reason: 'legacy_npm_cli_missing' | 'legacy_npm_cli_read_only' | 'legacy_npm_cli_is_git_checkout';
      message: string;
      prefixDir?: string;
    };

function sha256Buffer(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath));
}

function toDaemonRuntimePlatform(platform: NodeJS.Platform): DaemonRuntimePlatform | null {
  if (platform === 'linux' || platform === 'darwin' || platform === 'win32') return platform;
  return null;
}

function isInsideNodeModules(resolvedPath: string): boolean {
  const norm = resolvedPath.replace(/\\/gu, '/');
  return norm.includes('/node_modules/');
}

function isSubPath(candidatePath: string, rootPath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function inferBundledRootFromLayout(layoutDir: string): string | null {
  const base = basename(layoutDir);
  const parent = dirname(layoutDir);
  if (basename(parent) === 'releases') {
    return dirname(parent);
  }
  if (base === 'current' || base === 'daemon-runtime') {
    return base === 'current' ? parent : layoutDir;
  }
  if (basename(parent) === 'daemon-runtime') {
    return parent;
  }
  return null;
}

function layoutDirFromExecPath(execPath: string, platform: NodeJS.Platform): string | null {
  const execDir = dirname(execPath);
  if (platform === 'win32') {
    if (basename(execPath).toLowerCase() === 'node.exe') return execDir;
    return null;
  }
  if (basename(execDir) === 'bin' && basename(execPath) === 'node') {
    return dirname(execDir);
  }
  return null;
}

export function resolveDaemonRuntimeSwitchHelperPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = resolve(here, 'daemon-runtime-switch-helper.mjs');
  if (existsSync(sibling)) return sibling;
  const srcFallback = resolve(here, '..', '..', 'src', 'daemon', 'daemon-runtime-switch-helper.mjs');
  return existsSync(srcFallback) ? srcFallback : sibling;
}

export function resolveDaemonLockIdentityPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = resolve(here, 'daemon-lock-identity.mjs');
  if (existsSync(sibling)) return sibling;
  const srcFallback = resolve(here, '..', '..', 'src', 'daemon', 'daemon-lock-identity.mjs');
  return existsSync(srcFallback) ? srcFallback : sibling;
}

/**
 * Determine whether the current execution is running inside a dev checkout/symlink
 * (exempt from mutation), a bundled `daemon-runtime`, or a legacy npm/CLI install.
 */
export function inspectDaemonRuntimeMode(options: {
  platform?: NodeJS.Platform;
  execPath?: string;
  entryScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  runtimeRootOverride?: string;
} = {}): DaemonRuntimeModeInspection {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const entryScriptPath = options.entryScriptPath ?? process.argv[1];

  if (entryScriptPath) {
    const resolvedEntry = safeRealpath(entryScriptPath);
    if (!isInsideNodeModules(resolvedEntry) && isPathInsideGitCheckout(resolvedEntry)) {
      return {
        mode: 'dev_exempt',
        reason: 'dev_symlink_exempt',
        devCheckoutPath: resolvedEntry,
      };
    }
  }

  if (options.runtimeRootOverride?.trim()) {
    const activeRoot = resolve(options.runtimeRootOverride.trim());
    const resolvedRoot = safeRealpath(activeRoot);
    if (isPathInsideGitCheckout(resolvedRoot)) {
      return {
        mode: 'dev_exempt',
        reason: 'dev_symlink_exempt',
        devCheckoutPath: resolvedRoot,
      };
    }
    const currentLayout = join(activeRoot, 'current');
    if (existsSync(currentLayout) && isPathInsideGitCheckout(safeRealpath(currentLayout))) {
      return {
        mode: 'dev_exempt',
        reason: 'dev_symlink_exempt',
        devCheckoutPath: safeRealpath(currentLayout),
      };
    }
    return {
      mode: 'bundled',
      reason: 'runtime_root_override',
      activeRoot,
      activeLayout: existsSync(currentLayout) ? currentLayout : activeRoot,
    };
  }

  // Inspect both unresolved execPath (preserves `current/` symlink identity) and realpath
  for (const candidateExec of [execPath, safeRealpath(execPath)]) {
    const layoutDir = layoutDirFromExecPath(candidateExec, platform);
    if (!layoutDir) continue;
    const root = inferBundledRootFromLayout(layoutDir);
    if (!root) continue;
    const hasEntry =
      existsSync(join(layoutDir, 'package', 'dist', 'src', 'index.js')) ||
      (entryScriptPath ? isSubPath(safeRealpath(entryScriptPath), safeRealpath(layoutDir)) : false);
    if (!hasEntry) continue;
    const resolvedLayout = safeRealpath(layoutDir);
    if (isPathInsideGitCheckout(resolvedLayout)) {
      return {
        mode: 'dev_exempt',
        reason: 'dev_symlink_exempt',
        devCheckoutPath: resolvedLayout,
      };
    }
    return {
      mode: 'bundled',
      reason: 'bundled_exec_path',
      activeRoot: root,
      activeLayout: layoutDir,
    };
  }

  const envRuntimeDir = env.IMCODES_DAEMON_RUNTIME_DIR?.trim();
  if (envRuntimeDir && entryScriptPath) {
    const resolvedEnvRoot = resolve(envRuntimeDir);
    const resolvedEntry = safeRealpath(entryScriptPath);
    if (isSubPath(resolvedEntry, safeRealpath(resolvedEnvRoot))) {
      return {
        mode: 'bundled',
        reason: 'env_daemon_runtime_dir',
        activeRoot: resolvedEnvRoot,
        activeLayout: existsSync(join(resolvedEnvRoot, 'current'))
          ? join(resolvedEnvRoot, 'current')
          : resolvedEnvRoot,
      };
    }
  }

  return {
    mode: 'legacy_cli',
    reason: 'not_running_inside_daemon_runtime',
  };
}

/**
 * Probe real filesystem writability using exclusive file creation & cleanup.
 */
export function isDirectoryWritable(dirPath: string): boolean {
  try {
    mkdirSync(dirPath, { recursive: true });
    const probeFile = join(dirPath, `.imcodes-write-probe-${process.pid}-${randomBytes(4).toString('hex')}`);
    const fd = openSync(probeFile, 'wx', 0o600);
    closeSync(fd);
    unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

function isExistingDirectoryWritable(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return false;
    const probeFile = join(dirPath, `.imcodes-write-probe-${process.pid}-${randomBytes(4).toString('hex')}`);
    const fd = openSync(probeFile, 'wx', 0o600);
    closeSync(fd);
    unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

function resolveRuntimeUpgradeStateDir(
  env: NodeJS.ProcessEnv = process.env,
  userHome?: string,
): string {
  if (env[IMCODES_HOME_ENV]?.trim()) {
    return imcodesStateDir(env);
  }
  if (userHome?.trim()) {
    return imcodesStateDirForHome(userHome.trim(), env);
  }
  return imcodesStateDir(env);
}

/**
 * Resolve the per-user writable `daemon-runtime` fallback directory inside IM.codes state dir
 * (`~/.imcodes/daemon-runtime` or `%USERPROFILE%\.imcodes\daemon-runtime`).
 */
export function resolveUserDaemonRuntimeRoot(options: {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
} = {}): string {
  const env = options.env ?? process.env;
  return join(resolveRuntimeUpgradeStateDir(env, options.userHome), 'daemon-runtime');
}

/**
 * Select writable target `daemon-runtime` root: in-place if writable, else user state fallback.
 */
export function resolveWritableDaemonRuntimeRoot(options: {
  activeRoot: string;
  env?: NodeJS.ProcessEnv;
  userHome?: string;
}): WritableDaemonRuntimeResolution | null {
  const activeRoot = resolve(options.activeRoot);
  if (isDirectoryWritable(activeRoot)) {
    return {
      activeRoot,
      targetRoot: activeRoot,
      writableRootKind: 'in_place',
    };
  }
  const userRoot = resolve(resolveUserDaemonRuntimeRoot({ env: options.env, userHome: options.userHome }));
  if (userRoot !== activeRoot && isDirectoryWritable(userRoot)) {
    return {
      activeRoot,
      targetRoot: userRoot,
      writableRootKind: 'user_fallback',
    };
  }
  return null;
}

function normalizeServerHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString().replace(/\/+$/u, '');
  } catch {
    return '';
  }
}

/**
 * Load bound daemon server credentials from `<stateDir>/server.json` if present.
 * Matches canonical `bind-flow.ts` schema (`workerUrl` + `serverId` + `token`), accepting
 * `ws:`/`wss:` or `http:`/`https:` URLs and secondary `serverUrl` when `workerUrl` is omitted.
 */
export function loadDaemonServerCredential(env: NodeJS.ProcessEnv = process.env): DaemonServerCredential | null {
  try {
    const credsPath = join(imcodesStateDir(env), 'server.json');
    if (!existsSync(credsPath)) return null;
    if (lstatSync(credsPath).isSymbolicLink()) return null;
    const raw = JSON.parse(readFileSync(credsPath, 'utf8')) as {
      workerUrl?: unknown;
      serverUrl?: unknown;
      serverId?: unknown;
      token?: unknown;
    };
    const serverUrl = normalizeServerHttpUrl(raw.workerUrl) || normalizeServerHttpUrl(raw.serverUrl);
    const serverId = typeof raw.serverId === 'string' ? raw.serverId.trim() : '';
    const token = typeof raw.token === 'string' ? raw.token.trim() : '';
    if (!serverUrl || !serverId || !token) return null;
    return { serverUrl, serverId, token };
  } catch {
    return null;
  }
}

/**
 * Walk an extracted `daemon-runtime` staging root, rejecting any escaping/dangling symlinks
 * and confirming all critical runtime files, manifest `files` digests, and optional `daemon-runtime.files.json`.
 */
export function verifyStagedDaemonRuntimeTree(
  stagingDir: string,
  platform: DaemonRuntimePlatform,
  expectedVersion: string,
  options: {
    requireFullEntries?: boolean;
    manifestFiles?: readonly DaemonRuntimeManifestFileEntry[];
  } = {},
): { nodePath: string; entryPath: string } {
  const realRoot = realpathSync(stagingDir);

  const walk = (absDir: string): void => {
    for (const dirent of readdirSync(absDir, { withFileTypes: true })) {
      const childAbs = join(absDir, dirent.name);
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        const rawTarget = readlinkSync(childAbs);
        if (isAbsolute(rawTarget)) {
          throw new Error(`daemon_runtime_symlink_escape:${childAbs}->${rawTarget}`);
        }
        const resolvedLinkTarget = resolve(dirname(childAbs), rawTarget);
        if (!isSubPath(resolvedLinkTarget, stagingDir)) {
          throw new Error(`daemon_runtime_symlink_escape:${childAbs}->${rawTarget}`);
        }
        if (!existsSync(resolvedLinkTarget)) {
          throw new Error(`daemon_runtime_dangling_symlink:${childAbs}->${rawTarget}`);
        }
        const realLinkTarget = realpathSync(resolvedLinkTarget);
        if (!isSubPath(realLinkTarget, realRoot)) {
          throw new Error(`daemon_runtime_symlink_escape_realpath:${childAbs}->${realLinkTarget}`);
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(childAbs);
      } else if (!st.isFile()) {
        throw new Error(`daemon_runtime_unsupported_entry_type:${childAbs}`);
      }
    }
  };
  walk(stagingDir);

  const nodeRel = platform === 'win32' ? 'node.exe' : join('bin', 'node');
  const nodePath = join(stagingDir, nodeRel);
  if (!existsSync(nodePath) || !lstatSync(nodePath).isFile()) {
    throw new Error(`daemon_runtime_missing_node_binary:${nodeRel}`);
  }
  if (platform !== 'win32') {
    const mode = statSync(nodePath).mode;
    if ((mode & 0o111) === 0) {
      throw new Error(`daemon_runtime_node_not_executable:${nodeRel}`);
    }
  }

  const requiredEntries =
    options.requireFullEntries === false
      ? DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS.slice(0, 4)
      : DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS;
  for (const rel of requiredEntries) {
    const abs = join(stagingDir, ...rel.split('/'));
    if (!existsSync(abs) || !lstatSync(abs).isFile()) {
      throw new Error(`daemon_runtime_missing_critical_entry:${rel}`);
    }
  }

  const pkgVer = readPackageVersionSync(stagingDir);
  if (!pkgVer || (pkgVer !== expectedVersion && compareImcodesVersions(pkgVer, expectedVersion) !== 0)) {
    throw new Error(`daemon_runtime_extracted_version_mismatch:expected_${expectedVersion}_got_${pkgVer ?? 'missing'}`);
  }

  const verifyEntryList = (entries: readonly DaemonRuntimeManifestFileEntry[], sourceLabel: string): void => {
    for (const entry of entries) {
      if (
        typeof entry.path !== 'string'
        || entry.path.includes('..')
        || isAbsolute(entry.path)
        || typeof entry.size !== 'number'
        || typeof entry.sha256 !== 'string'
        || !SHA256_RE.test(entry.sha256)
      ) {
        throw new Error(`${sourceLabel}_invalid_entry`);
      }
      const abs = resolve(stagingDir, ...entry.path.split('/'));
      if (!isSubPath(abs, stagingDir)) {
        throw new Error(`${sourceLabel}_path_escape:${entry.path}`);
      }
      if (!existsSync(abs)) {
        throw new Error(`${sourceLabel}_missing:${entry.path}`);
      }
      const st = statSync(abs);
      if (st.size !== entry.size || sha256File(abs) !== entry.sha256) {
        throw new Error(`${sourceLabel}_digest_mismatch:${entry.path}`);
      }
      if (platform !== 'win32' && entry.executable === true && (st.mode & 0o111) === 0) {
        throw new Error(`${sourceLabel}_not_executable:${entry.path}`);
      }
    }
  };

  if (options.manifestFiles && options.manifestFiles.length > 0) {
    verifyEntryList(options.manifestFiles, 'daemon_runtime_manifest_files');
  }

  const filesDocPath = join(stagingDir, DAEMON_RUNTIME_FILES_FILENAME);
  if (existsSync(filesDocPath)) {
    const filesDoc = JSON.parse(readFileSync(filesDocPath, 'utf8')) as {
      files?: Array<{ path?: unknown; size?: unknown; sha256?: unknown; executable?: unknown }>;
    };
    if (Array.isArray(filesDoc.files)) {
      verifyEntryList(filesDoc.files as DaemonRuntimeManifestFileEntry[], 'daemon_runtime_files_doc');
    }
  }

  return {
    nodePath,
    entryPath: join(stagingDir, 'package', 'dist', 'src', 'index.js'),
  };
}

/**
 * Extract a verified `daemon-runtime` archive into `destDir`.
 */
export async function extractDaemonRuntimeArchive(
  archivePath: string,
  format: 'tar.gz' | 'zip',
  destDir: string,
  platform: DaemonRuntimePlatform,
): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  if (format === 'tar.gz') {
    await execFileOffMain('tar', ['-xzf', archivePath, '-C', destDir]);
    return;
  }
  if (platform === 'win32') {
    const psScript = `Expand-Archive -LiteralPath '${archivePath.replace(/'/gu, "''")}' -DestinationPath '${destDir.replace(/'/gu, "''")}' -Force`;
    await execFileOffMain('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
    return;
  }
  await execFileOffMain('unzip', ['-q', archivePath, '-d', destDir]);
}

/**
 * Default pre-switch (and stopped-daemon fallback) binary probe: verify bundled `node --version`
 * and `package/dist/src/index.js --version`.
 */
export async function runDefaultRuntimeBinaryProbe(
  nodePath: string,
  entryPath: string,
  expectedVersion: string,
  timeoutMs = 15_000,
): Promise<void> {
  const { stdout: nodeOut } = await execFileOffMain(nodePath, ['--version'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const nodeRes = String(nodeOut ?? '');
  if (!/^v\d+\.\d+\.\d+/u.test(nodeRes.trim())) {
    throw new Error(`daemon_runtime_node_probe_invalid_output:${nodeRes.trim()}`);
  }
  const { stdout: appOut } = await execFileOffMain(nodePath, [entryPath, '--version'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const appRes = String(appOut ?? '').trim();
  if (!appRes) {
    throw new Error('daemon_runtime_entry_probe_empty_output');
  }
  if (appRes !== expectedVersion && !appRes.includes(expectedVersion)) {
    throw new Error(`daemon_runtime_entry_probe_version_mismatch:expected_${expectedVersion}_got_${appRes}`);
  }
}

function buildNodeArtifactUrl(
  serverUrl: string,
  params: { serverId: string; os: string; arch: string; asset: string },
): string {
  const qs = new URLSearchParams({
    serverId: params.serverId,
    os: params.os,
    arch: params.arch,
    asset: params.asset,
  });
  return `${serverUrl.replace(/\/+$/u, '')}${CONTROLLED_NODE_ARTIFACT_UPGRADE_PATH}?${qs.toString()}`;
}

async function fetchAndVerifyFromServer(input: {
  source: Extract<DaemonRuntimeArtifactSource, { kind: 'server' }>;
  platform: DaemonRuntimePlatform;
  arch: 'x64' | 'arm64';
  expectedTarget: DesktopReleaseTarget;
  tempDir: string;
}): Promise<
  | { status: 'ready'; manifest: DaemonRuntimeManifest; archivePath: string; archiveSha256: string }
  | { status: 'not_published'; httpStatus: number }
> {
  const fetchImpl = input.source.fetchImpl ?? fetch;
  const targetQuery = {
    serverId: input.source.serverId,
    os: input.platform === 'darwin' ? 'mac' : input.platform === 'win32' ? 'win' : 'linux',
    arch: input.arch,
  };
  const authHeaders = { authorization: `Bearer ${input.source.token}` };

  const manifestUrl = buildNodeArtifactUrl(input.source.serverUrl, {
    ...targetQuery,
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST,
  });
  const manifestResult = await fetchAndVerifyControlledNodeArtifactWithOriginFallback({
    fetchImpl,
    url: manifestUrl,
    headers: authHeaders,
    consumeResponse: async ({ response: manifestRes, metadataHeaders: manifestHeaders, redirectedExternal }) => {
      if (!redirectedExternal && (manifestRes.status === 404 || manifestRes.status === 503 || manifestRes.status === 409)) {
        await manifestRes.body?.cancel().catch(() => {});
        return { kind: 'not_published' as const, httpStatus: manifestRes.status };
      }
      if (!manifestRes.ok) {
        await manifestRes.body?.cancel().catch(() => {});
        throw new Error(`daemon_runtime_manifest_http_error:${manifestRes.status}`);
      }
      const manifestBytes = Buffer.from(await manifestRes.arrayBuffer());
      const expectedManifestSha = manifestHeaders.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)?.trim().toLowerCase();
      if (expectedManifestSha && sha256Buffer(manifestBytes) !== expectedManifestSha) {
        throw new Error('daemon_runtime_manifest_header_sha256_mismatch');
      }
      return {
        kind: 'ready' as const,
        manifest: validateDaemonRuntimeManifest(
          JSON.parse(manifestBytes.toString('utf8')),
          input.expectedTarget,
        ),
      };
    },
  });
  if (manifestResult.kind === 'not_published') {
    return { status: 'not_published', httpStatus: manifestResult.httpStatus };
  }
  const manifest = manifestResult.manifest;

  const archiveUrl = buildNodeArtifactUrl(input.source.serverUrl, {
    ...targetQuery,
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
  });
  const archiveResult = await fetchAndVerifyControlledNodeArtifactWithOriginFallback({
    fetchImpl,
    url: archiveUrl,
    headers: authHeaders,
    consumeResponse: async ({ response: archiveRes, metadataHeaders: archiveHeaders, redirectedExternal }) => {
      if (!redirectedExternal && (archiveRes.status === 404 || archiveRes.status === 503 || archiveRes.status === 409)) {
        await archiveRes.body?.cancel().catch(() => {});
        return { kind: 'not_published' as const, httpStatus: archiveRes.status };
      }
      if (!archiveRes.ok) {
        await archiveRes.body?.cancel().catch(() => {});
        throw new Error(`daemon_runtime_archive_http_error:${archiveRes.status}`);
      }
      const archiveBytes = Buffer.from(await archiveRes.arrayBuffer());
      const archiveSha256 = sha256Buffer(archiveBytes);
      const headerSha = archiveHeaders.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)?.trim().toLowerCase();
      const headerVersion = archiveHeaders.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)?.trim();
      const headerReleaseManifestSha = archiveHeaders.get(CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256)?.trim().toLowerCase();

      if (headerSha && headerSha !== archiveSha256) {
        throw new Error('daemon_runtime_archive_header_sha256_mismatch');
      }
      if (headerVersion && headerVersion !== manifest.build.version) {
        throw new Error('daemon_runtime_header_version_mismatch');
      }
      if (archiveBytes.length !== manifest.artifact.size || archiveSha256 !== manifest.artifact.sha256) {
        throw new Error('daemon_runtime_archive_digest_mismatch');
      }
      return { kind: 'ready' as const, archiveBytes, archiveSha256, headerReleaseManifestSha };
    },
  });
  if (archiveResult.kind === 'not_published') {
    return { status: 'not_published', httpStatus: archiveResult.httpStatus };
  }
  const { archiveBytes, archiveSha256, headerReleaseManifestSha } = archiveResult;

  if (headerReleaseManifestSha) {
    const rmUrl = buildNodeArtifactUrl(input.source.serverUrl, {
      ...targetQuery,
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
    });
    const rmRaw = await fetchAndVerifyControlledNodeArtifactWithOriginFallback({
      fetchImpl,
      url: rmUrl,
      headers: authHeaders,
      consumeResponse: async ({ response: rmRes }) => {
        if (!rmRes.ok) {
          await rmRes.body?.cancel().catch(() => {});
          throw new Error(`desktop_release_manifest_http_error:${rmRes.status}`);
        }
        const rmBytes = Buffer.from(await rmRes.arrayBuffer());
        if (sha256Buffer(rmBytes) !== headerReleaseManifestSha) {
          throw new Error('desktop_release_manifest_header_sha256_mismatch');
        }
        return JSON.parse(rmBytes.toString('utf8')) as unknown;
      },
    });
    verifyUnifiedReleaseAlignment(
      rmRaw,
      input.expectedTarget,
      manifest,
      archiveBytes.length,
      archiveSha256,
    );
  }

  const archivePath = join(input.tempDir, manifest.artifact.fileName);
  writeFileSync(archivePath, archiveBytes);
  return { status: 'ready', manifest, archivePath, archiveSha256 };
}

function verifyUnifiedReleaseAlignment(
  rawReleaseManifest: unknown,
  expectedTarget: DesktopReleaseTarget,
  manifest: DaemonRuntimeManifest,
  archiveSize: number,
  archiveSha256: string,
): DesktopReleaseManifest {
  const rm = validateDesktopReleaseManifest(rawReleaseManifest);
  const check = verifyDesktopReleaseComponentIdentity(rm, expectedTarget, 'daemon-runtime', {
    version: manifest.build.version,
    fileName: manifest.artifact.fileName,
    sha256: archiveSha256,
    sizeBytes: archiveSize,
    ...(manifest.artifact.authenticodeSignerSha256
      ? { authenticodeSignerSha256: manifest.artifact.authenticodeSignerSha256 }
      : {}),
    ...(manifest.artifact.authenticodeSignerIdentity
      ? { authenticodeSignerIdentity: manifest.artifact.authenticodeSignerIdentity }
      : {}),
  });
  if (!check.ok) {
    throw new Error(`desktop_release_manifest_mismatch:${check.reason}`);
  }
  return rm;
}

function collectStagedWindowsPePaths(stagingDir: string, nodePath: string): string[] {
  const collected = new Set<string>([resolve(nodePath)]);
  const pkgRoot = join(stagingDir, 'package');
  if (!existsSync(pkgRoot)) return [...collected];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(fullPath);
      } else if (st.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (ext === '.exe' || ext === '.dll') {
          collected.add(resolve(fullPath));
        }
      }
    }
  };
  walk(pkgRoot);
  return [...collected].sort();
}

export const WINDOWS_DAEMON_RUNTIME_RELEASE_ANCHOR_FILENAME = 'windows-release-anchor.json';

export function readWindowsDaemonRuntimeReleaseAnchor(
  anchorDir = dirname(fileURLToPath(import.meta.url)),
): string {
  try {
    const raw = JSON.parse(
      readFileSync(join(anchorDir, WINDOWS_DAEMON_RUNTIME_RELEASE_ANCHOR_FILENAME), 'utf8'),
    ) as Record<string, unknown>;
    if (
      raw
      && typeof raw === 'object'
      && !Array.isArray(raw)
      && raw.schemaVersion === 1
      && isValidWindowsSignerSha256(raw.authenticodeSignerSha256)
    ) {
      return raw.authenticodeSignerSha256;
    }
    return '';
  } catch {
    return '';
  }
}

async function verifyStagedWindowsDaemonRuntimeAuthenticode(input: {
  stagingDir: string;
  nodePath: string;
  manifest: DaemonRuntimeManifest;
  trustedWindowsSignerSha256?: string;
  windowsReleaseAnchorDir?: string;
  verifyWindowsSigners?: typeof verifyWindowsAuthenticodeSigners;
}): Promise<void> {
  const anchorCandidate = input.trustedWindowsSignerSha256 !== undefined
    ? input.trustedWindowsSignerSha256
    : (isValidWindowsSignerSha256(WINDOWS_COMPILED_RELEASE_SIGNER_SHA256)
      ? WINDOWS_COMPILED_RELEASE_SIGNER_SHA256
      : readWindowsDaemonRuntimeReleaseAnchor(input.windowsReleaseAnchorDir));
  if (!isValidWindowsSignerSha256(anchorCandidate)) {
    throw new Error('daemon_runtime_windows_signer_anchor_invalid');
  }
  const manifestSigner = input.manifest.artifact.authenticodeSignerSha256;
  const manifestIdentity = input.manifest.artifact.authenticodeSignerIdentity;
  if (manifestIdentity !== undefined && !isValidWindowsSignerIdentity(manifestIdentity)) {
    throw new Error('daemon_runtime_windows_signer_untrusted');
  }
  if (!manifestSigner) {
    throw new Error('daemon_runtime_windows_signer_missing');
  }
  if (!isTrustedWindowsSignerManifestEntry(
    { signerSha256: manifestSigner, signerIdentity: manifestIdentity },
    anchorCandidate,
  )) {
    throw new Error('daemon_runtime_windows_signer_untrusted');
  }
  const pePaths = collectStagedWindowsPePaths(input.stagingDir, input.nodePath);
  const verifySigners = input.verifyWindowsSigners ?? verifyWindowsAuthenticodeSigners;
  const authentic = await verifySigners(pePaths, anchorCandidate, undefined, {
    expectedManifestSignerSha256: manifestSigner,
    ...(manifestIdentity ? { expectedManifestSignerIdentity: manifestIdentity } : {}),
  });
  if (!authentic) {
    throw new Error('daemon_runtime_windows_authenticity_failed');
  }
}

function loadAndVerifyFromLocalDir(input: {
  dir: string;
  expectedTarget: DesktopReleaseTarget;
  platform: DaemonRuntimePlatform;
}):
  | { status: 'ready'; manifest: DaemonRuntimeManifest; archivePath: string; archiveSha256: string }
  | { status: 'not_published' } {
  const dir = resolve(input.dir);
  const candidateManifestNames = [
    daemonRuntimeManifestFilename(input.expectedTarget),
    'daemon-runtime.manifest.json',
  ];
  const candidateDirs = [dir, join(dir, 'daemon-runtime')];
  let manifestPath: string | undefined;
  let baseDir = dir;
  for (const d of candidateDirs) {
    for (const name of candidateManifestNames) {
      const p = join(d, name);
      if (existsSync(p)) {
        manifestPath = p;
        baseDir = d;
        break;
      }
    }
    if (manifestPath) break;
  }
  if (!manifestPath) {
    return { status: 'not_published' };
  }

  const manifest = validateDaemonRuntimeManifest(
    JSON.parse(readFileSync(manifestPath, 'utf8')),
    input.expectedTarget,
  );
  const archivePath = join(baseDir, manifest.artifact.fileName);
  if (!existsSync(archivePath) || lstatSync(archivePath).isSymbolicLink()) {
    throw new Error('daemon_runtime_local_archive_missing_or_symlink');
  }
  const st = statSync(archivePath);
  const archiveSha256 = sha256File(archivePath);
  if (st.size !== manifest.artifact.size || archiveSha256 !== manifest.artifact.sha256) {
    throw new Error('daemon_runtime_archive_digest_mismatch');
  }

  for (const rmCandidate of [
    join(dir, desktopReleaseTargetManifestFilename(input.expectedTarget)),
    join(dir, DESKTOP_RELEASE_MANIFEST_FILENAME),
  ]) {
    if (existsSync(rmCandidate)) {
      verifyUnifiedReleaseAlignment(
        JSON.parse(readFileSync(rmCandidate, 'utf8')),
        input.expectedTarget,
        manifest,
        st.size,
        archiveSha256,
      );
      break;
    }
  }

  return { status: 'ready', manifest, archivePath, archiveSha256 };
}

function normalizeExecutableCompare(filePath: string, platform: DaemonRuntimePlatform): string {
  const unquoted = filePath.trim().replace(/^"(.*)"$/u, '$1');
  const norm = unquoted.replace(/\\/gu, '/').replace(/\/+$/u, '');
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

function splitWindowsArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const ch = rawArgs[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function isWscriptExecutableCommand(normalizedCmd: string): boolean {
  return (
    normalizedCmd === 'wscript.exe'
    || normalizedCmd.endsWith('/system32/wscript.exe')
    || normalizedCmd.endsWith('/syswow64/wscript.exe')
    || normalizedCmd === 'system32/wscript.exe'
    || normalizedCmd === 'syswow64/wscript.exe'
  );
}

function extractWscriptTargetScript(tokens: readonly string[]): string | null {
  for (const token of tokens) {
    if (token.startsWith('//')) continue;
    return token;
  }
  return null;
}

function defaultWindowsTaskInspector(
  taskName: string,
  env: NodeJS.ProcessEnv,
): { exists: boolean; xml?: string; error?: string } {
  if (process.platform !== 'win32') return { exists: false };
  const resolvedSchtasks = windowsSchtasksExecutablePath(env);
  const schtasksExe = existsSync(resolvedSchtasks) ? resolvedSchtasks : 'schtasks';
  try {
    const out = execFileSync(schtasksExe, ['/Query', '/TN', taskName, '/XML'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 10_000,
    });
    return { exists: true, xml: out };
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string })?.stderr?.toString?.() ?? '';
    const msg = `${err instanceof Error ? err.message : String(err)} ${stderr}`;
    if (/cannot find the file specified|system cannot find/iu.test(msg)) {
      return { exists: false };
    }
    return { exists: true, error: msg.trim() || 'schtasks_query_failed' };
  }
}

function buildServiceLaunchConfig(input: {
  platform: DaemonRuntimePlatform;
  runtimeRoot: string;
  targetCurrent: string;
  homeDir: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  legacyMigration?: boolean;
  expectedLegacyExecutable?: string;
  expectedLegacyEntryScript?: string;
  launchAgentRegistered?: (label: string, path: string) => boolean;
  windowsTaskInspector?: (taskName: string) => { exists: boolean; xml?: string; error?: string };
  windowsTaskSchtasksExe?: string;
}): {
  targetNodePath: string;
  targetEntryPath: string;
  systemdUnitPath?: string;
  systemdUnitName?: string;
  launchAgentPath?: string;
  launchAgentIsolationPath?: string;
  windowsTask?: string;
  vbsPath?: string;
  launchTargetSpec: ServiceLaunchTargetSpec;
  alignmentBlockedReason?: string;
} {
  const targetNodePath =
    input.platform === 'win32'
      ? join(input.targetCurrent, 'node.exe')
      : join(input.targetCurrent, 'bin', 'node');
  const targetEntryPath = join(input.targetCurrent, 'package', 'dist', 'src', 'index.js');

  if (input.platform === 'linux') {
    const svcPaths = resolvePosixDaemonServicePaths({
      ...input.env,
      HOME: input.homeDir,
      IMCODES_HOME: input.stateDir,
    });
    const systemdUnitPath = join(input.homeDir, '.config', 'systemd', 'user', svcPaths.systemdUnitName);
    const execStart = renderSystemdExecStart({
      program: targetNodePath,
      args: [targetEntryPath, 'start', '--foreground'],
    });
    let alignmentBlockedReason: string | undefined;
    if (input.legacyMigration && existsSync(systemdUnitPath)) {
      try {
        const st = lstatSync(systemdUnitPath);
        if (st.isSymbolicLink()) {
          alignmentBlockedReason = `Existing systemd unit ${systemdUnitPath} is a symlink; refusing unverified migration`;
        } else {
          const text = readFileSync(systemdUnitPath, 'utf8');
          if (!isManagedSystemdUnitContent(text)) {
            alignmentBlockedReason = `Existing systemd unit ${systemdUnitPath} could not be verified as an IM.codes daemon unit`;
          } else if (input.expectedLegacyExecutable) {
            const parsedExec = extractSystemdExecStart(text);
            const expectedReal = safeRealpath(input.expectedLegacyExecutable);
            const unitProgReal = parsedExec ? safeRealpath(parsedExec.program) : '';
            if (!parsedExec || unitProgReal !== expectedReal) {
              alignmentBlockedReason = `Existing systemd unit ${systemdUnitPath} targets ${parsedExec?.program ?? 'unknown'}, not the running executable ${input.expectedLegacyExecutable}`;
            } else if (input.expectedLegacyEntryScript) {
              const expectedEntryReal = safeRealpath(input.expectedLegacyEntryScript);
              const unitScriptReal = parsedExec.script ? safeRealpath(parsedExec.script) : '';
              if (!parsedExec.script || unitScriptReal !== expectedEntryReal) {
                alignmentBlockedReason = `Existing systemd unit ${systemdUnitPath} runs script ${parsedExec.script ?? '(none)'}, not the running entry ${input.expectedLegacyEntryScript}`;
              }
            } else if (parsedExec.script) {
              alignmentBlockedReason = `Existing systemd unit ${systemdUnitPath} runs script ${parsedExec.script}, not standalone executable ${input.expectedLegacyExecutable}`;
            }
          }
        }
      } catch (err) {
        alignmentBlockedReason = `Failed to inspect existing systemd unit ${systemdUnitPath}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return {
      targetNodePath,
      targetEntryPath,
      systemdUnitPath,
      systemdUnitName: svcPaths.systemdUnitName,
      launchTargetSpec: {
        kind: 'systemd',
        filePath: systemdUnitPath,
        execStart,
      },
      ...(alignmentBlockedReason ? { alignmentBlockedReason } : {}),
    };
  }

  if (input.platform === 'darwin') {
    const svcPaths = resolvePosixDaemonServicePaths({ ...input.env, HOME: input.homeDir, IMCODES_HOME: input.stateDir });
    const launchAgentsDir = join(input.homeDir, 'Library', 'LaunchAgents');
    const primary = join(launchAgentsDir, svcPaths.launchAgentLabel + '.plist');
    const legacy = join(launchAgentsDir, 'cc.imcodes.daemon.plist');
    // A possible launchd-managed parent still requires isolated handoff even
    // when ownership of the config cannot be established. This hint never
    // grants permission to edit/restart that plist.
    const launchAgentIsolationPath = existsSync(primary) ? primary
      : !svcPaths.scoped && existsSync(legacy) ? legacy : undefined;
    const launchAgentPath = selectManagedMacosLaunchAgent({
      home: input.homeDir,
      stateDir: input.stateDir,
      expectedExecutable: input.expectedLegacyExecutable,
      expectedEntryScript: input.expectedLegacyEntryScript,
      registered: input.launchAgentRegistered,
    });
    const alignmentBlockedReason = input.legacyMigration && launchAgentIsolationPath && !launchAgentPath
      ? `Existing macOS LaunchAgent ${launchAgentIsolationPath} could not be verified for safe migration alignment`
      : undefined;
    return {
      targetNodePath,
      targetEntryPath,
      launchAgentPath,
      launchAgentIsolationPath,
      launchTargetSpec: launchAgentPath ? {
        kind: 'launchd',
        filePath: launchAgentPath,
        programArguments: [targetNodePath, targetEntryPath, 'start', '--foreground'],
      } : { kind: 'none' },
      ...(alignmentBlockedReason ? { alignmentBlockedReason } : {}),
    };
  }

  const defaultStateDir = imcodesStateDirForHome(input.homeDir, input.env);
  const windowsTask = windowsTaskName('daemon', input.stateDir, defaultStateDir);
  const watchdogPath = join(input.stateDir, 'daemon-watchdog.cmd');
  const vbsPath = join(input.stateDir, 'daemon-launcher.vbs');
  const logPath = join(input.stateDir, 'watchdog.log');
  const watchdogContent = renderWatchdogCmd({
    nodeExe: targetNodePath,
    imcodesScript: targetEntryPath,
    watchdogPath,
    vbsPath,
    logPath,
  });

  if (input.legacyMigration) {
    // Always inspect the actual registered scheduled task first — never let a
    // stale residual daemon-watchdog.cmd mask a task directly running the old binary.
    const inspectTask = input.windowsTaskInspector ?? ((name: string) => defaultWindowsTaskInspector(name, input.env));
    const taskInfo = inspectTask(windowsTask);
    if (taskInfo.exists) {
      if (taskInfo.error || !taskInfo.xml) {
        return {
          targetNodePath,
          targetEntryPath,
          windowsTask,
          vbsPath,
          launchTargetSpec: { kind: 'none' },
          alignmentBlockedReason: `Existing Windows scheduled task ${windowsTask} could not be inspected: ${taskInfo.error ?? 'empty_xml'}`,
        };
      }
      const parsedExec = extractWindowsTaskExec(taskInfo.xml);
      const expectedNorm = input.expectedLegacyExecutable
        ? normalizeExecutableCompare(input.expectedLegacyExecutable, 'win32')
        : '';
      const taskCmdNorm = parsedExec ? normalizeExecutableCompare(parsedExec.command, 'win32') : '';
      const argsTokens = parsedExec ? splitWindowsArgs(parsedExec.arguments ?? '') : [];
      const vbsNorm = normalizeExecutableCompare(vbsPath, 'win32');
      const watchdogNorm = normalizeExecutableCompare(watchdogPath, 'win32');
      const wscriptTarget = isWscriptExecutableCommand(taskCmdNorm)
        ? extractWscriptTargetScript(argsTokens)
        : null;
      const matchesWatchdogWrapper = Boolean(
        parsedExec
        && existsSync(watchdogPath)
        && ((wscriptTarget !== null && normalizeExecutableCompare(wscriptTarget, 'win32') === vbsNorm)
          || (taskCmdNorm === watchdogNorm && argsTokens.length === 0)),
      );
      if (matchesWatchdogWrapper) {
        return {
          targetNodePath,
          targetEntryPath,
          windowsTask,
          vbsPath,
          launchTargetSpec: {
            kind: 'windows_watchdog',
            filePath: watchdogPath,
            watchdogContent,
          },
        };
      }
      const matchesDirectTask = (() => {
        if (!parsedExec || !expectedNorm || taskCmdNorm !== expectedNorm) return false;
        if (input.expectedLegacyEntryScript) {
          const expectedEntryNorm = normalizeExecutableCompare(input.expectedLegacyEntryScript, 'win32');
          const arg0Norm = argsTokens[0] ? normalizeExecutableCompare(argsTokens[0], 'win32') : '';
          return (
            arg0Norm === expectedEntryNorm
            && argsTokens[1]?.toLowerCase() === 'start'
            && argsTokens.some((t) => t.toLowerCase() === '--foreground')
          );
        }
        return (
          argsTokens[0]?.toLowerCase() === 'start'
          && argsTokens.some((t) => t.toLowerCase() === '--foreground')
        );
      })();
      if (!matchesDirectTask) {
        return {
          targetNodePath,
          targetEntryPath,
          windowsTask,
          vbsPath,
          launchTargetSpec: { kind: 'none' },
          alignmentBlockedReason: `Existing Windows scheduled task ${windowsTask} action (${parsedExec?.command ?? 'unknown'} ${parsedExec?.arguments ?? ''}) does not match the running legacy executable`,
        };
      }
      const resolvedSchtasks = input.windowsTaskSchtasksExe?.trim()
        || (process.platform === 'win32' && existsSync(windowsSchtasksExecutablePath(input.env))
          ? windowsSchtasksExecutablePath(input.env)
          : 'schtasks');
      return {
        targetNodePath,
        targetEntryPath,
        windowsTask,
        vbsPath,
        launchTargetSpec: {
          kind: 'windows_task_xml',
          taskName: windowsTask,
          filePath: join(input.stateDir, 'daemon-task-restore.xml'),
          existingXml: taskInfo.xml,
          command: targetNodePath,
          arguments: `"${targetEntryPath}" start --foreground`,
          schtasksExe: resolvedSchtasks,
        },
      };
    }
  }

  return {
    targetNodePath,
    targetEntryPath,
    windowsTask,
    vbsPath,
    launchTargetSpec: {
      kind: 'windows_watchdog',
      filePath: watchdogPath,
      watchdogContent,
    },
  };
}

const SWITCH_RUNNER_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'IMCODES_HOME',
  'IMCODES_DEFAULT_HOME',
  'IMCODES_STATE_DIR_NAME',
  'PATH',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'NODE_EXTRA_CA_CERTS',
  'SystemRoot',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'USERDOMAIN',
  'USERNAME',
  'COMPUTERNAME',
] as const;

export function collectSwitchRunnerEnvOverrides(input: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  stateDir: string;
}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SWITCH_RUNNER_ENV_KEYS) {
    const val = input.env[key];
    if (typeof val === 'string' && val.length > 0 && !/[\r\n\0]/.test(val)) {
      out[key] = val;
    }
  }
  const resolvedState = resolve(input.stateDir);
  if (!out.IMCODES_HOME && resolvedState !== resolve(imcodesStateDirForHome(input.homeDir, input.env))) {
    out.IMCODES_HOME = resolvedState;
  }
  if (!out.HOME && input.homeDir && !/[\r\n\0]/.test(input.homeDir)) {
    out.HOME = input.homeDir;
  }
  return out;
}

export function isProcessInsideSystemdServiceUnit(unitName: string): boolean {
  if (process.platform !== 'linux' || !unitName) return false;
  try {
    const cgroup = readFileSync('/proc/self/cgroup', 'utf8');
    return cgroup
      .split(/\r?\n/)
      .some((line) => line.trimEnd().endsWith(`/${unitName}`));
  } catch {
    return false;
  }
}

export function determineSwitchRunnerIsolationKind(input: {
  platform: DaemonRuntimePlatform;
  restartCommand?: string;
  systemdUnitPath?: string;
  systemdUnitName?: string;
  launchAgentPath?: string;
  requireIsolatedHost?: boolean;
}): Exclude<SwitchRunnerIsolationMode, 'custom'> {
  if (input.restartCommand && !input.requireIsolatedHost) {
    return 'detached_process';
  }
  if (input.platform === 'linux') {
    const unitExists = Boolean(input.systemdUnitPath && existsSync(input.systemdUnitPath));
    const inUnitCgroup = Boolean(input.systemdUnitName && isProcessInsideSystemdServiceUnit(input.systemdUnitName));
    return input.requireIsolatedHost || unitExists || inUnitCgroup
      ? 'linux_systemd_run'
      : 'detached_process';
  }
  if (input.platform === 'win32') {
    return 'win32_schtasks';
  }
  if (input.platform === 'darwin') {
    const plistExists = Boolean(input.launchAgentPath && existsSync(input.launchAgentPath));
    return input.requireIsolatedHost || plistExists ? 'darwin_launchd' : 'detached_process';
  }
  return 'detached_process';
}

export function buildLinuxSystemdRunSwitchArgs(input: {
  unitName: string;
  nodeExe: string;
  scriptPath: string;
  configPath: string;
  envOverrides: Record<string, string>;
}): string[] {
  const args = [
    '--user',
    `--unit=${input.unitName}`,
    '--collect',
    '--quiet',
    '--property=Type=exec',
    '--property=KillMode=process',
  ];
  for (const [k, v] of Object.entries(input.envOverrides)) {
    if (v && !/[\r\n\0]/.test(v) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      args.push(`--setenv=${k}=${v}`);
    }
  }
  args.push(input.nodeExe, input.scriptPath, input.configPath);
  return args;
}

export function buildWindowsSwitchRunnerTaskXml(input: {
  nodeExe: string;
  scriptPath: string;
  configPath: string;
  userId?: string;
}): string {
  const principalsBlock = input.userId?.trim()
    ? `  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscapeText(input.userId.trim())}</UserId>
      <LogonType>InteractiveToken</LogonType>
    </Principal>
  </Principals>
`
    : '';
  const actionsContext = input.userId?.trim() ? 'Author' : 'Interactive';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>IM.codes isolated daemon-runtime switch runner</Description>
  </RegistrationInfo>
  <Triggers />
${principalsBlock}  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT15M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="${actionsContext}">
    <Exec>
      <Command>${xmlEscapeText(input.nodeExe)}</Command>
      <Arguments>${xmlEscapeText(`"${input.scriptPath}" "${input.configPath}"`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

export function buildMacosTransientLaunchAgentPlist(input: {
  label: string;
  nodeExe: string;
  scriptPath: string;
  configPath: string;
  logFile: string;
  envOverrides: Record<string, string>;
}): string {
  const envEntries = Object.entries(input.envOverrides)
    .filter(([, v]) => typeof v === 'string' && v.length > 0 && !/[\r\n\0]/.test(v))
    .map(([k, v]) => `    <key>${xmlEscapeText(k)}</key>\n    <string>${xmlEscapeText(v)}</string>`)
    .join('\n');
  const envBlock = envEntries
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries}\n  </dict>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscapeText(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscapeText(input.nodeExe)}</string>
    <string>${xmlEscapeText(input.scriptPath)}</string>
    <string>${xmlEscapeText(input.configPath)}</string>
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscapeText(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscapeText(input.logFile)}</string>
</dict>
</plist>
`;
}

const defaultSwitchRunnerHostExecutor: SwitchRunnerHostExecutor = async (file, args, options) => {
  const execAsync = execFileOffMain as unknown as (
    f: string,
    a: string[],
    o: { timeout?: number; env?: NodeJS.ProcessEnv; windowsHide?: boolean; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
  return execAsync(file, args, {
    timeout: options?.timeoutMs ?? 15_000,
    env: options?.env,
    windowsHide: true,
    encoding: 'utf8',
  });
};

function extractErrorCode(err: unknown, depth = 0): string | undefined {
  if (depth > 4 || !err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.trim()) return code.trim();
  return extractErrorCode((err as { cause?: unknown }).cause, depth + 1);
}

function isUncertainHostDispatchError(err: unknown, depth = 0): boolean {
  if (depth > 4 || err === null || err === undefined) return false;
  if (typeof err === 'string') {
    return /EXEC_HELPER_CRASHED|EXEC_HELPER_UNRESPONSIVE|did not answer|exec helper stopped|ETIMEDOUT|timed?\s*out/i.test(err);
  }
  if (typeof err !== 'object') return false;
  const rec = err as { code?: unknown; killed?: unknown; signal?: unknown; message?: unknown; cause?: unknown };
  const code = typeof rec.code === 'string' ? rec.code : '';
  if (
    code === 'EXEC_HELPER_CRASHED'
    || code === 'EXEC_HELPER_UNRESPONSIVE'
    || code === 'ETIMEDOUT'
    || code === 'ECONNRESET'
    || code === 'EPIPE'
  ) {
    return true;
  }
  if (rec.killed === true || (typeof rec.signal === 'string' && rec.signal.length > 0)) {
    return true;
  }
  if (
    typeof rec.message === 'string'
    && /EXEC_HELPER_CRASHED|EXEC_HELPER_UNRESPONSIVE|did not answer|exec helper stopped|ETIMEDOUT|timed?\s*out/i.test(rec.message)
  ) {
    return true;
  }
  return isUncertainHostDispatchError(rec.cause, depth + 1);
}

async function handleHostDispatchError(params: {
  err: unknown;
  stage: string;
  isolationMode: SwitchRunnerIsolationMode;
  stateDir: string;
  lockOwnerToken?: string;
  runnerId: string;
  scriptDir: string;
  resultFile: string;
  decisionFile: string;
  canAlwaysFenceNonRunningCreation?: boolean;
  cleanupOnDefiniteRefusal?: () => Promise<void> | void;
}): Promise<never> {
  const {
    err,
    stage,
    isolationMode,
    stateDir,
    lockOwnerToken,
    runnerId,
    scriptDir,
    resultFile,
    decisionFile,
    canAlwaysFenceNonRunningCreation = false,
    cleanupOnDefiniteRefusal,
  } = params;
  const rawMsg = err instanceof Error ? err.message : String(err);
  const errorCode = extractErrorCode(err);

  const buildUncertainError = (uncertainty: 'claimed' | 'uncertain'): DaemonRuntimeIsolatedHandoffError =>
    new DaemonRuntimeIsolatedHandoffError(
      `daemon_runtime_isolated_handoff_uncertain:${stage}:${uncertainty}:${errorCode ? `${errorCode}:` : ''}${rawMsg}`,
      {
        stage,
        uncertainty,
        isolationMode,
        runnerId,
        scriptDir,
        resultFile,
        decisionFile,
        errorCode,
        cause: err,
      },
    );

  const decisionRec = readHandoffDecisionRecord(decisionFile);
  const ownerRec = readRuntimeUpgradeLockOwner(stateDir);
  const alreadyClaimed = Boolean(
    existsSync(resultFile)
    || decisionRec?.decision === 'claimed'
    || (ownerRec
      && (!lockOwnerToken || ownerRec.ownerToken === lockOwnerToken)
      && (ownerRec.holder === 'detached_runner' || ownerRec.handoffState === 'claimed')),
  );
  if (alreadyClaimed) {
    throw buildUncertainError('claimed');
  }

  if (!canAlwaysFenceNonRunningCreation && isUncertainHostDispatchError(err)) {
    if (lockOwnerToken) {
      markRuntimeUpgradeHandoffUncertain(stateDir, lockOwnerToken, {
        handoffRunnerId: runnerId,
        handoffDecisionFile: decisionFile,
        handoffScriptDir: scriptDir,
        handoffStage: stage,
        ...(errorCode ? { handoffErrorCode: errorCode } : {}),
        handoffErrorMessage: rawMsg,
      });
    }
    throw buildUncertainError('uncertain');
  }

  // Definite refusal: acquire the exclusive 'cancelled' fence BEFORE cleaning up transient jobs or releases.
  if (lockOwnerToken) {
    const cancelRes = cancelHandoffRuntimeUpgradeLock(stateDir, lockOwnerToken, {
      expectedRunnerId: runnerId,
      handoffDecisionFile: decisionFile,
      reason: `${stage}:${errorCode ?? 'refused'}`,
    });
    if (cancelRes.claimedByRunner || existsSync(resultFile)) {
      throw buildUncertainError('claimed');
    }
  } else {
    const fence = tryFenceHandoffDecision(decisionFile, {
      decision: 'cancelled',
      runnerId,
      reason: `${stage}:${errorCode ?? 'refused'}`,
      decidedAt: Date.now(),
    });
    if ((!fence.won && fence.record?.decision === 'claimed') || existsSync(resultFile)) {
      throw buildUncertainError('claimed');
    }
  }

  await cleanupOnDefiniteRefusal?.();

  throw new DaemonRuntimeIsolatedHandoffError(
    `daemon_runtime_isolated_handoff_unavailable:${stage}:${rawMsg}`,
    {
      stage,
      uncertainty: 'definite_refusal',
      isolationMode,
      runnerId,
      scriptDir,
      resultFile,
      decisionFile,
      errorCode,
      cause: err,
    },
  );
}

/**
 * Write and launch a self-contained detached switch+launch-chain-align+restart+healthcheck+rollback runner
 * (used when the running daemon or CLI upgrades cleanly without in-place overwrites).
 *
 * When managed by systemd / Windows Task Scheduler tree-kill / macOS LaunchAgent, hands the runner
 * off to an independent OS lifecycle host BEFORE returning, fencing cancellations from uncertain in-flight dispatches.
 */
export async function launchDetachedDaemonRuntimeSwitchRunner(input: {
  scriptDir?: string;
  platform: DaemonRuntimePlatform;
  runtimeRoot: string;
  stagedReleaseDir: string;
  previousTarget?: string;
  previousVersion?: string;
  previousNodePath?: string;
  previousEntryPath?: string;
  previousProcess?: {
    executable: string;
    args: string[];
    version?: string;
  };
  helperSourcePaths?: {
    switchHelper: string;
    lockIdentity: string;
  };
  legacyMigration?: boolean;
  expectedLegacyExecutable?: string;
  expectedLegacyEntryScript?: string;
  launchAgentRegistered?: (label: string, path: string) => boolean;
  windowsTaskInspector?: (taskName: string) => { exists: boolean; xml?: string; error?: string };
  windowsTaskSchtasksExe?: string;
  prevalidatedLaunchCfg?: ReturnType<typeof buildServiceLaunchConfig>;
  wasRunning?: boolean;
  targetVersion: string;
  stateDir: string;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  keepTargets: string[];
  lockOwnerToken?: string;
  handoffRunnerId?: string;
  restartCommand?: string;
  rollbackRestartCommand?: string;
  healthCheckTimeoutMs?: number;
  settleMs?: number;
  nodeExe?: string;
  requireIsolatedHost?: boolean;
  windowsTaskUserId?: string;
  hostExecutor?: SwitchRunnerHostExecutor;
  spawnRunner?: (scriptPath: string, args: string[], scriptDir: string) => void;
  canHandoff?: () => boolean;
}): Promise<{
  scriptDir: string;
  scriptPath: string;
  logFile: string;
  resultFile: string;
  decisionFile: string;
  runnerId: string;
  isolationMode: SwitchRunnerIsolationMode;
}> {
  const scriptDir = input.scriptDir ?? mkdtempSync(join(tmpdir(), 'imcodes-rt-upgrade-'));
  const logFile = join(scriptDir, 'runtime-upgrade.log');
  const resultFile = join(scriptDir, 'switch-result.json');
  const decisionFile = join(scriptDir, 'handoff-decision.json');
  const configPath = join(scriptDir, 'runtime-upgrade.json');
  const scriptPath = join(scriptDir, 'switch-runner.mjs');
  const helperDestPath = join(scriptDir, 'daemon-runtime-switch-helper.mjs');
  const lockIdentityDestPath = join(scriptDir, 'daemon-lock-identity.mjs');

  const helperSrc = input.helperSourcePaths?.switchHelper ?? resolveDaemonRuntimeSwitchHelperPath();
  const lockIdentitySrc = input.helperSourcePaths?.lockIdentity ?? resolveDaemonLockIdentityPath();
  copyFileSync(helperSrc, helperDestPath);
  copyFileSync(lockIdentitySrc, lockIdentityDestPath);

  const env = input.env ?? process.env;
  const nodeExe = input.nodeExe?.trim() || process.execPath;
  const targetCurrent = join(resolve(input.runtimeRoot), 'current');
  const launchCfg = input.prevalidatedLaunchCfg ?? buildServiceLaunchConfig({
    platform: input.platform,
    runtimeRoot: input.runtimeRoot,
    targetCurrent,
    homeDir: input.homeDir,
    stateDir: input.stateDir,
    env,
    legacyMigration: input.legacyMigration,
    expectedLegacyExecutable: input.expectedLegacyExecutable,
    expectedLegacyEntryScript: input.expectedLegacyEntryScript,
    launchAgentRegistered: input.launchAgentRegistered,
    windowsTaskInspector: input.windowsTaskInspector,
    windowsTaskSchtasksExe: input.windowsTaskSchtasksExe,
  });
  if (input.legacyMigration && launchCfg.alignmentBlockedReason) {
    throw new DaemonRuntimeHandoffDeferredError(launchCfg.alignmentBlockedReason);
  }

  const previousNodePath =
    input.previousNodePath
    ?? (input.previousTarget
      ? join(resolve(input.previousTarget), input.platform === 'win32' ? 'node.exe' : join('bin', 'node'))
      : undefined);
  const previousEntryPath =
    input.previousEntryPath
    ?? (input.previousTarget
      ? join(resolve(input.previousTarget), 'package', 'dist', 'src', 'index.js')
      : undefined);

  const envOverrides = collectSwitchRunnerEnvOverrides({
    env,
    homeDir: input.homeDir,
    stateDir: input.stateDir,
  });

  const isolationMode: SwitchRunnerIsolationMode = input.spawnRunner
    ? 'custom'
    : determineSwitchRunnerIsolationKind({
        platform: input.platform,
        restartCommand: input.restartCommand,
        systemdUnitPath: launchCfg.systemdUnitPath,
        systemdUnitName: launchCfg.systemdUnitName,
        launchAgentPath: launchCfg.launchAgentIsolationPath ?? launchCfg.launchAgentPath,
        requireIsolatedHost: input.requireIsolatedHost,
      });

  const runHost = input.hostExecutor ?? defaultSwitchRunnerHostExecutor;
  const nonce = input.handoffRunnerId?.trim() || `${imcodesHomeHash(input.stateDir)}-${process.pid}-${randomBytes(3).toString('hex')}`;

  let transientWindowsTask: string | undefined;
  let transientTaskXmlPath: string | undefined;
  let schtasksExe: string | undefined;
  let transientLaunchAgentLabel: string | undefined;
  let transientLaunchAgentDomain: string | undefined;
  let transientLaunchAgentPlist: string | undefined;

  if (isolationMode === 'win32_schtasks') {
    transientWindowsTask = `IMCodes-RuntimeSwitch-${nonce}`;
    transientTaskXmlPath = join(scriptDir, 'switch-runner-task.xml');
    const resolvedSchtasks = windowsSchtasksExecutablePath(env);
    schtasksExe = process.platform === 'win32' && existsSync(resolvedSchtasks) ? resolvedSchtasks : 'schtasks';

    let resolvedUserId = input.windowsTaskUserId?.trim();
    if (!resolvedUserId) {
      let whoamiOut = '';
      if (process.platform === 'win32') {
        try {
          const res = await runHost('whoami', [], { timeoutMs: 5_000, env });
          whoamiOut = res.stdout.trim();
        } catch {
          whoamiOut = '';
        }
      }
      try {
        resolvedUserId = resolveWindowsDaemonTaskUserId(env, () => whoamiOut);
      } catch {
        resolvedUserId = undefined;
      }
    }
    const taskXml = buildWindowsSwitchRunnerTaskXml({
      nodeExe,
      scriptPath,
      configPath,
      userId: resolvedUserId,
    });
    writeFileSync(transientTaskXmlPath, encodeWindowsDaemonScheduledTaskXml(taskXml), { mode: 0o600 });
  } else if (isolationMode === 'darwin_launchd') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    transientLaunchAgentLabel = `imcodes.runtime-switch.${nonce}`;
    transientLaunchAgentDomain = `gui/${uid}`;
    transientLaunchAgentPlist = join(scriptDir, `${transientLaunchAgentLabel}.plist`);
    const plistXml = buildMacosTransientLaunchAgentPlist({
      label: transientLaunchAgentLabel,
      nodeExe,
      scriptPath,
      configPath,
      logFile,
      envOverrides,
    });
    writeFileSync(transientLaunchAgentPlist, plistXml, { mode: 0o600 });
  }

  writeFileSync(
    configPath,
    JSON.stringify({
      platform: input.platform,
      runtimeRoot: resolve(input.runtimeRoot),
      stagedReleaseDir: resolve(input.stagedReleaseDir),
      previousTarget: input.previousTarget ? resolve(input.previousTarget) : null,
      ...(input.previousVersion ? { previousVersion: input.previousVersion } : {}),
      targetVersion: input.targetVersion,
      stateDir: resolve(input.stateDir),
      keepTargets: input.keepTargets.map((t) => resolve(t)),
      lockOwnerToken: input.lockOwnerToken ?? null,
      handoffRunnerId: nonce,
      handoffDecisionFile: decisionFile,
      targetNodePath: launchCfg.targetNodePath,
      targetEntryPath: launchCfg.targetEntryPath,
      ...(previousNodePath ? { previousNodePath } : {}),
      ...(previousEntryPath ? { previousEntryPath } : {}),
      ...(input.previousProcess ? { previousProcess: input.previousProcess } : {}),
      ...(typeof input.wasRunning === 'boolean' ? { wasRunning: input.wasRunning } : {}),
      ...(launchCfg.systemdUnitPath ? { systemdUnitPath: launchCfg.systemdUnitPath } : {}),
      ...(launchCfg.systemdUnitName ? { systemdUnitName: launchCfg.systemdUnitName } : {}),
      ...(launchCfg.launchAgentPath ? { launchAgentPath: launchCfg.launchAgentPath } : {}),
      ...(launchCfg.windowsTask ? { windowsTask: launchCfg.windowsTask } : {}),
      ...(launchCfg.vbsPath ? { vbsPath: launchCfg.vbsPath } : {}),
      ...(input.restartCommand ? { restartCommand: input.restartCommand } : {}),
      ...(input.rollbackRestartCommand ? { rollbackRestartCommand: input.rollbackRestartCommand } : {}),
      launchTargetSpec: launchCfg.launchTargetSpec,
      ...(typeof input.healthCheckTimeoutMs === 'number' ? { healthCheckTimeoutMs: input.healthCheckTimeoutMs } : {}),
      ...(typeof input.settleMs === 'number' ? { settleMs: input.settleMs } : {}),
      logFile,
      resultFile,
      envOverrides,
      ...(transientWindowsTask ? { transientWindowsTask, transientTaskXmlPath, schtasksExe } : {}),
      ...(transientLaunchAgentLabel
        ? { transientLaunchAgentLabel, transientLaunchAgentDomain, transientLaunchAgentPlist }
        : {}),
    }, null, 2),
  );

  const runnerSource = [
    "import { readFileSync } from 'node:fs';",
    "import { runDetachedSwitchTransaction } from './daemon-runtime-switch-helper.mjs';",
    '',
    "const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
    'process.exitCode = runDetachedSwitchTransaction(cfg) ? 0 : 1;',
    '',
  ].join('\n');
  writeFileSync(scriptPath, runnerSource, { mode: 0o700 });

  const assertCanHandoff = (): void => {
    if (input.canHandoff && !input.canHandoff()) {
      throw new DaemonRuntimeHandoffDeferredError();
    }
  };

  if (input.spawnRunner) {
    assertCanHandoff();
    input.spawnRunner(scriptPath, [configPath], scriptDir);
    return { scriptDir, scriptPath, logFile, resultFile, decisionFile, runnerId: nonce, isolationMode: 'custom' };
  }

  if (isolationMode === 'linux_systemd_run') {
    const unitName = `imcodes-rt-switch-${nonce}`;
    const args = buildLinuxSystemdRunSwitchArgs({
      unitName,
      nodeExe,
      scriptPath,
      configPath,
      envOverrides,
    });
    assertCanHandoff();
    try {
      await runHost('systemd-run', args, { timeoutMs: 15_000, env });
      return { scriptDir, scriptPath, logFile, resultFile, decisionFile, runnerId: nonce, isolationMode };
    } catch (err) {
      return handleHostDispatchError({
        err,
        stage: 'linux_systemd_run',
        isolationMode,
        stateDir: input.stateDir,
        lockOwnerToken: input.lockOwnerToken,
        runnerId: nonce,
        scriptDir,
        resultFile,
        decisionFile,
      });
    }
  }

  if (isolationMode === 'win32_schtasks' && transientWindowsTask && transientTaskXmlPath && schtasksExe) {
    assertCanHandoff();
    try {
      await runHost(schtasksExe, ['/Create', '/TN', transientWindowsTask, '/XML', transientTaskXmlPath, '/F'], {
        timeoutMs: 15_000,
        env,
      });
    } catch (err) {
      // Task XML uses <Triggers /> + <AllowStartOnDemand>true</AllowStartOnDemand>; /Create never runs the task.
      return handleHostDispatchError({
        err,
        stage: 'win32_schtasks_create',
        isolationMode,
        stateDir: input.stateDir,
        lockOwnerToken: input.lockOwnerToken,
        runnerId: nonce,
        scriptDir,
        resultFile,
        decisionFile,
        canAlwaysFenceNonRunningCreation: true,
        cleanupOnDefiniteRefusal: async () => {
          try { unlinkSync(transientTaskXmlPath!); } catch {}
        },
      });
    }
    if (input.canHandoff && !input.canHandoff()) {
      try {
        await runHost(schtasksExe, ['/Delete', '/TN', transientWindowsTask, '/F'], {
          timeoutMs: 10_000,
          env,
        });
      } catch {
        // best-effort cleanup of unstarted task
      }
      try { unlinkSync(transientTaskXmlPath); } catch {}
      throw new DaemonRuntimeHandoffDeferredError();
    }
    try {
      await runHost(schtasksExe, ['/Run', '/TN', transientWindowsTask], {
        timeoutMs: 15_000,
        env,
      });
      return { scriptDir, scriptPath, logFile, resultFile, decisionFile, runnerId: nonce, isolationMode };
    } catch (err) {
      return handleHostDispatchError({
        err,
        stage: 'win32_schtasks_run',
        isolationMode,
        stateDir: input.stateDir,
        lockOwnerToken: input.lockOwnerToken,
        runnerId: nonce,
        scriptDir,
        resultFile,
        decisionFile,
        cleanupOnDefiniteRefusal: async () => {
          try {
            await runHost(schtasksExe!, ['/Delete', '/TN', transientWindowsTask!, '/F'], {
              timeoutMs: 10_000,
              env,
            });
          } catch {
            // preserve /Run error
          }
          try { unlinkSync(transientTaskXmlPath!); } catch {}
        },
      });
    }
  }

  if (isolationMode === 'darwin_launchd' && transientLaunchAgentDomain && transientLaunchAgentLabel && transientLaunchAgentPlist) {
    assertCanHandoff();
    try {
      await runHost('launchctl', ['bootstrap', transientLaunchAgentDomain, transientLaunchAgentPlist], {
        timeoutMs: 15_000,
        env,
      });
      return { scriptDir, scriptPath, logFile, resultFile, decisionFile, runnerId: nonce, isolationMode };
    } catch (err) {
      return handleHostDispatchError({
        err,
        stage: 'darwin_launchd',
        isolationMode,
        stateDir: input.stateDir,
        lockOwnerToken: input.lockOwnerToken,
        runnerId: nonce,
        scriptDir,
        resultFile,
        decisionFile,
        cleanupOnDefiniteRefusal: async () => {
          try {
            await runHost('launchctl', ['bootout', `${transientLaunchAgentDomain!}/${transientLaunchAgentLabel!}`], {
              timeoutMs: 10_000,
              env,
            });
          } catch {
            // preserve bootstrap error
          }
          try { unlinkSync(transientLaunchAgentPlist!); } catch {}
        },
      });
    }
  }

  assertCanHandoff();
  const child = spawn(nodeExe, [scriptPath, configPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.unref();

  return { scriptDir, scriptPath, logFile, resultFile, decisionFile, runnerId: nonce, isolationMode: 'detached_process' };
}

/**
 * Resolve whether an eligible, writable legacy npm global CLI installation exists when
 * `upgradeBundledDaemonRuntime` returns `fallback_legacy_cli`.
 * Never selects read-only system directories, bundled `daemon-runtime` layouts, or git checkouts.
 */
function extractNpmPrefixFromImcodesEntry(filePath: string, platform: NodeJS.Platform): string | null {
  const norm = filePath.replace(/\\/gu, '/');
  if (norm.includes('/daemon-runtime/')) return null;
  const marker = '/node_modules/imcodes/';
  const idx = platform === 'win32'
    ? norm.toLowerCase().lastIndexOf(marker)
    : norm.lastIndexOf(marker);
  if (idx === -1) return null;
  const before = filePath.slice(0, idx);
  const beforeNorm = norm.slice(0, idx);
  if (platform !== 'win32' && beforeNorm.endsWith('/lib')) {
    return dirname(before);
  }
  return before;
}

function inspectLegacyNpmPrefix(
  prefixDir: string,
  platform: NodeJS.Platform,
  pathEntries: readonly string[],
  execPath?: string,
):
  | { kind: 'eligible'; value: Extract<LegacyNpmCliFallbackResolution, { eligible: true }> }
  | { kind: 'read_only'; prefixDir: string }
  | { kind: 'git_checkout' }
  | { kind: 'missing' } {
  const nodeModulesDir = platform === 'win32' ? join(prefixDir, 'node_modules') : join(prefixDir, 'lib', 'node_modules');
  const binDir = platform === 'win32' ? prefixDir : join(prefixDir, 'bin');
  const pkgDir = join(nodeModulesDir, 'imcodes');
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return { kind: 'missing' };

  const realPkgDir = safeRealpath(pkgDir);
  if (realPkgDir.replace(/\\/gu, '/').includes('/daemon-runtime/')) return { kind: 'missing' };
  if (isPathInsideGitCheckout(realPkgDir)) {
    return { kind: 'git_checkout' };
  }

  let pkgName = '';
  try {
    pkgName = String((JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown }).name ?? '');
  } catch {
    return { kind: 'missing' };
  }
  if (pkgName !== 'imcodes') return { kind: 'missing' };

  const cliEntry = join(pkgDir, 'dist', 'src', 'cli.js');
  if (!existsSync(cliEntry)) return { kind: 'missing' };

  if (!isExistingDirectoryWritable(nodeModulesDir) || !isExistingDirectoryWritable(binDir)) {
    return { kind: 'read_only', prefixDir };
  }

  const execIsUsableNode = Boolean(
    execPath?.trim()
    && /^node(?:\.exe)?$/iu.test(basename(execPath.trim()))
    && !execPath.trim().replace(/\\/gu, '/').includes('/daemon-runtime/')
    && existsSync(execPath.trim()),
  );
  const candidateNode = platform === 'win32' ? join(prefixDir, 'node.exe') : join(binDir, 'node');
  let nodeBin = execIsUsableNode
    ? execPath!.trim()
    : (existsSync(candidateNode) ? candidateNode : '');
  if (!nodeBin) {
    for (const dirEntry of pathEntries) {
      const p = join(dirEntry, platform === 'win32' ? 'node.exe' : 'node');
      if (existsSync(p) && !p.replace(/\\/gu, '/').includes('/daemon-runtime/')) {
        nodeBin = p;
        break;
      }
    }
  }
  if (!nodeBin) nodeBin = execPath ?? process.execPath;

  return {
    kind: 'eligible',
    value: {
      eligible: true,
      pkgDir,
      prefixDir,
      nodeBin,
      cliEntry,
    },
  };
}

export function resolveLegacyNpmCliFallback(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  entryScriptPath?: string;
  userHome?: string;
  stateDir?: string;
} = {}): LegacyNpmCliFallbackResolution {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathEntries = (env.PATH ?? '')
    .split(pathSep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  // Priority 0: inspect the ACTUAL running CLI entry & its realpath FIRST.
  // Never let a minimal PATH hide the running npm install, and never fall through
  // to a different npm prefix when the running install itself is read-only or in git.
  if (options.entryScriptPath?.trim()) {
    const resolvedEntry = resolve(options.entryScriptPath.trim());
    const realEntry = safeRealpath(resolvedEntry);
    const entryNorm = realEntry.replace(/\\/gu, '/');
    if (!entryNorm.includes('/daemon-runtime/')) {
      if (!isInsideNodeModules(entryNorm) && isPathInsideGitCheckout(realEntry)) {
        return {
          eligible: false,
          reason: 'legacy_npm_cli_is_git_checkout',
          message: `Running CLI entry resolves into git checkout (${realEntry}); refusing automated fallback`,
        };
      }
      const runningPrefix =
        extractNpmPrefixFromImcodesEntry(realEntry, platform)
        ?? extractNpmPrefixFromImcodesEntry(resolvedEntry, platform);
      if (runningPrefix) {
        const runningCheck = inspectLegacyNpmPrefix(runningPrefix, platform, pathEntries, options.execPath);
        if (runningCheck.kind === 'eligible') return runningCheck.value;
        if (runningCheck.kind === 'read_only') {
          return {
            eligible: false,
            reason: 'legacy_npm_cli_read_only',
            prefixDir: runningCheck.prefixDir,
            message: `Running legacy npm CLI prefix ${runningCheck.prefixDir} is read-only`,
          };
        }
        if (runningCheck.kind === 'git_checkout') {
          return {
            eligible: false,
            reason: 'legacy_npm_cli_is_git_checkout',
            message: `Running legacy CLI resolves inside a git checkout (${runningPrefix})`,
          };
        }
      }
    }
  }

  const candidatePrefixes: Array<{ prefixDir: string; explicitHint: boolean }> = [];
  const seenPrefixes = new Set<string>();

  const addPrefix = (rawPrefix: string | undefined, explicitHint: boolean): void => {
    if (!rawPrefix?.trim()) return;
    const resolved = resolve(rawPrefix.trim());
    if (seenPrefixes.has(resolved)) return;
    seenPrefixes.add(resolved);
    candidatePrefixes.push({ prefixDir: resolved, explicitHint });
  };

  addPrefix(env.NPM_CONFIG_PREFIX || env.npm_config_prefix, true);

  for (const dirEntry of pathEntries) {
    const binNames = platform === 'win32' ? ['imcodes.cmd', 'imcodes.exe', 'imcodes.ps1', 'imcodes'] : ['imcodes'];
    for (const binName of binNames) {
      const candidateBin = join(dirEntry, binName);
      if (!existsSync(candidateBin)) continue;
      const realBin = safeRealpath(candidateBin);
      const norm = realBin.replace(/\\/gu, '/');
      if (norm.includes('/daemon-runtime/')) continue;
      if (isPathInsideGitCheckout(realBin)) {
        return {
          eligible: false,
          reason: 'legacy_npm_cli_is_git_checkout',
          message: `Legacy CLI binary resolves into git checkout (${realBin}); refusing automated fallback`,
        };
      }
      const prefixFromBin = extractNpmPrefixFromImcodesEntry(realBin, platform);
      if (prefixFromBin) {
        addPrefix(prefixFromBin, true);
      } else if (platform === 'win32') {
        // Windows npm global shims (`imcodes.cmd` / `.ps1`) live directly inside `<prefix>`.
        addPrefix(dirEntry, false);
        const realDir = dirname(realBin);
        if (realDir !== resolve(dirEntry)) {
          addPrefix(realDir, false);
        }
      } else {
        addPrefix(dirname(dirEntry), false);
      }
    }
  }

  if (platform === 'win32') {
    if (env.APPDATA?.trim()) {
      addPrefix(join(env.APPDATA.trim(), 'npm'), false);
    }
    const winHome = options.userHome?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim();
    if (winHome) {
      addPrefix(join(winHome, 'AppData', 'Roaming', 'npm'), false);
    }
    if (options.execPath?.trim()) {
      const execDir = dirname(resolve(options.execPath.trim()));
      if (!execDir.replace(/\\/gu, '/').includes('/daemon-runtime/')) {
        addPrefix(execDir, false);
      }
    }
  } else {
    if (options.execPath?.trim()) {
      const execBinDir = dirname(resolve(options.execPath.trim()));
      if (basename(execBinDir) === 'bin' && !execBinDir.replace(/\\/gu, '/').includes('/daemon-runtime/')) {
        addPrefix(dirname(execBinDir), false);
      }
    }
    const posixHome = options.userHome?.trim() || env.HOME?.trim();
    if (posixHome) {
      addPrefix(join(posixHome, '.npm-global'), false);
      addPrefix(join(posixHome, '.npm-packages'), false);
      addPrefix(join(posixHome, '.local'), false);
    }
  }

  let sawReadOnlyPrefix: string | undefined;
  let sawGitCheckout = false;

  for (const { prefixDir } of candidatePrefixes) {
    const check = inspectLegacyNpmPrefix(prefixDir, platform, pathEntries, options.execPath);
    if (check.kind === 'eligible') return check.value;
    if (check.kind === 'read_only') {
      sawReadOnlyPrefix ??= check.prefixDir;
    } else if (check.kind === 'git_checkout') {
      sawGitCheckout = true;
    }
  }

  if (sawReadOnlyPrefix) {
    return {
      eligible: false,
      reason: 'legacy_npm_cli_read_only',
      prefixDir: sawReadOnlyPrefix,
      message: `Legacy npm CLI prefix ${sawReadOnlyPrefix} is read-only`,
    };
  }
  if (sawGitCheckout) {
    return {
      eligible: false,
      reason: 'legacy_npm_cli_is_git_checkout',
      message: 'Legacy CLI resolves inside a git checkout',
    };
  }
  return {
    eligible: false,
    reason: 'legacy_npm_cli_missing',
    message: 'No installed legacy npm global imcodes package found',
  };
}

export function canMigrateLegacyCliToUserRuntime(input: {
  bundledReason: string;
  fallback: LegacyNpmCliFallbackResolution;
}): boolean {
  return (
    !input.fallback.eligible
    && input.fallback.reason === 'legacy_npm_cli_missing'
    && input.bundledReason === 'not_running_inside_daemon_runtime'
  );
}

/**
 * Execute User Daemon runtime self-upgrade for `daemon-runtime/releases/<ver>` + `current`:
 * 1) Dev checkout/symlink exemption -> refuse cleanly
 * 2) Legacy CLI or unavailable bundled artifact -> return `fallback_legacy_cli` when allowed
 * 3) Bundled mode (writable in-place OR `~/.imcodes/daemon-runtime` user fallback) -> single-flight lock,
 *    verify manifest & archive & extracted tree digests, pre-check binary, atomically switch `current`
 *    (preserving real-dir `current` bytes), align scoped service launcher, restart & verify live target
 *    daemon (`pid` + `startToken` + `daemon-runtime.json`), record cooldown sentinel, prune old releases,
 *    and auto-rollback pointer + service launcher + restart on any failure.
 */
export async function upgradeBundledDaemonRuntime(
  options: DaemonRuntimeUpgradeOptions,
): Promise<DaemonRuntimeUpgradeResult> {
  const platform = toDaemonRuntimePlatform(options.platform ?? process.platform);
  if (!platform) {
    return { status: 'fallback_legacy_cli', reason: 'unsupported_platform' };
  }
  const archRaw = options.arch ?? process.arch;
  const target = releaseTargetFromRuntime(platform, archRaw);
  if (!target) {
    return { status: 'fallback_legacy_cli', reason: `unsupported_arch:${archRaw}` };
  }
  const targetMeta = controlledNodeDaemonRuntimeTarget(platform, archRaw);
  if (!targetMeta) {
    return { status: 'fallback_legacy_cli', reason: 'unsupported_target' };
  }

  const env = options.env ?? process.env;
  const inspection = inspectDaemonRuntimeMode({
    platform,
    execPath: options.execPath,
    entryScriptPath: options.entryScriptPath,
    env,
    runtimeRootOverride: options.runtimeRootOverride,
  });

  if (inspection.mode === 'dev_exempt') {
    return {
      status: 'blocked',
      reason: 'dev_symlink_exempt',
      message: `Refusing to auto-upgrade development checkout/symlink: ${inspection.devCheckoutPath ?? ''}`,
    };
  }

  let writableResolution: WritableDaemonRuntimeResolution | null;
  const isLegacyMigration = Boolean(options.allowLegacyMigrationToUserRuntime && inspection.mode === 'legacy_cli');
  if (inspection.mode === 'bundled' && inspection.activeRoot) {
    writableResolution = resolveWritableDaemonRuntimeRoot({
      activeRoot: inspection.activeRoot,
      env,
      userHome: options.userHome,
    });
    if (!writableResolution) {
      if (options.allowLegacyCliFallback) {
        return { status: 'fallback_legacy_cli', reason: 'no_writable_runtime_root' };
      }
      return {
        status: 'blocked',
        reason: 'no_writable_runtime_root',
        message: `Neither ${inspection.activeRoot} nor user daemon-runtime directory is writable`,
      };
    }
  } else if (isLegacyMigration) {
    const userRoot = resolve(resolveUserDaemonRuntimeRoot({ env, userHome: options.userHome }));
    if (isPathInsideGitCheckout(safeRealpath(userRoot))) {
      return {
        status: 'blocked',
        reason: 'dev_symlink_exempt',
        message: `Refusing to migrate legacy daemon into git checkout: ${userRoot}`,
      };
    }
    if (!isDirectoryWritable(userRoot)) {
      return {
        status: 'blocked',
        reason: 'no_writable_runtime_root',
        message: `User daemon-runtime directory ${userRoot} is not writable`,
      };
    }
    writableResolution = {
      activeRoot: userRoot,
      targetRoot: userRoot,
      writableRootKind: 'user_fallback',
    };
  } else {
    return { status: 'fallback_legacy_cli', reason: inspection.reason };
  }

  let source: DaemonRuntimeArtifactSource | undefined = options.source;
  if (!source) {
    const creds = loadDaemonServerCredential(env);
    if (creds) {
      source = { kind: 'server', ...creds };
    }
  }
  if (!source) {
    return { status: 'fallback_legacy_cli', reason: 'daemon_runtime_source_not_configured' };
  }

  const stateDir = resolveRuntimeUpgradeStateDir(env, options.userHome);
  const homeDir = options.userHome?.trim() || env.HOME?.trim() || homedir();

  const lockHandle = acquireRuntimeUpgradeLock(stateDir, {
    mode: options.detachedHandoff ? 'detached_handoff_parent' : 'in_process',
  });
  let lockHandedOff = false;
  recoverInterruptedDaemonRuntimeSwitch(writableResolution.targetRoot, platform);

  const workTmpDir = mkdtempSync(join(tmpdir(), 'imcodes-daemon-rt-dl-'));
  let stagingDir: string | undefined;
  let downloaded:
    | { status: 'ready'; manifest: DaemonRuntimeManifest; archivePath: string; archiveSha256: string }
    | { status: 'not_published'; httpStatus?: number };

  try {
    if (source.kind === 'local') {
      downloaded = loadAndVerifyFromLocalDir({ dir: source.dir, expectedTarget: target, platform });
    } else {
      const arch = targetMeta.endsWith('-arm64') ? 'arm64' : 'x64';
      downloaded = await fetchAndVerifyFromServer({
        source,
        platform,
        arch,
        expectedTarget: target,
        tempDir: workTmpDir,
      });
    }

    if (downloaded.status === 'not_published') {
      if (options.allowLegacyCliFallback !== false) {
        return {
          status: 'fallback_legacy_cli',
          reason: `daemon_runtime_not_published${downloaded.httpStatus ? `:${downloaded.httpStatus}` : ''}`,
        };
      }
      throw new Error('daemon_runtime_not_published');
    }

    const targetVer = downloaded.manifest.build.version;
    const requested = options.targetVersion?.trim();
    if (requested && requested !== 'latest') {
      const reqCmp = compareImcodesVersions(targetVer, requested);
      if (targetVer !== requested && reqCmp !== 0) {
        return {
          status: 'blocked',
          reason: 'version_mismatch',
          message: `Published daemon-runtime version ${targetVer} does not match requested ${requested}`,
        };
      }
    }

    const verCmp = compareImcodesVersions(targetVer, options.currentVersion);
    if (verCmp !== null && verCmp < 0) {
      return {
        status: 'blocked',
        reason: 'downgrade_refused',
        message: `Refusing to downgrade daemon-runtime from ${options.currentVersion} to ${targetVer}`,
      };
    }
    if (
      !isLegacyMigration
      && (targetVer === options.currentVersion || verCmp === 0)
      && existsSync(join(writableResolution.targetRoot, 'current'))
    ) {
      return { status: 'up_to_date', currentVersion: options.currentVersion, targetVersion: targetVer };
    }

    const releasesDir = join(writableResolution.targetRoot, 'releases');
    mkdirSync(releasesDir, { recursive: true });
    stagingDir = join(
      releasesDir,
      `${DAEMON_RUNTIME_STAGING_PREFIX}${targetVer}-${process.pid}-${randomBytes(4).toString('hex')}`,
    );

    if (options.extractArchive) {
      mkdirSync(stagingDir, { recursive: true });
      await options.extractArchive({
        archivePath: downloaded.archivePath,
        format: downloaded.manifest.artifact.format,
        destDir: stagingDir,
        platform,
      });
    } else {
      await extractDaemonRuntimeArchive(
        downloaded.archivePath,
        downloaded.manifest.artifact.format,
        stagingDir,
        platform,
      );
    }

    const verified = verifyStagedDaemonRuntimeTree(stagingDir, platform, targetVer, {
      requireFullEntries: options.requireFullEntries,
      manifestFiles: downloaded.manifest.files,
    });

    if (platform === 'win32') {
      await verifyStagedWindowsDaemonRuntimeAuthenticode({
        stagingDir,
        nodePath: verified.nodePath,
        manifest: downloaded.manifest,
        trustedWindowsSignerSha256: options.trustedWindowsSignerSha256,
        windowsReleaseAnchorDir: options.windowsReleaseAnchorDir,
        verifyWindowsSigners: options.verifyWindowsSigners,
      });
    }

    if (options.healthCheck) {
      await options.healthCheck({
        phase: 'pre_switch',
        platform,
        runtimeRoot: writableResolution.targetRoot,
        releaseDir: stagingDir,
        nodePath: verified.nodePath,
        entryPath: verified.entryPath,
        expectedVersion: targetVer,
      });
    } else {
      await runDefaultRuntimeBinaryProbe(
        verified.nodePath,
        verified.entryPath,
        targetVer,
        options.healthCheckTimeoutMs,
      );
    }

    const liveCurrent = readCurrentPointerTarget(writableResolution.targetRoot);
    let releaseDir = join(releasesDir, targetVer);
    if (existsSync(releaseDir)) {
      const pointsHere = Boolean(liveCurrent.targetPath && resolve(liveCurrent.targetPath) === resolve(releaseDir));
      if (pointsHere) {
        if (!isLegacyMigration) {
          throw new Error(`daemon_runtime_release_in_use:${releaseDir}`);
        }
        // Inactive pre-existing `current` already references `releases/<targetVer>`.
        // Keep it intact so rollback can restore the exact prior pointer, and place
        // this verified migration archive in a unique reclaimable sibling dir.
        releaseDir = join(releasesDir, `${targetVer}-mig-${process.pid}-${randomBytes(3).toString('hex')}`);
      } else {
        rmSync(releaseDir, { recursive: true, force: true });
      }
    }
    renameSync(stagingDir, releaseDir);
    stagingDir = undefined;

    const prev = readCurrentPointerTarget(writableResolution.targetRoot);
    const prevTargetForHandoff = prev.targetPath && prev.targetPath !== join(resolve(writableResolution.targetRoot), 'current')
      ? prev.targetPath
      : undefined;
    // During legacy migration, an unrelated inactive `current` symlink must NOT
    // mask the actual running legacy process version or executable during rollback.
    const previousVersion = isLegacyMigration ? options.currentVersion : (prev.version ?? options.currentVersion);
    const effectiveExecPath = options.execPath ?? process.execPath;
    const isExecUsableNode = /^node(?:\.exe)?$/iu.test(basename(effectiveExecPath));
    const resolvedLegacyEntry = options.entryScriptPath ? resolve(options.entryScriptPath) : undefined;
    const hasSeparateJsEntry = Boolean(
      isExecUsableNode
      && resolvedLegacyEntry
      && safeRealpath(resolvedLegacyEntry) !== safeRealpath(effectiveExecPath)
      && /\.(?:m|c)?js$/iu.test(resolvedLegacyEntry),
    );
    const previousProcess = isLegacyMigration
      ? {
          executable: effectiveExecPath,
          args: hasSeparateJsEntry ? [resolvedLegacyEntry!, 'start', '--foreground'] : ['start', '--foreground'],
          version: options.currentVersion,
        }
      : undefined;
    const keepTargets = [releaseDir, prevTargetForHandoff].filter((v): v is string => Boolean(v));
    const cleanupStagedIfUnused = (): void => {
      if (!prevTargetForHandoff || resolve(releaseDir) !== resolve(prevTargetForHandoff)) {
        rmSync(releaseDir, { recursive: true, force: true });
      }
    };

    const expectedLegacyEntryScript = isLegacyMigration && hasSeparateJsEntry ? resolvedLegacyEntry : undefined;
    const launchCheckCfg = buildServiceLaunchConfig({
      platform,
      runtimeRoot: writableResolution.targetRoot,
      targetCurrent: join(writableResolution.targetRoot, 'current'),
      homeDir,
      stateDir,
      env,
      legacyMigration: isLegacyMigration,
      expectedLegacyExecutable: isLegacyMigration ? effectiveExecPath : undefined,
      expectedLegacyEntryScript,
      launchAgentRegistered: options.launchAgentRegistered,
      windowsTaskInspector: options.windowsTaskInspector,
      windowsTaskSchtasksExe: options.windowsTaskSchtasksExe,
    });
    if (isLegacyMigration && launchCheckCfg.alignmentBlockedReason) {
      cleanupStagedIfUnused();
      return {
        status: 'blocked',
        reason: 'launcher_alignment_unavailable',
        message: launchCheckCfg.alignmentBlockedReason,
      };
    }

    if (options.detachedHandoff) {
      if (options.canHandoff && !options.canHandoff()) {
        cleanupStagedIfUnused();
        return {
          status: 'blocked',
          reason: 'session_busy',
          message: 'Daemon runtime upgrade deferred before handoff: remote desktop session active',
        };
      }
      const releaseNodePath = join(
        releaseDir,
        platform === 'win32' ? 'node.exe' : join('bin', 'node'),
      );
      const releaseDaemonDir = join(releaseDir, 'package', 'dist', 'src', 'daemon');
      const releaseSwitchHelper = join(releaseDaemonDir, 'daemon-runtime-switch-helper.mjs');
      const releaseLockIdentity = join(releaseDaemonDir, 'daemon-lock-identity.mjs');
      const migrationHelperPaths = isLegacyMigration
        ? {
            switchHelper: existsSync(releaseSwitchHelper) ? releaseSwitchHelper : resolveDaemonRuntimeSwitchHelperPath(),
            lockIdentity: existsSync(releaseLockIdentity) ? releaseLockIdentity : resolveDaemonLockIdentityPath(),
          }
        : undefined;
      if (isLegacyMigration) {
        if (!existsSync(releaseNodePath)
          || !migrationHelperPaths
          || !existsSync(migrationHelperPaths.switchHelper)
          || !existsSync(migrationHelperPaths.lockIdentity)) {
          cleanupStagedIfUnused();
          return {
            status: 'blocked',
            reason: 'isolated_handoff_unavailable',
            message: 'Verified release archive is missing runner Node binary or switch helper modules required for legacy migration handoff',
          };
        }
      }
      if (options.beforeDetachedHandoff) {
        const preparedHandoff = await options.beforeDetachedHandoff();
        if (!preparedHandoff.ok) {
          cleanupStagedIfUnused();
          const blockedReason = (
            preparedHandoff.reason === 'master_compaction_active'
            || preparedHandoff.reason === 'native_quiesce_failed'
          )
            ? preparedHandoff.reason
            : 'session_busy';
          return {
            status: 'blocked',
            reason: blockedReason,
            message: preparedHandoff.detail ?? `Daemon runtime upgrade deferred before handoff (${blockedReason})`,
          };
        }
      }
      const fallbackLayout = prevTargetForHandoff ?? inspection.activeLayout ?? writableResolution.activeRoot;
      const layoutNodeCandidate = join(
        resolve(fallbackLayout),
        platform === 'win32' ? 'node.exe' : join('bin', 'node'),
      );
      const layoutEntryCandidate = join(resolve(fallbackLayout), 'package', 'dist', 'src', 'index.js');
      const fallbackPreviousNodePath = isLegacyMigration
        ? undefined
        : (existsSync(layoutNodeCandidate) ? layoutNodeCandidate : effectiveExecPath);
      const fallbackPreviousEntryPath = isLegacyMigration
        ? undefined
        : (existsSync(layoutEntryCandidate)
          ? layoutEntryCandidate
          : (options.entryScriptPath ? resolve(options.entryScriptPath) : undefined));

      const detachedScriptDir = mkdtempSync(join(tmpdir(), 'imcodes-rt-upgrade-'));
      const runnerId = `${imcodesHomeHash(stateDir)}-${process.pid}-${randomBytes(3).toString('hex')}`;
      const decisionFile = join(detachedScriptDir, 'handoff-decision.json');
      transferRuntimeUpgradeLock(stateDir, lockHandle.ownerToken, {
        mode: 'detached_handoff_pending',
        targetVersion: targetVer,
        handoffRunnerId: runnerId,
        handoffDecisionFile: decisionFile,
        handoffScriptDir: detachedScriptDir,
        handoffState: 'pending',
      });
      try {
        const launched = await launchDetachedDaemonRuntimeSwitchRunner({
          scriptDir: detachedScriptDir,
          handoffRunnerId: runnerId,
          platform,
          runtimeRoot: writableResolution.targetRoot,
          stagedReleaseDir: releaseDir,
          previousTarget: prevTargetForHandoff,
          previousVersion,
          previousNodePath: fallbackPreviousNodePath,
          previousEntryPath: fallbackPreviousEntryPath,
          previousProcess,
          nodeExe: isLegacyMigration ? releaseNodePath : undefined,
          helperSourcePaths: migrationHelperPaths,
          legacyMigration: isLegacyMigration,
          expectedLegacyExecutable: isLegacyMigration ? effectiveExecPath : undefined,
          expectedLegacyEntryScript,
          launchAgentRegistered: options.launchAgentRegistered,
          windowsTaskInspector: options.windowsTaskInspector,
          windowsTaskSchtasksExe: options.windowsTaskSchtasksExe,
          prevalidatedLaunchCfg: launchCheckCfg,
          wasRunning: options.wasRunning ?? Boolean(readVerifiedDaemonIdentity(stateDir, platform)),
          targetVersion: targetVer,
          stateDir,
          homeDir,
          env,
          keepTargets,
          lockOwnerToken: lockHandle.ownerToken,
          healthCheckTimeoutMs: options.healthCheckTimeoutMs,
          settleMs: options.settleMs,
          requireIsolatedHost: options.requireIsolatedHost,
          hostExecutor: options.switchRunnerHostExecutor,
          spawnRunner: options.spawnDetachedRunner,
          canHandoff: options.canHandoff,
        });
        lockHandedOff = true;
        return {
          status: 'upgraded',
          targetVersion: targetVer,
          ...(previousVersion ? { previousVersion } : {}),
          ...(prevTargetForHandoff ? { previousTarget: prevTargetForHandoff } : {}),
          runtimeRoot: writableResolution.targetRoot,
          releaseDir,
          currentLink: join(writableResolution.targetRoot, 'current'),
          writableRootKind: writableResolution.writableRootKind,
          rolledBack: false,
          detachedScriptDir: launched.scriptDir,
          detachedResultFile: launched.resultFile,
          detachedIsolationMode: launched.isolationMode,
          runnerId: launched.runnerId,
        };
      } catch (handoffErr) {
        if (handoffErr instanceof DaemonRuntimeHandoffDeferredError) {
          lockHandedOff = false;
          options.onDetachedHandoffAborted?.();
          try { rmSync(detachedScriptDir, { recursive: true, force: true }); } catch {}
          if (!prevTargetForHandoff || resolve(releaseDir) !== resolve(prevTargetForHandoff)) {
            rmSync(releaseDir, { recursive: true, force: true });
          }
          return {
            status: 'blocked',
            reason: 'session_busy',
            message: handoffErr.message,
          };
        }
        if (handoffErr instanceof DaemonRuntimeIsolatedHandoffError) {
          const decisionRec = readHandoffDecisionRecord(handoffErr.decisionFile);
          const ownerRec = readRuntimeUpgradeLockOwner(stateDir);
          const runnerClaimed = Boolean(
            handoffErr.uncertainty === 'claimed'
            || decisionRec?.decision === 'claimed'
            || existsSync(handoffErr.resultFile)
            || (ownerRec
              && ownerRec.ownerToken === lockHandle.ownerToken
              && (ownerRec.holder === 'detached_runner' || ownerRec.handoffState === 'claimed')),
          );
          if (handoffErr.uncertainty !== 'definite_refusal' || runnerClaimed) {
            // Runner may have started (or already claimed/switched): preserve releaseDir and lock ownership.
            lockHandedOff = true;
            return {
              status: 'handoff_uncertain',
              handoffState: runnerClaimed ? 'claimed' : 'uncertain',
              targetVersion: targetVer,
              ...(previousVersion ? { previousVersion } : {}),
              ...(prevTargetForHandoff ? { previousTarget: prevTargetForHandoff } : {}),
              runtimeRoot: writableResolution.targetRoot,
              releaseDir,
              currentLink: join(writableResolution.targetRoot, 'current'),
              writableRootKind: writableResolution.writableRootKind,
              detachedScriptDir: handoffErr.scriptDir,
              detachedIsolationMode: handoffErr.isolationMode,
              runnerId: handoffErr.runnerId,
              dispatchStage: handoffErr.stage,
              ...(handoffErr.errorCode ? { errorCode: handoffErr.errorCode } : {}),
              message: `Switch-runner handoff outcome ${runnerClaimed ? 'claimed by runner despite dispatch error' : 'uncertain'} at ${handoffErr.stage}; keeping staged release and upgrade lock active: ${handoffErr.message}`,
              cause: handoffErr.cause,
            };
          }

          lockHandedOff = false;
          options.onDetachedHandoffAborted?.();
          if (!prevTargetForHandoff || resolve(releaseDir) !== resolve(prevTargetForHandoff)) {
            rmSync(releaseDir, { recursive: true, force: true });
          }
          return {
            status: 'blocked',
            reason: 'isolated_handoff_unavailable',
            message: `Refusing bundled daemon-runtime switch before pointer/service mutation because isolated OS lifecycle host failed: ${handoffErr.message}`,
          };
        }
        const decisionRec = readHandoffDecisionRecord(decisionFile);
        const resultFile = join(detachedScriptDir, 'switch-result.json');
        const ownerRec = readRuntimeUpgradeLockOwner(stateDir);
        lockHandedOff = Boolean(
          decisionRec?.decision === 'claimed'
          || existsSync(resultFile)
          || (ownerRec && ownerRec.ownerToken === lockHandle.ownerToken && ownerRec.holder === 'detached_runner'),
        );
        if (!lockHandedOff) {
          options.onDetachedHandoffAborted?.();
        }
        throw handoffErr;
      }
    }

    const oldIdentity = readVerifiedDaemonIdentity(stateDir, platform);
    const nowMs = options.now?.() ?? Date.now();
    const switched = switchDaemonRuntimeCurrentPointer(writableResolution.targetRoot, releaseDir, platform, nowMs);
    const switchedNodePath = join(switched.currentLink, platform === 'win32' ? 'node.exe' : join('bin', 'node'));
    const switchedEntryPath = join(switched.currentLink, 'package', 'dist', 'src', 'index.js');
    const launchCfg = launchCheckCfg;

    let launchBackup: ServiceLaunchBackup | null = null;
    let executedOsServiceRestart = false;

    try {
      launchBackup = prepareServiceLaunchTarget(launchCfg.launchTargetSpec);
      const restartBeganAtMs = Date.now();

      if (options.restartService) {
        await options.restartService({
          platform,
          runtimeRoot: writableResolution.targetRoot,
          releaseDir,
          targetVersion: targetVer,
          previousVersion: switched.previousVersion ?? options.currentVersion,
          previousTarget: switched.previousTarget,
        });
      } else {
        const restartRes = restartDaemonService({
          platform,
          stateDir,
          nodePath: launchCfg.targetNodePath,
          entryPath: launchCfg.targetEntryPath,
          systemdUnitPath: launchCfg.systemdUnitPath,
          systemdUnitName: launchCfg.systemdUnitName,
          launchAgentPath: launchCfg.launchAgentPath,
          windowsTask: launchCfg.windowsTask,
          vbsPath: launchCfg.vbsPath,
          oldIdentity,
          wasRunning: Boolean(oldIdentity),
        });
        if (!restartRes.ok) {
          throw new Error(`daemon_restart_failed:${restartRes.mode}`);
        }
        executedOsServiceRestart = restartRes.mode !== 'noop_stopped';
      }

      if (options.healthCheck) {
        await options.healthCheck({
          phase: 'post_restart',
          platform,
          runtimeRoot: writableResolution.targetRoot,
          releaseDir: switched.currentLink,
          nodePath: switchedNodePath,
          entryPath: switchedEntryPath,
          expectedVersion: targetVer,
        });
      } else if (oldIdentity || executedOsServiceRestart) {
        waitForHealthyTargetDaemon({
          stateDir,
          expectedVersion: targetVer,
          oldIdentity,
          restartBeganAtMs,
          platform,
          timeoutMs: options.healthCheckTimeoutMs,
          settleMs: options.settleMs,
        });
      } else {
        await runDefaultRuntimeBinaryProbe(
          switchedNodePath,
          switchedEntryPath,
          targetVer,
          options.healthCheckTimeoutMs,
        );
      }
    } catch (healthErr) {
      const rollbackBeganAtMs = Date.now();
      const postRbIdentity = readVerifiedDaemonIdentity(stateDir, platform);
      const restored = rollbackDaemonRuntimeCurrentPointer(
        writableResolution.targetRoot,
        switched.previousTarget,
        platform,
        options.now?.() ?? Date.now(),
      );
      let launchRestored = true;
      if (launchBackup) {
        launchRestored = restoreServiceLaunchTarget(launchBackup);
        launchBackup = null;
      }
      let rollbackVerified: boolean | undefined;
      let rollbackError: string | undefined;
      const expectedPrevVer = previousProcess?.version ?? switched.previousVersion ?? options.currentVersion;

      if (!launchRestored) {
        rollbackVerified = false;
        rollbackError = 'service_launch_target_restore_failed';
      } else if (options.restartService) {
        try {
          await options.restartService({
            platform,
            runtimeRoot: writableResolution.targetRoot,
            releaseDir: restored.restoredTarget ?? writableResolution.activeRoot,
            targetVersion: expectedPrevVer,
            previousVersion: targetVer,
            previousTarget: releaseDir,
          });
          rollbackVerified = true;
        } catch (rbErr) {
          rollbackVerified = false;
          rollbackError = rbErr instanceof Error ? rbErr.message : String(rbErr);
        }
      } else if (oldIdentity || executedOsServiceRestart) {
        const prevRoot = restored.restoredTarget ?? inspection.activeLayout ?? writableResolution.activeRoot;
        const candidatePrevNode = join(resolve(prevRoot), platform === 'win32' ? 'node.exe' : join('bin', 'node'));
        const candidatePrevEntry = join(resolve(prevRoot), 'package', 'dist', 'src', 'index.js');
        const prevNode = previousProcess
          ? undefined
          : (existsSync(candidatePrevNode) ? candidatePrevNode : effectiveExecPath);
        const prevEntry = previousProcess
          ? undefined
          : (existsSync(candidatePrevEntry)
            ? candidatePrevEntry
            : (options.entryScriptPath ? resolve(options.entryScriptPath) : candidatePrevEntry));
        try {
          const rbRestartRes = restartDaemonService({
            platform,
            stateDir,
            nodePath: prevNode,
            entryPath: prevEntry,
            ...(previousProcess ? { executable: previousProcess.executable, args: previousProcess.args } : {}),
            systemdUnitPath: launchCfg.systemdUnitPath,
            systemdUnitName: launchCfg.systemdUnitName,
            launchAgentPath: launchCfg.launchAgentPath,
            windowsTask: launchCfg.windowsTask,
            vbsPath: launchCfg.vbsPath,
            oldIdentity: postRbIdentity ?? oldIdentity,
            wasRunning: Boolean(oldIdentity || executedOsServiceRestart),
          });
          if (!rbRestartRes.ok) {
            rollbackVerified = false;
            rollbackError = `daemon_rollback_restart_failed:${rbRestartRes.mode}`;
          } else if (!options.healthCheck && (oldIdentity || executedOsServiceRestart)) {
            waitForHealthyTargetDaemon({
              stateDir,
              expectedVersion: expectedPrevVer,
              oldIdentity: postRbIdentity ?? oldIdentity,
              restartBeganAtMs: rollbackBeganAtMs,
              platform,
              timeoutMs: options.healthCheckTimeoutMs,
              settleMs: options.settleMs,
            });
            rollbackVerified = true;
          } else {
            rollbackVerified = true;
          }
        } catch (rbErr) {
          rollbackVerified = false;
          rollbackError = rbErr instanceof Error ? rbErr.message : String(rbErr);
        }
      }
      return {
        status: 'rolled_back',
        targetVersion: targetVer,
        ...(expectedPrevVer ? { previousVersion: expectedPrevVer } : {}),
        ...(restored.restoredTarget ? { restoredTarget: restored.restoredTarget } : {}),
        runtimeRoot: writableResolution.targetRoot,
        reason: healthErr instanceof Error ? healthErr.message : String(healthErr),
        rolledBack: true,
        ...(typeof rollbackVerified === 'boolean' ? { rollbackVerified } : {}),
        ...(rollbackError ? { rollbackError } : {}),
      };
    }

    const completedAtMs = options.now?.() ?? Date.now();
    writeUpgradeCooldownSentinel(stateDir, completedAtMs);
    writeSwitchStateRecord(resolve(writableResolution.targetRoot), {
      phase: 'completed',
      targetRelease: releaseDir,
      targetVersion: targetVer,
      previousTarget: switched.previousTarget ?? null,
      previousVersion: switched.previousVersion ?? options.currentVersion ?? null,
      completedAt: completedAtMs,
    });
    const currentPtr = readCurrentPointerTarget(writableResolution.targetRoot);
    pruneOldDaemonRuntimeReleases(writableResolution.targetRoot, [
      releaseDir,
      currentPtr.targetPath,
      switched.previousTarget,
    ]);

    return {
      status: 'upgraded',
      targetVersion: targetVer,
      ...(switched.previousVersion ?? options.currentVersion
        ? { previousVersion: switched.previousVersion ?? options.currentVersion }
        : {}),
      ...(switched.previousTarget ? { previousTarget: switched.previousTarget } : {}),
      runtimeRoot: writableResolution.targetRoot,
      releaseDir,
      currentLink: switched.currentLink,
      writableRootKind: writableResolution.writableRootKind,
      rolledBack: false,
    };
  } finally {
    if (stagingDir && existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    rmSync(workTmpDir, { recursive: true, force: true });
    if (!lockHandedOff) {
      releaseRuntimeUpgradeLock(stateDir, lockHandle.ownerToken, { expectedHolder: 'parent' });
    }
  }
}
