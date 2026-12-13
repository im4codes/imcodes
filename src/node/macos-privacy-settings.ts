import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { chown, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MACOS_PRIVACY_PANE_URL, isRemoteDesktopLocalPermissionTarget, type RemoteDesktopLocalPermissionTarget } from '../../shared/remote-desktop-local-management.js';
import { imcodesStateDir, imcodesStateDirForHome } from '../util/imcodes-state-dir.js';
import {
  MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH,
  executeMacosAideskAppCommand,
} from './macos-remote-desktop-responsible-spawn.js';
import { MACOS_LAUNCHCTL_PATH, launchMacosUserSessionCommand, resolveMacosUserSession, type MacosUserSession } from './user-session-launcher.js';

export const MACOS_AIDESK_APPLICATION_PATH = '/Applications/aiDesk.to by IM.codes.app';
export const MACOS_PERMISSION_ONBOARDING_PENDING_FILE = 'macos-permission-onboarding.pending';

/**
 * Opens one pane of macOS System Settings (Privacy & Security) in the signed-in user's own session, so the person at the machine can
 * switch a permission on. The pane is chosen by KEY from a fixed table; the caller never supplies a URL. False when there is no such
 * pane, no signed-in user, or this is not macOS.
 */
export async function openMacosPrivacyPane(target: RemoteDesktopLocalPermissionTarget, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== 'darwin' || !isRemoteDesktopLocalPermissionTarget(target)) return false;
  try {
    const user = await resolveMacosUserSession();
    launchMacosUserSessionCommand(user, { executable: '/usr/bin/open', args: [MACOS_PRIVACY_PANE_URL[target]!] });
    return true;
  } catch {
    return false;
  }
}

export interface OpenMacosPermissionOnboardingDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  appPath?: string;
  appPaths?: readonly string[];
  stateDir?: string;
  exists?: (path: string) => boolean;
  launchApp?: (appPath: string) => void;
  writePendingMarker?: (path: string) => Promise<void>;
  removePendingMarker?: (path: string) => Promise<void>;
}

export function resolveInstalledMacosAideskAppPath(
  deps: Pick<OpenMacosPermissionOnboardingDeps, 'appPath' | 'appPaths' | 'exists'> = {},
): string | null {
  const exists = deps.exists ?? existsSync;
  const candidates = deps.appPath
    ? [deps.appPath]
    : (deps.appPaths ?? [MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH, MACOS_AIDESK_APPLICATION_PATH]);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim();
  return home ? imcodesStateDirForHome(home, env) : imcodesStateDir(env);
}

/**
 * Best-effort detached launch of `aiDesk.to by IM.codes.app` when already installed.
 * Skipped off macOS, in scoped (`IMCODES_HOME`) runs, or when no app bundle exists yet; never throws.
 */
export function openMacosPermissionOnboarding(deps: OpenMacosPermissionOnboardingDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'darwin' || env.IMCODES_HOME?.trim()) return false;
  const appPath = resolveInstalledMacosAideskAppPath(deps);
  if (!appPath) return false;
  try {
    if (deps.launchApp) {
      deps.launchApp(appPath);
      return true;
    }
    const child = spawn('/usr/bin/open', ['-a', appPath], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Open `aiDesk.to by IM.codes.app` right away if installed; otherwise queue a one-shot onboarding marker in the
 * caller's state dir so the controlled-node bundle installer / app-refresh lifecycle triggers onboarding once the
 * bundle arrives for the active Aqua session. Preserves `IMCODES_HOME` isolation and never throws.
 */
export async function openOrQueueMacosPermissionOnboarding(
  deps: OpenMacosPermissionOnboardingDeps = {},
): Promise<'launched' | 'queued' | 'skipped'> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'darwin' || env.IMCODES_HOME?.trim()) return 'skipped';
  const stateDir = deps.stateDir ?? defaultStateDir(env);
  const markerPath = join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
  if (openMacosPermissionOnboarding(deps)) {
    try {
      await (deps.removePendingMarker ?? ((p) => rm(p, { force: true })))(markerPath);
    } catch {
      // Best-effort cleanup of stale pending marker.
    }
    return 'launched';
  }
  try {
    const writeMarker = deps.writePendingMarker ?? (async (p: string) => {
      await mkdir(stateDir, { recursive: true });
      await writeFile(p, `${Date.now()}\n`, { mode: 0o600 });
    });
    await writeMarker(markerPath);
    return 'queued';
  } catch {
    return 'skipped';
  }
}

