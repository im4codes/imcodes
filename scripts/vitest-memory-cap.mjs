import os from 'node:os';

export const LOW_RAM_MACOS_THRESHOLD_BYTES = 24 * 1024 * 1024 * 1024;
export const DEFAULT_VITEST_MAIN_MAX_OLD_SPACE_MB = 8192;
export const LOW_RAM_MACOS_VITEST_MAIN_MAX_OLD_SPACE_MB = 2048;
export const DEFAULT_DAEMON_WORKER_MAX_OLD_SPACE_MB = 4096;
export const LOW_RAM_MACOS_DAEMON_WORKER_MAX_OLD_SPACE_MB = 1536;

export function isLowRamMacOs({
  platform = process.platform,
  totalMemBytes = os.totalmem(),
} = {}) {
  if (platform !== 'darwin') return false;
  if (typeof totalMemBytes !== 'number' || !Number.isFinite(totalMemBytes) || totalMemBytes <= 0) {
    return false;
  }
  return totalMemBytes <= LOW_RAM_MACOS_THRESHOLD_BYTES;
}

export function resolveVitestMainMaxOldSpaceSizeMb(options = {}) {
  return isLowRamMacOs(options)
    ? LOW_RAM_MACOS_VITEST_MAIN_MAX_OLD_SPACE_MB
    : DEFAULT_VITEST_MAIN_MAX_OLD_SPACE_MB;
}

export function resolveDaemonWorkerMaxOldSpaceSizeMb(options = {}) {
  return isLowRamMacOs(options)
    ? LOW_RAM_MACOS_DAEMON_WORKER_MAX_OLD_SPACE_MB
    : DEFAULT_DAEMON_WORKER_MAX_OLD_SPACE_MB;
}
