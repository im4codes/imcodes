import type { Database } from '../db/client.js';
import { resolveEffectiveShareCoverage, listActiveSharesForUser, type ShareRow } from '../db/tab-sharing.js';
import { isExecutionCloneRow } from '../db/queries.js';
import { isHostCliControlEnabled } from '../share/host-cli-control.js';
import {
  getSharedMachineAuthorityInvalidReason,
  readSessionBinding,
  resolveSharedMachineAuthority,
} from '../share/shared-machine-authority.js';
import { resolveServerMembershipRole } from './authorization.js';
import { resolveEffectiveTeamIds } from './effective-team-membership.js';
import { isSharedOrContributedServer } from './server-share-boundary.js';
import { loadUserAccess } from './user-status.js';
import {
  COLLAB_ERRORS,
  isEligibleCollabTargetSession,
  type CollabErrorCode,
  type CollabQuotaObservationInput,
} from '../../../shared/cross-server-collab.js';
import type { ProviderQuotaMeta } from '../../../shared/provider-quota.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  PERMISSION_DENIED_REASON,
  SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import { isUserStatusActive } from '../../../shared/user-status.js';

export interface CollabServerRecord {
  id: string;
  node_id?: string | null;
  user_id: string;
  name: string;
  node_role?: string | null;
  revoked_at?: number | null;
  status: string;
  last_heartbeat_at: number | null;
}

export interface CollabSessionRecord {
  server_id: string;
  name: string;
  project_name: string;
  project_dir: string;
  label: string | null;
  role: string;
  agent_type: string;
  state: string;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: ProviderQuotaMeta | string | null;
  quota_updated_at?: number | string | null;
  updated_at?: number | string | null;
}

export interface CollabSubSessionQuotaRecord {
  server_id: string;
  id?: string;
  parent_session?: string | null;
  type: string;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: ProviderQuotaMeta | string | null;
  quota_updated_at?: number | string | null;
  updated_at?: number | string | null;
  execution_clone_metadata?: Record<string, unknown> | string | null;
}

export type CollabAccessKind = 'owner' | 'server_member' | 'server_share' | 'session_share';

export interface CollabAuthorizedServerAccess {
  server: CollabServerRecord;
  accessKind: CollabAccessKind;
  scope: 'full' | 'sessions';
  /** Main session names allowed when `scope === 'sessions'`. */
  allowedSessions: Set<string>;
}

export type CollabCallerResolutionResult =
  | {
      ok: true;
      sourceServer: CollabServerRecord;
      actingUserId: string;
      authorityKind: 'owner' | 'participant' | 'absent';
      sourceAccess: CollabAuthorizedServerAccess;
      authoritativeRootSession: string | null;
      hasAuthorityToken: boolean;
    }
  | {
      ok: false;
      status: 403 | 404;
      error: CollabErrorCode;
      reason?: string;
      message: string;
      setInvalidatedHeader?: boolean;
    };

export type CollabServerAccessResult =
  | { ok: true; access: CollabAuthorizedServerAccess }
  | { ok: false; status: 403 | 404; error: CollabErrorCode; message: string };

async function isAccountActive(db: Database, userId: string): Promise<boolean> {
  if (!userId) return false;
  const user = await loadUserAccess(db, userId);
  return Boolean(user && isUserStatusActive(user.status));
}

/**
 * Resolve the authoritative `actingUserId` for a daemon-authenticated `/api/collab/*` request.
 * On shared hosts without Host CLI Control, missing turn authority is refused fail-closed,
 * and participant turns are strictly isolated to `delegated.actorUserId`.
 */
