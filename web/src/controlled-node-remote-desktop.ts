import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
} from '@shared/remote-desktop-install.js';
import {
  CONTROLLED_NODE_UPGRADE_STATUS,
  DAEMON_UPGRADE_LIFECYCLE_STATUS,
  isWithinControlledNodeReconnectWindow,
} from '@shared/daemon-upgrade.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_PHASE,
  pickLatestControlledNodeWorkerRefresh,
} from '@shared/controlled-node-worker-refresh.js';
import type { MachineListItem } from './api/machines.js';
import {
  REMOTE_DESKTOP_WEB_READINESS,
  resolveRemoteDesktopWebReadiness,
} from './remote-desktop-profile.js';

/**
 * What a controlled node still needs before it can serve remote desktop.
 * Shared by the machine list and by a daemon's own remote-desktop button,
 * which steers to the node on the same computer.
 */

export function machineAccessRole(machine: MachineListItem): 'owner' | 'viewer' | 'participant' {
  // The field is optional on the wire so a newly upgraded Web remains usable
  // with an older Server, whose machine list was owner-only.
  return machine.accessRole ?? 'owner';
}

/**
 * The machine has its components and is waiting on the one grant only a person
 * at it can give. Distinct from "cannot do remote desktop": the two need
 * opposite things from the operator.
 */
export function needsRemoteDesktopPermission(machine: MachineListItem): boolean {
  if (!machine.online || !machine.execEnabled || machineAccessRole(machine) !== 'owner') return false;
  const readiness = resolveRemoteDesktopWebReadiness(machine.capabilities);
  // Either permission missing: a Mac is not opened until both are granted.
  return readiness.kind === REMOTE_DESKTOP_WEB_READINESS.SCREEN_RECORDING_REQUIRED
    || readiness.accessibilityReady === false;
}

export function canInstallRemoteDesktopWorker(machine: MachineListItem): boolean {
  return machineAccessRole(machine) === 'owner'
    && machine.online
    && !machine.updateAvailable
    // Either platform's "needs one download first" signal. They are separate
    // wire values because the Windows one says `windows` in its name and the
    // two installs are different operations, but to this button they mean the
    // same thing.
    && (Boolean(machine.capabilities?.includes(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY))
      || Boolean(machine.capabilities?.includes(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY)))
    && !machine.capabilities?.includes(REMOTE_DESKTOP_CAPABILITY);
}

export type ControlledNodeWorkerRefreshState = NonNullable<MachineListItem['workerRefresh']>;

export interface ControlledNodeUpgradingOptions {
  nowMs?: number;
  pushedWorkerRefresh?: ControlledNodeWorkerRefreshState | null;
  serverUpgrade?: {
    status?: string | null;
    updatedAt?: number | null;
  } | null;
}

const NON_ACTIVE_UPGRADE_STATUSES = new Set<string>([
  CONTROLLED_NODE_UPGRADE_STATUS.CURRENT,
  CONTROLLED_NODE_UPGRADE_STATUS.AVAILABLE,
  CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
  CONTROLLED_NODE_UPGRADE_STATUS.FAILED,
  DAEMON_UPGRADE_LIFECYCLE_STATUS.PENDING_OFFLINE,
  DAEMON_UPGRADE_LIFECYCLE_STATUS.TERMINAL_BLOCKED,
  DAEMON_UPGRADE_LIFECYCLE_STATUS.SUPERSEDED,
]);

/**
 * Pick the newer worker-refresh record by `recordedAt` across a machine-list
 * snapshot and an in-memory push event cache (terminal states win ties).
 */
export function resolveControlledNodeWorkerRefresh(
  listed?: ControlledNodeWorkerRefreshState | null,
  pushed?: ControlledNodeWorkerRefreshState | null,
): ControlledNodeWorkerRefreshState | undefined {
  return pickLatestControlledNodeWorkerRefresh(pushed, listed);
}

/**
 * True only while an upgrade or worker refresh is actively in progress within
 * the bounded reconnect window — never indefinitely from stale DB/push flags.
 */
export function isControlledNodeUpgrading(
  machine: MachineListItem,
  options?: ControlledNodeUpgradingOptions,
): boolean {
  const nowMs = options?.nowMs ?? Date.now();
  const effectiveWorkerRefresh = resolveControlledNodeWorkerRefresh(
    machine.workerRefresh,
    options?.pushedWorkerRefresh,
  );
  if (
    effectiveWorkerRefresh?.phase === CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED
    && isWithinControlledNodeReconnectWindow(effectiveWorkerRefresh.recordedAt, nowMs)
  ) {
    return true;
  }
  if (machine.upgradeStatus !== CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING) {
    return false;
  }
  const serverStatus = options?.serverUpgrade?.status ?? machine.upgrade?.status;
  const serverUpdatedAt = options?.serverUpgrade?.updatedAt ?? machine.upgrade?.updatedAt;
  const lastSeenMs = machine.lastSeenMs;
  if (
    typeof serverStatus === 'string'
    && NON_ACTIVE_UPGRADE_STATUSES.has(serverStatus)
    && (
      typeof lastSeenMs !== 'number'
      || !Number.isFinite(lastSeenMs)
      || (typeof serverUpdatedAt === 'number' && Number.isFinite(serverUpdatedAt) && serverUpdatedAt >= lastSeenMs)
    )
  ) {
    return false;
  }
  if (machine.online) {
    return true;
  }
  const activeServerUpdatedAt = typeof serverUpdatedAt === 'number'
    && Number.isFinite(serverUpdatedAt)
    && serverUpdatedAt > 0
    && (typeof serverStatus !== 'string' || !NON_ACTIVE_UPGRADE_STATUSES.has(serverStatus))
    ? serverUpdatedAt
    : undefined;
  const observedAt = typeof lastSeenMs === 'number' && Number.isFinite(lastSeenMs) && lastSeenMs > 0
    ? (activeServerUpdatedAt !== undefined ? Math.max(lastSeenMs, activeServerUpdatedAt) : lastSeenMs)
    : activeServerUpdatedAt;
  return isWithinControlledNodeReconnectWindow(observedAt, nowMs);
}

/** True when an offline node should display transient upgrade/restart reconnection instead of plain offline. */
export function isControlledNodeUpgradingRestart(
  machine: MachineListItem,
  options?: ControlledNodeUpgradingOptions,
): boolean {
  return !machine.online && isControlledNodeUpgrading(machine, options);
}
