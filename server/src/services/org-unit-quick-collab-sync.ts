/**
 * Idempotent synchronization linking OPC 2.0 subordinate org-unit head sessions
 * into their parent org-unit head session's Quick-Collab agent roster.
 *
 * Guarantees:
 * - Only links child units whose `parentId === parent.id` when both units have
 *   valid `(headServerId, headSessionKey)` pairs pointing to different sessions.
 * - Cross-server subordinate department heads link cleanly with exact `targetServerId`.
 * - Respects `quick_collab_agent_dismissals` so entries explicitly removed by the
 *   user are NEVER resurrected on subsequent writes, reads, or modal opens.
 * - Serializes inserts via `withQuickCollabRosterLock`, enforces
 *   `QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW`, and uses `ON CONFLICT DO NOTHING`
 *   so existing user-customized aliases are never overwritten.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { getOrgUnitTreeSnapshot } from '../db/org-units-queries.js';
import { withQuickCollabRosterLock } from '../routes/quick-collab-auto-sync.js';
import type { OrgUnitRecord, OrgUnitTreeSnapshot } from '../../../shared/org-units.js';
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
  sanitizeQuickCollabAlias,
} from '../../../shared/quick-collab-agents.js';

export interface SubordinateOrgUnitLink {
  parentUnit: OrgUnitRecord;
  childUnit: OrgUnitRecord;
  hostServerId: string;
  hostSessionKey: string;
  targetServerId: string;
  targetSessionKey: string;
  alias: string | null;
}

export interface SyncOrgUnitQuickCollabResult {
  addedCount: number;
  skippedDismissed: number;
  skippedMissing: number;
  affectedHosts: Array<{ hostServerId: string; hostSessionKey: string; addedCount: number }>;
}

interface ExistingAgentKeyRow {
  target_server_id: string;
  target_session_key: string;
  sort_order?: number;
}

interface DismissalKeyRow {
  target_server_id: string;
  target_session_key: string;
}

export type QuickCollabTargetResolver = (
  db: Database,
  userId: string,
  targetServerId: string,
  targetSessionKey: string,
  now: number,
) => Promise<{ ok: true; sessionId: string | null } | { ok: false }>;

function hasValidHeadPair(unit: OrgUnitRecord): unit is OrgUnitRecord & {
  headServerId: string;
  headSessionKey: string;
} {
  return Boolean(
    unit.headServerId?.trim()
    && unit.headSessionKey?.trim()
    && !isQuickCollabSubSessionKey(unit.headSessionKey.trim()),
  );
}

/** Collect all direct parent -> child org-unit head links from a snapshot. */
export function collectSubordinateOrgUnitLinks(
  snapshot: OrgUnitTreeSnapshot,
  filter?: { hostServerId?: string; hostSessionKey?: string; parentUnitIds?: ReadonlySet<string> },
): SubordinateOrgUnitLink[] {
  const unitById = new Map<string, OrgUnitRecord>();
  for (const unit of snapshot.units) {
    unitById.set(unit.id, unit);
  }
  const links: SubordinateOrgUnitLink[] = [];
  const seenPairs = new Set<string>();
  const sortedUnits = [...snapshot.units].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
  for (const child of sortedUnits) {
    if (!child.parentId || !hasValidHeadPair(child)) continue;
    if (filter?.parentUnitIds && !filter.parentUnitIds.has(child.parentId)) continue;
    const parent = unitById.get(child.parentId);
    if (!parent || !hasValidHeadPair(parent)) continue;

    const hostServerId = parent.headServerId.trim();
    const hostSessionKey = parent.headSessionKey.trim();
    const targetServerId = child.headServerId.trim();
    const targetSessionKey = child.headSessionKey.trim();
    if (hostServerId === targetServerId && hostSessionKey === targetSessionKey) continue;
    if (filter?.hostServerId && filter.hostServerId !== hostServerId) continue;
    if (filter?.hostSessionKey && filter.hostSessionKey !== hostSessionKey) continue;

    const pairKey = `${hostServerId}\0${hostSessionKey}\0${targetServerId}\0${targetSessionKey}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    links.push({
      parentUnit: parent,
      childUnit: child,
      hostServerId,
      hostSessionKey,
      targetServerId,
      targetSessionKey,
      alias: sanitizeQuickCollabAlias(child.name),
    });
  }
  return links;
}

/**
 * Resolve department names for subordinate org-unit heads linked to a given host window.
 * Key format: `${targetServerId}\0${targetSessionKey}`.
 */
export async function getSubordinateOrgUnitNamesForHost(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    snapshot?: OrgUnitTreeSnapshot;
  },
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!input.userId || !input.hostServerId || !input.hostSessionKey) return result;
  const snapshot = input.snapshot ?? await getOrgUnitTreeSnapshot(db, input.userId);
  const links = collectSubordinateOrgUnitLinks(snapshot, {
    hostServerId: input.hostServerId,
    hostSessionKey: input.hostSessionKey,
  });
  for (const link of links) {
    result.set(`${link.targetServerId}\0${link.targetSessionKey}`, link.childUnit.name);
  }
  return result;
}

/**
 * Batch resolve subordinate org-unit names for multiple `(hostServerId, hostSessionKey)` pairs
 * with a single org-unit snapshot query.
 * Key format: `${hostServerId}\0${hostSessionKey}\0${targetServerId}\0${targetSessionKey}`.
 */
export async function getSubordinateOrgUnitNamesMap(
  db: Database,
  userId: string,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!userId) return result;
  const snapshot = await getOrgUnitTreeSnapshot(db, userId);
  for (const link of collectSubordinateOrgUnitLinks(snapshot)) {
    result.set(
      `${link.hostServerId}\0${link.hostSessionKey}\0${link.targetServerId}\0${link.targetSessionKey}`,
      link.childUnit.name,
    );
  }
  return result;
}

/**
 * Sync subordinate org-unit heads into their parent head windows' `quick_collab_agents`.
 * Safe to invoke on org-unit mutations, explicit sync requests, and read-time backfills.
 */
export async function syncOrgUnitChildrenToParentQuickCollab(
  db: Database,
  input: {
    userId: string;
    snapshot?: OrgUnitTreeSnapshot;
    hostServerId?: string;
    hostSessionKey?: string;
    parentUnitIds?: ReadonlySet<string>;
    now: number;
    /** Authoritative target session resolver (reuse `authorizeQuickCollabSession`). */
    resolveTarget: QuickCollabTargetResolver;
    /** Optional post-commit callback invoked once per host window that gained >= 1 row. */
    onHostUpdated?: (hostServerId: string, hostSessionKey: string, addedCount: number) => Promise<void>;
  },
): Promise<SyncOrgUnitQuickCollabResult> {
  const { userId, now, hostServerId, hostSessionKey, parentUnitIds, onHostUpdated } = input;
  if (!userId) {
    return { addedCount: 0, skippedDismissed: 0, skippedMissing: 0, affectedHosts: [] };
  }
  const snapshot = input.snapshot ?? await getOrgUnitTreeSnapshot(db, userId);
  const allLinks = collectSubordinateOrgUnitLinks(snapshot, {
    ...(hostServerId ? { hostServerId } : {}),
    ...(hostSessionKey ? { hostSessionKey } : {}),
    ...(parentUnitIds ? { parentUnitIds } : {}),
  });
  if (allLinks.length === 0) {
    return { addedCount: 0, skippedDismissed: 0, skippedMissing: 0, affectedHosts: [] };
  }

  // Group links by host window so each roster lock is acquired once per parent head.
  const byHost = new Map<string, { hostServerId: string; hostSessionKey: string; links: SubordinateOrgUnitLink[] }>();
  for (const link of allLinks) {
    const key = `${link.hostServerId}\0${link.hostSessionKey}`;
    let group = byHost.get(key);
    if (!group) {
      group = { hostServerId: link.hostServerId, hostSessionKey: link.hostSessionKey, links: [] };
      byHost.set(key, group);
    }
    group.links.push(link);
  }

  let totalAdded = 0;
  let totalSkippedDismissed = 0;
  let totalSkippedMissing = 0;
  const affectedHosts: Array<{ hostServerId: string; hostSessionKey: string; addedCount: number }> = [];

  for (const group of byHost.values()) {
    // Resolve valid target session IDs via the authoritative resolver before taking the roster lock.
    const verifiedLinks: Array<SubordinateOrgUnitLink & { targetSessionId: string | null }> = [];
    for (const link of group.links) {
      const res = await input.resolveTarget(db, userId, link.targetServerId, link.targetSessionKey, now);
      if (!res.ok) {
        totalSkippedMissing += 1;
        continue;
      }
      verifiedLinks.push({ ...link, targetSessionId: res.sessionId });
    }

    if (verifiedLinks.length === 0) continue;

    const hostOutcome = await withQuickCollabRosterLock(
      db,
      userId,
      group.hostServerId,
      group.hostSessionKey,
      async (tx) => {
        const existingRows = await tx.query<ExistingAgentKeyRow>(
          `SELECT target_server_id, target_session_key, sort_order
             FROM quick_collab_agents
            WHERE user_id = $1
              AND host_server_id = $2
              AND host_session_key = $3`,
          [userId, group.hostServerId, group.hostSessionKey],
        );
        const existingSet = new Set(existingRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));
        let nextSortOrder = existingRows.reduce((max, r) => Math.max(max, Number(r.sort_order ?? 0) + 1), 0);

        const dismissedRows = await tx.query<DismissalKeyRow>(
          `SELECT target_server_id, target_session_key
             FROM quick_collab_agent_dismissals
            WHERE user_id = $1
              AND host_server_id = $2
              AND host_session_key = $3`,
          [userId, group.hostServerId, group.hostSessionKey],
        );
        const dismissedSet = new Set(dismissedRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));

        let insertedCount = 0;
        let skippedDismissed = 0;
        for (const link of verifiedLinks) {
          const pairKey = `${link.targetServerId}\0${link.targetSessionKey}`;
          if (existingSet.has(pairKey)) continue;
          if (dismissedSet.has(pairKey)) {
            skippedDismissed += 1;
            continue;
          }
          if (existingRows.length + insertedCount >= QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW) {
            break;
          }
          const id = `qca_${randomUUID()}`;
          const inserted = await tx.queryOne<{ id: string }>(
            `INSERT INTO quick_collab_agents (
               id, user_id, host_server_id, host_session_key,
               target_server_id, target_session_key, target_session_id,
               target_kind, custom_alias, sort_order, created_at, updated_at
             )
             SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::text, $10::integer, $11::bigint, $11::bigint
              WHERE (
                SELECT COUNT(*)
                  FROM quick_collab_agents
                 WHERE user_id = $2::text
                   AND host_server_id = $3::text
                   AND host_session_key = $4::text
              ) < $12::integer
                AND NOT EXISTS (
                  SELECT 1
                    FROM quick_collab_agent_dismissals
                   WHERE user_id = $2::text
                     AND host_server_id = $3::text
                     AND host_session_key = $4::text
                     AND target_server_id = $5::text
                     AND target_session_key = $6::text
                )
             ON CONFLICT (user_id, host_server_id, host_session_key, target_server_id, target_session_key)
             DO NOTHING
             RETURNING id`,
            [
              id,
              userId,
              group.hostServerId,
              group.hostSessionKey,
              link.targetServerId,
              link.targetSessionKey,
              link.targetSessionId,
              QUICK_COLLAB_TARGET_KINDS.MAIN,
              link.alias,
              nextSortOrder,
              now,
              QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW,
            ],
          );
          if (inserted) {
            insertedCount += 1;
            nextSortOrder += 1;
            existingSet.add(pairKey);
          }
        }
        return { insertedCount, skippedDismissed };
      },
    );

    totalAdded += hostOutcome.insertedCount;
    totalSkippedDismissed += hostOutcome.skippedDismissed;
    if (hostOutcome.insertedCount > 0) {
      affectedHosts.push({
        hostServerId: group.hostServerId,
        hostSessionKey: group.hostSessionKey,
        addedCount: hostOutcome.insertedCount,
      });
      if (onHostUpdated) {
        await onHostUpdated(group.hostServerId, group.hostSessionKey, hostOutcome.insertedCount);
      }
    }
  }

  return {
    addedCount: totalAdded,
    skippedDismissed: totalSkippedDismissed,
    skippedMissing: totalSkippedMissing,
    affectedHosts,
  };
}

/** Convenience wrapper for syncing a single parent host window during Quick-Collab read paths. */
export async function syncSubordinateOrgUnitsForHost(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    now: number;
    onAdded?: (addedCount: number) => Promise<void>;
    resolveTarget: QuickCollabTargetResolver;
  },
): Promise<{ addedCount: number }> {
  const res = await syncOrgUnitChildrenToParentQuickCollab(db, {
    userId: input.userId,
    hostServerId: input.hostServerId,
    hostSessionKey: input.hostSessionKey,
    now: input.now,
    resolveTarget: input.resolveTarget,
    ...(input.onAdded
      ? {
          onHostUpdated: async (_s, _k, added) => {
            await input.onAdded!(added);
          },
        }
      : {}),
  });
  return { addedCount: res.addedCount };
}

/**
 * Count subordinate org-unit heads eligible for Quick-Collab sync on a host window,
 * strictly excluding already-added rows and dismissed rows.
 */
export async function countSyncableSubordinateOrgUnitsForHost(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    now: number;
    resolveTarget: QuickCollabTargetResolver;
    snapshot?: OrgUnitTreeSnapshot;
  },
): Promise<number> {
  const { userId, hostServerId, hostSessionKey, now, resolveTarget } = input;
  if (!userId || !hostServerId || !hostSessionKey) return 0;
  const snapshot = input.snapshot ?? await getOrgUnitTreeSnapshot(db, userId);
  const links = collectSubordinateOrgUnitLinks(snapshot, { hostServerId, hostSessionKey });
  if (links.length === 0) return 0;

  const existingRows = await db.query<ExistingAgentKeyRow>(
    `SELECT target_server_id, target_session_key
       FROM quick_collab_agents
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3`,
    [userId, hostServerId, hostSessionKey],
  );
  const existingSet = new Set(existingRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));
  if (existingRows.length >= QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW) return 0;

  const dismissedRows = await db.query<DismissalKeyRow>(
    `SELECT target_server_id, target_session_key
       FROM quick_collab_agent_dismissals
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3`,
    [userId, hostServerId, hostSessionKey],
  );
  const dismissedSet = new Set(dismissedRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));

  let count = 0;
  for (const link of links) {
    const key = `${link.targetServerId}\0${link.targetSessionKey}`;
    if (existingSet.has(key) || dismissedSet.has(key)) continue;
    const auth = await resolveTarget(db, userId, link.targetServerId, link.targetSessionKey, now);
    if (auth.ok) count += 1;
  }
  return count;
}