export async function resolveCollabCallerContext(
  db: Database,
  input: {
    sourceServerId: string;
    authUserId: string;
    authorityToken: string | undefined;
    signingKey?: string;
    now?: number;
  },
): Promise<CollabCallerResolutionResult> {
  const now = input.now ?? Date.now();
  if (!input.sourceServerId || !input.authUserId) {
    return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Server not found' };
  }
  const sourceServer = await db.queryOne<CollabServerRecord>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = $1
      LIMIT 1`,
    [input.sourceServerId],
  );
  if (!sourceServer || sourceServer.revoked_at != null || sourceServer.user_id !== input.authUserId) {
    return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Source server not found' };
  }
  if (sourceServer.node_role === NODE_ROLE.CONTROLLED) {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.CONTROLLED_BLOCKED,
      message: 'Controlled nodes cannot participate in cross-machine collaboration',
    };
  }

  const delegated = await resolveSharedMachineAuthority(db, {
    token: input.authorityToken,
    signingKey: input.signingKey,
    authenticatedSourceServerId: sourceServer.id,
    sourceOwnerUserId: sourceServer.user_id,
    now,
  });

  if (delegated.kind === 'invalid') {
    const invalidReason = getSharedMachineAuthorityInvalidReason(delegated);
    if (invalidReason === TURN_AUTHORITY_INVALIDATED_REASON) {
      return {
        ok: false,
        status: 403,
        error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
        reason: TURN_AUTHORITY_INVALIDATED_REASON,
        message: 'Turn authority invalidated; refresh authority and retry',
        setInvalidatedHeader: true,
      };
    }
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      reason: PERMISSION_DENIED_REASON,
      message: 'Turn authority permission denied',
    };
  }

  if (delegated.kind === 'absent') {
    const [isShared, cliControlEnabled] = await Promise.all([
      isSharedOrContributedServer(db, sourceServer.id, now),
      isHostCliControlEnabled(db, sourceServer.id, sourceServer.user_id, 'absent'),
    ]);
    if (isShared && !cliControlEnabled) {
      return {
        ok: false,
        status: 403,
        error: COLLAB_ERRORS.SOURCE_SHARED_BLOCKED,
        reason: SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
        message: 'Shared source host requires per-turn authority or host CLI control',
      };
    }
  }

  const hasAuthorityToken = Boolean(input.authorityToken?.trim());
  const actingUserId = delegated.kind === 'participant'
    ? delegated.actorUserId
    : sourceServer.user_id;

  const [ownerActive, actorActive] = await Promise.all([
    isAccountActive(db, sourceServer.user_id),
    actingUserId === sourceServer.user_id ? Promise.resolve(true) : isAccountActive(db, actingUserId),
  ]);
  if (!ownerActive || !actorActive) {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      reason: PERMISSION_DENIED_REASON,
      message: 'Caller account is not active',
    };
  }

  let sourceAccess: CollabAuthorizedServerAccess;
  let authoritativeRootSession: string | null = null;

  if (delegated.kind === 'participant') {
    if (!delegated.shareTarget) {
      return {
        ok: false,
        status: 403,
        error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
        reason: PERMISSION_DENIED_REASON,
        message: 'Sub-session share alone does not authorize cross-machine collaboration',
      };
    }
    const sourceAccessRes = await resolveCollabServerAccess(db, sourceServer.id, actingUserId, now);
    if (!sourceAccessRes.ok) {
      return {
        ok: false,
        status: 403,
        error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
        reason: PERMISSION_DENIED_REASON,
        message: sourceAccessRes.message,
      };
    }
    const rawRoot = typeof delegated.rootSessionName === 'string' ? delegated.rootSessionName.trim() : '';
    let rootSessionName = rawRoot;
    if (delegated.shareTarget.kind === 'subsession' || /^deck_sub_[A-Za-z0-9_-]+$/u.test(delegated.sessionName)) {
      const binding = await readSessionBinding(db, sourceServer.id, delegated.sessionName);
      if (!binding?.rootSessionName || (rootSessionName && binding.rootSessionName !== rootSessionName)) {
        return {
          ok: false,
          status: 403,
          error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
          reason: PERMISSION_DENIED_REASON,
          message: 'Sub-session share alone does not authorize cross-machine collaboration',
        };
      }
      rootSessionName = binding.rootSessionName;
    }
    if (
      !rootSessionName
      || !isEligibleCollabTargetSession({ name: rootSessionName })
      || !await canUserAccessCollabSession(db, sourceAccessRes.access, actingUserId, rootSessionName, now)
    ) {
      return {
        ok: false,
        status: 403,
        error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
        reason: PERMISSION_DENIED_REASON,
        message: 'Participant lacks active permission on source session',
      };
    }
    sourceAccess = sourceAccessRes.access;
    authoritativeRootSession = rootSessionName;
  } else {
    sourceAccess = {
      server: sourceServer,
      accessKind: 'owner',
      scope: 'full',
      allowedSessions: new Set(),
    };
    authoritativeRootSession = delegated.kind === 'owner'
      ? (delegated.rootSessionName?.trim() || null)
      : null;
  }

  return {
    ok: true,
    sourceServer,
    actingUserId,
    authorityKind: delegated.kind,
    sourceAccess,
    authoritativeRootSession,
    hasAuthorityToken,
  };
}

/**
 * Classify `actingUserId`'s owner or participant permission on `server`.
 * Strictly excludes `viewer`, `org_oversight`, `sub_session_shares`, expired/revoked shares,
 * disabled accounts, revoked servers, and controlled nodes.
 */
async function classifyCollabServerAccess(
  db: Database,
  server: CollabServerRecord,
  actingUserId: string,
  preloadedUserShares: readonly ShareRow[] | null,
  now: number,
  ownerActiveCache?: Map<string, boolean>,
): Promise<CollabAuthorizedServerAccess | null> {
  if (!server || server.revoked_at != null || server.node_role === NODE_ROLE.CONTROLLED) {
    return null;
  }

  let ownerActive = ownerActiveCache?.get(server.user_id);
  if (ownerActive === undefined) {
    ownerActive = await isAccountActive(db, server.user_id);
    ownerActiveCache?.set(server.user_id, ownerActive);
  }
  if (!ownerActive) return null;

  if (server.user_id === actingUserId) {
    return {
      server,
      accessKind: 'owner',
      scope: 'full',
      allowedSessions: new Set(),
    };
  }

  const memberRole = await resolveServerMembershipRole(db, server.id, actingUserId);
  if (memberRole === 'admin' || memberRole === 'member') {
    return {
      server,
      accessKind: 'server_member',
      scope: 'full',
      allowedSessions: new Set(),
    };
  }

  const shares = preloadedUserShares ?? await listActiveSharesForUser(db, actingUserId, now);
  const serverShares = shares.filter((s) => s.serverId === server.id && s.target.kind === 'server' && s.role === 'participant');
  if (serverShares.length > 0) {
    const serverCoverage = await resolveEffectiveShareCoverage(db, {
      userId: actingUserId,
      target: { kind: 'server', serverId: server.id },
      now,
    });
    if (serverCoverage?.effectiveRole === 'participant') {
      return {
        server,
        accessKind: 'server_share',
        scope: 'full',
        allowedSessions: new Set(),
      };
    }
  }

  // Only `main` session_shares with participant role grant access; sub_session_shares are ignored.
  const mainSessionNames = new Set<string>();
  for (const share of shares) {
    if (share.serverId !== server.id) continue;
    if (share.target.kind !== 'main' || share.role !== 'participant') continue;
    mainSessionNames.add(share.target.sessionName);
  }
  if (mainSessionNames.size === 0) return null;

  const allowedSessions = new Set<string>();
  await Promise.all([...mainSessionNames].map(async (sessionName) => {
    const coverage = await resolveEffectiveShareCoverage(db, {
      userId: actingUserId,
      target: { kind: 'main', serverId: server.id, sessionName },
      now,
    });
    if (coverage?.effectiveRole === 'participant') {
      allowedSessions.add(sessionName);
    }
  }));
  if (allowedSessions.size === 0) return null;

  return {
    server,
    accessKind: 'session_share',
    scope: 'sessions',
    allowedSessions,
  };
}

/**
 * List every active FULL server on which `actingUserId` holds owner or participant access.
 * Excludes controlled nodes, revoked servers, `viewer`, `org_oversight`, and `sub_session_shares`.
 */
export async function listAuthorizedCollabServersForUser(
  db: Database,
  actingUserId: string,
  excludeServerId: string | null,
  now = Date.now(),
): Promise<CollabAuthorizedServerAccess[]> {
  if (!actingUserId || !await isAccountActive(db, actingUserId)) {
    return [];
  }

  const [ownedRows, effectiveTeams, activeShares] = await Promise.all([
    db.query<CollabServerRecord>(
      `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
         FROM servers
        WHERE user_id = $1
          AND revoked_at IS NULL
          AND (node_role IS NULL OR node_role <> $2)
        ORDER BY created_at ASC`,
      [actingUserId, NODE_ROLE.CONTROLLED],
    ),
    resolveEffectiveTeamIds(db, actingUserId),
    listActiveSharesForUser(db, actingUserId, now),
  ]);

  const teamRows = effectiveTeams.allTeamIds.length > 0
    ? await db.query<CollabServerRecord>(
        `SELECT s.id, s.node_id, s.user_id, s.name, s.node_role, s.revoked_at, s.status, s.last_heartbeat_at
           FROM servers s
          WHERE s.revoked_at IS NULL
            AND (s.node_role IS NULL OR s.node_role <> $2)
            AND EXISTS (
              SELECT 1
                FROM machine_groups mg
               WHERE mg.server_id = s.id
                 AND mg.team_id = ANY($1::text[])
            )
          ORDER BY s.created_at ASC`,
        [effectiveTeams.allTeamIds, NODE_ROLE.CONTROLLED],
      )
    : [];

  const shareServerIds = [...new Set(
    activeShares
      .filter((s) => (s.target.kind === 'server' || s.target.kind === 'main') && s.role === 'participant')
      .map((s) => s.serverId),
  )];
  const shareRows = shareServerIds.length > 0
    ? await db.query<CollabServerRecord>(
        `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
           FROM servers
          WHERE id = ANY($1::text[])
            AND revoked_at IS NULL
            AND (node_role IS NULL OR node_role <> $2)
          ORDER BY created_at ASC`,
        [shareServerIds, NODE_ROLE.CONTROLLED],
      )
    : [];

  const candidateById = new Map<string, CollabServerRecord>();
  for (const row of [...ownedRows, ...teamRows, ...shareRows]) {
    if (!row || row.revoked_at != null || row.node_role === NODE_ROLE.CONTROLLED) continue;
    if (excludeServerId && row.id === excludeServerId) continue;
    if (!candidateById.has(row.id)) candidateById.set(row.id, row);
  }

  const ownerActiveCache = new Map<string, boolean>([[actingUserId, true]]);
  const authorized: CollabAuthorizedServerAccess[] = [];
  for (const server of candidateById.values()) {
    const access = await classifyCollabServerAccess(db, server, actingUserId, activeShares, now, ownerActiveCache);
    if (access) authorized.push(access);
  }
  return authorized;
}

/**
 * Verify whether `actingUserId` holds owner or participant access on a specific FULL `serverId`.
 * Fails closed without leaking unrelated servers, `viewer`-only grants, or `sub_session_shares`.
 */
export async function resolveCollabServerAccess(
  db: Database,
  serverId: string,
  actingUserId: string,
  now = Date.now(),
): Promise<CollabServerAccessResult> {
  if (!serverId || !actingUserId) {
    return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' };
  }
  if (!await isAccountActive(db, actingUserId)) {
    return { ok: false, status: 403, error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, message: 'User account is disabled' };
  }
  const row = await db.queryOne<CollabServerRecord>(
    `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
       FROM servers
      WHERE id = $1
      LIMIT 1`,
    [serverId],
  );
  if (!row || row.revoked_at != null) {
    return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' };
  }

  const shares = row.user_id === actingUserId ? [] : await listActiveSharesForUser(db, actingUserId, now);
  const serverShares = shares.filter((s) => s.serverId === row.id);
  const isOwner = row.user_id === actingUserId;
  const memberRole = isOwner ? 'owner' : await resolveServerMembershipRole(db, row.id, actingUserId);

  if (row.node_role === NODE_ROLE.CONTROLLED) {
    // Only expose CONTROLLED_BLOCKED to users who actually own or share that server.
    if (isOwner || memberRole !== 'none' || serverShares.length > 0) {
      return {
        ok: false,
        status: 403,
        error: COLLAB_ERRORS.CONTROLLED_BLOCKED,
        message: 'Controlled nodes cannot participate in cross-machine collaboration',
      };
    }
    return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' };
  }

  const access = await classifyCollabServerAccess(db, row, actingUserId, shares, now);
  if (access) {
    return { ok: true, access };
  }

  if (serverShares.length > 0) {
    return {
      ok: false,
      status: 403,
      error: COLLAB_ERRORS.PARTICIPANT_FORBIDDEN,
      message: 'Participant permission on the server or a main session is required',
    };
  }
  return { ok: false, status: 404, error: COLLAB_ERRORS.TARGET_NOT_FOUND, message: 'Target server not found' };
}

/**
 * Inspect whether an unauthorized/unmatched `targetRef` (ID or case-insensitive name) refers to a
 * server the user owns, shares via team, or holds a non-participant share on (e.g. a controlled node
 * or viewer-only server), returning 403 without leaking unrelated users' servers.
 */
export async function resolveCollabIneligibleRefError(
  db: Database,
  targetRef: string,
  actingUserId: string,
  now = Date.now(),
): Promise<{ ok: false; status: 403; error: CollabErrorCode; message: string } | null> {
  if (!targetRef || !actingUserId) return null;
  const byId = await resolveCollabServerAccess(db, targetRef, actingUserId, now);
  if (!byId.ok && byId.status === 403) {
    return { ok: false, status: 403, error: byId.error, message: byId.message };
  }

  const normalizedRef = targetRef.trim().toLowerCase();
  if (!normalizedRef) return null;
  const [ownedRows, effectiveTeams, shares] = await Promise.all([
    db.query<CollabServerRecord>(
      `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
         FROM servers
        WHERE user_id = $1
          AND revoked_at IS NULL`,
      [actingUserId],
    ),
    resolveEffectiveTeamIds(db, actingUserId),
    listActiveSharesForUser(db, actingUserId, now),
  ]);
  const teamRows = effectiveTeams.allTeamIds.length > 0
    ? await db.query<CollabServerRecord>(
        `SELECT s.id, s.node_id, s.user_id, s.name, s.node_role, s.revoked_at, s.status, s.last_heartbeat_at
           FROM servers s
          WHERE s.revoked_at IS NULL
            AND EXISTS (
              SELECT 1
                FROM machine_groups mg
               WHERE mg.server_id = s.id
                 AND mg.team_id = ANY($1::text[])
            )`,
        [effectiveTeams.allTeamIds],
      )
    : [];
  const shareIds = [...new Set(shares.map((s) => s.serverId))];
  const shareRows = shareIds.length > 0
    ? await db.query<CollabServerRecord>(
        `SELECT id, node_id, user_id, name, node_role, revoked_at, status, last_heartbeat_at
           FROM servers
          WHERE id = ANY($1::text[])
            AND revoked_at IS NULL`,
        [shareIds],
      )
    : [];

  for (const candidate of [...ownedRows, ...teamRows, ...shareRows]) {
    if (candidate.revoked_at != null) continue;
    if (candidate.name.trim().toLowerCase() !== normalizedRef) continue;
    const res = await resolveCollabServerAccess(db, candidate.id, actingUserId, now);
    if (!res.ok && res.status === 403) {
      return { ok: false, status: 403, error: res.error, message: res.message };
    }
  }
  return null;
}

/**
 * Load all main session names explicitly downgraded to `viewer` via direct `session_shares`
 * for `(serverId, actingUserId)` at `now`.
 */
export async function loadDirectViewerDowngradedSessions(
  db: Database,
  serverId: string,
  actingUserId: string,
  now = Date.now(),
): Promise<Set<string>> {
  if (!serverId || !actingUserId) return new Set();
  const rows = await db.query<{ session_name: string }>(
    `SELECT session_name
       FROM session_shares
      WHERE server_id = $1
        AND target_user_id = $2
        AND role = 'viewer'
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > $3)`,
    [serverId, actingUserId, now],
  );
  return new Set(rows.map((r) => r.session_name).filter((name) => typeof name === 'string' && name.length > 0));
}

async function hasDirectSessionViewerDowngrade(
  db: Database,
  serverId: string,
  actingUserId: string,
  sessionName: string,
  now: number,
): Promise<boolean> {
  const row = await db.queryOne<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM session_shares
        WHERE server_id = $1
          AND target_user_id = $2
          AND session_name = $3
          AND role = 'viewer'
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > $4)
     ) AS exists`,
    [serverId, actingUserId, sessionName, now],
  );
  return row?.exists === true;
}

