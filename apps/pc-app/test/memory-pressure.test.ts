import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MEMORY_POLL_INTERVAL_MS,
  HARD_WARNING_THRESHOLD_KIB,
  MEMORY_PRESSURE_COOLDOWN_MS,
  MEMORY_TRIM_EVENT_NAME,
  MEMORY_WARNING_EVENT_NAME,
  SOFT_TRIM_THRESHOLD_KIB,
  createPcAppMemoryPressureMonitor,
  type MemoryPressureWindowLike,
  type ProcessMetricLike,
} from '../src/memory-pressure.js';

function createFakeWindow(options: {
  pid?: number;
  destroyed?: boolean;
  crashed?: boolean;
  wcDestroyed?: boolean;
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
} = {}) {
  const exec = options.executeJavaScript ?? vi.fn(async () => undefined);
  const win: MemoryPressureWindowLike = {
    isDestroyed: () => options.destroyed ?? false,
    webContents: {
      getOSProcessId: () => options.pid ?? 4242,
      isCrashed: () => options.crashed ?? false,
      isDestroyed: () => options.wcDestroyed ?? false,
      executeJavaScript: exec,
    },
  };
  return { win, exec };
}

describe('createPcAppMemoryPressureMonitor', () => {
  it('uses exact KiB thresholds matching Electron ProcessMetric.memory.workingSetSize', () => {
    expect(DEFAULT_MEMORY_POLL_INTERVAL_MS).toBe(30_000);
    expect(SOFT_TRIM_THRESHOLD_KIB).toBe(1_200 * 1024);
    expect(HARD_WARNING_THRESHOLD_KIB).toBe(1_800 * 1024);
    expect(MEMORY_PRESSURE_COOLDOWN_MS).toBe(60_000);
  });

  it('dispatches nothing below the soft threshold', () => {
    const { win, exec } = createFakeWindow({ pid: 1001 });
    const logs: string[] = [];
    const monitor = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => [{ pid: 1001, type: 'Tab', memory: { workingSetSize: SOFT_TRIM_THRESHOLD_KIB - 1 } }],
      getMainWindow: () => win,
      hasTrustedOrigin: () => true,
      log: (m) => logs.push(m),
    });

    expect(monitor.checkNow()).toBeNull();
    expect(exec).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it('dispatches soft trim at >= 1.2 GiB KiB, respects cooldown, and fires again after cooldown', () => {
    let clock = 100_000;
    const { win, exec } = createFakeWindow({ pid: 2002 });
    const logs: string[] = [];
    const monitor = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => [{ pid: 2002, type: 'Tab', memory: { workingSetSize: SOFT_TRIM_THRESHOLD_KIB } }],
      getMainWindow: () => win,
      hasTrustedOrigin: () => true,
      log: (m) => logs.push(m),
      now: () => clock,
    });

    expect(monitor.checkNow()).toBe('soft');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenLastCalledWith(`window.dispatchEvent(new Event("${MEMORY_TRIM_EVENT_NAME}"))`, false);
    expect(logs[0]).toContain('1200MiB');

    clock += MEMORY_PRESSURE_COOLDOWN_MS - 1;
    expect(monitor.checkNow()).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);

    clock += 1;
    expect(monitor.checkNow()).toBe('soft');
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('escalates immediately from soft to hard without waiting for soft cooldown and resets both cooldowns', () => {
    let clock = 50_000;
    let workingSetSize = SOFT_TRIM_THRESHOLD_KIB + 50 * 1024;
    const { win, exec } = createFakeWindow({ pid: 3003 });
    const logs: string[] = [];
    const monitor = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => [{ pid: 3003, type: 'Tab', memory: { workingSetSize } }],
      getMainWindow: () => win,
      hasTrustedOrigin: () => true,
      log: (m) => logs.push(m),
      now: () => clock,
    });

    expect(monitor.checkNow()).toBe('soft');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenLastCalledWith(`window.dispatchEvent(new Event("${MEMORY_TRIM_EVENT_NAME}"))`, false);

    // 5s later (still well inside soft's 60s cooldown), escalate straight to hard warning.
    clock += 5_000;
    workingSetSize = HARD_WARNING_THRESHOLD_KIB;
    expect(monitor.checkNow()).toBe('hard');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenLastCalledWith(`window.dispatchEvent(new Event("${MEMORY_WARNING_EVENT_NAME}"))`, false);
    expect(logs[1]).toContain('1800MiB');

    // Hard cooldown suppresses repeated hard warnings within 60s.
    clock += MEMORY_PRESSURE_COOLDOWN_MS - 1;
    expect(monitor.checkNow()).toBeNull();
    expect(exec).toHaveBeenCalledTimes(2);

    // Soft cooldown was also reset when hard fired (would have expired at +60s from t=50s if not reset).
    workingSetSize = SOFT_TRIM_THRESHOLD_KIB;
    expect(monitor.checkNow()).toBeNull();
    expect(exec).toHaveBeenCalledTimes(2);

    // After 60s from the hard warning, soft can fire again.
    clock += 1;
    expect(monitor.checkNow()).toBe('soft');
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('matches only the exact main window renderer PID when multiple renderer processes exist', () => {
    const { win, exec } = createFakeWindow({ pid: 4004 });
    const metrics: ProcessMetricLike[] = [
      { pid: 9999, type: 'Tab', memory: { workingSetSize: 3_500 * 1024 } },
      { pid: 4004, type: 'Tab', memory: { workingSetSize: 400 * 1024 } },
    ];
    const monitor = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => metrics,
      getMainWindow: () => win,
      hasTrustedOrigin: () => true,
    });

    expect(monitor.checkNow()).toBeNull();
    expect(exec).not.toHaveBeenCalled();

    // Missing PID metric also skips dispatch.
    metrics.splice(1, 1);
    expect(monitor.checkNow()).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('fails closed when window is missing, destroyed, crashed, or origin is untrusted', () => {
    const highMetrics = () => [{ pid: 5005, type: 'Tab', memory: { workingSetSize: 2_500 * 1024 } }];

    const untrusted = createFakeWindow({ pid: 5005 });
    expect(createPcAppMemoryPressureMonitor({
      getAppMetrics: highMetrics,
      getMainWindow: () => untrusted.win,
      hasTrustedOrigin: () => false,
    }).checkNow()).toBeNull();
    expect(untrusted.exec).not.toHaveBeenCalled();

    expect(createPcAppMemoryPressureMonitor({
      getAppMetrics: highMetrics,
      getMainWindow: () => null,
      hasTrustedOrigin: () => true,
    }).checkNow()).toBeNull();

    const destroyed = createFakeWindow({ pid: 5005, destroyed: true });
    expect(createPcAppMemoryPressureMonitor({
      getAppMetrics: highMetrics,
      getMainWindow: () => destroyed.win,
      hasTrustedOrigin: () => true,
    }).checkNow()).toBeNull();
    expect(destroyed.exec).not.toHaveBeenCalled();

    const crashed = createFakeWindow({ pid: 5005, crashed: true });
    expect(createPcAppMemoryPressureMonitor({
      getAppMetrics: highMetrics,
      getMainWindow: () => crashed.win,
      hasTrustedOrigin: () => true,
    }).checkNow()).toBeNull();
    expect(crashed.exec).not.toHaveBeenCalled();

    const wcDestroyed = createFakeWindow({ pid: 5005, wcDestroyed: true });
    expect(createPcAppMemoryPressureMonitor({
      getAppMetrics: highMetrics,
      getMainWindow: () => wcDestroyed.win,
      hasTrustedOrigin: () => true,
    }).checkNow()).toBeNull();
    expect(wcDestroyed.exec).not.toHaveBeenCalled();
  });

  it('swallows synchronous throws and async rejections from executeJavaScript and getAppMetrics', async () => {
    const rejectedExec = vi.fn(() => Promise.reject(new Error('renderer navigated away')));
    const rejectedWin = createFakeWindow({ pid: 6006, executeJavaScript: rejectedExec });
    const m1 = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => [{ pid: 6006, type: 'Tab', memory: { workingSetSize: HARD_WARNING_THRESHOLD_KIB } }],
      getMainWindow: () => rejectedWin.win,
      hasTrustedOrigin: () => true,
    });
    expect(m1.checkNow()).toBe('hard');
    await Promise.resolve();

    const throwingExec = vi.fn(() => { throw new Error('webContents destroyed'); });
    const throwingWin = createFakeWindow({ pid: 6007, executeJavaScript: throwingExec });
    const m2 = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => [{ pid: 6007, type: 'Tab', memory: { workingSetSize: SOFT_TRIM_THRESHOLD_KIB } }],
      getMainWindow: () => throwingWin.win,
      hasTrustedOrigin: () => true,
    });
    expect(m2.checkNow()).toBe('soft');

    const m3 = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => { throw new Error('metrics unavailable'); },
      getMainWindow: () => createFakeWindow({ pid: 6008 }).win,
      hasTrustedOrigin: () => true,
    });
    expect(m3.checkNow()).toBeNull();
  });

  it('starts a single unref timer and stops polling completely on dispose', () => {
    let tick: (() => void) | null = null;
    const unref = vi.fn();
    const fakeHandle = { unref };
    const setIntervalFn = vi.fn((fn: () => void) => {
      tick = fn;
      return fakeHandle;
    });
    const clearIntervalFn = vi.fn();
    const { win, exec } = createFakeWindow({ pid: 7007 });

    const monitor = createPcAppMemoryPressureMonitor({
      getAppMetrics: () => [{ pid: 7007, type: 'Tab', memory: { workingSetSize: HARD_WARNING_THRESHOLD_KIB } }],
      getMainWindow: () => win,
      hasTrustedOrigin: () => true,
      setIntervalFn,
      clearIntervalFn,
    });

    monitor.start();
    monitor.start();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(setIntervalFn).toHaveBeenCalledWith(expect.any(Function), DEFAULT_MEMORY_POLL_INTERVAL_MS);
    expect(unref).toHaveBeenCalledTimes(1);

    tick!();
    expect(exec).toHaveBeenCalledTimes(1);

    monitor.dispose();
    monitor.dispose();
    expect(clearIntervalFn).toHaveBeenCalledTimes(1);
    expect(clearIntervalFn).toHaveBeenCalledWith(fakeHandle);

    // Calling tick or checkNow after dispose does nothing.
    tick!();
    expect(monitor.checkNow()).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
