import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RECOVERY_MIN_INTERVAL_MS,
  readRecoveryStamp,
  recoverFalseActiveDaemonService,
  writeRecoveryStamp,
  type ServiceRecoveryStamp,
  type ServiceRecoveryDeps,
  type SystemdUnitView,
} from '../../src/daemon/service-recovery.js';
import { linuxProcStatLiveness, type ProcessLiveness } from '../../src/daemon/instance-lock.js';
import type { InstanceLockMetadata } from '../../src/daemon/instance-lock.js';

function procStat(state: string, startTicks: string): string {
  const tail = ['1', '2411', '2411', '0', '-1', '4194560', '0', '0', '0', '0',
    '12', '4', '0', '0', '20', '0', '1', '0', startTicks, '0', '0'];
  return `2411 (imcodes) ${state} ${tail.join(' ')}\n`;
}

const ZOMBIE: ProcessLiveness = linuxProcStatLiveness(procStat('Z', '45316174'));
const LIVE: ProcessLiveness = linuxProcStatLiveness(procStat('S', '45316174'));

interface Harness {
  deps: ServiceRecoveryDeps;
  signals: Array<{ pid: number; signal: string }>;
  restarts: number;
  removedLock: number;
  stamp: { value: ServiceRecoveryStamp | null };
}

function harness(overrides: {
  unit?: SystemdUnitView | null;
  liveness?: Record<number, ProcessLiveness>;
  socketReachable?: boolean;
  cgroupPids?: number[] | null;
  lock?: InstanceLockMetadata | null;
  recoveryStamp?: ServiceRecoveryStamp | null;
  now?: number;
} = {}): Harness {
  const signals: Array<{ pid: number; signal: string }> = [];
  const state = { restarts: 0, removedLock: 0 };
  const stamp = { value: overrides.recoveryStamp ?? null };
  const liveness = overrides.liveness ?? { 1483961: ZOMBIE };
  const killed = new Set<number>();

  const deps: ServiceRecoveryDeps = {
    readUnit: () => (overrides.unit === undefined
      ? { activeState: 'active', subState: 'running', mainPid: 1483961 }
      : overrides.unit),
    probeLiveness: (pid) => {
      if (killed.has(pid)) return { status: 'reclaimable', reason: 'absent' };
      return liveness[pid] ?? { status: 'reclaimable', reason: 'absent' };
    },
    authoritySocketReachable: async () => overrides.socketReachable ?? false,
    listCgroupPids: () => overrides.cgroupPids === undefined ? [] : overrides.cgroupPids,
    signalPid: (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === 'SIGKILL') killed.add(pid);
    },
    readLockMetadata: () => (overrides.lock === undefined
      ? {
        version: 1, pid: 1483961, startToken: 'linux:45316174', acquiredAt: 1,
        socketPath: '/tmp/daemon.sock', sessionIds: [], residualResources: [],
      }
      : overrides.lock),
    removeLockArtifacts: () => { state.removedLock += 1; },
    restartUnit: () => { state.restarts += 1; },
    readRecoveryStamp: () => stamp.value,
    writeRecoveryStamp: (value) => { stamp.value = value; },
    now: () => overrides.now ?? 10_000_000,
    sleep: async () => { /* deterministic: no real waiting in tests */ },
    selfPid: 99_999,
  };
  return { deps, signals, get restarts() { return state.restarts; }, get removedLock() { return state.removedLock; }, stamp } as Harness;
}

