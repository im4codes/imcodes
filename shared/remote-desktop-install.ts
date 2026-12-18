/**
 * Remote-desktop worker installation on a normal (FULL) daemon.
 *
 * A controlled node release stages the native worker through the atomic
 * self-upgrade script, but the first-install executable is intentionally a
 * single file and may need to fetch its same-version sidecars. A normal daemon
 * installed from npm has the same on-demand need. These types carry that request
 * and its outcome; the signalling protocol in `remote-desktop.ts` is untouched.
 */

/**
 * Advertised by a daemon that could serve remote control but has no worker
 * installed yet. It is deliberately distinct from `REMOTE_DESKTOP_CAPABILITY`,
 * which means "ready now": the UI needs to tell "this machine cannot do remote
 * control" apart from "this machine needs one download first".
 */
export const REMOTE_DESKTOP_INSTALLABLE_CAPABILITY = 'remote.desktop.windows.installable.v1' as const;

/**
 * The same meaning for macOS, under its own name.
 *
 * Not the constant above: that one's wire value says `windows`, and a macOS
 * node advertising it would be lying to every consumer that reads the string
 * rather than the symbol. The two installs are also not the same operation --
 * Windows repairs itself by re-running the whole self-upgrade and restarting,
 * while macOS publishes a component set into a store with rollback and a
 * last-known-good selector, without replacing the running executable.
 */
export const REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY = 'remote.desktop.macos.installable.v1' as const;

/**
 * Advertised while a controlled node is actively configuring, installing, or
 * repairing remote desktop components (e.g. headless Linux desktop provisioning,
 * macOS component install, or missing-worker repair). Distinct from `installable`
 * so the UI shows "Configuring remote desktop…" instead of a clickable retry button.
 */
export const REMOTE_DESKTOP_CONFIGURING_CAPABILITY = 'remote.desktop.configuring.v1' as const;

/**
 * Linux: advertised when remote desktop is installable but passwordless sudo
 * (or root execution) is unavailable, signalling that manual operator elevation
 * is required to install system packages.
 */
export const REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY = 'remote.desktop.linux.sudo_required.v1' as const;

export const LINUX_DESKTOP_MANUAL_INSTALL_COMMANDS = {
  ubuntu: 'sudo apt-get update && sudo apt-get install -y xvfb x11-utils x11-xserver-utils xauth dbus dbus-x11 at-spi2-core libatk-adaptor gir1.2-atspi-2.0 xdotool libx11-6 libxext6 libxtst6 libxfixes3 libxrandr2 xfce4 mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget ca-certificates xfce4-whiskermenu-plugin fonts-noto-core fonts-noto-color-emoji',
  centos: 'sudo dnf install -y epel-release && sudo dnf install -y xorg-x11-server-Xvfb xorg-x11-xauth xorg-x11-utils dbus-x11 at-spi2-core at-spi2-atk xdotool xfce4-session xfwm4 xfce4-panel xfdesktop xfce4-terminal thunar mousepad ristretto xarchiver xfce4-taskmanager xfce4-screenshooter unzip zip curl wget',
} as const;

/**
 * Browser → node: ask the machine to put its permission dialog on screen.
 *
 * Separate from the install request because it asks for something different:
 * the components are already there, and what is missing is a grant only the
 * person sitting at that Mac can give. macOS will not let a background service
 * grant itself screen recording, and it will not show the dialog unless a
 * responsible, signed application asks for it -- so the node cannot simply
 * "enable" this, and the browser cannot do anything except ask the machine to
 * ask.
 *
 * Like the install request it carries no fields. There is exactly one thing to
 * request, and a parameterised version would be a way to make a controlled
 * node launch something chosen elsewhere.
 */
export const REMOTE_DESKTOP_PERMISSION_MSG = {
  /** Browser → node: request the local TCC prompt. */
  REQUEST: 'remote_desktop.permission_request',
} as const;

export const REMOTE_DESKTOP_INSTALL_MSG = {
  /** Browser → daemon: fetch and install the worker bundle. */
  REQUEST: 'remote_desktop.worker_install',
  /** Daemon → browsers: current installation state. */
  STATE: 'remote_desktop.worker_install_state',
} as const;

export const REMOTE_DESKTOP_INSTALL_STATE = {
  /** This host cannot run the worker (not Windows x64, or the feature is off). */
  UNSUPPORTED: 'unsupported',
  /** Supported, no worker installed yet. */
  MISSING: 'missing',
  DOWNLOADING: 'downloading',
  INSTALLED: 'installed',
  FAILED: 'failed',
} as const;

export type RemoteDesktopInstallState =
  (typeof REMOTE_DESKTOP_INSTALL_STATE)[keyof typeof REMOTE_DESKTOP_INSTALL_STATE];

export const REMOTE_DESKTOP_INSTALL_ERROR = {
  UNSUPPORTED_PLATFORM: 'unsupported_platform',
  /** The daemon is not bound to a server, so it has nothing to download from. */
  NOT_BOUND: 'not_bound',
  DOWNLOAD_FAILED: 'download_failed',
  /** Downloaded, but the bundle did not match its pinned signature/manifest. */
  VERIFICATION_FAILED: 'verification_failed',
  /** The server has no worker build for this platform yet. */
  NOT_AVAILABLE: 'not_available',
} as const;

export type RemoteDesktopInstallError =
  (typeof REMOTE_DESKTOP_INSTALL_ERROR)[keyof typeof REMOTE_DESKTOP_INSTALL_ERROR];

export interface RemoteDesktopInstallStateMessage {
  type: typeof REMOTE_DESKTOP_INSTALL_MSG.STATE;
  state: RemoteDesktopInstallState;
  error?: RemoteDesktopInstallError;
}

const INSTALL_STATES = new Set<string>(Object.values(REMOTE_DESKTOP_INSTALL_STATE));
const INSTALL_ERRORS = new Set<string>(Object.values(REMOTE_DESKTOP_INSTALL_ERROR));

export function isRemoteDesktopInstallState(value: unknown): value is RemoteDesktopInstallState {
  return typeof value === 'string' && INSTALL_STATES.has(value);
}

/**
 * Validate a daemon-reported installation state before it is relayed onward.
 * Unknown states and free-form error strings are rejected rather than passed
 * through, so the browser only ever renders values it has translations for.
 */
export function validateRemoteDesktopInstallStateMessage(
  value: unknown,
): RemoteDesktopInstallStateMessage | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  if (message.type !== REMOTE_DESKTOP_INSTALL_MSG.STATE) return null;
  if (!isRemoteDesktopInstallState(message.state)) return null;
  if (message.error !== undefined
    && (typeof message.error !== 'string' || !INSTALL_ERRORS.has(message.error))) return null;
  return {
    type: REMOTE_DESKTOP_INSTALL_MSG.STATE,
    state: message.state,
    ...(message.error ? { error: message.error as RemoteDesktopInstallError } : {}),
  };
}
