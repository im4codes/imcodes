/**
 * Canonical physical-host identity for remote desktop.
 *
 * One physical desktop can appear in `servers` twice: as a FULL daemon and as
 * the controlled-node endpoint that daemon enrolled (`servers.host_server_id`).
 * Public identity, password authority, link authority and the collaboration
 * budget belong to the desktop, so every operation here keys on a canonical
 * host principal rather than on either endpoint row.
 *
 * Nothing in this module enables guest access. It provides the persistence and
 * allocation primitives the access track consumes later.
 *
 * Public-ID range and rejection rules are authoritative in the shared access
 * contract. This module only keeps compatibility wrappers for existing Server
 * callers and tests; it must not restate those rules.
 */

import { randomInt, randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_LIMITS } from '../../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
  resolveRemoteDesktopSessionProfile,
} from '../../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_PUBLIC_ID,
  isAcceptableRemoteDesktopPublicNodeId,
  isCanonicalRemoteDesktopConnectNodeIdString,
  isProhibitedRemoteDesktopPublicIdPattern,
} from '../../../shared/remote-desktop-access.js';
import type { RemoteDesktopActorSource } from '../../../shared/remote-desktop-access.js';
import { resolveEffectivePresenceState } from '../util/presence-route.js';

/** Inclusive lower bound of the public node ID range. */
export const PUBLIC_NODE_ID_MIN = REMOTE_DESKTOP_PUBLIC_ID.MIN;
/** Inclusive upper bound of the public node ID range. */
export const PUBLIC_NODE_ID_MAX = REMOTE_DESKTOP_PUBLIC_ID.MAX;
/** Bounded retry budget for pattern rejection plus collision retry. */
export const PUBLIC_NODE_ID_ALLOCATION_ATTEMPTS = REMOTE_DESKTOP_PUBLIC_ID.MAX_ALLOCATION_ATTEMPTS;

/** Endpoint kinds that can back a canonical host. */
export const HOST_ENDPOINT_ROLE = { FULL: 'full', CONTROLLED: 'controlled' } as const;
export type HostEndpointRole = (typeof HOST_ENDPOINT_ROLE)[keyof typeof HOST_ENDPOINT_ROLE];

/** Guest admission stays closed while a linkage conflict is unresolved. */
export const HOST_MERGE_STATE = { RESOLVED: 'resolved', CONFLICT_PENDING: 'conflict_pending' } as const;
export type HostMergeState = (typeof HOST_MERGE_STATE)[keyof typeof HOST_MERGE_STATE];

/** Typed failures. Callers map these to wire errors; no reason text is public. */
export const HOST_IDENTITY_ERROR = {
  ALLOCATION_EXHAUSTED: 'allocation_exhausted',
  HOST_NOT_FOUND: 'host_not_found',
  NO_ACTIVE_PUBLIC_ID: 'no_active_public_id',
  CONFLICT_NOT_FOUND: 'conflict_not_found',
  SURVIVOR_NOT_IN_CONFLICT: 'survivor_not_in_conflict',
} as const;
export type HostIdentityErrorCode = (typeof HOST_IDENTITY_ERROR)[keyof typeof HOST_IDENTITY_ERROR];

export class HostIdentityError extends Error {
  constructor(readonly code: HostIdentityErrorCode) {
    super(code);
    this.name = 'HostIdentityError';
  }
}

/**
 * Injectable uniform sampler over an inclusive integer range.
 *
 * Production uses `crypto.randomInt`. Tests inject a deterministic sequence so
 * prohibited patterns and collisions can be forced rather than waited for.
 */
export type PublicNodeIdRandom = (minInclusive: number, maxExclusive: number) => number;
export type FullEndpointEligibility = (serverId: string) => boolean | Promise<boolean>;

/**
 * Cross-pod eligibility for the pre-proof guest boundary.
 *
 * Invitation/password proof happens before the caller may learn `serverId`, so
 * ingress cannot yet route that request to the pod holding the daemon socket.
 * The durable heartbeat is therefore the only correct fleet-wide liveness
 * source at this boundary. The owning pod rechecks its exact live generation
 * when the short-lived bootstrap is redeemed.
 */
export function createPostgresRemoteDesktopEndpointEligibility(input: {
  db: Database;
  now?: () => number;
}): FullEndpointEligibility {
  return async (serverId) => {
    const row = await input.db.queryOne<{ status: string | null; last_heartbeat_at: number | null; node_id?: string | null }>(
      'SELECT status, last_heartbeat_at, node_id FROM servers WHERE id = $1',
      [serverId],
    );
    const now = (input.now ?? Date.now)();
    const presence = await resolveEffectivePresenceState({
      serverId,
      dbNodeId: row?.node_id ?? null,
      dbStatus: row?.status,
      dbLastHeartbeatAt: row?.last_heartbeat_at,
      now,
    });
    return presence.online;
  };
}

export const PRINCIPAL_GUEST_SESSION_LIMIT = Math.min(
  REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE,
  REMOTE_DESKTOP_LIMITS.MAX_PEER_CONNECTIONS_PER_WORKER,
  REMOTE_DESKTOP_LIMITS.MAX_TURN_ALLOCATIONS_PER_MACHINE,
);

export const defaultPublicNodeIdRandom: PublicNodeIdRandom = (min, max) => randomInt(min, max);

