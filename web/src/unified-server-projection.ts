import type { SharedEntrySummary } from './api.js';
import type { OnlineServerInfo } from './server-selection.js';
import { sortServersByPreference, type ServerOrderEntry } from './server-order.js';
import {
  classifyServerPresence,
  type SharedPresenceState,
  type SharedPresencePayload,
} from '@shared/tab-sharing.js';

export type { SharedPresenceState, SharedPresencePayload };
export { classifyServerPresence };

export interface UnifiedServerItem extends ServerOrderEntry {
  id: string;
  name: string;
  remark?: string | null;
  status: string;
  lastHeartbeatAt: number | null;
  statusObservedAt?: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt?: number;
  isSharedIn: boolean;
  sharedEntry?: SharedEntrySummary;
  server?: OnlineServerInfo;
  online: boolean;
  presence: SharedPresenceState;
  accountUserId?: string;
  accountBadge?: string;
}

export interface ServerPresenceObservation {
  status: string;
  lastHeartbeatAt: number | null;
  statusObservedAt?: number | null;
  source: 'grant' | 'daemon' | 'pod-pong' | 'fallback';
}

/**
 * Coherently select the authoritative presence observation between a cached visited server
 * snapshot and an active shared grant.
 *
 * Rules:
 * 1. Status and heartbeat are kept TOGETHER as a coherent observation, never mixing
 *    an offline status from one source with a heartbeat timestamp from another.
 * 2. An authoritative DB grant presence wins over an older cached offline snapshot when
 *    grantObservedAt > serverObservedAt, permitting fresh recovery.
 * 3. WS pod-pong pings on visited servers are NOT daemon liveness and must not override
 *    authoritative DB grant presence.
 * 4. Genuine daemon disconnection / offline events from the visited session take
 *    precedence if their statusObservedAt is equal or newer than the grant's observation.
 * 5. If neither source carries a verified numeric heartbeat, the status falls back safely
 *    and classifies as 'unknown' rather than asserting offline.
 */
export function resolveCoherentPresenceObservation(
  server: OnlineServerInfo | null | undefined,
  grant: SharedEntrySummary | null | undefined,
): ServerPresenceObservation {
  const grantHeartbeat = typeof grant?.lastHeartbeatAt === 'number' && Number.isFinite(grant.lastHeartbeatAt) && grant.lastHeartbeatAt > 0
    ? grant.lastHeartbeatAt
    : null;
  const grantStatus = grant?.serverStatus ?? 'active';

  const serverHeartbeat = typeof server?.lastHeartbeatAt === 'number' && Number.isFinite(server.lastHeartbeatAt) && server.lastHeartbeatAt > 0
    ? server.lastHeartbeatAt
    : null;
  const serverStatus = server?.status ?? 'active';
  const serverIsPodPong = (server as { heartbeatSource?: string })?.heartbeatSource === 'pod-pong';

  const serverObservedAt = typeof (server as any)?.statusObservedAt === 'number' && Number.isFinite((server as any).statusObservedAt)
    ? (server as any).statusObservedAt as number
    : (serverHeartbeat ?? 0);
  const grantObservedAt = typeof (grant as any)?.statusObservedAt === 'number' && Number.isFinite((grant as any).statusObservedAt)
    ? (grant as any).statusObservedAt as number
    : (grantHeartbeat ?? 0);

  // 1. Visited server has a genuine offline event that has NOT been superseded by a strictly newer grant
  if (serverStatus === 'offline' && !serverIsPodPong) {
    if (grantHeartbeat === null || serverObservedAt >= grantObservedAt) {
      return {
        status: 'offline',
        lastHeartbeatAt: serverHeartbeat ?? grantHeartbeat,
        statusObservedAt: serverObservedAt,
        source: 'daemon',
      };
    }
    // grantObservedAt > serverObservedAt: a fresh authoritative grant arrived AFTER the offline event!
    return {
      status: grantStatus,
      lastHeartbeatAt: grantHeartbeat,
      statusObservedAt: grantObservedAt,
      source: 'grant',
    };
  }

  // 2. Grant carries authoritative heartbeat from DB
  if (grantHeartbeat !== null) {
    if (serverIsPodPong || serverHeartbeat === null || grantHeartbeat > serverHeartbeat || (grantHeartbeat === serverHeartbeat && grantObservedAt >= serverObservedAt)) {
      return {
        status: grantStatus,
        lastHeartbeatAt: grantHeartbeat,
        statusObservedAt: grantObservedAt,
        source: 'grant',
      };
    }
    // Visited server has a newer genuine daemon event
    return {
      status: serverStatus,
      lastHeartbeatAt: serverHeartbeat,
      statusObservedAt: serverObservedAt,
      source: 'daemon',
    };
  }

  // 3. Grant has no heartbeat, but visited server has genuine daemon heartbeat
  if (serverHeartbeat !== null && !serverIsPodPong) {
    return {
      status: serverStatus,
      lastHeartbeatAt: serverHeartbeat,
      statusObservedAt: serverObservedAt,
      source: 'daemon',
    };
  }

  // 4. Neither carries an authoritative heartbeat (legacy peer or missing presence)
  return {
    status: grant?.serverStatus ?? server?.status ?? 'active',
    lastHeartbeatAt: null,
    statusObservedAt: null,
    source: 'fallback',
  };
}

