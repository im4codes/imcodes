import { useEffect, useState } from 'preact/hooks';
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
 * Flipping `enabled` from false to true immediately syncs the latest snapshot.
 */
export function useDaemonStats(enabled = true): DaemonStatsView | null {
  const [snapshot, setSnapshot] = useState<DaemonStatsView | null>(() => currentSnapshot);

  useEffect(() => {
    if (!enabled) return undefined;
    setSnapshot((prev) => (Object.is(prev, currentSnapshot) ? prev : currentSnapshot));
    return subscribeDaemonStats(() => {
      setSnapshot((prev) => (Object.is(prev, currentSnapshot) ? prev : currentSnapshot));
    });
  }, [enabled]);

  return enabled ? snapshot : null;
}