export interface ConsumeQueuedMacosPermissionOnboardingDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  appPath?: string;
  appPaths?: readonly string[];
  userStateDir?: string;
  exists?: (path: string) => boolean;
  resolveUser?: () => Promise<MacosUserSession>;
  removePendingMarker?: (path: string) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  launchUserApp?: (user: MacosUserSession, appPath: string) => void | Promise<void>;
}

const ONBOARDING_OPEN_TIMEOUT_MS = 10_000;
const ONBOARDING_CLAIM_STALE_MS = 60_000;
const ONBOARDING_CLAIM_EMPTY_GRACE_MS = 2_000;
const PERMISSION_READINESS_TIMEOUT_MS = 8_000;
const PERMISSION_READINESS_MAX_BUFFER_BYTES = 64 * 1024;
const PROCESS_CLAIM_NONCE = randomBytes(8).toString('hex');
const inProcessMarkerConsumeChain = new Map<string, Promise<unknown>>();

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function runSerializedMarkerConsume<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessMarkerConsumeChain.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const cleanup = next.then(() => undefined, () => undefined).finally(() => {
    if (inProcessMarkerConsumeChain.get(key) === cleanup) {
      inProcessMarkerConsumeChain.delete(key);
    }
  });
  inProcessMarkerConsumeChain.set(key, cleanup);
  return next;
}

async function isClaimHolderAlive(
  claimPath: string,
  nowMs: number,
  isPidAlive: (pid: number) => boolean,
): Promise<boolean> {
  try {
    const raw = await readFile(claimPath, 'utf8');
    if (!raw.trim()) {
      const info = await stat(claimPath).catch(() => null);
      return Boolean(info && nowMs - info.mtimeMs < ONBOARDING_CLAIM_EMPTY_GRACE_MS);
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const rec = parsed as { pid?: unknown; nonce?: unknown; createdAtMs?: unknown };
    if (typeof rec.pid !== 'number' || !Number.isSafeInteger(rec.pid) || rec.pid <= 0) return false;
    if (typeof rec.createdAtMs === 'number' && Number.isFinite(rec.createdAtMs)
      && nowMs - rec.createdAtMs >= ONBOARDING_CLAIM_STALE_MS) {
      return false;
    }
    if (rec.pid === process.pid && rec.nonce !== PROCESS_CLAIM_NONCE) {
      return false;
    }
    return isPidAlive(rec.pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    const info = await stat(claimPath).catch(() => null);
    return Boolean(info && nowMs - info.mtimeMs < ONBOARDING_CLAIM_EMPTY_GRACE_MS);
  }
}

async function acquireExclusiveClaimLock(
  markerPath: string,
  claimPath: string,
  markerPresent: () => boolean,
  now: () => number,
  isPidAlive: (pid: number) => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!markerPresent()) return false;
    try {
      const handle = await open(
        claimPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      try {
        await handle.writeFile(JSON.stringify({
          pid: process.pid,
          nonce: PROCESS_CLAIM_NONCE,
          createdAtMs: now(),
        }));
      } finally {
        await handle.close();
      }
      if (!markerPresent()) {
        await rm(claimPath, { force: true }).catch(() => {});
        return false;
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      if (await isClaimHolderAlive(claimPath, now(), isPidAlive)) {
        return false;
      }
      // Prior holder crashed or left a stale claim; clear it once and retry exclusive open.
      await rm(claimPath, { force: true }).catch(() => {});
    }
  }
  return false;
}

function defaultLaunchUserAppChecked(user: MacosUserSession, appPath: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      MACOS_LAUNCHCTL_PATH,
      ['asuser', String(user.uid), '/usr/bin/open', '-a', appPath],
      { timeout: ONBOARDING_OPEN_TIMEOUT_MS, encoding: 'utf8' },
      (error, _stdout, stderr) => {
        if (error) {
          rejectPromise(new Error(String(stderr || error.message).trim() || 'macos_onboarding_launch_failed'));
          return;
        }
        resolvePromise();
      },
    );
  });
}