export function getServerPresence(
  server: { status?: string | null; lastHeartbeatAt?: number | null; presence?: SharedPresenceState; heartbeatSource?: string | null } | null | undefined,
  now = Date.now(),
): SharedPresenceState {
  return classifyServerPresence(server, now);
}

function grantScore(grant: SharedEntrySummary): number {
  const kindScore = grant.target.kind === 'server' ? 20 : grant.target.kind === 'main' ? 10 : 0;
  return kindScore + (grant.role === 'participant' ? 2 : 1);
}

function compareGrants(a: SharedEntrySummary, b: SharedEntrySummary): number {
  const diff = grantScore(b) - grantScore(a);
  if (diff !== 0) return diff;
  return a.id.localeCompare(b.id);
}

function resolveSharedServerDisplayName(grant: SharedEntrySummary, inventoryServerName?: string | null): string {
  if (grant.target.kind === 'server') {
    return grant.targetLabel?.trim() || grant.serverName || inventoryServerName?.trim() || grant.serverId;
  }
  return grant.serverName?.trim() || inventoryServerName?.trim() || grant.targetLabel?.trim() || grant.serverId;
}

/**
 * Project a unified server list combining owned/opened servers with deduplicated active shared entries
 * (both whole-server shares and merged per-server session/subsession shares).
 * Deduplicates by serverId: owned servers take precedence and never downgrade ownership.
 * Non-owned servers in inventory retain their active shared grant to preserve scoped navigation proof.
 * Shared entries without prior verified heartbeat classify distinctly as presence: 'unknown'.
 */
