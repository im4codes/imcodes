const lastCommittedVersions = new Map<string, number>();

/**
 * Allocate a strictly monotonic `configVersion` for a session's committed
 * `transportConfig` update before asynchronous actor/relay work starts.
 * Combines the database row's committed `updated_at` (authoritative across
 * server pods) with a per-session process high-water mark so even mocked DB
 * tests or same-millisecond commits cannot invert daemon apply order.
 */
export function allocateTransportConfigVersion(
  serverId: string,
  sessionName: string,
  committedDbUpdatedAt?: number | null,
): number {
  const key = `${serverId}\0${sessionName}`;
  const prev = lastCommittedVersions.get(key) ?? 0;
  const dbTs = typeof committedDbUpdatedAt === 'number' && Number.isFinite(committedDbUpdatedAt)
    ? committedDbUpdatedAt
    : 0;
  const next = Math.max(prev + 1, dbTs, Date.now());
  lastCommittedVersions.set(key, next);
  return next;
}
