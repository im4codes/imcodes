import { MACHINE_PRESENCE_STALENESS_MS, MACHINE_PRESENCE_STATUS } from '../../../shared/remote-exec.js';
import type { PresenceRouteEntry, PresenceRouteStore } from '../enterprise-contract.js';
import { getPresenceRouteStore } from '../enterprise-host.js';
import logger from './logger.js';

const MAX_FUTURE_CLOCK_SKEW_MS = 5_000;

export interface EffectivePresenceInput {
  serverId: string;
  dbNodeId?: string | null;
  dbStatus: string | null | undefined;
  dbLastHeartbeatAt: number | null | undefined;
  now: number;
  maxStalenessMs?: number;
  presenceStore?: PresenceRouteStore | null;
}

export interface EffectivePresenceResult {
  online: boolean;
  lastHeartbeatAt: number | null;
  lease: PresenceRouteEntry | null;
  storeError: boolean;
}

export function isFreshAuthenticatedOnlineLease(
  lease: PresenceRouteEntry | null | undefined,
  input: {
    serverId: string;
    dbNodeId?: string | null;
    now: number;
    maxStalenessMs: number;
  },
): lease is PresenceRouteEntry {
  if (!lease || typeof lease !== 'object') return false;
  if (lease.serverId !== input.serverId) return false;
  if (input.dbNodeId && lease.nodeId && lease.nodeId !== input.dbNodeId) return false;
  if (lease.status !== MACHINE_PRESENCE_STATUS.ONLINE) return false;
  if (!Number.isInteger(lease.generation) || lease.generation < 1) return false;
  if (typeof lease.ttlMs !== 'number' || !Number.isFinite(lease.ttlMs) || lease.ttlMs <= 0) return false;
  if (typeof lease.updatedAt !== 'number' || !Number.isFinite(lease.updatedAt)) return false;
  if (lease.updatedAt - input.now > MAX_FUTURE_CLOCK_SKEW_MS) return false;
  const elapsedMs = Math.max(0, input.now - lease.updatedAt);
  return elapsedMs < Math.min(lease.ttlMs, input.maxStalenessMs);
}

/**
 * Resolve effective machine/server online presence using PG durable `status` +
 * `last_heartbeat_at`, augmented by a fresh enterprise `PresenceRouteStore` lease
 * when available. Falls back cleanly to PG if no store is registered or if `getRoute` throws.
 */
export async function resolveEffectivePresenceState(
  input: EffectivePresenceInput,
): Promise<EffectivePresenceResult> {
  const maxStalenessMs = input.maxStalenessMs ?? MACHINE_PRESENCE_STALENESS_MS;
  const dbHeartbeat = typeof input.dbLastHeartbeatAt === 'number' && Number.isFinite(input.dbLastHeartbeatAt)
    ? input.dbLastHeartbeatAt
    : null;
  const dbOnline = input.dbStatus === MACHINE_PRESENCE_STATUS.ONLINE
    && dbHeartbeat !== null
    && input.now - dbHeartbeat < maxStalenessMs;

  if (input.dbStatus !== MACHINE_PRESENCE_STATUS.ONLINE) {
    return { online: false, lastHeartbeatAt: dbHeartbeat, lease: null, storeError: false };
  }

  const presenceStore = input.presenceStore !== undefined ? input.presenceStore : getPresenceRouteStore();
  if (!presenceStore) {
    return { online: dbOnline, lastHeartbeatAt: dbHeartbeat, lease: null, storeError: false };
  }

  let lease: PresenceRouteEntry | null = null;
  try {
    lease = await presenceStore.getRoute(input.serverId);
  } catch (err) {
    logger.warn(
      { err, serverId: input.serverId },
      'PresenceRouteStore getRoute failed; falling back to DB heartbeat presence',
    );
    return { online: dbOnline, lastHeartbeatAt: dbHeartbeat, lease: null, storeError: true };
  }

  if (isFreshAuthenticatedOnlineLease(lease, {
    serverId: input.serverId,
    dbNodeId: input.dbNodeId,
    now: input.now,
    maxStalenessMs,
  })) {
    const lastHeartbeatAt = dbHeartbeat !== null ? Math.max(dbHeartbeat, lease.updatedAt) : lease.updatedAt;
    return { online: true, lastHeartbeatAt, lease, storeError: false };
  }

  return { online: dbOnline, lastHeartbeatAt: dbHeartbeat, lease: null, storeError: false };
}

export async function resolveEffectivePresenceBatch<
  T extends {
    serverId: string;
    dbNodeId?: string | null;
    dbStatus: string | null | undefined;
    dbLastHeartbeatAt: number | null | undefined;
  },
>(
  items: readonly T[],
  now: number,
  maxStalenessMs = MACHINE_PRESENCE_STALENESS_MS,
  presenceStore: PresenceRouteStore | null = getPresenceRouteStore(),
): Promise<Map<string, EffectivePresenceResult>> {
  const results = new Map<string, EffectivePresenceResult>();
  if (items.length === 0) return results;

  if (!presenceStore) {
    for (const item of items) {
      const dbHeartbeat = typeof item.dbLastHeartbeatAt === 'number' && Number.isFinite(item.dbLastHeartbeatAt)
        ? item.dbLastHeartbeatAt
        : null;
      const online = item.dbStatus === MACHINE_PRESENCE_STATUS.ONLINE
        && dbHeartbeat !== null
        && now - dbHeartbeat < maxStalenessMs;
      results.set(item.serverId, { online, lastHeartbeatAt: dbHeartbeat, lease: null, storeError: false });
    }
    return results;
  }

  await Promise.all(items.map(async (item) => {
    const resolved = await resolveEffectivePresenceState({
      serverId: item.serverId,
      dbNodeId: item.dbNodeId,
      dbStatus: item.dbStatus,
      dbLastHeartbeatAt: item.dbLastHeartbeatAt,
      now,
      maxStalenessMs,
      presenceStore,
    });
    results.set(item.serverId, resolved);
  }));
  return results;
}