/**
 * Consume a pending permission-onboarding intent once `aiDesk.to by IM.codes.app` is present on disk and launch
 * onboarding in the active Aqua session. Keeps the pending marker on disk under a recoverable exclusive
 * `.claiming` lock until launch exit is confirmed, so both transient launch errors and mid-launch process exits
 * remain recoverable without duplicate concurrent launches.
 */
export async function consumeQueuedMacosPermissionOnboarding(
  deps: ConsumeQueuedMacosPermissionOnboardingDeps = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'darwin' || env.IMCODES_HOME?.trim()) return false;
  const appPath = resolveInstalledMacosAideskAppPath(deps);
  if (!appPath) return false;
  let user: MacosUserSession;
  try {
    user = await (deps.resolveUser ?? resolveMacosUserSession)();
  } catch {
    return false;
  }
  const userStateDir = deps.userStateDir ?? imcodesStateDirForHome(user.home, env);
  const markerPath = join(userStateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
  const claimPath = `${markerPath}.claiming`;
  const markerPresent = () => existsSync(markerPath);
  const now = deps.now ?? Date.now;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  return await runSerializedMarkerConsume(markerPath, async () => {
    const acquired = await acquireExclusiveClaimLock(markerPath, claimPath, markerPresent, now, isPidAlive);
    if (!acquired) return false;
    try {
      await (deps.launchUserApp ?? defaultLaunchUserAppChecked)(user, appPath);
    } catch {
      // Leave markerPath untouched so refresh/retry can recover cleanly.
      await rm(claimPath, { force: true }).catch(() => {});
      return false;
    }
    try {
      await (deps.removePendingMarker ?? ((p) => rm(p, { force: true })))(markerPath);
    } catch {
      // Best-effort cleanup once launch has already been confirmed.
    }
    await rm(claimPath, { force: true }).catch(() => {});
    return true;
  });
}

export interface OpenMacosPermissionOnboardingForConsoleUserDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  headlessProfile?: boolean;
  appPath?: string;
  appPaths?: readonly string[];
  userStateDir?: string;
  exists?: (path: string) => boolean;
  resolveUser?: () => Promise<MacosUserSession>;
  getuid?: () => number | undefined;
  chownPath?: (path: string, uid: number, gid: number) => Promise<void>;
  writePendingMarker?: (path: string) => Promise<void>;
  removePendingMarker?: (path: string) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  launchUserApp?: (user: MacosUserSession, appPath: string) => void | Promise<void>;
}

/**
 * Resolve the signed-in macOS console user (safe even under `sudo` / root CLI installers), write the pending
 * onboarding marker into that user's state dir (`imcodesStateDirForHome(user.home, env)` with user ownership
 * when created as uid 0), and immediately attempt serialized consumption via `launchctl asuser <uid>` if
 * `aiDesk.to by IM.codes.app` already exists on disk. Never throws.
 */
