import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MACOS_PRIVACY_PANE_URL, isRemoteDesktopLocalPermissionTarget, type RemoteDesktopLocalPermissionTarget } from '../../shared/remote-desktop-local-management.js';
import { imcodesStateDir, imcodesStateDirForHome } from '../util/imcodes-state-dir.js';
import { MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH } from './macos-remote-desktop-responsible-spawn.js';
import { launchMacosUserSessionCommand, resolveMacosUserSession, type MacosUserSession } from './user-session-launcher.js';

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
  launchUserApp?: (user: MacosUserSession, appPath: string) => void;
}

/**
 * Consume a pending permission-onboarding intent once `aiDesk.to by IM.codes.app` is present on disk and launch
 * onboarding in the active Aqua session.
 */
export async function consumeQueuedMacosPermissionOnboarding(
  deps: ConsumeQueuedMacosPermissionOnboardingDeps = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'darwin' || env.IMCODES_HOME?.trim()) return false;
  const exists = deps.exists ?? existsSync;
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
  if (!exists(markerPath)) return false;
  try {
    await (deps.removePendingMarker ?? ((p) => rm(p, { force: true })))(markerPath);
  } catch {
    return false;
  }
  try {
    if (deps.launchUserApp) {
      deps.launchUserApp(user, appPath);
    } else {
      launchMacosUserSessionCommand(user, { executable: '/usr/bin/open', args: ['-a', appPath] });
    }
    return true;
  } catch {
    return false;
  }
}
