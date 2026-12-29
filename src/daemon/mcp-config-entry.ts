import { randomBytes } from 'node:crypto';
import { rename, stat, writeFile } from 'node:fs/promises';
import {
  isImcodesMemoryMcpLaunch,
  type ImcodesMemoryMcpLaunchSpec,
} from '../agent/providers/getDefaultMcpServers.js';

export function isExactImcodesMemoryMcpLaunch(
  command: unknown,
  args: unknown,
  launch: ImcodesMemoryMcpLaunchSpec,
): boolean {
  return command === launch.command
    && Array.isArray(args)
    && args.length === launch.args.length
    && args.every((arg, index) => arg === launch.args[index]);
}

export function isOwnedDaemonMcpEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isImcodesMemoryMcpLaunch(record.command, record.args);
}

export function isExactDaemonMcpEntry(
  value: unknown,
  launch: ImcodesMemoryMcpLaunchSpec,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isExactImcodesMemoryMcpLaunch(record.command, record.args, launch);
}

/**
 * Update `command` and `args` on a daemon-owned MCP entry while preserving any
 * user-configured fields (`disabled`, `env`, `disabledTools`, unknown keys).
 * For brand-new entries (`existing === undefined`), writes only launch fields.
 */
export function mergeDaemonMcpEntry(
  existing: unknown,
  launch: ImcodesMemoryMcpLaunchSpec,
): Record<string, unknown> {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  return {
    ...base,
    command: launch.command,
    args: [...launch.args],
  };
}

/**
 * Create a restricted-permission backup (when `previousRaw` is non-empty) and
 * atomically replace `filePath`, never widening POSIX file permissions beyond
 * `0o600` (or the original file's owner bits if stricter).
 */
export async function writePrivateBackupAndReplace(
  filePath: string,
  previousRaw: string,
  nextContent: string,
): Promise<string | undefined> {
  const isWin32 = process.platform === 'win32';
  let writeMode: number | undefined;
  if (!isWin32) {
    const existingMode = previousRaw
      ? await stat(filePath).then((s) => s.mode & 0o777).catch(() => 0o600)
      : 0o600;
    const capped = existingMode & 0o600;
    writeMode = capped > 0 ? capped : 0o600;
  }

  const suffix = `${Date.now()}-${process.pid}-${randomBytes(3).toString('hex')}`;
  let backupPath: string | undefined;
  if (previousRaw) {
    backupPath = `${filePath}.imcodes-backup-${suffix}`;
    await writeFile(backupPath, previousRaw, {
      encoding: 'utf8',
      flag: 'wx',
      ...(writeMode !== undefined ? { mode: writeMode } : {}),
    });
  }

  const tmpPath = `${filePath}.tmp-${suffix}`;
  await writeFile(tmpPath, nextContent, {
    encoding: 'utf8',
    flag: 'wx',
    ...(writeMode !== undefined ? { mode: writeMode } : {}),
  });
  await rename(tmpPath, filePath);
  return backupPath;
}
