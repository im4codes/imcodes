import type { DaemonRemoteDesktop } from './remote-desktop-daemon.js';

/**
 * The daemon's remote-desktop host, if this platform has one.
 *
 * A tiny registry rather than a direct import: the capability advertisement
 * lives in `server-link.ts` and the message dispatch in `command-handler.ts`,
 * and neither should pull the native worker host — nor each other — into its
 * import graph. Only `lifecycle.ts` constructs the instance.
 */
let active: DaemonRemoteDesktop | null = null;

export function setDaemonRemoteDesktop(instance: DaemonRemoteDesktop | null): void {
  active = instance;
}

/** Capabilities to fold into `daemon.hello`; empty when unsupported. */
export function daemonRemoteDesktopCapabilities(): readonly string[] {
  return active?.capabilities() ?? [];
}

/** Tear the worker down and forget it (daemon shutdown). */
export function closeDaemonRemoteDesktop(): void {
  active?.close();
  active = null;
}

/** Re-check a signed worker at daemon hello/reconnect and idle edges. */
export async function refreshDaemonRemoteDesktop(): Promise<void> {
  await active?.refresh();
}

/** True when the daemon remote-desktop host has any active or tracked session. */
export function hasActiveDaemonRemoteDesktopConnections(): boolean {
  try {
    return active?.hasActiveConnections() ?? false;
  } catch {
    return true;
  }
}

/** Synchronously deny new RD PREPARE admissions across final upgrade commit when idle. */
export function tryAcquireDaemonRemoteDesktopUpgradeCommitFence(): (() => void) | null {
  if (!active) return () => {};
  try {
    const candidate = active as unknown as {
      hasActiveConnections?: () => boolean;
      tryAcquireUpgradeCommitFence?: () => (() => void) | null;
    };
    if (typeof candidate.tryAcquireUpgradeCommitFence === 'function') {
      return candidate.tryAcquireUpgradeCommitFence();
    }
    return candidate.hasActiveConnections?.() ? null : () => {};
  } catch {
    return null;
  }
}

/** Returns false when the message is not a remote-desktop message, or no host exists. */
export async function handleDaemonRemoteDesktopMessage(
  message: Record<string, unknown>,
): Promise<boolean> {
  return active ? active.handle(message) : false;
}
