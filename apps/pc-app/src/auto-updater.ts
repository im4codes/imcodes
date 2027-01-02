import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tPcApp, type PcAppLocale } from './i18n.js';
import {
  PC_APP_AUTO_UPDATE_STATE,
  PC_APP_INSTALLING_RENDER_DELAY_MS,
  PC_APP_PROGRESS_BAR_CLEAR,
  PC_APP_PROGRESS_BAR_INDETERMINATE,
  PC_APP_UPDATER_CHANNELS,
  type PcAppAutoUpdateProgress,
  type PcAppAutoUpdateState,
  type PcAppAutoUpdateStatus,
} from './shared-pc-app-updater.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const DEFAULT_PC_APP_UPDATE_URL = 'https://dl.im.codes/pc-app';
export const DEFAULT_STARTUP_CHECK_DELAY_MS = 5_000;
export const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_PROGRESS_THROTTLE_MS = 250;
export const DEFAULT_PROGRESS_MIN_DELTA_PCT = 2;
export const DEFAULT_INSTALL_TIMEOUT_MS = 90_000;

export {
  PC_APP_AUTO_UPDATE_STATE,
  PC_APP_INSTALLING_RENDER_DELAY_MS,
  PC_APP_PROGRESS_BAR_CLEAR,
  PC_APP_PROGRESS_BAR_INDETERMINATE,
  PC_APP_UPDATER_CHANNELS,
  type PcAppAutoUpdateProgress,
  type PcAppAutoUpdateState,
  type PcAppAutoUpdateStatus,
};

export interface AutoUpdaterInfoLike {
  version?: string;
}

export interface AutoUpdaterProgressLike {
  percent?: number;
  bytesPerSecond?: number;
  transferred?: number;
  total?: number;
}