/**
 * Deterministic rejection rules. A candidate is prohibited when it contains:
 *   1. four or more zero digits in total;
 *   2. a run of four identical digits;
 *   3. a strictly ascending or descending run of four digits, no wrap;
 *   4. a two- or three-digit motif repeated across six or more consecutive digits.
 *
 * These are exact. Do not add implementation-local notions of "obvious".
 */
export function isProhibitedPublicNodeId(candidate: string): boolean {
  if (!/^\d{10}$/.test(candidate)) return true;
  return isProhibitedRemoteDesktopPublicIdPattern(Number(candidate));
}

/** True when a value is a syntactically well-formed, non-prohibited public ID. */
export function isAllocatablePublicNodeId(candidate: string): boolean {
  if (!/^[5-9]\d{9}$/.test(candidate)) return false;
  return isAcceptableRemoteDesktopPublicNodeId(Number(candidate));
}

/**
 * Rejection-sample one candidate that passes the shared pattern rules.
 * Uniqueness is the database's job; this only filters shape.
 */
export function samplePublicNodeId(
  random: PublicNodeIdRandom = defaultPublicNodeIdRandom,
  attempts: number = PUBLIC_NODE_ID_ALLOCATION_ATTEMPTS,
): string | null {
  for (let i = 0; i < attempts; i += 1) {
    const candidate = String(random(PUBLIC_NODE_ID_MIN, PUBLIC_NODE_ID_MAX + 1));
    if (isAllocatablePublicNodeId(candidate)) return candidate;
  }
  return null;
}

interface ServerIdentityRow {
  id: string;
  user_id: string;
  node_role: string;
  host_server_id: string | null;
  controlled_capabilities: unknown;
}

interface EndpointRow {
  server_id: string;
  host_id: string;
  endpoint_role: string;
}

function hasRemoteDesktopCapability(raw: unknown): boolean {
  // A complete session profile of any platform. Checking for the Windows v2
  // token meant a macOS node advertising a full v3 profile never got a
  // canonical host: no host endpoint, so every session it was asked for stopped
  // right after being requested.
  return Array.isArray(raw)
    && resolveRemoteDesktopSessionProfile(raw.filter((item): item is string => typeof item === 'string')) !== null;
}

/**
 * Controlled endpoints persist this capability in `controlled_capabilities`.
 * FULL-daemon capability is live bridge state and is deliberately supplied to
 * `resolveExecutionEndpoint` as a callback rather than inferred from this row.
 */
export function isEligibleEndpoint(row: Pick<ServerIdentityRow, 'controlled_capabilities'>): boolean {
  return hasRemoteDesktopCapability(row.controlled_capabilities);
}

/**
 * Resolve the canonical host a `servers` row should belong to, creating it when
 * absent. Idempotent: repeated calls for the same endpoint return the same host.
 *
 * A controlled endpoint enrolled from a FULL daemon (`host_server_id`) joins
 * that daemon's host. Where both endpoints already carry different hosts the
 * caller receives a conflict rather than a silent merge.
 */
