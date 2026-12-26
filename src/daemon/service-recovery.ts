import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  probeProcessLiveness,
  readInstanceLockMetadata,
  type InstanceLockMetadata,
  type ProcessLiveness,
} from './instance-lock.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';

/**
 * Recovery for the one state systemd cannot resolve on its own.
 *
 * When the daemon's main process is reaped into `Z` but its `imcodes.service`
 * cgroup still holds residual processes, systemd keeps the unit `active` with a
 * non-zero `MainPID` and therefore never applies `Restart=`. The unit is dead in
 * every way that matters — no authority socket, no proof — yet nothing restarts
 * it. This module detects exactly that state and performs a single bounded
 * repair. Every branch requires positive proof; anything indeterminate returns
 * `none` so a healthy daemon is never torn down.
 */

/** Minimum spacing between repairs, so repeated invocations cannot become a storm. */
export const RECOVERY_MIN_INTERVAL_MS = 60_000;

/** Grace period between SIGTERM and SIGKILL for residual cgroup members. */
export const RESIDUAL_TERMINATION_GRACE_MS = 2_000;

export interface SystemdUnitView {
  activeState: string;
  subState: string;
  mainPid: number;
  result?: string;
  unitFileState?: string;
  /** Monotonic state-change timestamp from systemd (`StateChangeTimestampMonotonic`). */
  stateChangeTimestampMonotonic?: string;
  /** Monotonic timestamp of the last transition out of `inactive` (`InactiveExitTimestampMonotonic`). */
  inactiveExitTimestampMonotonic?: string;
  /** Monotonic timestamp of the last entry into `active` (`ActiveEnterTimestampMonotonic`). */
  activeEnterTimestampMonotonic?: string;
}

export interface ServiceRecoveryDeps {
  readUnit: () => SystemdUnitView | null;
  probeLiveness: (pid: number) => ProcessLiveness;
  /** True when the daemon authority socket accepts a connection. */
  authoritySocketReachable: () => Promise<boolean>;
  /** PIDs currently accounted to the exact `imcodes.service` cgroup. */
  /** Null means membership could not be proven and recovery must fail closed. */
  listCgroupPids: () => number[] | null;
  signalPid: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readLockMetadata: () => InstanceLockMetadata | null;
  removeLockArtifacts: () => void;
  /** Optional hook to clear systemd's failed/start-limit-hit state before restarting. */
  resetFailedUnit?: () => void;
  restartUnit: () => void;
  readRecoveryStamp: () => ServiceRecoveryStamp | null;
  writeRecoveryStamp: (stamp: ServiceRecoveryStamp) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  selfPid: number;
}

export type ServiceRecoveryOutcome =
  | { action: 'none'; reason: string }
  | {
    action: 'recovered';
    zombieMainPid: number;
    terminatedPids: number[];
    clearedLockArtifacts: boolean;
    restarted: true;
    recoveryReason?: 'false-active' | 'failed-unit';
    unitResult?: string;
  };

export interface ServiceRecoveryStamp {
  attemptedAt: number;
  pid: number;
  startToken: string;
}

const DISABLED_UNIT_FILE_STATES = new Set(['disabled', 'masked', 'masked-runtime']);
const FAILED_PENDING_PREFIX = 'failed:pending:';
const FAILED_PENDING_UNCONFIRMED_PREFIX = 'failed:pending-unconfirmed:';
const ACTIVE_OR_TRANSITION_STATES = new Set(['active', 'activating', 'reloading', 'deactivating']);

function isDisabledOrMasked(unit: SystemdUnitView): boolean {
  return unit.unitFileState !== undefined && DISABLED_UNIT_FILE_STATES.has(unit.unitFileState);
}

const MONOTONIC_TS_RE = /^\d+$/u;

function isMonotonicTs(value: string | undefined): value is string {
  return typeof value === 'string' && MONOTONIC_TS_RE.test(value);
}

function pendingTokenFor(unit: SystemdUnitView, prefix = FAILED_PENDING_PREFIX): string {
  if (prefix === FAILED_PENDING_UNCONFIRMED_PREFIX) {
    return `${prefix}${unit.stateChangeTimestampMonotonic ?? ''}:${unit.inactiveExitTimestampMonotonic ?? ''}:${unit.activeEnterTimestampMonotonic ?? ''}`;
  }
  return `${prefix}${unit.stateChangeTimestampMonotonic ?? ''}`;
}

