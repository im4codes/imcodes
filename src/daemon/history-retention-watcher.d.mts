export interface RetentionSettingsWatcherFsOps {
  mkdirSync: typeof import('node:fs').mkdirSync;
  statSync?: typeof import('node:fs').statSync;
  watch: typeof import('node:fs').watch;
  watchFile: typeof import('node:fs').watchFile;
  unwatchFile: typeof import('node:fs').unwatchFile;
}

export interface RetentionSettingsWatcherOptions {
  configPath: string;
  retryMs: number;
  onSchedule: () => void;
  isStopped?: () => boolean;
  fsOps?: RetentionSettingsWatcherFsOps;
  debounceMs?: number;
  watchFileIntervalMs?: number;
  useDirectoryWatch?: boolean;
  enableStatBackup?: boolean;
  statBackupIntervalMs?: number;
  onWarn?: (err: Error) => void;
}

export interface RetentionSettingsWatcherHandle {
  stop: () => void;
}

export function startRetentionSettingsWatcher(
  options: RetentionSettingsWatcherOptions,
): RetentionSettingsWatcherHandle;