async function acquireCanonicalHostInitLockTx(tx: Database, key: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rd_host_init:${key}`]);
}

async function findSameUserLinkRootTx(
  tx: Database,
  serverId: string,
): Promise<{ rootId: string; userId: string } | null> {
  const row = await tx.queryOne<{ root_id: string; user_id: string }>(
    `WITH RECURSIVE origin AS (
       SELECT id, user_id FROM servers WHERE id = $1
     ),
     up AS (
       SELECT s.id, s.user_id, s.host_server_id, ARRAY[s.id] AS path
         FROM servers s
         JOIN origin o ON s.id = o.id
       UNION ALL
       SELECT p.id, p.user_id, p.host_server_id, u.path || p.id
         FROM servers p
         JOIN up u ON p.id = u.host_server_id
        WHERE p.user_id = u.user_id
          AND NOT (p.id = ANY(u.path))
     ),
     roots AS (
       SELECT u.id AS root_id, u.user_id, array_length(u.path, 1) AS depth
         FROM up u
        WHERE u.host_server_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM servers p
              WHERE p.id = u.host_server_id AND p.user_id = u.user_id
           )
           OR EXISTS (
             SELECT 1 FROM servers p
              WHERE p.id = u.host_server_id AND p.user_id = u.user_id AND p.id = ANY(u.path)
           )
     )
     SELECT root_id, user_id
       FROM roots
      ORDER BY depth DESC, root_id
      LIMIT 1`,
    [serverId],
  );
  return row ? { rootId: row.root_id, userId: row.user_id } : null;
}

async function findSameUserLinkComponentIdsTx(
  tx: Database,
  rootId: string,
  userId: string,
): Promise<string[]> {
  const rows = await tx.query<{ id: string }>(
    `WITH RECURSIVE comp AS (
       SELECT id, ARRAY[id] AS path
         FROM servers
        WHERE id = $1 AND user_id = $2
       UNION ALL
       SELECT c.id, comp.path || c.id
         FROM servers c
         JOIN comp ON c.host_server_id = comp.id
        WHERE c.user_id = $2
          AND NOT (c.id = ANY(comp.path))
     )
     SELECT DISTINCT id FROM comp ORDER BY id`,
    [rootId, userId],
  );
  return rows.map((r) => r.id);
}

async function attachUnmappedLinkedChildrenTx(tx: Database, input: {
  memberRows: ServerIdentityRow[];
  skipIds: Set<string>;
  hostId: string;
  ownerUserId: string;
  now: number;
}): Promise<{ conflict: boolean }> {
  for (const member of input.memberRows) {
    if (input.skipIds.has(member.id)) continue;
    const memberRole: HostEndpointRole = member.node_role === HOST_ENDPOINT_ROLE.CONTROLLED
      ? HOST_ENDPOINT_ROLE.CONTROLLED
      : HOST_ENDPOINT_ROLE.FULL;
    const childAttached = await attachEndpointTx(tx, {
      serverId: member.id,
      hostId: input.hostId,
      ownerUserId: member.user_id,
      role: memberRole,
      now: input.now,
    });
    if (!childAttached) {
      const childWinner = await tx.queryOne<EndpointRow>(
        'SELECT server_id, host_id, endpoint_role FROM remote_desktop_host_endpoints WHERE server_id = $1',
        [member.id],
      );
      if (childWinner && childWinner.host_id !== input.hostId) {
        await recordMergeConflictTx(tx, {
          ownerUserId: input.ownerUserId,
          hostA: input.hostId,
          hostB: childWinner.host_id,
          now: input.now,
        });
        return { conflict: true };
      }
    }
  }
  return { conflict: false };
}

function computeLockedSameUserLinkGroup(
  memberRows: readonly ServerIdentityRow[],
  serverId: string,
): { lockedRootId: string; connectedIds: string[] } {
  const byId = new Map(memberRows.map((row) => [row.id, row]));
  const target = byId.get(serverId);
  if (!target) throw new HostIdentityError(HOST_IDENTITY_ERROR.HOST_NOT_FOUND);

  const visitedUp = new Set<string>([target.id]);
  let cursor = target;
  while (cursor.host_server_id) {
    const parent = byId.get(cursor.host_server_id);
    if (!parent || parent.user_id !== target.user_id || visitedUp.has(parent.id)) {
      break;
    }
    visitedUp.add(parent.id);
    cursor = parent;
  }
  const lockedRootId = cursor.id;

  const childrenByParent = new Map<string, string[]>();
  for (const row of memberRows) {
    if (row.user_id !== target.user_id || !row.host_server_id) continue;
    const list = childrenByParent.get(row.host_server_id) ?? [];
    list.push(row.id);
    childrenByParent.set(row.host_server_id, list);
  }

  const connected = new Set<string>([lockedRootId]);
  const queue = [lockedRootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (connected.has(childId)) continue;
      connected.add(childId);
      queue.push(childId);
    }
  }

  return {
    lockedRootId,
    connectedIds: Array.from(connected).sort(),
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function ensureCanonicalHostForServer(input: {
  db: Database;
  serverId: string;
  now: number;
}): Promise<{ hostId: string; created: boolean; conflict: boolean }> {
  const { db, serverId, now } = input;

  return db.transaction(async (tx) => {
    const lockedRoots = new Set<string>();
    let rootInfo: { rootId: string; userId: string } | null = null;
    for (;;) {
      rootInfo = await findSameUserLinkRootTx(tx, serverId);
      if (!rootInfo) throw new HostIdentityError(HOST_IDENTITY_ERROR.HOST_NOT_FOUND);
      if (lockedRoots.has(rootInfo.rootId)) break;
      await acquireCanonicalHostInitLockTx(tx, rootInfo.rootId);
      lockedRoots.add(rootInfo.rootId);
    }

    let memberRows: ServerIdentityRow[] = [];
    let lockedRootId = rootInfo.rootId;
    for (let attempt = 0; ; attempt += 1) {
      await tx.exec('SAVEPOINT canonical_host_snapshot');

      const currentRoot = await findSameUserLinkRootTx(tx, serverId);
      if (!currentRoot) throw new HostIdentityError(HOST_IDENTITY_ERROR.HOST_NOT_FOUND);
      if (!lockedRoots.has(currentRoot.rootId)) {
        await tx.exec('ROLLBACK TO SAVEPOINT canonical_host_snapshot');
        await acquireCanonicalHostInitLockTx(tx, currentRoot.rootId);
        lockedRoots.add(currentRoot.rootId);
        continue;
      }

      const componentIds = await findSameUserLinkComponentIdsTx(tx, currentRoot.rootId, currentRoot.userId);
      if (!componentIds.includes(serverId)) componentIds.push(serverId);
      componentIds.sort();

      const candidateRows = await tx.query<ServerIdentityRow>(
        `SELECT id, user_id, node_role, host_server_id, controlled_capabilities
           FROM servers
          WHERE id = ANY($1::text[])
          ORDER BY id
          FOR UPDATE`,
        [componentIds],
      );
      const lockedGroup = computeLockedSameUserLinkGroup(candidateRows, serverId);
      const freshRoot = await findSameUserLinkRootTx(tx, serverId);
      if (!freshRoot) throw new HostIdentityError(HOST_IDENTITY_ERROR.HOST_NOT_FOUND);
      const freshComponentIds = await findSameUserLinkComponentIdsTx(tx, freshRoot.rootId, freshRoot.userId);
      if (!freshComponentIds.includes(serverId)) freshComponentIds.push(serverId);
      freshComponentIds.sort();

      const lockedRowIds = candidateRows.map((r) => r.id).sort();
      const snapshotConsistent = lockedGroup.lockedRootId === freshRoot.rootId
        && currentRoot.rootId === freshRoot.rootId
        && currentRoot.userId === freshRoot.userId
        && stringArraysEqual(lockedGroup.connectedIds, freshComponentIds)
        && stringArraysEqual(lockedGroup.connectedIds, lockedRowIds);

      if (snapshotConsistent) {
        await tx.exec('RELEASE SAVEPOINT canonical_host_snapshot');
        memberRows = candidateRows;
        lockedRootId = lockedGroup.lockedRootId;
        rootInfo = freshRoot;
        break;
      }

      if (attempt >= 32) {
        await tx.exec('RELEASE SAVEPOINT canonical_host_snapshot');
        if (lockedGroup.lockedRootId !== freshRoot.rootId || !lockedRoots.has(freshRoot.rootId)) {
          throw new Error('canonical_host_link_topology_unstable');
        }
        const connectedSet = new Set(lockedGroup.connectedIds);
        memberRows = candidateRows.filter((r) => connectedSet.has(r.id));
        lockedRootId = lockedGroup.lockedRootId;
        rootInfo = freshRoot;
        break;
      }

      await tx.exec('ROLLBACK TO SAVEPOINT canonical_host_snapshot');
      if (!lockedRoots.has(freshRoot.rootId)) {
        await acquireCanonicalHostInitLockTx(tx, freshRoot.rootId);
        lockedRoots.add(freshRoot.rootId);
      }
    }

    const server = memberRows.find((r) => r.id === serverId);
    if (!server) throw new HostIdentityError(HOST_IDENTITY_ERROR.HOST_NOT_FOUND);
    rootInfo = { rootId: lockedRootId, userId: server.user_id };

    const endpoints = await tx.query<EndpointRow>(
      `SELECT server_id, host_id, endpoint_role
         FROM remote_desktop_host_endpoints
        WHERE server_id = ANY($1::text[])
        ORDER BY server_id
        FOR UPDATE`,
      [memberRows.map((r) => r.id)],
    );
    const existing = endpoints.find((e) => e.server_id === serverId) ?? null;
    const distinctHostIds = Array.from(new Set(endpoints.map((e) => e.host_id))).sort();

    if (distinctHostIds.length > 1) {
      const primaryHostId = existing?.host_id ?? distinctHostIds[0]!;
      for (const otherHostId of distinctHostIds) {
        if (otherHostId === primaryHostId) continue;
        await recordMergeConflictTx(tx, {
          ownerUserId: server.user_id,
          hostA: primaryHostId,
          hostB: otherHostId,
          now,
        });
      }
      return { hostId: primaryHostId, created: false, conflict: true };
    }

    const role: HostEndpointRole = server.node_role === HOST_ENDPOINT_ROLE.CONTROLLED
      ? HOST_ENDPOINT_ROLE.CONTROLLED
      : HOST_ENDPOINT_ROLE.FULL;

    if (distinctHostIds.length === 1) {
      const adoptedHostId = distinctHostIds[0]!;
      if (!existing) {
        const inserted = await attachEndpointTx(tx, {
          serverId, hostId: adoptedHostId, ownerUserId: server.user_id, role, now,
        });
        if (!inserted) {
          const winner = await tx.queryOne<EndpointRow>(
            'SELECT server_id, host_id, endpoint_role FROM remote_desktop_host_endpoints WHERE server_id = $1',
            [serverId],
          );
          if (winner && winner.host_id !== adoptedHostId) {
            await recordMergeConflictTx(tx, {
              ownerUserId: server.user_id,
              hostA: winner.host_id,
              hostB: adoptedHostId,
              now,
            });
            return { hostId: winner.host_id, created: false, conflict: true };
          }
          return { hostId: winner?.host_id ?? adoptedHostId, created: false, conflict: false };
        }
      }

      if (server.id === rootInfo.rootId) {
        const skipIds = new Set(endpoints.map((e) => e.server_id));
        skipIds.add(serverId);
        const childResult = await attachUnmappedLinkedChildrenTx(tx, {
          memberRows, skipIds, hostId: adoptedHostId, ownerUserId: server.user_id, now,
        });
        if (childResult.conflict) {
          return { hostId: adoptedHostId, created: false, conflict: true };
        }
      }

      return { hostId: adoptedHostId, created: false, conflict: false };
    }

    const hostId = randomUUID();
    await tx.execute(
      `INSERT INTO remote_desktop_hosts (id, owner_user_id, merge_state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $4)`,
      [hostId, server.user_id, HOST_MERGE_STATE.RESOLVED, now],
    );
    await tx.execute(
      `INSERT INTO remote_desktop_management_privacy (host_id, created_at, updated_at)
       VALUES ($1, $2, $2)
       ON CONFLICT (host_id) DO NOTHING`,
      [hostId, now],
    );
    const attached = await attachEndpointTx(tx, { serverId, hostId, ownerUserId: server.user_id, role, now });
    if (!attached) {
      // Lost a concurrent race to attach `serverId`; remove the unused orphan host
      // and adopt the committed endpoint's host cleanly.
      await tx.execute('DELETE FROM remote_desktop_hosts WHERE id = $1', [hostId]);
      const winner = await tx.queryOne<EndpointRow>(
        'SELECT server_id, host_id, endpoint_role FROM remote_desktop_host_endpoints WHERE server_id = $1',
        [serverId],
      );
      if (winner) {
        return { hostId: winner.host_id, created: false, conflict: false };
      }
    }

    // A daemon that already enrolled a controlled endpoint adopts it, so the
    // desktop keeps one principal no matter which side is seen first.
    if (server.id === rootInfo.rootId) {
      const childResult = await attachUnmappedLinkedChildrenTx(tx, {
        memberRows, skipIds: new Set([serverId]), hostId, ownerUserId: server.user_id, now,
      });
      if (childResult.conflict) {
        return { hostId, created: true, conflict: true };
      }
    }

    return { hostId, created: true, conflict: false };
  });
}

async function attachEndpointTx(tx: Database, input: {
  serverId: string; hostId: string; ownerUserId: string; role: HostEndpointRole; now: number;
}): Promise<boolean> {
  const inserted = await tx.queryOne<{ server_id: string }>(
    `INSERT INTO remote_desktop_host_endpoints
       (server_id, host_id, owner_user_id, endpoint_role, linked_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (server_id) DO NOTHING
     RETURNING server_id`,
    [input.serverId, input.hostId, input.ownerUserId, input.role, input.now],
  );
  return inserted !== null;
}

/**
 * Allocate the host's active public ID. Idempotent: a host that already holds an
 * active ID keeps it, so retrying a partially applied backfill never rotates an
 * identity that was already committed.
 */
export async function allocateActivePublicNodeId(input: {
  db: Database;
  hostId: string;
  now: number;
  random?: PublicNodeIdRandom;
  attempts?: number;
}): Promise<{ publicId: string; created: boolean }> {
  const { db, hostId, now } = input;
  const random = input.random ?? defaultPublicNodeIdRandom;
  const attempts = input.attempts ?? PUBLIC_NODE_ID_ALLOCATION_ATTEMPTS;

  const current = await db.queryOne<{ public_id: string }>(
    "SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'",
    [hostId],
  );
  if (current) return { publicId: current.public_id, created: false };

  for (let i = 0; i < attempts; i += 1) {
    const candidate = samplePublicNodeId(random, 1);
    if (!candidate) continue;

    // Untargeted ON CONFLICT DO NOTHING absorbs both conflict kinds without
    // raising, so this stays safe when called inside a caller's transaction:
    // a collision with an active OR retired value, and a concurrent allocator
    // winning the one-active-per-host index.
    const inserted = await db.queryOne<{ public_id: string }>(
      `INSERT INTO remote_desktop_public_ids (public_id, host_id, status, activated_at)
       VALUES ($1, $2, 'active', $3)
       ON CONFLICT DO NOTHING
       RETURNING public_id`,
      [candidate, hostId, now],
    );
    if (inserted) return { publicId: inserted.public_id, created: true };

    // Adopt a concurrent winner rather than allocating a second identity.
    const raced = await db.queryOne<{ public_id: string }>(
      "SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'",
      [hostId],
    );
    if (raced) return { publicId: raced.public_id, created: false };
  }

  // No sequential fallback: exhaustion fails identity creation outright.
  throw new HostIdentityError(HOST_IDENTITY_ERROR.ALLOCATION_EXHAUSTED);
}

/**
 * Which endpoint currently executes for this host. Prefers a qualified hosted
 * controlled endpoint, otherwise the qualified FULL daemon. Returns null when no
 * attached endpoint advertises the capability, which is how a host without
 * remote-desktop eligibility stays out of guest advertisement.
 */
export async function resolveExecutionEndpoint(input: {
  db: Database;
  hostId: string;
  /** Whether a FULL daemon currently advertises/owns remote-desktop execution. */
  fullEndpointEligible?: FullEndpointEligibility;
  /** Optional fleet-wide presence gate applied to either endpoint role. */
  endpointEligible?: FullEndpointEligibility;
}): Promise<{ serverId: string; role: HostEndpointRole } | null> {
  const rows = await input.db.query<EndpointRow & { controlled_capabilities: unknown }>(
    `SELECT e.server_id, e.host_id, e.endpoint_role, s.controlled_capabilities
       FROM remote_desktop_host_endpoints e
       JOIN servers s ON s.id = e.server_id
      WHERE e.host_id = $1
      ORDER BY e.endpoint_role, e.linked_at DESC, e.server_id`,
    [input.hostId],
  );
  // A host can retain more than one controlled endpoint after a node
  // reinstall/re-enrolment.  Do not select the first capability-qualified row
  // and only then test presence: an old offline row would shadow a later live
  // endpoint and make a healthy host appear unavailable.  Presence is part of
  // endpoint qualification, so continue through every candidate.
  for (const row of rows) {
    if (row.endpoint_role !== HOST_ENDPOINT_ROLE.CONTROLLED
      || !isEligibleEndpoint(row)) continue;
    if (!input.endpointEligible || await input.endpointEligible(row.server_id)) {
      return { serverId: row.server_id, role: HOST_ENDPOINT_ROLE.CONTROLLED };
    }
  }

  if (!input.fullEndpointEligible) return null;
  for (const row of rows) {
    if (row.endpoint_role !== HOST_ENDPOINT_ROLE.FULL) continue;
    const fullEligible = await input.fullEndpointEligible(row.server_id);
    const present = !input.endpointEligible
      || input.endpointEligible === input.fullEndpointEligible
      || await input.endpointEligible(row.server_id);
    if (fullEligible && present) {
      return { serverId: row.server_id, role: HOST_ENDPOINT_ROLE.FULL };
    }
  }
  return null;
}

/** Canonical host for a `servers` row, so accounting keys on the desktop. */
export async function resolveHostIdForServer(db: Database, serverId: string): Promise<string | null> {
  const row = await db.queryOne<{ host_id: string }>(
    'SELECT host_id FROM remote_desktop_host_endpoints WHERE server_id = $1',
    [serverId],
  );
  return row?.host_id ?? null;
}

/**
 * Resolve a guest-entered canonical 10-digit connect ID (`^[1-9][0-9]{9}$`) to
 * its canonical `host_id` inside an active transaction.
 *
 * Checks `remote_desktop_public_ids` first so retired public IDs stay permanently
 * rejected (`null`) and never fall back to `servers.node_id`, then resolves
 * active controlled endpoints (`servers.node_id`).
 */
export async function resolveConnectHostIdTx(
  tx: Database,
  connectId: string,
  options?: { hostId?: string },
): Promise<string | null> {
  if (!isCanonicalRemoteDesktopConnectNodeIdString(connectId)) return null;
  if (options?.hostId) {
    const activePublicId = await tx.queryOne<{ public_id: string }>(
      `SELECT public_id
         FROM remote_desktop_public_ids
        WHERE public_id = $1 AND host_id = $2 AND status = 'active'
        FOR UPDATE`,
      [connectId, options.hostId],
    );
    if (activePublicId?.public_id === connectId) return options.hostId;
  } else {
    const publicIdRow = await tx.queryOne<{ public_id: string; host_id: string; status?: string }>(
      `SELECT public_id, host_id, status
         FROM remote_desktop_public_ids
        WHERE public_id = $1
        FOR UPDATE`,
      [connectId],
    );
    if (publicIdRow) {
      if (publicIdRow.status !== undefined && publicIdRow.status !== 'active') return null;
      return publicIdRow.host_id ?? null;
    }
  }

  const controlledRow = await tx.queryOne<{ host_id: string }>(
    `SELECT e.host_id
       FROM remote_desktop_host_endpoints e
       JOIN servers s ON s.id = e.server_id
      WHERE s.node_id = $1
        AND s.node_role = 'controlled'
        AND s.revoked_at IS NULL
        AND e.endpoint_role = 'controlled'
        ${options?.hostId ? 'AND e.host_id = $2' : ''}
        AND NOT EXISTS (
          SELECT 1 FROM remote_desktop_public_ids r WHERE r.public_id = $1
        )
      LIMIT 1
      FOR UPDATE OF e`,
    options?.hostId ? [connectId, options.hostId] : [connectId],
  );
  return controlledRow?.host_id ?? null;
}

/**
 * Guest admission readiness. Every condition is principal-scoped: canonical
 * mapping committed, no unresolved linkage conflict, an active public ID, and a
 * currently qualified execution endpoint.
 */
export async function isGuestAdmissionReady(input: {
  db: Database;
  hostId: string;
  fullEndpointEligible?: FullEndpointEligibility;
  endpointEligible?: FullEndpointEligibility;
}): Promise<boolean> {
  const host = await input.db.queryOne<{ merge_state: string }>(
    'SELECT merge_state FROM remote_desktop_hosts WHERE id = $1',
    [input.hostId],
  );
  if (!host || host.merge_state !== HOST_MERGE_STATE.RESOLVED) return false;

  const active = await input.db.queryOne<{ public_id: string }>(
    "SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'",
    [input.hostId],
  );
  if (!active) return false;

  return (await resolveExecutionEndpoint({
    db: input.db,
    hostId: input.hostId,
    fullEndpointEligible: input.fullEndpointEligible,
    endpointEligible: input.endpointEligible,
  })) !== null;
}

type GuestActorSource = Exclude<RemoteDesktopActorSource, typeof REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT>;

/**
 * Reserve one guest route against the canonical physical-host budget.
 *
 * The host row lock serializes reservations made through either linked endpoint,
 * while the session row makes the reservation durable across pods. Callers may
 * publish PREPARE only after this function returns true.
 */
export async function reservePrincipalGuestSession(input: {
  db: Database;
  sessionId: string;
  hostId: string;
  linkId: string | null;
  browserKeyHash: string | null;
  actorSource: GuestActorSource;
  authorityGeneration: number;
  expiryRevision: number | null;
  passwordGeneration: number | null;
  absoluteExpiresAt: number | null;
  now: number;
}): Promise<boolean> {
  return input.db.transaction(async (tx) => {
    const host = await tx.queryOne<{ id: string }>(
      'SELECT id FROM remote_desktop_hosts WHERE id = $1 FOR UPDATE',
      [input.hostId],
    );
    if (!host) throw new HostIdentityError(HOST_IDENTITY_ERROR.HOST_NOT_FOUND);
    const live = await tx.queryOne<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM remote_desktop_guest_sessions
        WHERE host_id = $1 AND state IN ('admitting', 'active')`,
      [input.hostId],
    );
    if ((live?.count ?? 0) >= PRINCIPAL_GUEST_SESSION_LIMIT) return false;
    const inserted = await tx.execute(
      `INSERT INTO remote_desktop_guest_sessions
         (id, link_id, host_id, browser_key_hash, actor_kind,
          authority_generation, expiry_revision, password_generation,
          absolute_expires_at, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'admitting', $10, $10)`,
      [
        input.sessionId,
        input.linkId,
        input.hostId,
        input.browserKeyHash,
        input.actorSource,
        input.authorityGeneration,
        input.expiryRevision,
        input.passwordGeneration,
        input.absoluteExpiresAt,
        input.now,
      ],
    );
    if (inserted.changes !== 1) throw new Error('guest_session_reservation_failed');
    return true;
  });
}