export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  setFeedURL(options: { provider: 'generic'; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate?(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: 'checking-for-update', listener: () => void): unknown;
  on(event: 'update-available', listener: (info: AutoUpdaterInfoLike) => void): unknown;
  on(event: 'update-not-available', listener: (info: AutoUpdaterInfoLike) => void): unknown;
  on(event: 'download-progress', listener: (info: AutoUpdaterProgressLike) => void): unknown;
  on(event: 'update-downloaded', listener: (info: AutoUpdaterInfoLike) => void): unknown;
  on(event: 'error', listener: (error: Error, message?: string) => void): unknown;
}

export interface NativeAutoUpdaterEventSourceLike {
  on(event: 'before-quit-for-update', listener: () => void): unknown;
  off?(event: 'before-quit-for-update', listener: () => void): unknown;
  removeListener?(event: 'before-quit-for-update', listener: () => void): unknown;
}

export interface UpdateQuitWindowLike {
  isDestroyed?(): boolean;
  isClosable?(): boolean;
  hide?(): void;
  destroy?(): void;
  close?(): void;
}

export interface PrepareAuxiliaryWindowsForUpdateQuitDeps {
  disposeControllers?: ReadonlyArray<(() => void) | null | undefined>;
  getAllWindows?: () => ReadonlyArray<UpdateQuitWindowLike>;
  getMainWindow?: () => UpdateQuitWindowLike | null | undefined;
  logger?: AutoUpdateLoggerLike;
}

/**
 * Synchronously and idempotently tear down auxiliary controllers and destroy
 * any remaining non-main, non-closable (`closable: false`) auxiliary windows so
 * `autoUpdater.quitAndInstall()` is never blocked before `app.on('before-quit')`.
 * Closable business child windows (e.g., docs/terminal/prompt windows) and the
 * main window are left to Electron's normal close lifecycle.
 */
export function prepareAuxiliaryWindowsForUpdateQuit(
  deps: PrepareAuxiliaryWindowsForUpdateQuitDeps,
): number {
  const logger = deps.logger ?? console;
  for (const disposeFn of deps.disposeControllers ?? []) {
    if (typeof disposeFn !== 'function') continue;
    try {
      disposeFn();
    } catch (err) {
      logger.warn?.('[pc-app auto-updater] Auxiliary teardown callback failed:', err);
    }
  }

  let destroyedCount = 0;
  let windows: ReadonlyArray<UpdateQuitWindowLike> = [];
  try {
    windows = deps.getAllWindows?.() ?? [];
  } catch (err) {
    logger.warn?.('[pc-app auto-updater] getAllWindows failed during update quit:', err);
    return destroyedCount;
  }

  let mainWindow: UpdateQuitWindowLike | null = null;
  try {
    mainWindow = deps.getMainWindow?.() ?? null;
  } catch {
    mainWindow = null;
  }

  for (const win of windows) {
    if (!win) continue;
    try {
      if (win.isDestroyed?.()) continue;
      const isMain = mainWindow !== null && win === mainWindow;
      const isClosable = typeof win.isClosable === 'function' ? win.isClosable() : true;
      if (isMain || isClosable !== false) continue;
      win.hide?.();
      if (typeof win.destroy === 'function') {
        win.destroy();
      } else {
        win.close?.();
      }
      destroyedCount += 1;
    } catch (err) {
      logger.warn?.('[pc-app auto-updater] Failed to destroy auxiliary window for update quit:', err);
    }
  }
  return destroyedCount;
}

/**
 * Subscribe idempotently to Electron's native `before-quit-for-update` event
 * and return an unsubscribe callback. Uses `.on` (not `.once`) so delayed or
 * retried update quits still tear down any newly created auxiliary windows.
 */
export function wireAutoUpdaterBeforeQuitForUpdate(
  nativeAutoUpdater: NativeAutoUpdaterEventSourceLike | null | undefined,
  onBeforeQuitForUpdate: () => void,
): () => void {
  if (!nativeAutoUpdater || typeof nativeAutoUpdater.on !== 'function') {
    return () => {};
  }
  const listener = (): void => {
    onBeforeQuitForUpdate();
  };
  nativeAutoUpdater.on('before-quit-for-update', listener);
  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    if (typeof nativeAutoUpdater.off === 'function') {
      nativeAutoUpdater.off('before-quit-for-update', listener);
    } else if (typeof nativeAutoUpdater.removeListener === 'function') {
      nativeAutoUpdater.removeListener('before-quit-for-update', listener);
    }
  };
}

export interface AutoUpdateMessageBoxOptions {
  type: 'info' | 'question' | 'warning' | 'error';
  title: string;
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
}