describe('false-active daemon service recovery', () => {
  it('recovers the exact zombie-MainPID + residual-cgroup state exactly once', async () => {
    // systemd reports the unit active with a non-zero MainPID, but that PID is a
    // zombie and nothing answers on the authority socket, so Restart= never fires.
    const h = harness({ cgroupPids: [1483961, 1484002, 1484003, 99_999] });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toMatchObject({
      action: 'recovered', zombieMainPid: 1483961, clearedLockArtifacts: true, restarted: true,
    });
    // Neither this process nor the unsignalable zombie may be targeted.
    expect(outcome.action === 'recovered' && outcome.terminatedPids).toEqual([1484002, 1484003]);
    expect(h.signals.filter((s) => s.pid === 99_999)).toHaveLength(0);
    expect(h.signals.filter((s) => s.pid === 1483961)).toHaveLength(0);
    expect(h.restarts).toBe(1);
    expect(h.removedLock).toBe(1);
  });

  it('escalates to SIGKILL only for residual processes that survive SIGTERM', async () => {
    const h = harness({
      cgroupPids: [1484002, 1484003],
      liveness: { 1483961: ZOMBIE, 1484002: LIVE, 1484003: { status: 'reclaimable', reason: 'absent' } },
    });
    await recoverFalseActiveDaemonService(h.deps);

    expect(h.signals).toEqual([
      { pid: 1484002, signal: 'SIGTERM' },
      { pid: 1484003, signal: 'SIGTERM' },
      { pid: 1484002, signal: 'SIGKILL' },
    ]);
  });

  it('leaves a healthy daemon completely alone', async () => {
    const h = harness({ liveness: { 1483961: LIVE }, cgroupPids: [1484002] });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toEqual({ action: 'none', reason: 'main-pid-not-reaped:alive' });
    expect(h.signals).toEqual([]);
    expect(h.restarts).toBe(0);
    expect(h.removedLock).toBe(0);
  });

  it('never tears down a unit whose authority socket still answers', async () => {
    // A reachable socket proves a daemon is serving, whatever the main PID looks like.
    const h = harness({ socketReachable: true, cgroupPids: [1484002] });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toEqual({ action: 'none', reason: 'authority-socket-reachable' });
    expect(h.signals).toEqual([]);
    expect(h.restarts).toBe(0);
  });

  it('defers to systemd when the main process is simply gone, not reaped', async () => {
    // An absent MainPID is a state systemd itself notices and acts on. Only the
    // reaped-in-place case wedges it, so only that case is ours to repair.
    const h = harness({ liveness: { 1483961: { status: 'reclaimable', reason: 'absent' } }, cgroupPids: [1484002] });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toEqual({ action: 'none', reason: 'main-pid-not-reaped:reclaimable' });
    expect(h.signals).toEqual([]);
    expect(h.restarts).toBe(0);
  });

  it('fails closed when main-process liveness is indeterminate', async () => {
    const h = harness({ liveness: { 1483961: { status: 'unknown', reason: 'proc-stat-unreadable:EACCES' } } });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toEqual({ action: 'none', reason: 'main-pid-not-reaped:unknown:proc-stat-unreadable:EACCES' });
    expect(h.restarts).toBe(0);
  });

  it('leaves intentional stop and non-failed inactive states untouched', async () => {
    for (const activeState of ['inactive', 'deactivating', 'activating']) {
      const h = harness({ unit: { activeState, subState: 'dead', mainPid: 1483961 } });
      const outcome = await recoverFalseActiveDaemonService(h.deps);
      expect(outcome).toEqual({ action: 'none', reason: `unit-not-active:${activeState}` });
      expect(h.restarts).toBe(0);
    }
  });

  it('recovers a failed (start-limit-hit) unit by resetting failed state before restarting, with cooldown and socket guard', async () => {
    const order: string[] = [];
    const h = harness({
      unit: { activeState: 'failed', subState: 'failed', mainPid: 0, result: 'start-limit-hit' },
    });
    h.deps.resetFailedUnit = () => { order.push('reset-failed'); };
    const origRestart = h.deps.restartUnit;
    h.deps.restartUnit = () => { order.push('restart'); origRestart(); };

    const outcome = await recoverFalseActiveDaemonService(h.deps);
    expect(outcome).toEqual({
      action: 'recovered',
      zombieMainPid: 0,
      terminatedPids: [],
      clearedLockArtifacts: false,
      restarted: true,
      recoveryReason: 'failed-unit',
      unitResult: 'start-limit-hit',
    });
    expect(order).toEqual(['reset-failed', 'restart']);
    expect(h.stamp.value).toMatchObject({ pid: 0, startToken: 'failed:start-limit-hit' });

    // Cooldown prevents restart storm on repeated timer ticks.
    h.deps.now = () => 10_000_000 + RECOVERY_MIN_INTERVAL_MS - 1;
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({
      action: 'none',
      reason: 'recovery-attempted-recently',
    });
    expect(h.restarts).toBe(1);

    // Authority socket reachable blocks restart even after cooldown elapses.
    h.deps.now = () => 10_000_000 + RECOVERY_MIN_INTERVAL_MS + 1;
    h.deps.authoritySocketReachable = async () => true;
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({
      action: 'none',
      reason: 'authority-socket-reachable',
    });
    expect(h.restarts).toBe(1);
  });

  it('never recovers a disabled or masked failed unit, nor one manually stopped during socket probing', async () => {
    for (const unitFileState of ['disabled', 'masked', 'masked-runtime']) {
      const h = harness({
        unit: { activeState: 'failed', subState: 'failed', mainPid: 0, result: 'start-limit-hit', unitFileState },
      });
      expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({
        action: 'none',
        reason: `unit-disabled:${unitFileState}`,
      });
      expect(h.restarts).toBe(0);
      expect(h.stamp.value).toBeNull();
    }

    // Manual stop lands during async authoritySocketReachable() probe.
    let reads = 0;
    const race = harness();
    race.deps.readUnit = () => {
      reads++;
      return reads === 1
        ? { activeState: 'failed', subState: 'failed', mainPid: 0, result: 'start-limit-hit', unitFileState: 'enabled' }
        : { activeState: 'inactive', subState: 'dead', mainPid: 0, result: 'success', unitFileState: 'enabled' };
    };
    const resets: number[] = [];
    race.deps.resetFailedUnit = () => { resets.push(1); };
    expect(await recoverFalseActiveDaemonService(race.deps)).toEqual({
      action: 'none',
      reason: 'unit-state-changed:inactive',
    });
    expect(resets).toHaveLength(0);
    expect(race.restarts).toBe(0);
    expect(race.stamp.value).toBeNull();
  });

  it('retries restart on the next tick only in the same post-reset generation and respects manual start+stop or missing timestamp', async () => {
    let activeState = 'failed';
    let stateTs: string | undefined = '100';
    let shouldFailRestart = true;
    let clock = 10_000_000;
    const ops: string[] = [];
    const h = harness();
    h.deps.now = () => clock;
    h.deps.readUnit = () => ({
      activeState,
      subState: activeState === 'failed' ? 'failed' : 'dead',
      mainPid: 0,
      result: activeState === 'failed' ? 'start-limit-hit' : 'success',
      unitFileState: 'enabled',
      ...(stateTs !== undefined ? { stateChangeTimestampMonotonic: stateTs } : {}),
    });
    h.deps.resetFailedUnit = () => {
      ops.push('reset-failed');
      activeState = 'inactive';
      stateTs = '200';
    };
    h.deps.restartUnit = () => {
      ops.push('restart');
      if (shouldFailRestart) throw new Error('systemd temporarily unavailable');
      activeState = 'active';
      stateTs = '300';
    };

    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({ action: 'none', reason: 'restart-failed' });
    expect(activeState).toBe('inactive');
    expect(h.stamp.value).toEqual({ attemptedAt: clock, pid: 0, startToken: 'failed:pending:200' });

    // Counterexample A: admin manually started and stopped the unit (timestamp advanced 200 -> 500).
    // MUST NOT override manual stop!
    clock += RECOVERY_MIN_INTERVAL_MS + 1;
    shouldFailRestart = false;
    stateTs = '500';
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({
      action: 'none',
      reason: 'unit-not-active:inactive',
    });
    expect(ops).toEqual(['reset-failed', 'restart']);

    // Counterexample B: missing StateChangeTimestampMonotonic fails closed.
    stateTs = undefined;
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({
      action: 'none',
      reason: 'unit-not-active:inactive',
    });
    expect(ops).toEqual(['reset-failed', 'restart']);

    // Positive case: same post-reset generation (200) retries restart cleanly without repeating reset-failed.
    stateTs = '200';
    const second = await recoverFalseActiveDaemonService(h.deps);
    expect(second).toMatchObject({ action: 'recovered', restarted: true, recoveryReason: 'failed-unit' });
    expect(ops).toEqual(['reset-failed', 'restart', 'restart']);
    expect(h.stamp.value).toEqual({ attemptedAt: clock, pid: 0, startToken: 'failed:success' });
  });

  it('recovers when user bus drops immediately after reset-failed only when start generation is unchanged, and backs off on manual start+stop or missing evidence', async () => {
    // Fault 1: reset-failed succeeds (unit becomes inactive at stateTs=200, inactiveExit=50, activeEnter=55 unchanged),
    // then bus drops so post-reset readUnit() returns null.
    let busUp = true;
    let activeState = 'failed';
    let stateTs: string | undefined = '100';
    let inactiveExitTs: string | undefined = '50';
    let activeEnterTs: string | undefined = '55';
    let result = 'start-limit-hit';
    let clock = 10_000_000;
    const ops: string[] = [];
    const h = harness();
    h.deps.now = () => clock;
    h.deps.readUnit = () => (busUp
      ? {
        activeState,
        subState: activeState === 'failed' ? 'failed' : 'dead',
        mainPid: 0,
        result,
        unitFileState: 'enabled',
        ...(stateTs !== undefined ? { stateChangeTimestampMonotonic: stateTs } : {}),
        ...(inactiveExitTs !== undefined ? { inactiveExitTimestampMonotonic: inactiveExitTs } : {}),
        ...(activeEnterTs !== undefined ? { activeEnterTimestampMonotonic: activeEnterTs } : {}),
      }
      : null);
    h.deps.resetFailedUnit = () => {
      ops.push('reset-failed');
      activeState = 'inactive';
      result = 'success';
      stateTs = '200';
      busUp = false; // bus drops right after reset-failed!
    };
    h.deps.restartUnit = () => {
      ops.push('restart');
      activeState = 'active';
      stateTs = '300';
    };

    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({ action: 'none', reason: 'restart-failed' });
    expect(h.stamp.value).toEqual({ attemptedAt: clock, pid: 0, startToken: 'failed:pending-unconfirmed:100:50:55' });
    expect(ops).toEqual(['reset-failed']); // did NOT blindly call restartUnit while bus was down

    // Counterexample A: bus returns after admin manually started@300 and stopped@400
    // (inactiveExit/activeEnter advanced -> MUST NOT restart!).
    busUp = true;
    clock += RECOVERY_MIN_INTERVAL_MS + 1;
    stateTs = '400';
    inactiveExitTs = '300';
    activeEnterTs = '300';
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({ action: 'none', reason: 'unit-not-active:inactive' });
    expect(ops).toEqual(['reset-failed']);

    // Counterexample B: missing generation timestamp fails closed.
    stateTs = '200';
    inactiveExitTs = undefined;
    activeEnterTs = '55';
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({ action: 'none', reason: 'unit-not-active:inactive' });
    expect(ops).toEqual(['reset-failed']);

    // Counterexample C: state-change timestamp did not strictly advance (still 100).
    stateTs = '100';
    inactiveExitTs = '50';
    activeEnterTs = '55';
    expect(await recoverFalseActiveDaemonService(h.deps)).toEqual({ action: 'none', reason: 'unit-not-active:inactive' });
    expect(ops).toEqual(['reset-failed']);

    // Positive case: pure reset (stateTs=200 > 100, inactiveExit=50, activeEnter=55 unchanged) retries restart!
    stateTs = '200';
    const retried = await recoverFalseActiveDaemonService(h.deps);
    expect(retried).toMatchObject({ action: 'recovered', restarted: true, recoveryReason: 'failed-unit' });
    expect(ops).toEqual(['reset-failed', 'restart']);
    expect(h.stamp.value).toEqual({ attemptedAt: clock, pid: 0, startToken: 'failed:success' });

    // Fault 2: after reset-failed, readUnit() observes a manually started active / activating / disabled unit.
    for (const postReset of [
      { activeState: 'active', subState: 'running', mainPid: 42, unitFileState: 'enabled', expected: 'unit-state-changed:active' },
      { activeState: 'activating', subState: 'start', mainPid: 43, unitFileState: 'enabled', expected: 'unit-state-changed:activating' },
      { activeState: 'inactive', subState: 'dead', mainPid: 0, unitFileState: 'disabled', expected: 'unit-disabled:disabled' },
    ]) {
      let didReset = false;
      const raceOps: string[] = [];
      const race = harness();
      race.deps.readUnit = () => (didReset
        ? { activeState: postReset.activeState, subState: postReset.subState, mainPid: postReset.mainPid, unitFileState: postReset.unitFileState, stateChangeTimestampMonotonic: '900' }
        : { activeState: 'failed', subState: 'failed', mainPid: 0, result: 'start-limit-hit', unitFileState: 'enabled', stateChangeTimestampMonotonic: '800' });
      race.deps.resetFailedUnit = () => { raceOps.push('reset-failed'); didReset = true; };
      race.deps.restartUnit = () => { raceOps.push('restart'); };
      expect(await recoverFalseActiveDaemonService(race.deps)).toEqual({ action: 'none', reason: postReset.expected });
      expect(raceOps).toEqual(['reset-failed']);
    }
  });

  it('does nothing when the unit reports no main process', async () => {
    const h = harness({ unit: { activeState: 'active', subState: 'running', mainPid: 0 } });
    expect(await recoverFalseActiveDaemonService(h.deps))
      .toEqual({ action: 'none', reason: 'unit-has-no-main-pid' });
    expect(h.restarts).toBe(0);
  });

  it('does nothing when unit state cannot be read', async () => {
    const h = harness({ unit: null });
    expect(await recoverFalseActiveDaemonService(h.deps))
      .toEqual({ action: 'none', reason: 'unit-state-unavailable' });
  });

  it('cannot storm: the same zombie owner is never retried', async () => {
    const h = harness({ cgroupPids: [1484002] });
    const first = await recoverFalseActiveDaemonService(h.deps);
    expect(first.action).toBe('recovered');
    expect(h.restarts).toBe(1);

    // Even after many timer intervals, the exact PID+start token is attempted once.
    h.deps.now = () => 10_000_000 + RECOVERY_MIN_INTERVAL_MS * 10;
    const second = await recoverFalseActiveDaemonService(h.deps);
    expect(second).toEqual({ action: 'none', reason: 'recovery-already-attempted-for-owner' });
    expect(h.restarts).toBe(1);
  });

  it('allows a different zombie owner only after the spacing window elapses', async () => {
    const now = 10_000_000;
    const h = harness({
      recoveryStamp: { attemptedAt: now - RECOVERY_MIN_INTERVAL_MS - 1, pid: 7, startToken: 'linux:7' },
      now,
      cgroupPids: [],
    });
    expect((await recoverFalseActiveDaemonService(h.deps)).action).toBe('recovered');
    expect(h.restarts).toBe(1);
  });

  it('clears lock artifacts only when they name the exact reaped owner', async () => {
    const h = harness({
      lock: {
        version: 1, pid: 777777, startToken: 'linux:1', acquiredAt: 1,
        socketPath: '/tmp/daemon.sock', sessionIds: [], residualResources: [],
      },
    });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toMatchObject({ action: 'recovered', clearedLockArtifacts: false });
    expect(h.removedLock).toBe(0);
    expect(h.restarts).toBe(1);
  });

  it('does not clear a reused PID lock whose start token differs', async () => {
    const h = harness({
      lock: {
        version: 1, pid: 1483961, startToken: 'linux:older-incarnation', acquiredAt: 1,
        socketPath: '/tmp/daemon.sock', sessionIds: [], residualResources: [],
      },
    });
    const outcome = await recoverFalseActiveDaemonService(h.deps);

    expect(outcome).toMatchObject({ action: 'recovered', clearedLockArtifacts: false });
    expect(h.removedLock).toBe(0);
  });

  it('fails closed when exact cgroup membership cannot be read', async () => {
    const h = harness({ cgroupPids: null });
    expect(await recoverFalseActiveDaemonService(h.deps))
      .toEqual({ action: 'none', reason: 'cgroup-members-unavailable' });
    expect(h.signals).toEqual([]);
    expect(h.restarts).toBe(0);
  });

  it('recovers with an empty cgroup without signalling anything', async () => {
    const h = harness({ cgroupPids: [] });
    const outcome = await recoverFalseActiveDaemonService(h.deps);
    expect(outcome).toMatchObject({ action: 'recovered', terminatedPids: [] });
    expect(h.signals).toEqual([]);
    expect(h.restarts).toBe(1);
  });

  it('persists the exact attempted owner atomically and reads legacy timestamps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-recovery-stamp-'));
    const path = join(dir, 'stamp');
    try {
      const stamp = { attemptedAt: 10_000_000, pid: 1483961, startToken: 'linux:45316174' };
      writeRecoveryStamp(stamp, path);
      expect(readRecoveryStamp(path)).toEqual(stamp);
      const failedStamp = { attemptedAt: 10_001_000, pid: 0, startToken: 'failed:start-limit-hit' };
      writeRecoveryStamp(failedStamp, path);
      expect(readRecoveryStamp(path)).toEqual(failedStamp);
      writeFileSync(path, JSON.stringify({ attemptedAt: 10_001_000, pid: 0, startToken: 'bogus' }));
      expect(readRecoveryStamp(path)).toBeNull();
      writeFileSync(path, '9000000\n');
      expect(readRecoveryStamp(path)).toEqual({ attemptedAt: 9_000_000, pid: 0, startToken: '' });
      writeFileSync(path, '{broken');
      expect(readRecoveryStamp(path)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