async function recordMergeConflictTx(tx: Database, input: {
  ownerUserId: string; hostA: string; hostB: string; now: number;
}): Promise<void> {
  // Normalized order keeps one pending row per unordered pair.
  const [low, high] = input.hostA < input.hostB
    ? [input.hostA, input.hostB]
    : [input.hostB, input.hostA];

  await tx.execute(
    `INSERT INTO remote_desktop_host_merge_conflicts
       (id, owner_user_id, host_id, other_host_id, resolution, detected_at)
     VALUES ($1, $2, $3, $4, 'pending', $5)
     ON CONFLICT DO NOTHING`,
    [randomUUID(), input.ownerUserId, low, high, input.now],
  );

  // Both principals close admission until the owner picks a survivor.
  await tx.execute(
    `UPDATE remote_desktop_hosts
        SET merge_state = $1, updated_at = $2
      WHERE id = ANY($3::text[])`,
    [HOST_MERGE_STATE.CONFLICT_PENDING, input.now, [low, high]],
  );
}

/**
 * Owner-visible resolution. The survivor keeps its active public ID and its own
 * links/passwords; the losing host's active ID is retired permanently and its
 * endpoints re-attach to the survivor. Credentials are never combined — the
 * loser's link and password rows stay with the retired principal for the owner
 * to inspect or discard explicitly.
 */
