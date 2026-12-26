/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/preact';
import type { DaemonStatsView } from '@shared/daemon-stats.js';
import {
  extractDaemonStatsMeta,
  getDaemonStatsSnapshot,
  sameDaemonStatsMeta,
  setDaemonStatsSnapshot,
  subscribeDaemonStats,
  updateDaemonStatsSnapshot,
  useDaemonStats,
} from '../src/daemon-stats-store.js';

function makeStats(overrides: Partial<DaemonStatsView> = {}): DaemonStatsView {
  return {
    daemonVersion: '1.0.0',
    latestDaemonVersion: '1.0.1',
    cpu: 10,
    memUsed: 100,
    memTotal: 1000,
    load1: 0.5,
    uptime: 60,
    autoUpgrade: null,
    ...overrides,
  };
}

describe('daemon-stats-store', () => {
  afterEach(() => {
    cleanup();
    setDaemonStatsSnapshot(null);
  });

  it('stores snapshots, skips duplicate Object.is notifications, and clears cleanly', () => {
    const listener = vi.fn();
    const unsub = subscribeDaemonStats(listener);

    const first = makeStats();
    setDaemonStatsSnapshot(first);
    expect(getDaemonStatsSnapshot()).toBe(first);
    expect(listener).toHaveBeenCalledTimes(1);

    setDaemonStatsSnapshot(first);
    expect(listener).toHaveBeenCalledTimes(1);

    const updated = updateDaemonStatsSnapshot((prev) => (prev ? { ...prev, cpu: 42 } : null));
    expect(updated?.cpu).toBe(42);
    expect(getDaemonStatsSnapshot()?.cpu).toBe(42);
    expect(listener).toHaveBeenCalledTimes(2);

    setDaemonStatsSnapshot(null);
    expect(getDaemonStatsSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);
    unsub();
  });

  it('does not re-render disabled subscribers and immediately syncs latest snapshot when enabled', () => {
    let renderCount = 0;
    let latestCpu: number | undefined;
    function Consumer({ enabled }: { enabled: boolean }) {
      renderCount += 1;
      const stats = useDaemonStats(enabled);
      latestCpu = stats?.cpu;
      return <div data-testid="cpu">{stats ? String(stats.cpu) : 'none'}</div>;
    }

    const view = render(<Consumer enabled={false} />);
    expect(renderCount).toBe(1);
    expect(latestCpu).toBeUndefined();

    // Multiple heartbeat ticks while disabled (e.g. closed mobile sidebar): zero re-renders.
    act(() => {
      setDaemonStatsSnapshot(makeStats({ cpu: 15 }));
      setDaemonStatsSnapshot(makeStats({ cpu: 25 }));
      setDaemonStatsSnapshot(makeStats({ cpu: 35 }));
    });
    expect(renderCount).toBe(1);
    expect(view.getByTestId('cpu').textContent).toBe('none');

    // Enabling immediately pulls the latest snapshot (cpu: 35).
    view.rerender(<Consumer enabled />);
    expect(view.getByTestId('cpu').textContent).toBe('35');

    // Live updates now trigger re-renders while enabled.
    const rendersWhenEnabled = renderCount;
    act(() => {
      setDaemonStatsSnapshot(makeStats({ cpu: 55 }));
    });
    expect(renderCount).toBe(rendersWhenEnabled + 1);
    expect(view.getByTestId('cpu').textContent).toBe('55');

    // Clearing (server switch / disconnect / logout) immediately resets to null.
    act(() => {
      setDaemonStatsSnapshot(null);
    });
    expect(view.getByTestId('cpu').textContent).toBe('none');
  });

  it('extractDaemonStatsMeta and sameDaemonStatsMeta ignore numeric jitter and catch metadata changes', () => {
    const a = extractDaemonStatsMeta(makeStats({ cpu: 10, memUsed: 100, load1: 0.1, uptime: 10 }));
    const b = extractDaemonStatsMeta(makeStats({ cpu: 99, memUsed: 900, load1: 8.8, uptime: 999 }));
    expect(sameDaemonStatsMeta(a, b)).toBe(true);
    expect(sameDaemonStatsMeta(null, null)).toBe(true);
    expect(sameDaemonStatsMeta(a, null)).toBe(false);

    expect(sameDaemonStatsMeta(a, extractDaemonStatsMeta(makeStats({ daemonVersion: '1.0.2' })))).toBe(false);
    expect(sameDaemonStatsMeta(a, extractDaemonStatsMeta(makeStats({ latestDaemonVersion: '1.0.3' })))).toBe(false);

    const withUpgrade = extractDaemonStatsMeta(makeStats({
      autoUpgrade: { status: 'waiting', reason: 'p2p_running', targetVersion: '1.0.1', nextRetryAt: 1000 },
    }));
    expect(sameDaemonStatsMeta(a, withUpgrade)).toBe(false);
    expect(sameDaemonStatsMeta(withUpgrade, extractDaemonStatsMeta(makeStats({
      autoUpgrade: { status: 'waiting', reason: 'p2p_running', targetVersion: '1.0.1', nextRetryAt: 1000 },
    })))).toBe(true);
    expect(sameDaemonStatsMeta(withUpgrade, extractDaemonStatsMeta(makeStats({
      autoUpgrade: { status: 'waiting', reason: 'active_session', targetVersion: '1.0.1', nextRetryAt: 1000 },
    })))).toBe(false);
    expect(sameDaemonStatsMeta(withUpgrade, extractDaemonStatsMeta(makeStats({
      autoUpgrade: { status: 'failed', reason: 'p2p_running', targetVersion: '1.0.1', nextRetryAt: 1000 },
    })))).toBe(false);
    expect(sameDaemonStatsMeta(withUpgrade, extractDaemonStatsMeta(makeStats({
      autoUpgrade: { status: 'waiting', reason: 'p2p_running', targetVersion: '1.0.2', nextRetryAt: 1000 },
    })))).toBe(false);
    expect(sameDaemonStatsMeta(withUpgrade, extractDaemonStatsMeta(makeStats({
      autoUpgrade: { status: 'waiting', reason: 'p2p_running', targetVersion: '1.0.1', nextRetryAt: 2000 },
    })))).toBe(false);
  });
});
