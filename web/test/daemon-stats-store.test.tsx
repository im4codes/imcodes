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

  it('does not re-render disabled subscribers and reads the latest snapshot on the very first enabled render', () => {
    const renders: Array<{ enabled: boolean; version: string | null; cpu: number | null }> = [];
    function Consumer({ enabled }: { enabled: boolean }) {
      const stats = useDaemonStats(enabled);
      renders.push({
        enabled,
        version: stats?.daemonVersion ?? null,
        cpu: stats?.cpu ?? null,
      });
      return <div data-testid="cpu">{stats ? `${stats.daemonVersion}:${stats.cpu}` : 'none'}</div>;
    }

    // Start enabled on srv-1 stats.
    setDaemonStatsSnapshot(makeStats({ daemonVersion: '1.0.0', cpu: 10 }));
    const view = render(<Consumer enabled />);
    expect(renders.at(-1)).toEqual({ enabled: true, version: '1.0.0', cpu: 10 });
    expect(view.getByTestId('cpu').textContent).toBe('1.0.0:10');

    // Disable (e.g. mobile sidebar closed): zero re-renders on subsequent heartbeats or clear.
    view.rerender(<Consumer enabled={false} />);
    const disabledRenderCount = renders.length;
    expect(renders.at(-1)).toEqual({ enabled: false, version: null, cpu: null });

    act(() => {
      setDaemonStatsSnapshot(makeStats({ daemonVersion: '1.0.0', cpu: 15 }));
      setDaemonStatsSnapshot(null);
    });
    expect(renders.length).toBe(disabledRenderCount);

    // Re-enable after clear: very first enabled render MUST see null, never stale srv-1 (1.0.0:10).
    view.rerender(<Consumer enabled />);
    expect(renders.slice(disabledRenderCount)).toEqual([{ enabled: true, version: null, cpu: null }]);
    expect(view.getByTestId('cpu').textContent).toBe('none');

    // Disable again, switch to srv-2 stats, then re-enable: very first enabled render MUST see srv-2 immediately.
    view.rerender(<Consumer enabled={false} />);
    const beforeSwitchRenderCount = renders.length;
    act(() => {
      setDaemonStatsSnapshot(makeStats({ daemonVersion: '2.0.0', cpu: 35 }));
      setDaemonStatsSnapshot(makeStats({ daemonVersion: '2.0.0', cpu: 42 }));
    });
    expect(renders.length).toBe(beforeSwitchRenderCount);

    view.rerender(<Consumer enabled />);
    expect(renders.slice(beforeSwitchRenderCount)).toEqual([{ enabled: true, version: '2.0.0', cpu: 42 }]);
    expect(view.getByTestId('cpu').textContent).toBe('2.0.0:42');

    // Live updates while enabled still trigger re-renders immediately.
    const rendersWhenEnabled = renders.length;
    act(() => {
      setDaemonStatsSnapshot(makeStats({ daemonVersion: '2.0.0', cpu: 55 }));
    });
    expect(renders.length).toBe(rendersWhenEnabled + 1);
    expect(renders.at(-1)).toEqual({ enabled: true, version: '2.0.0', cpu: 55 });
    expect(view.getByTestId('cpu').textContent).toBe('2.0.0:55');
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