export async function resolveMergeConflict(input: {
  db: Database;
  conflictId: string;
  survivingHostId: string;
  now: number;
}): Promise<{ survivingHostId: string; retiredPublicIds: string[] }> {
  const { db, conflictId, survivingHostId, now } = input;

  return db.transaction(async (tx) => {
    const conflict = await tx.queryOne<{
      host_id: string; other_host_id: string; owner_user_id: string; resolution: string;
    }>(
      `SELECT host_id, other_host_id, owner_user_id, resolution
         FROM remote_desktop_host_merge_conflicts
        WHERE id = $1 FOR UPDATE`,
      [conflictId],
    );
    if (!conflict || conflict.resolution !== 'pending') {
      throw new HostIdentityError(HOST_IDENTITY_ERROR.CONFLICT_NOT_FOUND);
    }
    if (survivingHostId !== conflict.host_id && survivingHostId !== conflict.other_host_id) {
      throw new HostIdentityError(HOST_IDENTITY_ERROR.SURVIVOR_NOT_IN_CONFLICT);
    }

    const losingHostId = survivingHostId === conflict.host_id
      ? conflict.other_host_id
      : conflict.host_id;

    const retired = await tx.query<{ public_id: string }>(
      `UPDATE remote_desktop_public_ids
          SET status = 'retired', retired_at = $2
        WHERE host_id = $1 AND status = 'active'
        RETURNING public_id`,
      [losingHostId, now],
    );

    await tx.execute(
      `UPDATE remote_desktop_host_endpoints
          SET host_id = $1, linked_at = $3
        WHERE host_id = $2`,
      [survivingHostId, losingHostId, now],
    );

    await tx.execute(
      `UPDATE remote_desktop_hosts SET merge_state = $1, updated_at = $2 WHERE id = ANY($3::text[])`,
      [HOST_MERGE_STATE.RESOLVED, now, [survivingHostId, losingHostId]],
    );

    await tx.execute(
      `UPDATE remote_desktop_host_merge_conflicts
          SET resolution = 'resolved', surviving_host_id = $1, resolved_at = $2
        WHERE id = $3`,
      [survivingHostId, now, conflictId],
    );

    return { survivingHostId, retiredPublicIds: retired.map((r) => r.public_id) };
  });
}