export function projectUnifiedServerList<T extends OnlineServerInfo>(
  servers: readonly T[],
  sharedEntries: readonly SharedEntrySummary[],
  ownedServerIds: ReadonlySet<string>,
  serverOrder: readonly string[] = [],
  serverPinned: readonly string[] = [],
  now = Date.now(),
): UnifiedServerItem[] {
  // 1. Group active grants by serverId, retaining the single best grant per serverId in a single pass
  const bestGrantByServerId = new Map<string, SharedEntrySummary>();
  for (const grant of sharedEntries) {
    if (grant.status !== 'active') continue;
    const existing = bestGrantByServerId.get(grant.serverId);
    if (!existing || compareGrants(grant, existing) < 0) {
      bestGrantByServerId.set(grant.serverId, grant);
    }
  }

  const seenServerIds = new Set<string>();
  const unifiedItems: UnifiedServerItem[] = [];

  // 2. Existing servers in inventory
  for (const server of servers) {
    const isOwned = ownedServerIds.has(server.id);
    const isCompanionOwned = !isOwned && Boolean(server.accountUserId);
    if (isOwned || isCompanionOwned) {
      seenServerIds.add(server.id);
      const presence = classifyServerPresence(server, now);
      unifiedItems.push({
        id: server.id,
        name: server.name,
        ...(server.remark ? { remark: server.remark } : {}),
        status: server.status,
        lastHeartbeatAt: server.lastHeartbeatAt,
        statusObservedAt: (server as { statusObservedAt?: number | null }).statusObservedAt,
        daemonVersion: (server as { daemonVersion?: string | null }).daemonVersion,
        latestDaemonVersion: (server as { latestDaemonVersion?: string | null }).latestDaemonVersion,
        createdAt: server.createdAt,
        isSharedIn: false,
        sharedEntry: undefined,
        server,
        presence,
        online: presence === 'online',
        ...(server.accountUserId ? { accountUserId: server.accountUserId } : {}),
        ...(server.accountBadge ? { accountBadge: server.accountBadge } : {}),
      });
    } else {
      // Non-owned server in inventory: only project if an active grant exists,
      // and carry its exact grant to preserve recheckable scoped share authority.
      const grant = bestGrantByServerId.get(server.id);
      if (grant) {
        seenServerIds.add(server.id);
        const displayName = resolveSharedServerDisplayName(grant, server.name);

        const observation = resolveCoherentPresenceObservation(server, grant);
        const presence = classifyServerPresence(observation, now);

        unifiedItems.push({
          id: server.id,
          name: displayName,
          ...((server.remark ?? grant.serverRemark) ? { remark: server.remark ?? grant.serverRemark } : {}),
          status: observation.status,
          lastHeartbeatAt: observation.lastHeartbeatAt,
          statusObservedAt: observation.statusObservedAt,
          daemonVersion: (server as { daemonVersion?: string | null }).daemonVersion,
          latestDaemonVersion: (server as { latestDaemonVersion?: string | null }).latestDaemonVersion,
          createdAt: server.createdAt,
          isSharedIn: true,
          sharedEntry: grant,
          server: {
            ...server,
            status: observation.status,
            lastHeartbeatAt: observation.lastHeartbeatAt,
            statusObservedAt: observation.statusObservedAt,
          },
          presence,
          online: presence === 'online',
          ...(grant.accountUserId ? { accountUserId: grant.accountUserId } : {}),
          ...(grant.accountBadge ? { accountBadge: grant.accountBadge } : {}),
        });
      }
    }
  }

  // 3. Newly discovered shared-in entries (whole-server OR merged session/subsession shares) not yet in inventory
  for (const [serverId, grant] of bestGrantByServerId.entries()) {
    if (seenServerIds.has(serverId) || ownedServerIds.has(serverId)) {
      continue;
    }
    seenServerIds.add(serverId);
    const displayName = resolveSharedServerDisplayName(grant);

    const observation = resolveCoherentPresenceObservation(null, grant);
    const presence = classifyServerPresence(observation, now);

    unifiedItems.push({
      id: grant.serverId,
      name: displayName,
      ...(grant.serverRemark ? { remark: grant.serverRemark } : {}),
      status: observation.status,
      lastHeartbeatAt: observation.lastHeartbeatAt,
      statusObservedAt: observation.statusObservedAt,
      isSharedIn: true,
      sharedEntry: grant,
      presence,
      online: presence === 'online',
      ...(grant.accountUserId ? { accountUserId: grant.accountUserId } : {}),
      ...(grant.accountBadge ? { accountBadge: grant.accountBadge } : {}),
    });
  }

  // 4. Stable order respecting user preferences (pinned servers first, then order, then unranked)
  return sortServersByPreference(unifiedItems, serverOrder, serverPinned);
}

/**
 * Filter shared entries to only those that are NOT whole-server shares,
 * preserving restricted tab and subsession shares (e.g. university, jdzs, zhilan)
 * for the dedicated shared entries panel.
 */
export function filterRestrictedSharedEntries(
  sharedEntries: readonly SharedEntrySummary[],
): SharedEntrySummary[] {
  return sharedEntries.filter((entry) => entry.target.kind !== 'server');
}
