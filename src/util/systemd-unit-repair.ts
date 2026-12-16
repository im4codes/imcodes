import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolvePosixDaemonServicePaths } from './posix-daemon-service.js';
import { isManagedImcodesSystemdUnit, patchSystemdServiceUnit } from './systemd-unit.js';

export interface RepairSystemdServiceUnitOptions {
  unitPath?: string;
  ensureForeground?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execDaemonReload?: () => void;
}

export interface RepairSystemdServiceUnitResult {
  changed: boolean;
  reason: 'non-linux' | 'missing' | 'symlink' | 'not-file' | 'unmanaged' | 'unchanged' | 'patched';
  unitPath?: string;
}

/**
 * Safely repair an installed IM.codes Linux systemd user unit on disk.
 * Skips non-Linux platforms, missing files, symlinks, and unmanaged custom units.
 * Writes atomically and runs `systemctl --user daemon-reload` only when content changes;
 * never calls `systemctl restart`.
 */
export function repairInstalledSystemdServiceUnit(
  options: RepairSystemdServiceUnitOptions = {},
): RepairSystemdServiceUnitResult {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return { changed: false, reason: 'non-linux' };
  }

  const unitPath = options.unitPath ?? resolvePosixDaemonServicePaths(options.env).systemdUnitPath;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(unitPath);
  } catch {
    return { changed: false, reason: 'missing', unitPath };
  }

  if (stat.isSymbolicLink()) {
    return { changed: false, reason: 'symlink', unitPath };
  }
  if (!stat.isFile()) {
    return { changed: false, reason: 'not-file', unitPath };
  }

  const existing = readFileSync(unitPath, 'utf8');
  if (!isManagedImcodesSystemdUnit(existing)) {
    return { changed: false, reason: 'unmanaged', unitPath };
  }

  const patched = patchSystemdServiceUnit(existing, {
    ensureForeground: options.ensureForeground,
  });
  if (patched === existing) {
    return { changed: false, reason: 'unchanged', unitPath };
  }

  const tmpPath = `${unitPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, patched, { encoding: 'utf8', mode: stat.mode & 0o777 });
    renameSync(tmpPath, unitPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }

  try {
    if (options.execDaemonReload) {
      options.execDaemonReload();
    } else {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5000 });
    }
  } catch {
    // Non-fatal when systemd user bus is unavailable (e.g. containers / chroot).
  }

  return { changed: true, reason: 'patched', unitPath };
}