export interface AutoUpdateLoggerLike {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface PcAppAutoUpdaterDeps {
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  currentVersion?: string;
  env?: Record<string, string | undefined>;
  resourcesPath?: string;
  updater?: AutoUpdaterLike | null;
  getLocale: () => PcAppLocale | string;
  showMessageBox: (options: AutoUpdateMessageBoxOptions) => Promise<{ response: number }>;
  sendToRenderer?: (channel: string, payload: PcAppAutoUpdateStatus) => void;
  setProgressBar?: (progress: number) => void;
  logger?: AutoUpdateLoggerLike;
  startupDelayMs?: number;
  checkIntervalMs?: number;
  progressThrottleMs?: number;
  installDelayMs?: number;
  installTimeoutMs?: number;
  onBeforeQuitForUpdate?: () => void;
  winSilentInstall?: boolean;
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

export interface PcAppAutoUpdaterController {
  readonly enabled: boolean;
  readonly feedUrl: string | null;
  getStatus(): PcAppAutoUpdateStatus;
  start(): void;
  checkForUpdatesManual(): Promise<void>;
  checkForUpdates(): Promise<PcAppAutoUpdateStatus>;
  downloadUpdate(): Promise<PcAppAutoUpdateStatus>;
  quitAndInstall(): boolean;
  subscribe(listener: (status: PcAppAutoUpdateStatus) => void): () => void;
  registerIpc(
    ipcMain: PcAppIpcMainLike,
    isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean,
  ): void;
  unregisterIpc(ipcMain: PcAppIpcMainLike): void;
  dispose(): void;
}

/**
 * Validate `IMCODES_PC_APP_UPDATE_URL` override fail-closed:
 * returns `DEFAULT_PC_APP_UPDATE_URL` when unset/empty, normalized HTTPS URL when valid,
 * or `null` when non-HTTPS, credential-bearing, or malformed.
 */
export function resolveAutoUpdateFeedUrl(rawUrl?: string | null): string | null {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return DEFAULT_PC_APP_UPDATE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    return null;
  }
  return raw.replace(/\/+$/u, '');
}

/**
 * Return true when `resourcesPath/app-update.yml` exists as a non-empty regular file
 * containing non-whitespace content. `electron-updater` always reads this file on disk
 * during download even when `setFeedURL` was called explicitly.
 */
export function hasBundledAutoUpdateConfig(resourcesPath?: string): boolean {
  const dir = typeof resourcesPath === 'string' ? resourcesPath.trim() : '';
  if (!dir) return false;
  const appUpdateYml = join(dir, 'app-update.yml');
  try {
    const stat = statSync(appUpdateYml);
    if (!stat.isFile() || stat.size <= 0) return false;
    return readFileSync(appUpdateYml, 'utf8').trim().length > 0;
  } catch {
    return false;
  }
}

export function readBundledAutoUpdateFeedUrl(resourcesPath?: string): string | undefined {
  const dir = typeof resourcesPath === 'string' ? resourcesPath.trim() : '';
  if (!dir) return undefined;
  const appUpdateYml = join(dir, 'app-update.yml');
  if (!existsSync(appUpdateYml)) return undefined;
  try {
    const content = readFileSync(appUpdateYml, 'utf8');
    const match = /^\s*url:\s*(.+?)\s*$/mu.exec(content);
    if (!match?.[1]) return undefined;
    const raw = match[1].replace(/^['"]|['"]$/gu, '').trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create the shell-only `electron-updater` controller for packaged PC App builds.
 * Disabled cleanly when unpackaged, opted out via `IMCODES_PC_APP_DISABLE_AUTO_UPDATE=1`,
 * or given an invalid feed URL.
 */
export function createPcAppAutoUpdater(deps: PcAppAutoUpdaterDeps): PcAppAutoUpdaterController {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const currentVersion = typeof deps.currentVersion === 'string' && deps.currentVersion.trim()
    ? deps.currentVersion.trim()
    : '0.0.0';
  const logger = deps.logger ?? console;
  const nowFn = deps.now ?? Date.now;
  const setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
  const setIntervalFn = deps.setIntervalFn ?? setInterval;
  const clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
  const startupDelayMs = deps.startupDelayMs ?? DEFAULT_STARTUP_CHECK_DELAY_MS;
  const checkIntervalMs = deps.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const progressThrottleMs = deps.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
  const installDelayMs = Math.max(0, deps.installDelayMs ?? PC_APP_INSTALLING_RENDER_DELAY_MS);
  const rawInstallTimeoutMs = deps.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
  const installTimeoutMs = Number.isFinite(rawInstallTimeoutMs) && rawInstallTimeoutMs > 0 ? rawInstallTimeoutMs : 0;
  const winSilentInstall = deps.winSilentInstall ?? false;

  const optedOut = env.IMCODES_PC_APP_DISABLE_AUTO_UPDATE === '1';
  const rawResourcesPath = deps.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const resourcesDir = typeof rawResourcesPath === 'string' ? rawResourcesPath.trim() : '';
  const missingBundledConfig = deps.isPackaged && !optedOut && Boolean(resourcesDir) && !hasBundledAutoUpdateConfig(resourcesDir);
  const envOverride = env.IMCODES_PC_APP_UPDATE_URL?.trim();
  const bundledUrl = missingBundledConfig || envOverride ? undefined : readBundledAutoUpdateFeedUrl(resourcesDir || undefined);
  const resolvedUrl = missingBundledConfig ? null : resolveAutoUpdateFeedUrl(envOverride || bundledUrl);
  if (missingBundledConfig) {
    logger.warn?.('[pc-app auto-updater] Missing bundled app-update.yml in resourcesPath; auto-update disabled');
  } else if (deps.isPackaged && !optedOut && !resolvedUrl) {
    logger.warn?.('[pc-app auto-updater] Invalid IMCODES_PC_APP_UPDATE_URL; auto-update disabled');
  }

  const updater = deps.isPackaged && !optedOut && !missingBundledConfig && resolvedUrl ? (deps.updater ?? null) : null;
  const enabled = Boolean(updater);
  const feedUrl = enabled ? resolvedUrl : null;

  let started = false;
  let disposed = false;
  let listenersAttached = false;
  let activeCheck: Promise<void> | null = null;
  let manualPending = false;
  let manualOutcomeHandled = false;
  let checkErrorEmitted = false;
  let downloadedVersion: string | null = null;
  let restartPromptOpen = false;
  let installing = false;
  let manualRequestSeq = 0;
  let lastProgressEmitAt = 0;
  let lastProgressEmitPercent = -1;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let installDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let installTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let registeredIpc: PcAppIpcMainLike | null = null;
  const listeners = new Set<(status: PcAppAutoUpdateStatus) => void>();

  let status: PcAppAutoUpdateStatus = {
    enabled,
    currentVersion,
    state: enabled ? PC_APP_AUTO_UPDATE_STATE.IDLE : PC_APP_AUTO_UPDATE_STATE.UNAVAILABLE,
    availableVersion: null,
    downloadedVersion: null,
    progress: null,
    error: null,
  };

  const updateProgressBar = (value: number): void => {
    try {
      deps.setProgressBar?.(value);
    } catch {
      // Ignore progress bar errors when the window is closed or destroyed.
    }
  };

  const snapshotStatus = (): PcAppAutoUpdateStatus => ({
    ...status,
    progress: status.progress ? { ...status.progress } : null,
    ...(manualRequestSeq > 0 ? { manualRequestSeq } : {}),
  });

  const emitStatus = (): void => {
    if (disposed) return;
    const snap = snapshotStatus();
    for (const listener of listeners) {
      try {
        listener(snap);
      } catch {
        // Ignore subscriber errors.
      }
    }
    try {
      deps.sendToRenderer?.(PC_APP_UPDATER_CHANNELS.event, snap);
    } catch {
      // Ignore renderer send failures during teardown.
    }
  };

  const setStatus = (patch: Partial<PcAppAutoUpdateStatus>, emit = true): void => {
    status = {
      ...status,
      ...patch,
      ...(manualRequestSeq > 0 ? { manualRequestSeq } : {}),
    };
    if (emit) emitStatus();
  };

  const clearInstallDelayTimer = (): void => {
    if (installDelayTimer !== null) {
      clearTimeoutFn(installDelayTimer);
      installDelayTimer = null;
    }
  };

  const clearInstallTimeoutTimer = (): void => {
    if (installTimeoutTimer !== null) {
      clearTimeoutFn(installTimeoutTimer);
      installTimeoutTimer = null;
    }
  };

  const timeoutInstall = (): void => {
    if (disposed || !installing) return;
    installing = false;
    updateProgressBar(PC_APP_PROGRESS_BAR_CLEAR);
    const timeoutLabel = installTimeoutMs >= 1000
      ? `${Math.round(installTimeoutMs / 1000)}s`
      : `${installTimeoutMs}ms`;
    const message = `Timed out waiting for the app to quit and install after ${timeoutLabel}. Retry or quit the app manually to complete the update.`;
    logger.warn?.('[pc-app auto-updater]', message);
    setStatus({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      progress: null,
      error: message,
    });
  };

  const startInstallTimeoutTimer = (): void => {
    clearInstallTimeoutTimer();
    if (disposed || !installing || !downloadedVersion || installTimeoutMs <= 0) return;
    installTimeoutTimer = setTimeoutFn(() => {
      installTimeoutTimer = null;
      timeoutInstall();
    }, installTimeoutMs);
    unrefTimer(installTimeoutTimer);
  };

  const failUpdate = (err: unknown): string => {
    clearInstallDelayTimer();
    clearInstallTimeoutTimer();
    installing = false;
    downloadedVersion = null;
    lastProgressEmitAt = 0;
    lastProgressEmitPercent = -1;
    updateProgressBar(PC_APP_PROGRESS_BAR_CLEAR);
    const message = err instanceof Error ? err.message : String(err);
    setStatus({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: null,
      progress: null,
      error: message,
    });
    return message;
  };

  const executeQuitAndInstall = (): boolean => {
    if (disposed || !enabled || !updater || !installing || !downloadedVersion) {
      return false;
    }
    try {
      deps.onBeforeQuitForUpdate?.();
    } catch (err) {
      logger.warn?.('[pc-app auto-updater] onBeforeQuitForUpdate failed:', err);
    }
    if (disposed || !installing || !downloadedVersion) {
      clearInstallTimeoutTimer();
      return false;
    }
    try {
      updater.quitAndInstall(platform === 'win32' ? winSilentInstall : false, true);
      if (disposed || !installing || !downloadedVersion) {
        clearInstallTimeoutTimer();
        return false;
      }
      startInstallTimeoutTimer();
      return true;
    } catch (err) {
      logger.error?.('[pc-app auto-updater] quitAndInstall failed:', err);
      failUpdate(err);
      return false;
    }
  };

  const triggerQuitAndInstall = (): boolean => {
    if (disposed || !enabled || !updater || installing || !downloadedVersion) {
      return false;
    }
    installing = true;
    setStatus({
      state: PC_APP_AUTO_UPDATE_STATE.INSTALLING,
      progress: null,
      error: null,
    });
    updateProgressBar(PC_APP_PROGRESS_BAR_INDETERMINATE);
    if (installDelayMs <= 0) {
      return executeQuitAndInstall();
    }
    clearInstallDelayTimer();
    installDelayTimer = setTimeoutFn(() => {
      installDelayTimer = null;
      executeQuitAndInstall();
    }, installDelayMs);
    return true;
  };

  const promptRestartToUpdate = async (version: string): Promise<void> => {
    if (disposed || restartPromptOpen || installing || !updater) return;
    restartPromptOpen = true;
    try {
      const locale = deps.getLocale();
      const { response } = await deps.showMessageBox({
        type: 'info',
        title: tPcApp(locale, 'updater.downloaded.title'),
        message: tPcApp(locale, 'updater.downloaded.message', { version }),
        buttons: [
          tPcApp(locale, 'updater.downloaded.restartNow'),
          tPcApp(locale, 'updater.downloaded.later'),
        ],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) {
        triggerQuitAndInstall();
      }
    } catch (err) {
      logger.error?.('[pc-app auto-updater] Failed to display update-ready prompt', err);
    } finally {
      restartPromptOpen = false;
    }
  };

  const showManualInfo = async (
    titleKey: 'updater.upToDate.title' | 'updater.downloading.title' | 'updater.unavailable.title',
    messageKey: 'updater.upToDate.message' | 'updater.downloading.message' | 'updater.unavailable.message',
    vars?: Record<string, string | number>,
  ): Promise<void> => {
    if (disposed) return;
    const locale = deps.getLocale();
    await deps.showMessageBox({
      type: 'info',
      title: tPcApp(locale, titleKey),
      message: tPcApp(locale, messageKey, vars),
      buttons: [tPcApp(locale, 'common.ok')],
      defaultId: 0,
      cancelId: 0,
    });
  };

  const showManualError = async (err: unknown): Promise<void> => {
    if (disposed) return;
    const locale = deps.getLocale();
    const errorText = err instanceof Error ? err.message : String(err);
    await deps.showMessageBox({
      type: 'error',
      title: tPcApp(locale, 'updater.error.title'),
      message: tPcApp(locale, 'updater.error.message', { error: errorText }),
      buttons: [tPcApp(locale, 'common.ok')],
      defaultId: 0,
      cancelId: 0,
    });
  };

  const normalizeProgress = (info?: AutoUpdaterProgressLike): PcAppAutoUpdateProgress => {
    const rawPercent = typeof info?.percent === 'number' && Number.isFinite(info.percent) ? info.percent : 0;
    const percent = Math.max(0, Math.min(100, rawPercent));
    const bytesPerSecond = typeof info?.bytesPerSecond === 'number' && Number.isFinite(info.bytesPerSecond)
      ? Math.max(0, info.bytesPerSecond)
      : 0;
    const transferred = typeof info?.transferred === 'number' && Number.isFinite(info.transferred)
      ? Math.max(0, info.transferred)
      : 0;
    const total = typeof info?.total === 'number' && Number.isFinite(info.total)
      ? Math.max(0, info.total)
      : 0;
    return { percent, bytesPerSecond, transferred, total };
  };

  const ensureConfigured = (): AutoUpdaterLike | null => {
    if (!updater || !feedUrl || disposed) return null;
    if (!listenersAttached) {
      listenersAttached = true;
      updater.autoDownload = true;
      updater.autoInstallOnAppQuit = true;
      updater.setFeedURL({ provider: 'generic', url: feedUrl });

      updater.on('checking-for-update', () => {
        if (disposed || downloadedVersion || installing) return;
        if (status.state !== PC_APP_AUTO_UPDATE_STATE.CHECKING || status.error !== null) {
          setStatus({ state: PC_APP_AUTO_UPDATE_STATE.CHECKING, error: null });
        }
      });

      updater.on('update-available', (info) => {
        if (disposed || installing) return;
        const version = info?.version?.trim() || 'latest';
        if (!downloadedVersion) {
          lastProgressEmitAt = 0;
          lastProgressEmitPercent = -1;
          setStatus({
            state: PC_APP_AUTO_UPDATE_STATE.AVAILABLE,
            availableVersion: version,
            progress: null,
            error: null,
          });
          updateProgressBar(PC_APP_PROGRESS_BAR_INDETERMINATE);
        }
        if (!manualPending || manualOutcomeHandled) return;
        manualOutcomeHandled = true;
        void showManualInfo('updater.downloading.title', 'updater.downloading.message', { version });
      });

      updater.on('download-progress', (info) => {
        if (disposed || downloadedVersion || installing) return;
        const progress = normalizeProgress(info);
        const now = nowFn();
        const enteringDownloading = status.state !== PC_APP_AUTO_UPDATE_STATE.DOWNLOADING;
        const reachedComplete = progress.percent >= 100 && lastProgressEmitPercent < 100;
        const elapsedOk = now - lastProgressEmitAt >= progressThrottleMs;
        const deltaOk = Math.abs(progress.percent - lastProgressEmitPercent) >= DEFAULT_PROGRESS_MIN_DELTA_PCT;
        const shouldEmit = enteringDownloading || reachedComplete || elapsedOk || deltaOk;
        setStatus({ state: PC_APP_AUTO_UPDATE_STATE.DOWNLOADING, progress, error: null }, false);
        if (shouldEmit) {
          lastProgressEmitAt = now;
          lastProgressEmitPercent = progress.percent;
          const barValue = progress.total <= 0 && progress.percent <= 0
            ? PC_APP_PROGRESS_BAR_INDETERMINATE
            : Math.max(0, Math.min(1, progress.percent / 100));
          updateProgressBar(barValue);
          emitStatus();
        }
      });

      updater.on('update-not-available', () => {
        if (disposed || installing) return;
        if (!downloadedVersion) {
          updateProgressBar(PC_APP_PROGRESS_BAR_CLEAR);
          setStatus({
            state: PC_APP_AUTO_UPDATE_STATE.UP_TO_DATE,
            availableVersion: null,
            progress: null,
            error: null,
          });
        }
        if (!manualPending || manualOutcomeHandled) return;
        manualOutcomeHandled = true;
        void showManualInfo('updater.upToDate.title', 'updater.upToDate.message');
      });

      updater.on('update-downloaded', (info) => {
        if (disposed || installing) return;
        const version = info?.version?.trim() || status.availableVersion || 'latest';
        downloadedVersion = version;
        lastProgressEmitAt = 0;
        lastProgressEmitPercent = -1;
        updateProgressBar(PC_APP_PROGRESS_BAR_CLEAR);
        setStatus({
          state: PC_APP_AUTO_UPDATE_STATE.DOWNLOADED,
          availableVersion: status.availableVersion ?? version,
          downloadedVersion: version,
          progress: null,
          error: null,
        });
        void promptRestartToUpdate(version);
      });

      updater.on('error', (err) => {
        logger.error?.('[pc-app auto-updater] Update error:', err);
        if (disposed) return;
        checkErrorEmitted = true;
        failUpdate(err);
        if (!manualPending || manualOutcomeHandled) return;
        manualOutcomeHandled = true;
        void showManualError(err);
      });
    }
    return updater;
  };

  const runCheck = async (manual: boolean): Promise<void> => {
    if (disposed || installing || downloadedVersion) return;
    const activeUpdater = ensureConfigured();
    if (!activeUpdater) return;
    if (manual) {
      manualPending = true;
    }
    if (activeCheck) {
      await activeCheck;
      return;
    }
    manualOutcomeHandled = false;
    checkErrorEmitted = false;
    if (!downloadedVersion && !installing) {
      setStatus({ state: PC_APP_AUTO_UPDATE_STATE.CHECKING, error: null });
    }
    activeCheck = (async () => {
      try {
        await activeUpdater.checkForUpdates();
      } catch (err) {
        logger.error?.('[pc-app auto-updater] checkForUpdates failed:', err);
        if (!disposed && !checkErrorEmitted) {
          failUpdate(err);
        }
        if (!disposed && manualPending && !manualOutcomeHandled) {
          manualOutcomeHandled = true;
          await showManualError(err);
        }
      } finally {
        activeCheck = null;
        manualPending = false;
        manualOutcomeHandled = false;
        checkErrorEmitted = false;
      }
    })();
    await activeCheck;
  };

  const unrefTimer = (handle: unknown): void => {
    if (handle && typeof handle === 'object' && 'unref' in handle && typeof (handle as { unref?: () => void }).unref === 'function') {
      (handle as { unref: () => void }).unref();
    }
  };

  const assertTrustedSender = (
    event: PcAppIpcInvokeEventLike,
    isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean,
  ): void => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted origin');
    }
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (!ipcMain.removeHandler) return;
    for (const channel of [
      PC_APP_UPDATER_CHANNELS.getStatus,
      PC_APP_UPDATER_CHANNELS.check,
      PC_APP_UPDATER_CHANNELS.download,
      PC_APP_UPDATER_CHANNELS.quitAndInstall,
    ]) {
      ipcMain.removeHandler(channel);
    }
    if (registeredIpc === ipcMain) {
      registeredIpc = null;
    }
  };

  const controller: PcAppAutoUpdaterController = {
    enabled,
    feedUrl,
    getStatus: snapshotStatus,
    start(): void {
      if (started || disposed) return;
      const activeUpdater = ensureConfigured();
      if (!activeUpdater) return;
      started = true;
      startupTimer = setTimeoutFn(() => {
        startupTimer = null;
        if (disposed || installing || downloadedVersion) return;
        void runCheck(false);
      }, startupDelayMs);
      unrefTimer(startupTimer);

      intervalTimer = setIntervalFn(() => {
        if (disposed || installing || downloadedVersion) return;
        void runCheck(false);
      }, checkIntervalMs);
      unrefTimer(intervalTimer);
    },
    async checkForUpdatesManual(): Promise<void> {
      if (disposed) return;
      if (!enabled) {
        await showManualInfo('updater.unavailable.title', 'updater.unavailable.message');
        return;
      }
      manualRequestSeq += 1;
      setStatus({});
      if (installing) {
        return;
      }
      if (downloadedVersion) {
        await promptRestartToUpdate(downloadedVersion);
        return;
      }
      await runCheck(true);
    },
    async checkForUpdates(): Promise<PcAppAutoUpdateStatus> {
      if (disposed || !enabled) return snapshotStatus();
      if (installing) return snapshotStatus();
      if (activeCheck) {
        await activeCheck;
        return snapshotStatus();
      }
      if (downloadedVersion && status.state !== PC_APP_AUTO_UPDATE_STATE.ERROR) {
        return snapshotStatus();
      }
      if (status.state === PC_APP_AUTO_UPDATE_STATE.ERROR && downloadedVersion) {
        downloadedVersion = null;
        setStatus({ downloadedVersion: null, error: null }, false);
      }
      await runCheck(false);
      return snapshotStatus();
    },
    async downloadUpdate(): Promise<PcAppAutoUpdateStatus> {
      if (disposed || !enabled) return snapshotStatus();
      manualRequestSeq += 1;
      setStatus({});
      if (downloadedVersion || installing) return snapshotStatus();
      const activeUpdater = ensureConfigured();
      if (!activeUpdater) return snapshotStatus();
      try {
        if (typeof activeUpdater.downloadUpdate === 'function') {
          await activeUpdater.downloadUpdate();
        } else if (
          status.state === PC_APP_AUTO_UPDATE_STATE.IDLE
          || status.state === PC_APP_AUTO_UPDATE_STATE.ERROR
          || status.state === PC_APP_AUTO_UPDATE_STATE.UP_TO_DATE
        ) {
          await runCheck(false);
        }
      } catch (err) {
        logger.error?.('[pc-app auto-updater] downloadUpdate failed:', err);
        if (!disposed) {
          failUpdate(err);
        }
      }
      return snapshotStatus();
    },
    quitAndInstall(): boolean {
      return triggerQuitAndInstall();
    },
    subscribe(listener: (nextStatus: PcAppAutoUpdateStatus) => void): () => void {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    registerIpc(ipcMain, isTrustedSender): void {
      if (registeredIpc === ipcMain) return;
      if (registeredIpc) {
        unregisterIpc(registeredIpc);
      }
      registeredIpc = ipcMain;
      ipcMain.handle(PC_APP_UPDATER_CHANNELS.getStatus, (event) => {
        assertTrustedSender(event, isTrustedSender);
        return snapshotStatus();
      });
      ipcMain.handle(PC_APP_UPDATER_CHANNELS.check, async (event) => {
        assertTrustedSender(event, isTrustedSender);
        return controller.checkForUpdates();
      });
      ipcMain.handle(PC_APP_UPDATER_CHANNELS.download, async (event) => {
        assertTrustedSender(event, isTrustedSender);
        return controller.downloadUpdate();
      });
      ipcMain.handle(PC_APP_UPDATER_CHANNELS.quitAndInstall, (event) => {
        assertTrustedSender(event, isTrustedSender);
        return triggerQuitAndInstall();
      });
    },
    unregisterIpc,
    dispose(): void {
      if (disposed) return;
      clearInstallDelayTimer();
      clearInstallTimeoutTimer();
      installing = false;
      updateProgressBar(PC_APP_PROGRESS_BAR_CLEAR);
      disposed = true;
      if (startupTimer !== null) {
        clearTimeoutFn(startupTimer);
        startupTimer = null;
      }
      if (intervalTimer !== null) {
        clearIntervalFn(intervalTimer);
        intervalTimer = null;
      }
      if (registeredIpc) {
        unregisterIpc(registeredIpc);
      }
      listeners.clear();
    },
  };

  return controller;
}