function matchesPendingGeneration(unit: SystemdUnitView, previous: ServiceRecoveryStamp | null): boolean {
  if (!previous || previous.pid !== 0) return false;
  if (previous.startToken.startsWith(FAILED_PENDING_PREFIX)) {
    const expectedTs = previous.startToken.slice(FAILED_PENDING_PREFIX.length);
    // Strictly fail closed: without an exact matching monotonic state-change
    // timestamp from the post-reset generation, an `inactive` unit could be an
    // intentional manual start+stop and must NOT be restarted.
    return expectedTs.length > 0
      && typeof unit.stateChangeTimestampMonotonic === 'string'
      && unit.stateChangeTimestampMonotonic === expectedTs;
  }
  if (previous.startToken.startsWith(FAILED_PENDING_UNCONFIRMED_PREFIX)) {
    // `reset-failed` ran, then the user bus dropped before we could read the
    // post-reset timestamp. Retry once only when:
    //   1. unit is cleanly `inactive`/`dead`/`mainPid=0`/`result=success`,
    //   2. all three monotonic timestamps (state-change, inactive-exit, active-enter)
    //      are present and numeric both before reset and now,
    //   3. `StateChangeTimestampMonotonic` strictly advanced past the failed state,
    //   4. neither `InactiveExitTimestampMonotonic` nor `ActiveEnterTimestampMonotonic`
    //      moved (proving no manual `start`/`stop` generation occurred in between).
    const parts = previous.startToken.slice(FAILED_PENDING_UNCONFIRMED_PREFIX.length).split(':');
    if (parts.length !== 3) return false;
    const [preStateTs, preInactiveExitTs, preActiveEnterTs] = parts;
    if (!isMonotonicTs(preStateTs) || !isMonotonicTs(preInactiveExitTs) || !isMonotonicTs(preActiveEnterTs)) {
      return false;
    }
    if (!isMonotonicTs(unit.stateChangeTimestampMonotonic)
      || !isMonotonicTs(unit.inactiveExitTimestampMonotonic)
      || !isMonotonicTs(unit.activeEnterTimestampMonotonic)) {
      return false;
    }
    return unit.result === 'success'
      && BigInt(unit.stateChangeTimestampMonotonic) > BigInt(preStateTs)
      && unit.inactiveExitTimestampMonotonic === preInactiveExitTs
      && unit.activeEnterTimestampMonotonic === preActiveEnterTs;
  }
  return false;
}

/**
 * Detect and repair a falsely-active or failed (e.g. `start-limit-hit`) unit.
 *
 * Returns `none` for every state that is not provably recoverable, including
 * disabled/masked units, manual stops (`inactive`/`deactivating`), and any
 * state change observed after the async `authoritySocketReachable()` probe or
 * after `reset-failed`. Performs at most one `restartUnit()` call and never
 * polls for the unit to come back.
 */
