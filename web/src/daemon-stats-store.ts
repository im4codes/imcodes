import { useEffect, useRef, useState } from 'preact/hooks';
import type { DaemonStatsView } from '@shared/daemon-stats.js';

export interface DaemonStatsMeta {
  hasStats: boolean;
  daemonVersion: string | null;
  latestDaemonVersion: string | null;
  autoUpgrade: DaemonStatsView['autoUpgrade'] | null;
}

let currentSnapshot: DaemonStatsView | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getDaemonStatsSnapshot(): DaemonStatsView | null {
  return currentSnapshot;
}

export function setDaemonStatsSnapshot(next: DaemonStatsView | null): void {
  if (Object.is(currentSnapshot, next)) return;
  currentSnapshot = next;
  notifyListeners();
}

export function updateDaemonStatsSnapshot(
  updater: (prev: DaemonStatsView | null) => DaemonStatsView | null,
): DaemonStatsView | null {
  const next = updater(currentSnapshot);
  setDaemonStatsSnapshot(next);
  return currentSnapshot;
}

export function subscribeDaemonStats(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function extractDaemonStatsMeta(stats: DaemonStatsView | null): DaemonStatsMeta | null {
  if (!stats) return null;
  return {
    hasStats: true,
    daemonVersion: stats.daemonVersion ?? null,
    latestDaemonVersion: stats.latestDaemonVersion ?? null,
    autoUpgrade: stats.autoUpgrade ?? null,
  };
}

export function sameDaemonStatsMeta(a: DaemonStatsMeta | null, b: DaemonStatsMeta | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.hasStats !== b.hasStats
    || a.daemonVersion !== b.daemonVersion
    || a.latestDaemonVersion !== b.latestDaemonVersion
  ) {
    return false;
  }
  const ua = a.autoUpgrade ?? null;
  const ub = b.autoUpgrade ?? null;
  if (ua === ub) return true;
  if (!ua || !ub) return false;
  return ua.status === ub.status
    && ua.reason === ub.reason
    && ua.targetVersion === ub.targetVersion
    && ua.nextRetryAt === ub.nextRetryAt;
}

/**
 * Subscribe to the high-frequency daemon stats snapshot.
 * When `enabled` is false (e.g. a closed mobile drawer or hidden desktop sidebar),
 * no listener is registered so heartbeat ticks cause zero re-renders.
 * When `enabled` is true, the external snapshot is read synchronously during
 * render so reopening never flashes a stale snapshot from a prior server or tick.
 */
export function useDaemonStats(enabled = true): DaemonStatsView | null {
  const renderedSnapshot = enabled ? currentSnapshot : null;
  const renderedRef = useRef<DaemonStatsView | null>(renderedSnapshot);
  renderedRef.current = renderedSnapshot;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    const sync = () => {
      if (Object.is(renderedRef.current, currentSnapshot)) return;
      setTick((tick) => tick + 1);
    };
    sync();
    return subscribeDaemonStats(sync);
  }, [enabled]);

  return renderedSnapshot;
}