/**
 * Determine whether `actingUserId` can inspect/message main session `sessionName` under `access`.
 * Enforces `server_shares(participant)` minus per-session `session_shares(viewer)` downgrades,
 * and restricts `session_share` access strictly to authorized main sessions.
 */
export async function canUserAccessCollabSession(
  db: Database,
  access: CollabAuthorizedServerAccess,
  actingUserId: string,
  sessionName: string,
  now = Date.now(),
  preloadedViewerDowngrades?: ReadonlySet<string>,
): Promise<boolean> {
  if (!sessionName || !isEligibleCollabTargetSession({ name: sessionName })) return false;
  if (access.accessKind === 'owner' || access.accessKind === 'server_member') {
    return true;
  }
  const viewerDowngraded = preloadedViewerDowngrades
    ? preloadedViewerDowngrades.has(sessionName)
    : await hasDirectSessionViewerDowngrade(db, access.server.id, actingUserId, sessionName, now);
  if (viewerDowngraded) {
    return false;
  }
  if (access.accessKind === 'session_share' && !access.allowedSessions.has(sessionName)) {
    return false;
  }
  const coverage = await resolveEffectiveShareCoverage(db, {
    userId: actingUserId,
    target: { kind: 'main', serverId: access.server.id, sessionName },
    now,
  });
  return coverage?.effectiveRole === 'participant';
}