export async function recoverFalseActiveDaemonService(
  deps: ServiceRecoveryDeps,
): Promise<ServiceRecoveryOutcome> {
  const unit = deps.readUnit();
  if (!unit) return { action: 'none', reason: 'unit-state-unavailable' };
  if (isDisabledOrMasked(unit)) {
    return { action: 'none', reason: `unit-disabled:${unit.unitFileState}` };
  }

  const previous = deps.readRecoveryStamp();
  const isPendingFailedRetry = unit.activeState === 'inactive'
    && unit.subState === 'dead'
    && unit.mainPid === 0
    && matchesPendingGeneration(unit, previous);

  if (unit.activeState === 'failed' || isPendingFailedRetry) {
    // systemd stops retrying after StartLimitBurst (e.g. Result=start-limit-hit)
    // and leaves the unit `failed` indefinitely. Unlike ordinary `inactive`/
    // `deactivating` (an intentional stop), `failed` — or a prior recovery whose
    // `reset-failed` ran before a transient `restart`/bus failure — must be
    // retried under cooldown, enablement, and authority-socket safety checks.
    if (previous && deps.now() - previous.attemptedAt < RECOVERY_MIN_INTERVAL_MS) {
      return { action: 'none', reason: 'recovery-attempted-recently' };
    }
    if (await deps.authoritySocketReachable()) {
      return { action: 'none', reason: 'authority-socket-reachable' };
    }
    // Re-read after the async socket probe so a manual stop/disable that landed
    // during probing is never overridden.
    const refreshed = deps.readUnit();
    if (!refreshed) return { action: 'none', reason: 'unit-state-unavailable' };
    if (isDisabledOrMasked(refreshed)) {
      return { action: 'none', reason: `unit-disabled:${refreshed.unitFileState}` };
    }
    const stillEligible = refreshed.activeState === 'failed'
      || (isPendingFailedRetry
        && refreshed.activeState === 'inactive'
        && refreshed.subState === 'dead'
        && refreshed.mainPid === 0
        && matchesPendingGeneration(refreshed, previous));
    if (!stillEligible) {
      return { action: 'none', reason: `unit-state-changed:${refreshed.activeState}` };
    }
    const unitResult = refreshed.result?.trim() || refreshed.subState?.trim() || 'unknown';
    const attemptedAt = deps.now();
    // Persist unconfirmed marker BEFORE reset-failed so a bus outage right after
    // reset-failed (before post-reset readUnit succeeds) can still converge.
    deps.writeRecoveryStamp({
      attemptedAt,
      pid: 0,
      startToken: refreshed.activeState === 'failed'
        ? pendingTokenFor(refreshed, FAILED_PENDING_UNCONFIRMED_PREFIX)
        : pendingTokenFor(refreshed, FAILED_PENDING_PREFIX),
    });
    try {
      if (refreshed.activeState === 'failed' && deps.resetFailedUnit) {
        deps.resetFailedUnit();
        const afterReset = deps.readUnit();
        if (!afterReset) {
          // User bus became unavailable immediately after reset-failed; keep the
          // unconfirmed sentinel and do NOT blindly call restartUnit().
          return { action: 'none', reason: 'restart-failed' };
        }
        if (isDisabledOrMasked(afterReset)) {
          deps.writeRecoveryStamp({ attemptedAt, pid: 0, startToken: `failed:disabled:${afterReset.unitFileState}` });
          return { action: 'none', reason: `unit-disabled:${afterReset.unitFileState}` };
        }
        if (ACTIVE_OR_TRANSITION_STATES.has(afterReset.activeState)) {
          // Service is already starting/running (e.g. manual start won the race).
          deps.writeRecoveryStamp({ attemptedAt, pid: 0, startToken: `failed:state:${afterReset.activeState}` });
          return { action: 'none', reason: `unit-state-changed:${afterReset.activeState}` };
        }
        if (afterReset.activeState === 'inactive' && afterReset.stateChangeTimestampMonotonic) {
          deps.writeRecoveryStamp({ attemptedAt, pid: 0, startToken: pendingTokenFor(afterReset) });
        }
      }
      deps.restartUnit();
    } catch {
      return { action: 'none', reason: 'restart-failed' };
    }
    deps.writeRecoveryStamp({ attemptedAt, pid: 0, startToken: `failed:${unitResult}` });
    return {
      action: 'recovered',
      zombieMainPid: 0,
      terminatedPids: [],
      clearedLockArtifacts: false,
      restarted: true,
      recoveryReason: 'failed-unit',
      ...(refreshed.result ? { unitResult: refreshed.result } : {}),
    };
  }
  if (unit.activeState !== 'active') {
    // Respect intentional stops (`inactive`/`deactivating`) and in-progress transitions.
    return { action: 'none', reason: `unit-not-active:${unit.activeState}` };
  }
  if (!Number.isSafeInteger(unit.mainPid) || unit.mainPid <= 0) {
    return { action: 'none', reason: 'unit-has-no-main-pid' };
  }

  const liveness = deps.probeLiveness(unit.mainPid);
  if (liveness.status !== 'reclaimable' || liveness.reason !== 'reaped') {
    // Only a positively reaped main process qualifies. `alive` is healthy and
    // `unknown` is indeterminate; both must be left alone.
    const detail = liveness.status === 'unknown' ? `unknown:${liveness.reason}` : liveness.status;
    return { action: 'none', reason: `main-pid-not-reaped:${detail}` };
  }

  if (previous?.pid === unit.mainPid && previous.startToken === liveness.startToken) {
    // A failed restart must not make the timer attack the same zombie forever.
    // The next genuine daemon incarnation has a different PID or start token.
    return { action: 'none', reason: 'recovery-already-attempted-for-owner' };
  }
  if (previous && deps.now() - previous.attemptedAt < RECOVERY_MIN_INTERVAL_MS) {
    return { action: 'none', reason: 'recovery-attempted-recently' };
  }

  if (await deps.authoritySocketReachable()) {
    // Something is still serving daemon authority; tearing the cgroup down here
    // would kill a working daemon.
    return { action: 'none', reason: 'authority-socket-reachable' };
  }
  // Re-verify unit state and owner after the async socket probe.
  const refreshed = deps.readUnit();
  if (!refreshed) return { action: 'none', reason: 'unit-state-unavailable' };
  if (isDisabledOrMasked(refreshed)) {
    return { action: 'none', reason: `unit-disabled:${refreshed.unitFileState}` };
  }
  if (refreshed.activeState !== 'active' || refreshed.mainPid !== unit.mainPid) {
    return { action: 'none', reason: `unit-state-changed:${refreshed.activeState}` };
  }

  // Terminate only the exact residual members of this unit's cgroup, never this
  // process and never the already-reaped main PID (signals to a zombie are lost).
  const members = deps.listCgroupPids();
  if (members === null) return { action: 'none', reason: 'cgroup-members-unavailable' };
  const residual = members
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
    .filter((pid) => pid !== deps.selfPid && pid !== unit.mainPid);

  for (const pid of residual) deps.signalPid(pid, 'SIGTERM');
  if (residual.length > 0) await deps.sleep(RESIDUAL_TERMINATION_GRACE_MS);
  const survivors = residual.filter((pid) => deps.probeLiveness(pid).status === 'alive');
  for (const pid of survivors) deps.signalPid(pid, 'SIGKILL');

  // Clear lock/PID metadata only when it still names the exact reaped owner.
  const recorded = deps.readLockMetadata();
  const clearedLockArtifacts = recorded !== null
    && recorded.pid === unit.mainPid
    && recorded.startToken === liveness.startToken;
  if (clearedLockArtifacts) deps.removeLockArtifacts();

  deps.writeRecoveryStamp({
    attemptedAt: deps.now(),
    pid: unit.mainPid,
    startToken: liveness.startToken,
  });
  deps.restartUnit();
  return {
    action: 'recovered',
    zombieMainPid: unit.mainPid,
    terminatedPids: residual,
    clearedLockArtifacts,
    restarted: true,
  };
}

