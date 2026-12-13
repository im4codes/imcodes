import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
  claimPendingMarker?: (markerPath: string, claimPath: string) => Promise<boolean>;
  removePendingMarker?: (path: string) => Promise<void>;
  restorePendingMarker?: (claimPath: string, markerPath: string) => Promise<void>;
  launchUserApp?: (user: MacosUserSession, appPath: string) => void | Promise<void>;
}

const ONBOARDING_OPEN_TIMEOUT_MS = 10_000;
const PERMISSION_READINESS_TIMEOUT_MS = 8_000;
const PERMISSION_READINESS_MAX_BUFFER_BYTES = 64 * 1024;
const inProcessMarkerConsumeChain = new Map<string, Promise<unknown>>();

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
 * Atomically claim and consume a pending permission-onboarding intent once `aiDesk.to by IM.codes.app`
 * is present on disk and launch onboarding in the active Aqua session. Confirmed launch removes the claim;
 * launch failure restores the marker cleanly for the next retry. Concurrent callers claim at most once.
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
  return await runSerializedMarkerConsume(markerPath, async () => {
    const claimPath = `${markerPath}.claiming.${process.pid}.${randomBytes(6).toString('hex')}`;
    const claimMarker = deps.claimPendingMarker ?? (async (src: string, dst: string) => {
      try {
        await rename(src, dst);
        return true;
      } catch {
        return false;
      }
    });
    if (!(await claimMarker(markerPath, claimPath))) return false;
    try {
      await (deps.launchUserApp ?? defaultLaunchUserAppChecked)(user, appPath);
    } catch {
      const restoreMarker = deps.restorePendingMarker ?? (async (src: string, dst: string) => {
        try {
          await rename(src, dst);
        } catch {
          await rm(src, { force: true }).catch(() => {});
        }
      });
      await restoreMarker(claimPath, markerPath).catch(() => {});
      return false;
    }
    try {
      await (deps.removePendingMarker ?? ((p) => rm(p, { force: true })))(claimPath);
    } catch {
      // Launch already succeeded; failing to unlink temporary claim file is non-fatal.
    }
    return true;
  });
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