export async function openOrQueueMacosPermissionOnboardingForConsoleUser(
  deps: OpenMacosPermissionOnboardingForConsoleUserDeps = {},
): Promise<'launched' | 'queued' | 'skipped'> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'darwin' || deps.headlessProfile || env.IMCODES_HOME?.trim()) return 'skipped';
  let user: MacosUserSession;
  try {
    user = await (deps.resolveUser ?? resolveMacosUserSession)();
  } catch {
    return 'skipped';
  }
  const userStateDir = deps.userStateDir ?? imcodesStateDirForHome(user.home, env);
  const markerPath = join(userStateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
  const runningAsRoot = (deps.getuid ? deps.getuid() : process.getuid?.()) === 0;
  const chownPath = deps.chownPath ?? chown;
  try {
    const writeMarker = deps.writePendingMarker ?? (async (p: string) => {
      const stateDirExisted = existsSync(userStateDir);
      await mkdir(userStateDir, { recursive: true });
      if (runningAsRoot && user.uid !== 0) {
        const dirInfo = stateDirExisted ? await stat(userStateDir).catch(() => null) : null;
        if (!stateDirExisted || dirInfo?.uid === 0) {
          await chownPath(userStateDir, user.uid, user.gid).catch(() => {});
        }
      }
      try {
        const handle = await open(p, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
        try {
          await handle.writeFile(`${Date.now()}\n`);
        } finally {
          await handle.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (runningAsRoot && user.uid !== 0) {
        await chownPath(p, user.uid, user.gid).catch(() => {});
      }
    });
    await writeMarker(markerPath);
  } catch {
    return 'skipped';
  }
  const appPath = resolveInstalledMacosAideskAppPath(deps);
  if (!appPath) return 'queued';
  const launched = await consumeQueuedMacosPermissionOnboarding({
    platform,
    env,
    appPath,
    userStateDir,
    ...(deps.exists !== undefined ? { exists: deps.exists } : {}),
    resolveUser: async () => user,
    ...(deps.removePendingMarker !== undefined ? { removePendingMarker: deps.removePendingMarker } : {}),
    ...(deps.isPidAlive !== undefined ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.launchUserApp !== undefined ? { launchUserApp: deps.launchUserApp } : {}),
  });
  if (launched) return 'launched';
  if (deps.writePendingMarker) return 'queued';
  return existsSync(markerPath) ? 'queued' : 'launched';
}

export interface StandaloneControlledNodePostInstallOnboardingOptions {
  installerLaunch: boolean;
  disposition: 'handoff_complete' | 'pending_setup' | 'run_runtime';
  platform?: NodeJS.Platform;
  headlessProfile?: boolean;
  env?: NodeJS.ProcessEnv;
  openOrQueue?: () => Promise<'launched' | 'queued' | 'skipped'>;
}

/**
 * Best-effort macOS permission onboarding trigger for standalone controlled-node CLI installs
 * (`installerLaunch` once enrollment has produced a credential). Never throws and skips scoped,
 * headless, or non-macOS installs.
 */
export async function triggerStandaloneControlledNodePostInstallOnboarding(
  options: StandaloneControlledNodePostInstallOnboardingOptions,
): Promise<'launched' | 'queued' | 'skipped'> {
  if (!options.installerLaunch || options.disposition === 'pending_setup') {
    return 'skipped';
  }
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin' || options.headlessProfile) {
    return 'skipped';
  }
  const env = options.env ?? process.env;
  if (env.IMCODES_HOME?.trim()) {
    return 'skipped';
  }
  try {
    return await (options.openOrQueue
      ? options.openOrQueue()
      : openOrQueueMacosPermissionOnboardingForConsoleUser({
        platform,
        headlessProfile: options.headlessProfile,
        env,
      }));
  } catch {
    return 'skipped';
  }
}

export interface ProbeMacosAideskAppPermissionReadinessDeps {
  platform?: NodeJS.Platform;
  appPath?: string;
  appPaths?: readonly string[];
  exists?: (path: string) => boolean;
  resolveUser?: () => Promise<MacosUserSession>;
  runAppCommand?: typeof executeMacosAideskAppCommand;
}

/**
 * Quietly inspect Screen Recording and Accessibility directly from an installed & signed `aiDesk.to by IM.codes.app`
 * bundle without requiring `remote-desktop-worker/darwin-<arch>/current` promotion or server enrollment.
 * Never triggers TCC prompts; returns `null` when unavailable or unverified.
 */
export async function probeMacosAideskAppPermissionReadiness(
  deps: ProbeMacosAideskAppPermissionReadinessDeps = {},
): Promise<{ screenRecording: boolean; accessibility: boolean } | null> {
  if ((deps.platform ?? process.platform) !== 'darwin') return null;
  const appPath = resolveInstalledMacosAideskAppPath(deps);
  if (!appPath) return null;
  let user: MacosUserSession;
  try {
    user = await (deps.resolveUser ?? resolveMacosUserSession)();
  } catch {
    return null;
  }
  try {
    const output = await (deps.runAppCommand ?? executeMacosAideskAppCommand)({
      user,
      appPath,
      args: ['--aidesk-permission-readiness'],
      timeoutMs: PERMISSION_READINESS_TIMEOUT_MS,
      maxBufferBytes: PERMISSION_READINESS_MAX_BUFFER_BYTES,
    });
    const parsed = JSON.parse(output.stdout.trim()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.screenRecording !== 'boolean' || typeof rec.accessibility !== 'boolean') {
      return null;
    }
    return {
      screenRecording: rec.screenRecording,
      accessibility: rec.accessibility,
    };
  } catch {
    return null;
  }
}
