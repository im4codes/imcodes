/**
 * Org-unit subtree authorization helper for Advisory Council management.
 *
 * Ensures a caller session may only manage another Brain session's Advisory Council
 * when the daemon-verified caller is the head of a strict ancestor org unit on the
 * same server and authoritative owner snapshot.
 */

import { isSubSessionRecord } from '../../shared/agent-types.js';
import {
  ADVISORY_COUNCIL_ERRORS,
  type AdvisoryCouncilErrorCode,
} from '../../shared/advisory-council.js';
import {
  isStrictOrgUnitSubtreeTarget,
  type OrgUnitBinding,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { getSession, type SessionRecord } from '../store/session-store.js';
import { getLocalOrgUnitsSnapshot, replaceLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import { invokeOrgUnitsManage } from './org-units-mcp.js';

export interface AdvisoryCouncilSubtreeAuthDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  resolveServerId?: () => Promise<string>;
  getOrgUnitsSnapshot?: () => OrgUnitTreeSnapshot | null;
  fetchOrgUnitsSnapshot?: (serverId: string) => Promise<OrgUnitTreeSnapshot | null>;
  getCurrentOwnerUserId?: () => Promise<string | null>;
}

export interface AdvisoryCouncilSubtreeAuthFailure {
  ok: false;
  error: AdvisoryCouncilErrorCode;
  message: string;
}

async function defaultFetchOrgUnitsSnapshot(serverId: string): Promise<OrgUnitTreeSnapshot | null> {
  try {
    const res = await invokeOrgUnitsManage({ action: 'list' });
    if (res.status !== 'ok') return null;
    const userId = typeof res.userId === 'string' ? res.userId.trim() : '';
    const version = typeof res.version === 'number' && Number.isFinite(res.version) ? Math.trunc(res.version) : -1;
    const updatedAt = typeof res.updatedAt === 'number' && Number.isFinite(res.updatedAt) ? Math.trunc(res.updatedAt) : Date.now();
    if (!userId || version < 0 || !Array.isArray(res.units) || !Array.isArray(res.bindings)) {
      return null;
    }
    const fresh: OrgUnitTreeSnapshot = {
      userId,
      serverId,
      version,
      updatedAt,
      units: res.units as OrgUnitRecord[],
      bindings: res.bindings as OrgUnitBinding[],
    };
    try {
      replaceLocalOrgUnitsSnapshot(fresh, { serverId });
    } catch {
      // Best-effort cache refresh; authorization uses the freshly fetched snapshot.
    }
    return fresh;
  } catch {
    return null;
  }
}

export async function authorizeCouncilTarget(
  authenticatedCaller: string,
  targetSessionRaw: string | undefined,
  deps: AdvisoryCouncilSubtreeAuthDeps,
  defaultResolveServerId: () => Promise<string>,
): Promise<{ ok: true; effectiveSession: string } | { ok: false; result: AdvisoryCouncilSubtreeAuthFailure }> {
  const caller = authenticatedCaller.trim();
  const target = targetSessionRaw?.trim() || caller;
  if (!target || target === caller) {
    return { ok: true, effectiveSession: caller };
  }
  const lookup = deps.getSession ?? getSession;
  const callerRecord = caller ? lookup(caller) : undefined;
  const targetRecord = lookup(target);
  if (!callerRecord || callerRecord.state === 'stopped' || isSubSessionRecord(callerRecord) || callerRecord.role !== 'brain') {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Only active main (Brain) sessions may manage a subordinate Advisory Council',
      },
    };
  }
  if (!targetRecord || targetRecord.state === 'stopped' || isSubSessionRecord(targetRecord) || targetRecord.role !== 'brain') {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'targetSession must be an active subordinate main session on this server',
      },
    };
  }
  const resolveServerId = deps.resolveServerId ?? defaultResolveServerId;
  const serverId = (await resolveServerId().catch(() => '')).trim();
  if (!serverId) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Server identity unavailable for org-unit subtree authorization',
      },
    };
  }

  let localSnapshot: OrgUnitTreeSnapshot | null = null;
  if (deps.getOrgUnitsSnapshot) {
    localSnapshot = deps.getOrgUnitsSnapshot();
  } else {
    try {
      localSnapshot = getLocalOrgUnitsSnapshot();
    } catch {
      localSnapshot = null;
    }
  }

  // Always prefer a fresh authoritative snapshot from the server so revoked hierarchies
  // or stale local caches on the same server can never grant authorization.
  let snapshot: OrgUnitTreeSnapshot | null = null;
  const hasExplicitLocalOnly = Boolean(deps.getOrgUnitsSnapshot && !deps.fetchOrgUnitsSnapshot);
  if (deps.fetchOrgUnitsSnapshot) {
    snapshot = await deps.fetchOrgUnitsSnapshot(serverId).catch(() => null);
  } else if (!hasExplicitLocalOnly) {
    snapshot = await defaultFetchOrgUnitsSnapshot(serverId);
  } else {
    snapshot = localSnapshot;
  }

  // Fail closed when snapshot is missing, ownerless, or bound to another server.
  if (
    !snapshot
    || !snapshot.userId?.trim()
    || !snapshot.serverId?.trim()
    || snapshot.serverId.trim() !== serverId
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Org-unit snapshot unavailable or mismatched for subtree authorization',
      },
    };
  }

  const snapshotOwner = snapshot.userId.trim();
  // Verify current owner when caller/deps supply an authoritative owner ID.
  if (deps.getCurrentOwnerUserId) {
    const currentOwner = (await deps.getCurrentOwnerUserId().catch(() => null))?.trim() ?? '';
    if (!currentOwner || currentOwner !== snapshotOwner) {
      return {
        ok: false,
        result: {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
          message: 'Org-unit snapshot owner does not match current bound owner',
        },
      };
    }
  }
  // Reject stale snapshot if a newer version exists for the same server and owner.
  if (
    localSnapshot
    && localSnapshot.serverId?.trim() === serverId
    && localSnapshot.userId?.trim() === snapshotOwner
    && typeof localSnapshot.version === 'number'
    && typeof snapshot.version === 'number'
    && snapshot.version < localSnapshot.version
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'Org-unit snapshot is stale for subtree authorization',
      },
    };
  }

  const scopedSnapshot: OrgUnitTreeSnapshot = {
    ...snapshot,
    units: snapshot.units.filter((u) => !u.userId || u.userId === snapshotOwner),
    bindings: snapshot.bindings.filter((b) => !b.userId || b.userId === snapshotOwner),
  };
  if (!isStrictOrgUnitSubtreeTarget(scopedSnapshot, serverId, caller, target)) {
    return {
      ok: false,
      result: {
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: `Caller "${caller}" is not an ancestor org-unit head of "${target}"`,
      },
    };
  }
  return { ok: true, effectiveSession: target };
}