/**
 * Verify task visibility for `(access, brainSession)`.
 * Single-session and server-share access cannot see tasks tied to disallowed/downgraded sessions.
 */
export async function canUserAccessCollabTask(
  db: Database,
  access: CollabAuthorizedServerAccess,
  actingUserId: string,
  brainSession: string | null | undefined,
  now = Date.now(),
  preloadedViewerDowngrades?: ReadonlySet<string>,
): Promise<boolean> {
  if (access.accessKind === 'owner' || access.accessKind === 'server_member') {
    return true;
  }
  const normalizedBrain = typeof brainSession === 'string' ? brainSession.trim() : '';
  if (!normalizedBrain) return false;
  return canUserAccessCollabSession(db, access, actingUserId, normalizedBrain, now, preloadedViewerDowngrades);
}

/**
 * Load quota observations scoped strictly to sessions `actingUserId` may access.
 * Excludes sub-sessions when access is `session_share` or when parent session is downgraded to viewer.
 */
export async function loadAuthorizedCollabQuotaObservations(
  db: Database,
  access: CollabAuthorizedServerAccess,
  actingUserId: string,
  preloadedSessions?: readonly CollabSessionRecord[],
  now = Date.now(),
  preloadedViewerDowngrades?: ReadonlySet<string>,
): Promise<CollabQuotaObservationInput[]> {
  const sessionRows = preloadedSessions ?? await db.query<CollabSessionRecord>(
    `SELECT server_id, name, project_name, project_dir, label, role, agent_type, state,
            quota_label, quota_usage_label, quota_meta, quota_updated_at, updated_at
       FROM sessions
      WHERE server_id = $1`,
    [access.server.id],
  );

  const allowedSessionNames = new Set<string>();
  const observations: CollabQuotaObservationInput[] = [];
  if (access.accessKind === 'owner' || access.accessKind === 'server_member') {
    for (const s of sessionRows) {
      allowedSessionNames.add(s.name);
      observations.push({
        agentType: s.agent_type,
        quotaLabel: s.quota_label ?? null,
        quotaUsageLabel: s.quota_usage_label ?? null,
        quotaMeta: s.quota_meta ?? null,
        quotaUpdatedAt: s.quota_updated_at ?? null,
        sessionUpdatedAt: s.updated_at ?? null,
      });
    }
  } else {
    const viewerDowngrades = preloadedViewerDowngrades
      ?? await loadDirectViewerDowngradedSessions(db, access.server.id, actingUserId, now);
    let anyExcluded = false;
    for (const s of sessionRows) {
      const allowed = await canUserAccessCollabSession(db, access, actingUserId, s.name, now, viewerDowngrades);
      if (!allowed) {
        anyExcluded = true;
        continue;
      }
      allowedSessionNames.add(s.name);
      observations.push({
        agentType: s.agent_type,
        quotaLabel: s.quota_label ?? null,
        quotaUsageLabel: s.quota_usage_label ?? null,
        quotaMeta: s.quota_meta ?? null,
        quotaUpdatedAt: s.quota_updated_at ?? null,
        sessionUpdatedAt: s.updated_at ?? null,
      });
    }

    // Single-session shares strictly never expose sub-sessions or sibling quotas.
    if (access.accessKind === 'session_share' || allowedSessionNames.size === 0) {
      return observations;
    }

    const subRows = await db.query<CollabSubSessionQuotaRecord>(
      `SELECT server_id, id, parent_session, type, quota_label, quota_usage_label, quota_meta, quota_updated_at, updated_at, execution_clone_metadata
         FROM sub_sessions
        WHERE server_id = $1
          AND closed_at IS NULL`,
      [access.server.id],
    );
    const parentBySubSession = new Map<string, string | null>();
    for (const sub of subRows) {
      if (sub.id) parentBySubSession.set(`deck_sub_${sub.id}`, sub.parent_session ?? null);
    }
    const resolveRootMain = (parent: string | null | undefined): string | null => {
      let cur = parent ?? null;
      const seen = new Set<string>();
      while (cur && cur.startsWith('deck_sub_') && !seen.has(cur)) {
        seen.add(cur);
        cur = parentBySubSession.get(cur) ?? null;
      }
      return cur;
    };
    for (const sub of subRows) {
      if (isExecutionCloneRow({ execution_clone_metadata: sub.execution_clone_metadata ?? null })) continue;
      if (anyExcluded) {
        const rootMain = resolveRootMain(sub.parent_session);
        if (!rootMain || !allowedSessionNames.has(rootMain)) continue;
      }
      observations.push({
        agentType: sub.type,
        quotaLabel: sub.quota_label ?? null,
        quotaUsageLabel: sub.quota_usage_label ?? null,
        quotaMeta: sub.quota_meta ?? null,
        quotaUpdatedAt: sub.quota_updated_at ?? null,
        sessionUpdatedAt: sub.updated_at ?? null,
      });
    }
    return observations;
  }

  const subRows = await db.query<CollabSubSessionQuotaRecord>(
    `SELECT server_id, type, quota_label, quota_usage_label, quota_meta, quota_updated_at, updated_at, execution_clone_metadata
       FROM sub_sessions
      WHERE server_id = $1
        AND closed_at IS NULL`,
    [access.server.id],
  );
  for (const sub of subRows) {
    if (isExecutionCloneRow({ execution_clone_metadata: sub.execution_clone_metadata ?? null })) continue;
    observations.push({
      agentType: sub.type,
      quotaLabel: sub.quota_label ?? null,
      quotaUsageLabel: sub.quota_usage_label ?? null,
      quotaMeta: sub.quota_meta ?? null,
      quotaUpdatedAt: sub.quota_updated_at ?? null,
      sessionUpdatedAt: sub.updated_at ?? null,
    });
  }
  return observations;
}