/**
 * Rotate the host's public ID.
 *
 * Atomically retires the old value and activates a new one. The public ID is a
 * lookup handle, not established authority, so nothing here touches link
 * authority generation, expiry revision or password generation — an already
 * admitted route keeps running. Cancelling old-ID challenges and unredeemed
 * bootstraps is the caller's step, performed inside this transaction once those
 * tables exist; `onRotatedTx` is the seam for it.
 */
export async function rotatePublicNodeId(input: {
  db: Database;
  hostId: string;
  now: number;
  random?: PublicNodeIdRandom;
  attempts?: number;
  onRotatedTx?: (tx: Database, rotated: { hostId: string; previousPublicId: string; publicId: string }) => Promise<void>;
}): Promise<{ previousPublicId: string; publicId: string }> {
  const { db, hostId, now } = input;
  const random = input.random ?? defaultPublicNodeIdRandom;
  const attempts = input.attempts ?? PUBLIC_NODE_ID_ALLOCATION_ATTEMPTS;

  return db.transaction(async (tx) => {
    const current = await tx.queryOne<{ public_id: string }>(
      `SELECT public_id FROM remote_desktop_public_ids
        WHERE host_id = $1 AND status = 'active' FOR UPDATE`,
      [hostId],
    );
    if (!current) throw new HostIdentityError(HOST_IDENTITY_ERROR.NO_ACTIVE_PUBLIC_ID);

    await tx.execute(
      `UPDATE remote_desktop_public_ids SET status = 'retired', retired_at = $2 WHERE public_id = $1`,
      [current.public_id, now],
    );

    let next: string | null = null;
    for (let i = 0; i < attempts && next === null; i += 1) {
      const candidate = samplePublicNodeId(random, 1);
      if (!candidate) continue;
      const inserted = await tx.queryOne<{ public_id: string }>(
        `INSERT INTO remote_desktop_public_ids (public_id, host_id, status, activated_at)
         VALUES ($1, $2, 'active', $3)
         ON CONFLICT DO NOTHING
         RETURNING public_id`,
        [candidate, hostId, now],
      );
      if (inserted) next = inserted.public_id;
    }
    if (next === null) throw new HostIdentityError(HOST_IDENTITY_ERROR.ALLOCATION_EXHAUSTED);

    await tx.execute('UPDATE remote_desktop_hosts SET updated_at = $2 WHERE id = $1', [hostId, now]);

    const rotated = { hostId, previousPublicId: current.public_id, publicId: next };
    if (input.onRotatedTx) await input.onRotatedTx(tx, rotated);
    return { previousPublicId: rotated.previousPublicId, publicId: rotated.publicId };
  });
}

