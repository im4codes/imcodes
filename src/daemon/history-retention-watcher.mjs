import { mkdirSync, statSync, watch, watchFile, unwatchFile } from 'node:fs';
import { basename, dirname } from 'node:path';

/**
 * Watches the retention config directory (atomic-rename safe) and falls back to
 * stat-based `watchFile` polling when OS inotify instances are exhausted (`EMFILE`/`ENOSPC`).
 * On macOS (`darwin`), a lightweight unref'd stat-change backup also guards against
 * delayed/coalesced `fseventsd` directory events without invoking `fsOps.watchFile`.
 */
export function startRetentionSettingsWatcher({
  configPath,
  retryMs,
  onSchedule,
  isStopped = () => false,
  fsOps = { mkdirSync, statSync, watch, watchFile, unwatchFile },
  debounceMs = 50,
  watchFileIntervalMs = 200,
  useDirectoryWatch = process.platform !== 'darwin',
  enableStatBackup = process.platform === 'darwin',
  statBackupIntervalMs = 250,
  onWarn = (err) => console.warn('SQLite history retention settings watcher failed; will retry:', err.message),
}) {
  let watcher;
  let watchFileActive = false;
  let statBackupTimer;
  let lastStatSig = 'missing';
  let debounceTimer;
  let retryTimer;
  let stoppedLocally = false;

  const stopped = () => stoppedLocally || isStopped();

  const readStatSig = () => {
    try {
      const fn = fsOps.statSync ?? statSync;
      const info = fn(configPath);
      return `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch {
      return 'missing';
    }
  };

  const stopStatBackup = () => {
    if (statBackupTimer) {
      clearInterval(statBackupTimer);
      statBackupTimer = undefined;
    }
  };

  const startStatBackup = (force = false) => {
    if ((!force && !enableStatBackup) || watchFileActive || stopped() || statBackupTimer) return;
    lastStatSig = readStatSig();
    statBackupTimer = setInterval(() => {
      if (stopped() || watchFileActive) {
        stopStatBackup();
        return;
      }
      const nextSig = readStatSig();
      if (nextSig !== lastStatSig) {
        lastStatSig = nextSig;
        triggerDebounce();
      }
    }, statBackupIntervalMs);
    statBackupTimer.unref?.();
  };

  const triggerDebounce = () => {
    if (stopped()) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!stopped()) onSchedule();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const retry = (err) => {
    watcher?.close();
    watcher = undefined;
    if (stopped()) return;
    const code = err?.code;
    if (code === 'EMFILE' || code === 'ENOSPC') {
      // Fall back to stat-based watchFile when OS inotify instances are exhausted.
      stopStatBackup();
      if (!watchFileActive) {
        watchFileActive = true;
        fsOps.watchFile(configPath, { persistent: false, interval: watchFileIntervalMs }, triggerDebounce);
      }
      onSchedule();
      return;
    }
    onWarn(err instanceof Error ? err : new Error(String(err)));
    clearTimeout(retryTimer);
    retryTimer = setTimeout(arm, retryMs);
    retryTimer.unref?.();
  };

  const arm = () => {
    if (stopped()) return;
    try {
      fsOps.mkdirSync(dirname(configPath), { recursive: true });
      if (!useDirectoryWatch) {
        // On Darwin, ANY directory fs.watch(dir) triggers libuv uv__fsevents_init() and can block
        // close() synchronously in FSEventStreamStop(). Use unref'd stat polling only.
        startStatBackup(true);
        if (!stopped()) onSchedule();
        return;
      }
      const targetName = basename(configPath);
      watcher = fsOps.watch(dirname(configPath), { persistent: false }, (_event, name) => {
        if (name !== null && name !== undefined && name.toString() !== targetName) return;
        triggerDebounce();
      });
      watcher.on('error', retry);
      startStatBackup();
      if (!stopped()) onSchedule();
    } catch (err) {
      retry(err instanceof Error ? err : new Error(String(err)));
    }
  };

  arm();

  return {
    stop() {
      stoppedLocally = true;
      stopStatBackup();
      clearTimeout(debounceTimer);
      clearTimeout(retryTimer);
      watcher?.close();
      watcher = undefined;
      if (watchFileActive) {
        fsOps.unwatchFile(configPath, triggerDebounce);
        watchFileActive = false;
      }
    },
  };
}
