/**
 * Canonical PC App auto-updater state constants, IPC channel names, and shared status types.
 * Single source of truth for `web/` (direct TS import) and `apps/pc-app/` (compiled JSON/TS loader).
 */
export const PC_APP_AUTO_UPDATE_STATE = Object.freeze({
  IDLE: 'idle',
  CHECKING: 'checking',
  AVAILABLE: 'available',
  DOWNLOADING: 'downloading',
  DOWNLOADED: 'downloaded',
  INSTALLING: 'installing',
  UP_TO_DATE: 'up_to_date',
  ERROR: 'error',
  UNAVAILABLE: 'unavailable',
} as const);

export type PcAppAutoUpdateState =
  (typeof PC_APP_AUTO_UPDATE_STATE)[keyof typeof PC_APP_AUTO_UPDATE_STATE];

export const PC_APP_AUTO_UPDATE_STATE_VALUES: readonly PcAppAutoUpdateState[] = Object.freeze(
  Object.values(PC_APP_AUTO_UPDATE_STATE),
);

export const PC_APP_UPDATER_CHANNELS = Object.freeze({
  getStatus: 'imcodes:pc-updater:get-status',
  check: 'imcodes:pc-updater:check',
  download: 'imcodes:pc-updater:download',
  quitAndInstall: 'imcodes:pc-updater:quit-and-install',
  event: 'imcodes:pc-updater:event',
} as const);

/** Short delay before `quitAndInstall()` so the renderer can paint the `installing` banner. */
export const PC_APP_INSTALLING_RENDER_DELAY_MS = 800;

/** Electron `BrowserWindow.setProgressBar` value for indeterminate progress (> 1). */
export const PC_APP_PROGRESS_BAR_INDETERMINATE = 2;

/** Electron `BrowserWindow.setProgressBar` value to clear/hide the taskbar/Dock bar (< 0). */
export const PC_APP_PROGRESS_BAR_CLEAR = -1;

export interface PcAppAutoUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface PcAppAutoUpdateStatus {
  enabled: boolean;
  currentVersion: string;
  state: PcAppAutoUpdateState;
  availableVersion: string | null;
  downloadedVersion: string | null;
  progress: PcAppAutoUpdateProgress | null;
  error: string | null;
  /** Incremented when the user explicitly initiates an update check or download so dismissed banners re-surface. */
  manualRequestSeq?: number;
}