export async function provisionCanonicalHostIdentityForServer(input: {
  db: Database;
  serverId: string;
  now: number;
  random?: PublicNodeIdRandom;
}): Promise<{
  hostId: string;
  publicId: string | null;
  createdHost: boolean;
  createdPublicId: boolean;
  conflict: boolean;
}> {
  const mapped = await ensureCanonicalHostForServer({
    db: input.db,
    serverId: input.serverId,
    now: input.now,
  });
  if (mapped.conflict) {
    return {
      hostId: mapped.hostId,
      publicId: null,
      createdHost: mapped.created,
      createdPublicId: false,
      conflict: true,
    };
  }
  const allocated = await allocateActivePublicNodeId({
    db: input.db,
    hostId: mapped.hostId,
    now: input.now,
    random: input.random,
  });
  return {
    hostId: mapped.hostId,
    publicId: allocated.publicId,
    createdHost: mapped.created,
    createdPublicId: allocated.created,
    conflict: false,
  };
}

/**
 * Bounded, resumable backfill.
 *
 * Each pass processes at most `limit` eligible endpoints that have no canonical
 * mapping yet, so an interrupted run resumes by simply running again: committed
 * hosts and IDs are skipped because the selecting predicate no longer matches
 * them. No cursor is stored, which removes the failure mode where a saved cursor
 * outlives the rows it pointed at.
 */