const RECOVERY_STAMP_PATH = join(resolveImcodesHome(), 'daemon.recovery-stamp');

export function readRecoveryStamp(path = RECOVERY_STAMP_PATH): ServiceRecoveryStamp | null {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (/^\d+$/.test(raw)) {
      const attemptedAt = Number.parseInt(raw, 10);
      return Number.isSafeInteger(attemptedAt) && attemptedAt > 0
        ? { attemptedAt, pid: 0, startToken: '' }
        : null;
    }
    const parsed = JSON.parse(raw) as Partial<ServiceRecoveryStamp>;
    const validFailedSentinel = parsed.pid === 0
      && typeof parsed.startToken === 'string' && parsed.startToken.startsWith('failed:');
    const validOwner = Number.isSafeInteger(parsed.pid) && Number(parsed.pid) > 0
      && typeof parsed.startToken === 'string' && parsed.startToken.length > 0;
    return Number.isSafeInteger(parsed.attemptedAt) && Number(parsed.attemptedAt) > 0
      && (validOwner || validFailedSentinel)
      ? parsed as ServiceRecoveryStamp
      : null;
  } catch {
    return null;
  }
}

export function writeRecoveryStamp(stamp: ServiceRecoveryStamp, path = RECOVERY_STAMP_PATH): void {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(stamp)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporaryPath, path);
  } catch {
    try { unlinkSync(temporaryPath); } catch { /* already absent */ }
  }
}

export function removeInstanceLockArtifacts(
  metadataPath = join(resolveImcodesHome(), 'daemon.lock.json'),
  pidPath = join(resolveImcodesHome(), 'daemon.pid'),
  socketPath = join(resolveImcodesHome(), 'daemon.sock'),
): void {
  for (const path of [socketPath, metadataPath, pidPath]) {
    try { unlinkSync(path); } catch { /* already absent */ }
  }
}

export { readInstanceLockMetadata, probeProcessLiveness };
