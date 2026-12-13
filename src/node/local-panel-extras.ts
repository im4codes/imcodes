import { hostname } from 'node:os';
import {
  REMOTE_DESKTOP_LOCAL_PERMISSION_STATE,
  type RemoteDesktopLocalExtras,
  type RemoteDesktopLocalPermissionState,
} from '../../shared/remote-desktop-local-management.js';

export interface LocalPanelExtrasInput {
  platform: NodeJS.Platform;
  /** Remote desktop is up on this node: its worker is running with a full capture profile. */
  remoteDesktopEnabled: boolean;
  /**
   * macOS only: the remote-desktop worker is installed and answering but advertises no capture, which is exactly what a missing
   * Screen Recording permission looks like to the node.
   */
  screenRecordingRequired: boolean;
  /** The remote-desktop input adapter is advertised. */
  inputAvailable: boolean;
  /** macOS only: direct readiness booleans from `--imcodes-readiness-v1` when already known; `null` = explicitly unverified/unavailable, `undefined` = legacy caller fallback. */
  macosPermissionReadiness?: {
    screenRecording: boolean;
    accessibility: boolean;
  } | null;
  /** macOS only: live Full Disk Access state of `aiDesk.to by IM.codes.app`. */
  fullDiskAccess?: RemoteDesktopLocalPermissionState;
  /** macOS only: live Full Disk Access state of the daemon/node runtime (`node`). */
  daemonFullDiskAccess?: RemoteDesktopLocalPermissionState;
  hostName?: string;
}

/**
 * What the panel shows besides the connection list. Every answer comes from capability state, worker readiness, and cached
 * Full Disk Access probes; a permission whose state cannot yet be determined is `unknown`.
 * Windows and Linux have no such permissions, so they send none (the panel shows no permission strip).
 */
export function buildLocalPanelExtras(input: LocalPanelExtrasInput): RemoteDesktopLocalExtras {
  const out: RemoteDesktopLocalExtras = {};
  const name = (input.hostName ?? safeHostname()).trim();
  if (name) out.deviceName = name;
  if (input.platform !== 'darwin') return out;
  const { GRANTED, DENIED, UNKNOWN } = REMOTE_DESKTOP_LOCAL_PERMISSION_STATE;
  const readiness = input.macosPermissionReadiness;
  const screenRecording: RemoteDesktopLocalPermissionState = readiness
    ? (readiness.screenRecording ? GRANTED : DENIED)
    : readiness === null
      ? UNKNOWN
      : input.remoteDesktopEnabled
        ? GRANTED
        : input.screenRecordingRequired ? DENIED : UNKNOWN;
  // Explicit `null` means a production readiness check returned no trustworthy result: stay `unknown`
  // instead of inferring grant/deny from advertised remote-session capabilities. Only legacy callers
  // (`undefined`) retain capability inference.
  const accessibility: RemoteDesktopLocalPermissionState = readiness
    ? (readiness.accessibility ? GRANTED : DENIED)
    : readiness === null
      ? UNKNOWN
      : input.remoteDesktopEnabled
        ? (input.inputAvailable ? GRANTED : DENIED)
        : UNKNOWN;
  out.permissions = {
    screenRecording,
    accessibility,
    fullDiskAccess: input.fullDiskAccess ?? UNKNOWN,
  };
  if (input.daemonFullDiskAccess) {
    out.daemonFullDiskAccess = input.daemonFullDiskAccess;
  }
  return out;
}

function safeHostname(): string {
  try { return hostname(); } catch { return ''; }
}

export interface PendingSetupLocalExtrasProviderDeps {
  platform: NodeJS.Platform;
  readAppFullDiskAccess: () => Promise<RemoteDesktopLocalPermissionState>;
  readDaemonFullDiskAccess: () => Promise<RemoteDesktopLocalPermissionState>;
  readWorkerPermissions?: () => Promise<{ screenRecording: boolean; accessibility: boolean } | null>;
  now?: () => number;
  hostName?: string;
}

const PENDING_SETUP_PROBE_RETRY_MS = 4_000;
const PENDING_SETUP_PROBE_READY_TTL_MS = 30_000;

/**
 * Provides cached live macOS permission extras during `pending_setup` so `#permsCard`
 * works in the local setup panel before server enrollment completes.
 */
export function createPendingSetupLocalExtrasProvider(deps: PendingSetupLocalExtrasProviderDeps): {
  extras: () => RemoteDesktopLocalExtras;
  refresh: () => Promise<RemoteDesktopLocalExtras>;
  dispose: () => void;
} {
  const now = deps.now ?? Date.now;
  let disposed = false;
  let cached: {
    checkedAt: number;
    workerPermissions: { screenRecording: boolean; accessibility: boolean } | null;
    appFda: RemoteDesktopLocalPermissionState;
    daemonFda: RemoteDesktopLocalPermissionState;
  } | null = null;
  let inFlight: Promise<RemoteDesktopLocalExtras> | null = null;

  const buildCurrent = (): RemoteDesktopLocalExtras => buildLocalPanelExtras({
    platform: deps.platform,
    remoteDesktopEnabled: false,
    screenRecordingRequired: false,
    inputAvailable: false,
    macosPermissionReadiness: cached?.workerPermissions ?? null,
    fullDiskAccess: cached?.appFda ?? REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.UNKNOWN,
    daemonFullDiskAccess: cached?.daemonFda ?? REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.UNKNOWN,
    hostName: deps.hostName,
  });

  const refresh = async (): Promise<RemoteDesktopLocalExtras> => {
    if (deps.platform !== 'darwin' || disposed) return buildCurrent();
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const [workerPermissions, appFda, daemonFda] = await Promise.all([
        deps.readWorkerPermissions ? deps.readWorkerPermissions().catch(() => null) : Promise.resolve(null),
        deps.readAppFullDiskAccess().catch(() => REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.UNKNOWN),
        deps.readDaemonFullDiskAccess().catch(() => REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.UNKNOWN),
      ]);
      if (!disposed) {
        cached = {
          checkedAt: now(),
          workerPermissions,
          appFda,
          daemonFda,
        };
      }
      return buildCurrent();
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  if (deps.platform === 'darwin') {
    void refresh();
  }

  return {
    extras: () => {
      if (deps.platform === 'darwin' && !disposed) {
        const ttl = cached
          && cached.workerPermissions?.screenRecording
          && cached.workerPermissions?.accessibility
          && cached.appFda === REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.GRANTED
          && cached.daemonFda !== REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.DENIED
          ? PENDING_SETUP_PROBE_READY_TTL_MS
          : PENDING_SETUP_PROBE_RETRY_MS;
        if (!cached || now() - cached.checkedAt >= ttl) {
          void refresh();
        }
      }
      return buildCurrent();
    },
    refresh,
    dispose: () => {
      disposed = true;
    },
  };
}