export async function backfillCanonicalHosts(input: {
  db: Database;
  limit: number;
  now: number;
  random?: PublicNodeIdRandom;
  /** Restrict the pass to one account. Omit for the fleet-wide migration. */
  ownerUserId?: string;
}): Promise<{ processed: number; hostsCreated: number; publicIdsAssigned: number; conflicts: number; remaining: number }> {
  const { db, limit, now, ownerUserId } = input;
  // Either marker a session profile can be built on: the Windows v2 token or
  // the cross-platform v3 session capability. The full profile is checked per
  // row below before anything is created.
  // A v3 marker alone is not enough to pre-select: a Mac still waiting for its
  // Screen Recording grant advertises the session marker without any capture
  // capability, and would otherwise be re-selected, rejected and counted on
  // every pass, crowding eligible machines out of a bounded batch.
  const capability = JSON.stringify({
    legacy: REMOTE_DESKTOP_CAPABILITY,
    session: REMOTE_DESKTOP_SESSION_CAPABILITY,
    captures: Object.values(REMOTE_DESKTOP_CAPTURE_CAPABILITY),
  });

  const pendingFilter = `
      WHERE (s.controlled_capabilities ? ($1::jsonb->>'legacy')
          OR (s.controlled_capabilities ? ($1::jsonb->>'session')
            AND s.controlled_capabilities ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb->'captures'))))
        AND ($2::text IS NULL OR s.user_id = $2)
        AND NOT EXISTS (
          SELECT 1 FROM remote_desktop_host_endpoints e WHERE e.server_id = s.id
        )`;

  const pending = (await db.query<{ id: string; controlled_capabilities: unknown }>(
    `SELECT s.id, s.controlled_capabilities FROM servers s ${pendingFilter} ORDER BY s.id LIMIT $3`,
    [capability, ownerUserId ?? null, limit],
  )).filter((row) => isEligibleEndpoint(row));

  let hostsCreated = 0;
  let publicIdsAssigned = 0;
  let conflicts = 0;

  for (const row of pending) {
    const provisioned = await provisionCanonicalHostIdentityForServer({
      db,
      serverId: row.id,
      now,
      random: input.random,
    });
    if (provisioned.createdHost) hostsCreated += 1;
    if (provisioned.conflict) { conflicts += 1; continue; }
    if (provisioned.createdPublicId) publicIdsAssigned += 1;
  }

  const remainingRow = await db.queryOne<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM servers s ${pendingFilter}`,
    [capability, ownerUserId ?? null],
  );

  return {
    processed: pending.length,
    hostsCreated,
    publicIdsAssigned,
    conflicts,
    remaining: remainingRow?.count ?? 0,
  };
}
