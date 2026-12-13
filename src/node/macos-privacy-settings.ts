import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync, lstatSync } from 'node:fs';
import { lstat, mkdir, open, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV } from '../../shared/controlled-node-install.js';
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

export interface MarkerLockIdentity {
  dev: number;
  ino: number;
}

export interface MarkerLockHandle {
  identity?: MarkerLockIdentity;
  release: () => Promise<void>;
}

export interface ConsumeQueuedMacosPermissionOnboardingDeps {
  platform?: NodeJS.Platform;
  hostPlatform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  appPath?: string;
  appPaths?: readonly string[];
  userStateDir?: string;
  exists?: (path: string) => boolean;
  resolveUser?: () => Promise<MacosUserSession>;
  removePendingMarker?: (path: string) => Promise<void>;
  acquireMarkerLock?: (markerPath: string) => Promise<MarkerLockHandle | null>;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  launchUserApp?: (user: MacosUserSession, appPath: string) => void | Promise<void>;
}

const ONBOARDING_OPEN_TIMEOUT_MS = 10_000;
const ONBOARDING_FALLBACK_STALE_MS = 60_000;
const PERMISSION_READINESS_TIMEOUT_MS = 8_000;
const PERMISSION_READINESS_MAX_BUFFER_BYTES = 64 * 1024;
const PROCESS_CLAIM_NONCE = randomBytes(8).toString('hex');
const inProcessMarkerConsumeChain = new Map<string, Promise<unknown>>();
const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const DIRECTORY_FLAG = fsConstants.O_DIRECTORY ?? 0;
/** Darwin `sys/fcntl.h` O_EXLOCK (0x20): kernel-owned exclusive open lock auto-released on process exit/crash. */
const DARWIN_O_EXLOCK = 0x20;
const DARWIN_O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0x04;

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRegularMarkerFile(markerPath: string): boolean {
  try {
    const info = lstatSync(markerPath);
    return !info.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}

function isRegularStateDir(stateDir: string): boolean {
  try {
    const info = lstatSync(stateDir);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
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

async function removeRegularMarkerFile(markerPath: string, expectedIdentity?: MarkerLockIdentity): Promise<void> {
  const current = await lstat(markerPath).catch(() => null);
  if (!current || current.isSymbolicLink() || !current.isFile()) return;
  if (expectedIdentity && (current.dev !== expectedIdentity.dev || current.ino !== expectedIdentity.ino)) {
    return;
  }
  await rm(markerPath, { force: true });
}

/**
 * Acquire a kernel-managed exclusive lock (`O_EXLOCK | O_NONBLOCK | O_NOFOLLOW`) directly on the pending marker file
 * on Darwin, verifying that the locked file descriptor still matches the path's `dev`/`ino` before returning.
 * Because Darwin releases `O_EXLOCK` automatically when the holding fd closes or the process terminates/crashes,
 * recovery requires no secondary lock files or stale-PID heuristics.
 */
async function acquireDarwinExlockMarkerLock(markerPath: string): Promise<MarkerLockHandle | null> {
  if (!isRegularMarkerFile(markerPath)) return null;
  let handle: FileHandle;
  try {
    handle = await open(
      markerPath,
      fsConstants.O_RDONLY | DARWIN_O_EXLOCK | DARWIN_O_NONBLOCK | NOFOLLOW_FLAG,
    );
  } catch {
    return null;
  }
  try {
    const handleStat = await handle.stat();
    const pathStat = await lstat(markerPath).catch(() => null);
    if (
      !handleStat.isFile()
      || !pathStat
      || pathStat.isSymbolicLink()
      || !pathStat.isFile()
      || pathStat.dev !== handleStat.dev
      || pathStat.ino !== handleStat.ino
    ) {
      await handle.close().catch(() => {});
      return null;
    }
    let released = false;
    return {
      identity: { dev: handleStat.dev, ino: handleStat.ino },
      release: async () => {
        if (released) return;
        released = true;
        await handle.close().catch(() => {});
      },
    };
  } catch {
    await handle.close().catch(() => {});
    return null;
  }
}

/**
 * Fallback lock used ONLY on non-Darwin hosts running mocked `platform: 'darwin'` unit tests where Darwin
 * `O_EXLOCK` is unavailable.
 */
async function acquireFallbackMarkerLock(
  markerPath: string,
  now: () => number,
  isPidAlive: (pid: number) => boolean,
): Promise<MarkerLockHandle | null> {
  const claimPath = `${markerPath}.claiming`;
  const claimId = randomBytes(8).toString('hex');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!isRegularMarkerFile(markerPath)) return null;
    try {
      const handle = await open(
        claimPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );
      try {
        await handle.writeFile(JSON.stringify({
          pid: process.pid,
          nonce: PROCESS_CLAIM_NONCE,
          claimId,
          createdAtMs: now(),
        }));
      } finally {
        await handle.close();
      }
      const pathStat = await lstat(markerPath).catch(() => null);
      if (!pathStat || pathStat.isSymbolicLink() || !pathStat.isFile()) {
        await rm(claimPath, { force: true }).catch(() => {});
        return null;
      }
      return {
        identity: { dev: pathStat.dev, ino: pathStat.ino },
        release: async () => {
          try {
            const h = await open(claimPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
            let raw = '';
            try { raw = await h.readFile('utf8'); } finally { await h.close(); }
            const parsed = JSON.parse(raw) as { claimId?: unknown };
            if (parsed.claimId === claimId) {
              await rm(claimPath, { force: true }).catch(() => {});
            }
          } catch {
            // Already removed or inaccessible.
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      let alive = false;
      try {
        const h = await open(claimPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
        let raw = '';
        try { raw = await h.readFile('utf8'); } finally { await h.close(); }
        const rec = JSON.parse(raw) as { pid?: unknown; nonce?: unknown; createdAtMs?: unknown };
        if (typeof rec.pid === 'number' && Number.isSafeInteger(rec.pid) && rec.pid > 0) {
          const fresh = typeof rec.createdAtMs !== 'number' || now() - rec.createdAtMs < ONBOARDING_FALLBACK_STALE_MS;
          const sameLiveInstance = rec.pid !== process.pid || rec.nonce === PROCESS_CLAIM_NONCE;
          alive = fresh && sameLiveInstance && isPidAlive(rec.pid);
        }
      } catch {
        alive = false;
      }
      if (alive) return null;
      await rm(claimPath, { force: true }).catch(() => {});
    }
  }
  return null;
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
 * onboarding in the active Aqua session. On macOS (`hostPlatform === 'darwin'`), holds an exclusive Darwin
 * `O_EXLOCK` on the pending marker fd until launch exit and marker unlink finish, so transient launch failures
 * preserve the marker and process exits/crashes automatically release the kernel lock for immediate recovery
 * without duplicate concurrent launches.
 */
export async function consumeQueuedMacosPermissionOnboarding(
  deps: ConsumeQueuedMacosPermissionOnboardingDeps = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const hostPlatform = deps.hostPlatform ?? process.platform;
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
  if (!isRegularStateDir(userStateDir)) return false;
  const markerPath = join(userStateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
  const now = deps.now ?? Date.now;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  return await runSerializedMarkerConsume(markerPath, async () => {
    const lock = await (deps.acquireMarkerLock
      ? deps.acquireMarkerLock(markerPath)
      : (hostPlatform === 'darwin'
        ? acquireDarwinExlockMarkerLock(markerPath)
        : acquireFallbackMarkerLock(markerPath, now, isPidAlive)));
    if (!lock) return false;
    try {
      try {
        await (deps.launchUserApp ?? defaultLaunchUserAppChecked)(user, appPath);
      } catch {
        // Leave markerPath untouched while releasing the lock so refresh/retry can recover cleanly.
        return false;
      }
      try {
        if (isRegularMarkerFile(markerPath)) {
          await (deps.removePendingMarker ?? ((p) => removeRegularMarkerFile(p, lock.identity)))(markerPath);
        }
      } catch {
        // Best-effort cleanup once launch has already been confirmed.
      }
      return true;
    } finally {
      await lock.release().catch(() => {});
    }
  });
}

export interface OpenMacosPermissionOnboardingForConsoleUserDeps {
  platform?: NodeJS.Platform;
  hostPlatform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  headlessProfile?: boolean;
  appPath?: string;
  appPaths?: readonly string[];
  userStateDir?: string;
  exists?: (path: string) => boolean;
  resolveUser?: () => Promise<MacosUserSession>;
  getuid?: () => number | undefined;
  lstatPath?: typeof lstat;
  chownHandle?: (path: string, handle: FileHandle, uid: number, gid: number) => Promise<void>;
  writePendingMarker?: (path: string) => Promise<void>;
  removePendingMarker?: (path: string) => Promise<void>;
  acquireMarkerLock?: (markerPath: string) => Promise<MarkerLockHandle | null>;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  launchUserApp?: (user: MacosUserSession, appPath: string) => void | Promise<void>;
}

/**
 * Resolve the signed-in macOS console user (safe even under `sudo` / root CLI installers), write the pending
 * onboarding marker into that user's state dir (`imcodesStateDirForHome(user.home, env)` with `FileHandle.chown`
 * applied strictly to objects newly created by this call as uid 0, never following symlinks or changing ownership of
 * pre-existing paths), and immediately attempt serialized consumption via `launchctl asuser <uid>` if
 * `aiDesk.to by IM.codes.app` already exists on disk. Never throws.
 */
export async function openOrQueueMacosPermissionOnboardingForConsoleUser(
  deps: OpenMacosPermissionOnboardingForConsoleUserDeps = {},
): Promise<'launched' | 'queued' | 'skipped'> {
  const platform = deps.platform ?? process.platform;
  const hostPlatform = deps.hostPlatform ?? process.platform;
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
  const lstatPath = deps.lstatPath ?? lstat;
  const chownHandle = deps.chownHandle ?? (async (_p: string, handle: FileHandle, uid: number, gid: number) => {
    await handle.chown(uid, gid);
  });
  try {
    const writeMarker = deps.writePendingMarker ?? (async (p: string) => {
      let createdStateDir = false;
      try {
        await mkdir(userStateDir, { mode: 0o700 });
        createdStateDir = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (createdStateDir) {
        const dirHandle = await open(userStateDir, fsConstants.O_RDONLY | DIRECTORY_FLAG | NOFOLLOW_FLAG);
        try {
          const dirStat = await dirHandle.stat();
          if (!dirStat.isDirectory()) {
            throw new Error('invalid_macos_onboarding_state_dir');
          }
          if (runningAsRoot && user.uid !== 0) {
            await chownHandle(userStateDir, dirHandle, user.uid, user.gid).catch(() => {});
          }
        } finally {
          await dirHandle.close();
        }
      } else {
        const existingDir = await lstatPath(userStateDir);
        if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
          throw new Error('invalid_macos_onboarding_state_dir');
        }
      }

      try {
        const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG
          | (hostPlatform === 'darwin' ? (DARWIN_O_EXLOCK | DARWIN_O_NONBLOCK) : 0);
        const handle = await open(p, createFlags, 0o600);
        try {
          await handle.writeFile(`${Date.now()}\n`);
          if (runningAsRoot && user.uid !== 0) {
            await chownHandle(p, handle, user.uid, user.gid).catch(() => {});
          }
        } finally {
          await handle.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existingMarker = await lstatPath(p);
        if (existingMarker.isSymbolicLink() || !existingMarker.isFile()) {
          throw new Error('invalid_macos_onboarding_marker');
        }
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
    hostPlatform,
    env,
    appPath,
    userStateDir,
    ...(deps.exists !== undefined ? { exists: deps.exists } : {}),
    resolveUser: async () => user,
    ...(deps.removePendingMarker !== undefined ? { removePendingMarker: deps.removePendingMarker } : {}),
    ...(deps.acquireMarkerLock !== undefined ? { acquireMarkerLock: deps.acquireMarkerLock } : {}),
    ...(deps.isPidAlive !== undefined ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.launchUserApp !== undefined ? { launchUserApp: deps.launchUserApp } : {}),
  });
  if (launched) return 'launched';
  if (deps.writePendingMarker) return 'queued';
  return isRegularMarkerFile(markerPath) ? 'queued' : 'launched';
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
 * headless, parent-handled (`IMCODES_SKIP_POST_INSTALL_ONBOARDING=1`), or non-macOS installs.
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
  if (env.IMCODES_HOME?.trim() || env[CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV]?.trim() === '1') {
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
