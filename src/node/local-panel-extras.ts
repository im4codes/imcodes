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
  /** macOS only: direct readiness booleans from `--imcodes-readiness-v1` when already known. */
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
  const readiness = input.macosPermissionReadiness ?? null;
  const screenRecording: RemoteDesktopLocalPermissionState = readiness
    ? (readiness.screenRecording ? GRANTED : DENIED)
    : input.remoteDesktopEnabled
      ? GRANTED
      : input.screenRecordingRequired ? DENIED : UNKNOWN;
  // When remote desktop is active (capture ready) or readiness was explicitly inspected without Accessibility,
  // missing input means Accessibility is denied; only unprobed states remain unknown.
  const accessibility: RemoteDesktopLocalPermissionState = readiness
    ? (readiness.accessibility ? GRANTED : DENIED)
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
