import type { Database } from '../db/client.js';
import type { DbCronJob } from '../db/queries.js';
import {
  lockSharedAuthorizationRowsForClaim,
  verifySharedCronCreatorStillAuthorized,
} from '../cron/shared-cron-auth.js';
import {
  expandTeamWithAncestors,
  expandTeamWithDescendants,
  isEffectiveTeamMembershipPluginActive,
  isTeamHierarchyPluginActive,
  resolveEffectiveTeamIds,
} from './effective-team-membership.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';

function normalizeBoundaryTeamIds(teamId?: string, teamIds?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [teamId, ...(teamIds ?? [])]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Determine whether `serverId` has any active personal share grant (`server_shares`,
 * `session_shares`, or `sub_session_shares`), excluding machine-group team memberships.
 */
export async function hasActivePersonalShareGrants(
  db: Database,
  serverId: string,
  now = Date.now(),
): Promise<boolean> {
  if (!serverId || typeof (db as { query?: unknown })?.query !== 'function') {
    return false;
  }
  const result = await db.query<{ shared?: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM server_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         SELECT 1 FROM session_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         SELECT 1 FROM sub_session_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
     ) AS shared`,
    [serverId, now],
  ) as unknown;
  const rows = Array.isArray(result) ? result : (result as { rows?: Array<{ shared?: boolean }> })?.rows;
  return Boolean(rows?.[0]?.shared);
}

/**
 * Coordinate share-boundary readers and machine-group/team-membership writers on the
 * singleton `machine_group_invalidation_epoch` row lock so shared/contributed state
 * transitions cannot commit concurrently with an account-wide supervision write.
 *
 * Canonical lock order:
 *   supervision-defaults advisory lock -> machine_group_invalidation_epoch -> server-share-boundary advisory lock -> row locks.
 */
export async function acquireMachineGroupShareBoundaryLockTx(
  tx: Database,
  mode: 'share' | 'update',
): Promise<void> {
  if (
    typeof (tx as { queryOne?: unknown })?.queryOne !== 'function'
    || typeof (tx as { query?: unknown })?.query !== 'function'
  ) {
    return;
  }
  const epochReg = await tx.queryOne<{ rel?: string | null }>(
    "SELECT to_regclass('machine_group_invalidation_epoch') AS rel",
  );
  if (!epochReg || !('rel' in epochReg) || epochReg.rel !== null) {
    const clause = mode === 'update' ? 'FOR UPDATE' : 'FOR SHARE';
    await tx.query(`SELECT revision FROM machine_group_invalidation_epoch WHERE singleton = TRUE ${clause}`);
  }
}

/**
 * Serialize per-server direct share grants/renewals (`server_shares`, `session_shares`,
 * `sub_session_shares`) against account-wide supervision default writes on the same server.
 *
 * Must be acquired AFTER `machine_group_invalidation_epoch` (when both are taken) and
 * BEFORE any `servers` / `*_shares` / `user_preferences` writes.
 */
export async function acquireServerShareBoundaryLockTx(
  tx: Database,
  serverId: string,
): Promise<void> {
  const trimmed = serverId.trim();
  if (!trimmed || typeof (tx as { queryOne?: unknown })?.queryOne !== 'function') {
    return;
  }
  await tx.queryOne(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [JSON.stringify(['server-share-boundary', trimmed])],
  );
}

/**
 * Determine whether `serverId` is currently exposed to any user other than its owner:
 * active server/session/sub-session shares or membership in a machine group containing non-owner users.
 * Returns `false` safely when given a minimal unit-test mock DB without `query`.
 */
export async function isSharedOrContributedServer(
  db: Database,
  serverId: string,
  now = Date.now(),
): Promise<boolean> {
  if (!serverId || typeof (db as { query?: unknown })?.query !== 'function') {
    return false;
  }
  const filterPersonalBoundaryHook = getLoadedEnterpriseServerPlugin()?.filterPersonalShareBoundaryTeamIds;
  const hierarchyActive = isTeamHierarchyPluginActive();
  if (hierarchyActive || typeof filterPersonalBoundaryHook === 'function') {
    const rawMgResult = await db.query<{ team_id: string }>(
      'SELECT team_id FROM machine_groups WHERE server_id = $1',
      [serverId],
    ) as unknown;
    const mgRows = Array.isArray(rawMgResult)
      ? (rawMgResult as Array<{ team_id: string }>)
      : ((rawMgResult as { rows?: Array<{ team_id: string }> })?.rows ?? []);
    const rawTeamIds = normalizeBoundaryTeamIds(undefined, mgRows.map((row) => row.team_id));
    const filteredTeamIds = typeof filterPersonalBoundaryHook === 'function'
      ? normalizeBoundaryTeamIds(undefined, await filterPersonalBoundaryHook(db, serverId, rawTeamIds))
      : rawTeamIds;
    const expandedTeamIds = hierarchyActive
      ? await expandTeamWithDescendants(db, filteredTeamIds)
      : filteredTeamIds;
    const result = await db.query<{ shared?: boolean }>(
      `SELECT (
         EXISTS (
           SELECT 1 FROM server_shares
            WHERE server_id = $1
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > $2)
         )
         OR EXISTS (
           SELECT 1 FROM session_shares
            WHERE server_id = $1
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > $2)
         )
         OR EXISTS (
           SELECT 1 FROM sub_session_shares
            WHERE server_id = $1
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > $2)
         )
         OR EXISTS (
           SELECT 1
             FROM servers s
             JOIN team_members tm ON tm.team_id = ANY($3::text[])
            WHERE s.id = $1
              AND tm.user_id <> s.user_id
         )
       ) AS shared`,
      [serverId, now, expandedTeamIds],
    ) as unknown;
    const rows = Array.isArray(result) ? result : (result as { rows?: Array<{ shared?: boolean }> })?.rows;
    return Boolean(rows?.[0]?.shared);
  }
  const result = await db.query<{ shared?: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM server_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         SELECT 1 FROM session_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         SELECT 1 FROM sub_session_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         SELECT 1
           FROM machine_groups mg
           JOIN team_members tm ON tm.team_id = mg.team_id
           JOIN servers s ON s.id = mg.server_id
          WHERE mg.server_id = $1
            AND tm.user_id <> s.user_id
       )
     ) AS shared`,
    [serverId, now],
  ) as unknown;
  const rows = Array.isArray(result) ? result : (result as { rows?: Array<{ shared?: boolean }> })?.rows;
  return Boolean(rows?.[0]?.shared);
}

/**
 * Detect whether `userId` currently accesses `serverId` via an active whole-server share
 * (which `resolveServerRole` maps to `'owner'` for participant compatibility, even though
 * they do not actually own the server).
 */
export async function isWholeServerShareUser(
  db: Database,
  serverId: string,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  if (!serverId || !userId || typeof (db as { query?: unknown })?.query !== 'function') {
    return false;
  }
  const result = await db.query<{ shared?: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM server_shares ss
         JOIN servers s ON s.id = ss.server_id
        WHERE ss.server_id = $1
          AND ss.target_user_id = $2
          AND s.user_id <> $2
          AND ss.revoked_at IS NULL
          AND (ss.expires_at IS NULL OR ss.expires_at > $3)
     ) AS shared`,
    [serverId, userId, now],
  ) as unknown;
  const rows = Array.isArray(result) ? result : (result as { rows?: Array<{ shared?: boolean }> })?.rows;
  return Boolean(rows?.[0]?.shared);
}

async function pauseUnauthorizedSharedCronCandidates(
  db: Database,
  candidateJobIds: string[],
  expectedCreatorUserId: string,
  now: number,
): Promise<void> {
  const uniqueIds = [...new Set(candidateJobIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return;

  const pauseSingleJob = async (tx: Database, jobId: string): Promise<void> => {
    // Follow the canonical cron write lock order:
    //   cron_jobs FOR UPDATE -> cron_job_provenance FOR UPDATE
    //   -> machine_group_invalidation_epoch FOR SHARE (coordinates with machine_groups / topology mutations)
    //   -> users(creator) FOR UPDATE (conflicts with FK FOR KEY SHARE from concurrent team_members / *_shares inserts)
    //   -> *_shares -> machine_groups -> team_members FOR SHARE.
    const lockedJob = typeof (tx as { queryOne?: unknown })?.queryOne === 'function'
      ? await tx.queryOne<DbCronJob>('SELECT * FROM cron_jobs WHERE id = $1 FOR UPDATE', [jobId])
      : null;
    if (!lockedJob || (lockedJob.status !== 'active' && lockedJob.status !== 'idle')) {
      return;
    }
    const lockedProv = await tx.queryOne<{ creator_user_id: string; shared: boolean }>(
      'SELECT creator_user_id, shared FROM cron_job_provenance WHERE job_id = $1 FOR UPDATE',
      [jobId],
    );
    if (
      !lockedProv
      || !lockedProv.shared
      || lockedProv.creator_user_id !== expectedCreatorUserId
      || lockedProv.creator_user_id === lockedJob.user_id
    ) {
      return;
    }
    if (typeof (tx as { query?: unknown })?.query === 'function') {
      const epochReg = await tx.queryOne<{ rel?: string | null }>(
        "SELECT to_regclass('machine_group_invalidation_epoch') AS rel",
      );
      if (!epochReg || !('rel' in epochReg) || epochReg.rel !== null) {
        await tx.query('SELECT revision FROM machine_group_invalidation_epoch WHERE singleton = TRUE FOR SHARE');
      }
      await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [expectedCreatorUserId]);
    }
    await lockSharedAuthorizationRowsForClaim(tx, lockedJob.server_id, [expectedCreatorUserId]);
    const auth = await verifySharedCronCreatorStillAuthorized(
      tx,
      lockedJob,
      now,
      {
        creator_user_id: lockedProv.creator_user_id,
        shared: Boolean(lockedProv.shared),
      },
      { isWholeServerShareUser },
    );
    if (auth.authorized) {
      return;
    }
    await tx.execute(
      `UPDATE cron_jobs
          SET status = 'paused',
              updated_at = $2
        WHERE id = $1
          AND status IN ('active', 'idle')`,
      [jobId, now],
    );
  };

  for (const jobId of uniqueIds) {
    if (typeof (db as { transaction?: unknown })?.transaction === 'function') {
      await db.transaction(async (tx) => pauseSingleJob(tx, jobId));
    } else {
      await pauseSingleJob(db, jobId);
    }
  }
}

/**
 * Immediately pause shared-provenance cron jobs when a share or team grant is revoked.
 * Dispatch also re-checks authorization as a second line of defense.
 */
export async function pauseRevokedSharedCronJobs(
  db: Database,
  input: { serverId?: string; userId?: string; teamId?: string; teamIds?: string[]; now?: number },
): Promise<void> {
  if (typeof (db as { execute?: unknown })?.execute !== 'function') return;
  const now = input.now ?? Date.now();
  const enterpriseHooksActive = isTeamHierarchyPluginActive() || isEffectiveTeamMembershipPluginActive();

  if (input.serverId && input.userId) {
    if (enterpriseHooksActive && typeof (db as { query?: unknown })?.query === 'function') {
      const candidates = await db.query<{ id: string }>(
        `SELECT DISTINCT j.id
           FROM cron_jobs j
           JOIN cron_job_provenance p ON p.job_id = j.id
          WHERE j.status IN ('active', 'idle')
            AND p.server_id = $1
            AND p.creator_user_id = $2
            AND p.shared = TRUE`,
        [input.serverId, input.userId],
      );
      await pauseUnauthorizedSharedCronCandidates(db, candidates.map((row) => row.id), input.userId, now);
      return;
    }
    await db.execute(
      `UPDATE cron_jobs
          SET status = 'paused',
              updated_at = $3
        WHERE status IN ('active', 'idle')
          AND id IN (
            SELECT job_id FROM cron_job_provenance
             WHERE server_id = $1
               AND creator_user_id = $2
               AND shared = TRUE
          )`,
      [input.serverId, input.userId, now],
    );
    return;
  }
  const revokedTeamIds = normalizeBoundaryTeamIds(input.teamId, input.teamIds);
  if (revokedTeamIds.length > 0 && input.userId) {
    if (enterpriseHooksActive) {
      const expandedRevokedTeamIds = await expandTeamWithAncestors(db, revokedTeamIds);
      const candidates = await db.query<{ id: string }>(
        `SELECT DISTINCT j.id
           FROM cron_jobs j
           JOIN cron_job_provenance p ON p.job_id = j.id
           JOIN machine_groups mg ON mg.server_id = p.server_id
          WHERE j.status IN ('active', 'idle')
            AND mg.team_id = ANY($1::text[])
            AND p.creator_user_id = $2
            AND p.shared = TRUE`,
        [expandedRevokedTeamIds, input.userId],
      );
      await pauseUnauthorizedSharedCronCandidates(db, candidates.map((row) => row.id), input.userId, now);
      return;
    }
    await db.execute(
      `UPDATE cron_jobs
          SET status = 'paused',
              updated_at = $3
        WHERE status IN ('active', 'idle')
          AND id IN (
            SELECT p.job_id
              FROM cron_job_provenance p
              JOIN machine_groups mg ON mg.server_id = p.server_id
             WHERE mg.team_id = ANY($1::text[])
               AND p.creator_user_id = $2
               AND p.shared = TRUE
          )`,
      [revokedTeamIds, input.userId, now],
    );
  }
}

/**
 * Authorize whether `userId` may view or edit their own `blockPrivateDevices` self-protection
 * setting for `serverId`. Allowed only for an active user who is the server's real owner, a team
 * member via `machine_groups`, or an active collaborator (`server_shares`/`session_shares`/`sub_session_shares`).
 */
export async function canManageOwnPrivateDevicePolicy(
  db: Database,
  serverId: string,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  if (!serverId || !userId || typeof (db as { query?: unknown })?.query !== 'function') {
    return false;
  }
  const useEffectiveTeams = isEffectiveTeamMembershipPluginActive();
  const teamIds = useEffectiveTeams ? (await resolveEffectiveTeamIds(db, userId)).allTeamIds : null;
  const teamBranchSql = teamIds !== null
    ? `EXISTS (
                SELECT 1
                  FROM machine_groups mg
                 WHERE mg.server_id = s.id
                   AND mg.team_id = ANY($4::text[])
              )`
    : `EXISTS (
                SELECT 1
                  FROM machine_groups mg
                  JOIN team_members tm ON tm.team_id = mg.team_id
                 WHERE mg.server_id = s.id
                   AND tm.user_id = $2
              )`;
  const params = teamIds !== null ? [serverId, userId, now, teamIds] : [serverId, userId, now];
  const result = await db.query<{ allowed?: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM servers s
         JOIN users u ON u.id = $2 AND u.status = 'active'
         JOIN users o ON o.id = s.user_id AND o.status = 'active'
        WHERE s.id = $1
          AND s.revoked_at IS NULL
          AND (
            s.user_id = $2
            OR ${teamBranchSql}
            OR EXISTS (
              SELECT 1
                FROM server_shares ss
               WHERE ss.server_id = s.id
                 AND ss.target_user_id = $2
                 AND ss.revoked_at IS NULL
                 AND (ss.expires_at IS NULL OR ss.expires_at > $3)
            )
            OR EXISTS (
              SELECT 1
                FROM session_shares sh
               WHERE sh.server_id = s.id
                 AND sh.target_user_id = $2
                 AND sh.revoked_at IS NULL
                 AND (sh.expires_at IS NULL OR sh.expires_at > $3)
            )
            OR EXISTS (
              SELECT 1
                FROM sub_session_shares sb
               WHERE sb.server_id = s.id
                 AND sb.target_user_id = $2
                 AND sb.revoked_at IS NULL
                 AND (sb.expires_at IS NULL OR sb.expires_at > $3)
            )
          )
     ) AS allowed`,
    params,
  ) as unknown;
  const rows = Array.isArray(result) ? result : (result as { rows?: Array<{ allowed?: boolean }> })?.rows;
  return Boolean(rows?.[0]?.allowed);
}

/** Read one user's self-protection toggle for `serverId`; defaults to `false` when unset. */
export async function getServerPrivateDeviceBlock(
  db: Database,
  serverId: string,
  userId: string,
): Promise<boolean> {
  if (!serverId || !userId || typeof (db as { queryOne?: unknown })?.queryOne !== 'function') {
    return false;
  }
  const row = await db.queryOne<{ block_private_devices?: boolean }>(
    `SELECT block_private_devices
       FROM server_private_device_blocks
      WHERE server_id = $1 AND user_id = $2
      LIMIT 1`,
    [serverId, userId],
  );
  return row?.block_private_devices === true;
}

/** Batch-read which `serverIds` have `block_private_devices = true` for `userId`. */
export async function listServerPrivateDeviceBlocksForUser(
  db: Database,
  userId: string,
  serverIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(serverIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (!userId || unique.length === 0 || typeof (db as { query?: unknown })?.query !== 'function') {
    return new Set();
  }
  const rows = await db.query<{ server_id: string }>(
    `SELECT server_id
       FROM server_private_device_blocks
      WHERE user_id = $1
        AND server_id = ANY($2::text[])
        AND block_private_devices = TRUE`,
    [userId, unique],
  );
  const rowList = Array.isArray(rows) ? rows : ((rows as { rows?: Array<{ server_id: string }> })?.rows ?? []);
  return new Set(rowList.map((r) => r.server_id));
}

/** Upsert ONLY the authenticated user's own self-protection toggle on `serverId`. */
export async function setServerPrivateDeviceBlock(
  db: Database,
  serverId: string,
  userId: string,
  blockPrivateDevices: boolean,
  now = Date.now(),
): Promise<void> {
  await db.execute(
    `INSERT INTO server_private_device_blocks (server_id, user_id, block_private_devices, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (server_id, user_id)
     DO UPDATE SET block_private_devices = excluded.block_private_devices, updated_at = excluded.updated_at`,
    [serverId, userId, blockPrivateDevices, now],
  );
}

/**
 * Shared SQL predicate: true when `targetServerExpr` (`servers.id`) shares at least one
 * common machine group (`machine_groups.team_id`) with `sourceServerExpr` (including BOTH
 * `sourceServerExpr` itself AND any non-revoked controlled node linked via `host_server_id`),
 * AND that overlapping team contains at least one member other than `actingUserExpr`
 * (solo groups containing only `actingUserExpr` never qualify).
 *
 * All three arguments must be compile-time SQL expressions (column names or bind params).
 */
export function sharesCommonMachineGroupWithSourceSql(
  targetServerExpr: string,
  sourceServerExpr: string,
  actingUserExpr: string,
): string {
  return `EXISTS (
    SELECT 1
      FROM machine_groups mg_tgt
      JOIN machine_groups mg_src ON mg_src.team_id = mg_tgt.team_id
      JOIN team_members tm ON tm.team_id = mg_tgt.team_id
     WHERE mg_tgt.server_id = ${targetServerExpr}
       AND tm.user_id <> ${actingUserExpr}
       AND (
         mg_src.server_id = ${sourceServerExpr}
         OR EXISTS (
           SELECT 1
             FROM servers link_src
            WHERE link_src.id = mg_src.server_id
              AND link_src.host_server_id = ${sourceServerExpr}
              AND link_src.revoked_at IS NULL
         )
       )
  )`;
}

export function sharesCommonMachineGroupWithTeamIdsSql(
  targetServerExpr: string,
  allowedTeamIdsExpr: string,
): string {
  return `EXISTS (
    SELECT 1
      FROM machine_groups mg_tgt
     WHERE mg_tgt.server_id = ${targetServerExpr}
       AND mg_tgt.team_id = ANY(${allowedTeamIdsExpr}::text[])
  )`;
}

/**
 * When the team-hierarchy hook is active, pre-resolve which machine-group team IDs
 * attached to `sourceServerId` (or its active controlled nodes) contain at least one
 * non-`actingUserId` member directly OR in any descendant sub-department.
 * Returns `null` in public edition so callers can stay on their single-query SQL path.
 */
export async function resolveNonSoloSourceMachineGroupTeamIds(
  db: Database,
  sourceServerId: string,
  actingUserId: string,
): Promise<string[] | null> {
  if (!isTeamHierarchyPluginActive()) return null;
  if (!sourceServerId || !actingUserId || typeof (db as { query?: unknown })?.query !== 'function') {
    return [];
  }
  const sourceGroups = await db.query<{ team_id: string }>(
    `SELECT DISTINCT mg_src.team_id
       FROM machine_groups mg_src
      WHERE mg_src.server_id = $1
         OR EXISTS (
           SELECT 1
             FROM servers link_src
            WHERE link_src.id = mg_src.server_id
              AND link_src.host_server_id = $1
              AND link_src.revoked_at IS NULL
         )`,
    [sourceServerId],
  );
  const nonSoloTeamIds: string[] = [];
  for (const row of sourceGroups) {
    const teamId = row?.team_id?.trim();
    if (!teamId) continue;
    const searchTeamIds = await expandTeamWithDescendants(db, [teamId]);
    const other = await db.queryOne<{ present: number }>(
      `SELECT 1 AS present
         FROM team_members tm
        WHERE tm.team_id = ANY($1::text[])
          AND tm.user_id <> $2
        LIMIT 1`,
      [searchTeamIds, actingUserId],
    );
    if (other) {
      nonSoloTeamIds.push(teamId);
    }
  }
  return nonSoloTeamIds;
}

/**
 * Batch lookup of `targetServerIds` that are blocked for `actingUserId` on `sourceServerId`:
 * when `(sourceServerId, actingUserId)` has `block_private_devices = true`, returns every
 * target server in `targetServerIds` owned by `actingUserId` (`<> sourceServerId`) that does
 * NOT share a common non-solo machine group with `sourceServerId` (direct or via active `host_server_id`).
 */
export async function findBlockedPrivateDeviceServerIds(
  db: Database,
  input: {
    sourceServerId?: string | null;
    actingUserId: string;
    targetServerIds: readonly string[];
  },
): Promise<Set<string>> {
  const sourceServerId = input.sourceServerId?.trim();
  if (!sourceServerId || !input.actingUserId || typeof (db as { query?: unknown })?.query !== 'function') {
    return new Set();
  }
  const uniqueTargets = [...new Set(
    input.targetServerIds.filter((id) => typeof id === 'string' && id.length > 0 && id !== sourceServerId),
  )];
  if (uniqueTargets.length === 0) {
    return new Set();
  }
  if (!await getServerPrivateDeviceBlock(db, sourceServerId, input.actingUserId)) {
    return new Set();
  }
  const nonSoloSourceTeamIds = await resolveNonSoloSourceMachineGroupTeamIds(db, sourceServerId, input.actingUserId);
  const rows = nonSoloSourceTeamIds !== null
    ? await db.query<{ id: string }>(
        `SELECT s.id
           FROM servers s
          WHERE s.id = ANY($1::text[])
            AND s.user_id = $2
            AND s.id <> $3
            AND NOT (${sharesCommonMachineGroupWithTeamIdsSql('s.id', '$4')})`,
        [uniqueTargets, input.actingUserId, sourceServerId, nonSoloSourceTeamIds],
      )
    : await db.query<{ id: string }>(
        `SELECT s.id
           FROM servers s
          WHERE s.id = ANY($1::text[])
            AND s.user_id = $2
            AND s.id <> $3
            AND NOT (${sharesCommonMachineGroupWithSourceSql('s.id', '$3', '$2')})`,
        [uniqueTargets, input.actingUserId, sourceServerId],
      );
  const rowList = Array.isArray(rows) ? rows : ((rows as { rows?: Array<{ id: string }> })?.rows ?? []);
  return new Set(rowList.map((r) => r.id));
}

/**
 * Symmetric daemon-originated self-protection guard ("各自保护自己"):
 * When `(sourceServerId, actingUserId)` has `block_private_devices = true`, `sourceServerId`'s
 * daemon may NEVER enumerate or control `actingUserId`'s own unshared or non-common-group devices
 * — even on turns initiated by `actingUserId` themselves. Devices sharing a non-solo machine group
 * with `sourceServerId`, other users on `sourceServerId`, browser/mobile UI, and other hosts with
 * the toggle off remain completely unaffected.
 */
export async function isPrivateDeviceBlockedForActorOnSource(
  db: Database,
  input: {
    sourceServerId?: string | null;
    actingUserId: string;
    targetServerId: string;
    targetOwnerUserId?: string | null;
    now?: number;
  },
): Promise<boolean> {
  const sourceServerId = input.sourceServerId?.trim();
  if (!sourceServerId || !input.actingUserId || !input.targetServerId || input.targetServerId === sourceServerId) {
    return false;
  }
  if (input.targetOwnerUserId && input.targetOwnerUserId !== input.actingUserId) {
    return false;
  }
  const blocked = await findBlockedPrivateDeviceServerIds(db, {
    sourceServerId,
    actingUserId: input.actingUserId,
    targetServerIds: [input.targetServerId],
  });
  return blocked.has(input.targetServerId);
}

function normalizeBoundaryQueryRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Resolve all server IDs among `candidateServerIds` that any user in `userIds` can access via
 * active explicit shares (`server_shares`, `session_shares`, `sub_session_shares`) or shared
 * machine-group membership (`machine_groups` + `team_members`, including hierarchy when active).
 */
export async function listSharedServerIdsForUsers(
  db: Database,
  userIds: readonly string[],
  candidateServerIds: readonly string[],
  now = Date.now(),
): Promise<Set<string>> {
  const cleanUsers = [...new Set(userIds.map((id) => id.trim()).filter(Boolean))];
  const cleanServers = [...new Set(candidateServerIds.map((id) => id.trim()).filter(Boolean))];
  if (cleanUsers.length === 0 || cleanServers.length === 0 || typeof (db as { query?: unknown })?.query !== 'function') {
    return new Set();
  }

  const safeQuery = async <T>(sql: string, params: unknown[]): Promise<T[]> => {
    try {
      return normalizeBoundaryQueryRows<T>(await db.query<T>(sql, params));
    } catch {
      return [];
    }
  };

  const teamMemberPromise = isTeamHierarchyPluginActive()
    ? (async () => {
        const mgRows = await safeQuery<{ server_id: string; team_id: string }>(
          'SELECT server_id, team_id FROM machine_groups WHERE server_id = ANY($1::text[])',
          [cleanServers],
        );
        if (mgRows.length === 0) return [] as Array<{ server_id: string }>;
        const serverRows = await safeQuery<{ id: string; user_id: string }>(
          'SELECT id, user_id FROM servers WHERE id = ANY($1::text[])',
          [cleanServers],
        );
        const ownerByServer = new Map(serverRows.map((row) => [row.id, row.user_id]));
        const matched: Array<{ server_id: string }> = [];
        const teamIdsByServer = new Map<string, string[]>();
        for (const row of mgRows) {
          const list = teamIdsByServer.get(row.server_id) ?? [];
          list.push(row.team_id);
          teamIdsByServer.set(row.server_id, list);
        }
        const allTeamIds = [...new Set(mgRows.map((row) => row.team_id))];
        const expandedTeamIds = await expandTeamWithDescendants(db, allTeamIds).catch(() => allTeamIds);
        const memberRows = expandedTeamIds.length > 0
          ? await safeQuery<{ team_id: string; user_id: string }>(
              'SELECT DISTINCT team_id, user_id FROM team_members WHERE user_id = ANY($1::text[]) AND team_id = ANY($2::text[])',
              [cleanUsers, expandedTeamIds],
            )
          : [];
        const userSet = new Set(memberRows.map((row) => row.user_id));
        if (userSet.size > 0) {
          for (const serverId of teamIdsByServer.keys()) {
            const ownerId = ownerByServer.get(serverId);
            if ([...userSet].some((uid) => uid !== ownerId)) {
              matched.push({ server_id: serverId });
            }
          }
        }
        return matched;
      })()
    : safeQuery<{ server_id: string }>(
        `SELECT DISTINCT mg.server_id
           FROM machine_groups mg
           JOIN team_members tm ON tm.team_id = mg.team_id
           JOIN servers s ON s.id = mg.server_id
          WHERE tm.user_id = ANY($1::text[])
            AND mg.server_id = ANY($2::text[])
            AND tm.user_id <> s.user_id`,
        [cleanUsers, cleanServers],
      );

  const [srvShareRows, sessShareRows, subSessShareRows, groupRows] = await Promise.all([
    safeQuery<{ server_id: string }>(
      'SELECT DISTINCT server_id FROM server_shares WHERE target_user_id = ANY($1::text[]) AND server_id = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
      [cleanUsers, cleanServers, now],
    ),
    safeQuery<{ server_id: string }>(
      'SELECT DISTINCT server_id FROM session_shares WHERE target_user_id = ANY($1::text[]) AND server_id = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
      [cleanUsers, cleanServers, now],
    ),
    safeQuery<{ server_id: string }>(
      'SELECT DISTINCT server_id FROM sub_session_shares WHERE target_user_id = ANY($1::text[]) AND server_id = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
      [cleanUsers, cleanServers, now],
    ),
    teamMemberPromise,
  ]);

  const sharedServerIds = new Set<string>();
  for (const row of [...srvShareRows, ...sessShareRows, ...subSessShareRows, ...groupRows]) {
    if (typeof row?.server_id === 'string' && row.server_id) {
      sharedServerIds.add(row.server_id);
    }
  }
  return sharedServerIds;
}

/**
 * List the distinct owner + active collaborator user IDs who can view or participate in
 * `(serverId, sessionName)` under the same server/session/sub-session/machine-group rules.
 */
export async function listSharedSessionAudienceUserIds(
  db: Database,
  serverId: string,
  sessionName?: string | null,
  now = Date.now(),
): Promise<{ ownerUserId: string | null; collaboratorUserIds: string[] }> {
  const cleanServerId = serverId.trim();
  const cleanSession = typeof sessionName === 'string' ? sessionName.trim() : '';
  if (!cleanServerId || typeof (db as { query?: unknown })?.query !== 'function') {
    return { ownerUserId: null, collaboratorUserIds: [] };
  }

  // Audience lookups on security boundaries must fail closed so DB failures
  // never fall back to an empty collaborator list and leak actor_private docs.
  const safeQuery = async <T>(sql: string, params: unknown[]): Promise<T[]> =>
    normalizeBoundaryQueryRows<T>(await db.query<T>(sql, params));

  const serverRows = await safeQuery<{ user_id: string }>('SELECT user_id FROM servers WHERE id = $1 LIMIT 1', [cleanServerId]);
  const ownerUserId = typeof serverRows[0]?.user_id === 'string' ? serverRows[0].user_id : null;

  const mainSessionNames: string[] = [];
  const subSessionIds: string[] = [];
  if (cleanSession) {
    let current: string | null = cleanSession;
    const seen = new Set<string>();
    for (let depth = 0; depth < 20 && current; depth += 1) {
      const curName: string = current;
      if (seen.has(curName)) break;
      seen.add(curName);
      if (curName.startsWith('deck_sub_')) {
        const subId: string = curName.slice('deck_sub_'.length);
        if (!subId) break;
        subSessionIds.push(subId);
        const subRows: Array<{ parent_session: string | null }> = await safeQuery<{ parent_session: string | null }>(
          'SELECT parent_session FROM sub_sessions WHERE server_id = $1 AND id = $2 LIMIT 1',
          [cleanServerId, subId],
        );
        const nextParent = subRows[0]?.parent_session;
        current = typeof nextParent === 'string' && nextParent.trim()
          ? nextParent.trim()
          : null;
      } else {
        mainSessionNames.push(curName);
        break;
      }
    }
  }

  const [srvShareUsers, sessShareUsers, subSessShareUsers, mgTeamRows] = await Promise.all([
    safeQuery<{ target_user_id: string }>(
      'SELECT DISTINCT target_user_id FROM server_shares WHERE server_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)',
      [cleanServerId, now],
    ),
    cleanSession
      ? (mainSessionNames.length > 0
          ? safeQuery<{ target_user_id: string }>(
              'SELECT DISTINCT target_user_id FROM session_shares WHERE server_id = $1 AND session_name = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
              [cleanServerId, mainSessionNames, now],
            )
          : Promise.resolve([]))
      : safeQuery<{ target_user_id: string }>(
          'SELECT DISTINCT target_user_id FROM session_shares WHERE server_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)',
          [cleanServerId, now],
        ),
    cleanSession
      ? (subSessionIds.length > 0
          ? safeQuery<{ target_user_id: string }>(
              'SELECT DISTINCT target_user_id FROM sub_session_shares WHERE server_id = $1 AND sub_session_id = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
              [cleanServerId, subSessionIds, now],
            )
          : Promise.resolve([]))
      : safeQuery<{ target_user_id: string }>(
          'SELECT DISTINCT target_user_id FROM sub_session_shares WHERE server_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)',
          [cleanServerId, now],
        ),
    safeQuery<{ team_id: string }>(
      'SELECT team_id FROM machine_groups WHERE server_id = $1',
      [cleanServerId],
    ),
  ]);

  let teamMemberUsers: Array<{ user_id: string }> = [];
  if (mgTeamRows.length > 0) {
    const teamIds = [...new Set(mgTeamRows.map((row) => row.team_id))];
    const expandedTeamIds = isTeamHierarchyPluginActive()
      ? await expandTeamWithDescendants(db, teamIds).catch(() => teamIds)
      : teamIds;
    if (expandedTeamIds.length > 0) {
      teamMemberUsers = await safeQuery<{ user_id: string }>(
        'SELECT DISTINCT user_id FROM team_members WHERE team_id = ANY($1::text[])',
        [expandedTeamIds],
      );
    }
  }

  const collabSet = new Set<string>();
  for (const row of [...srvShareUsers, ...sessShareUsers, ...subSessShareUsers]) {
    if (typeof row?.target_user_id === 'string' && row.target_user_id && row.target_user_id !== ownerUserId) {
      collabSet.add(row.target_user_id);
    }
  }
  for (const row of teamMemberUsers) {
    if (typeof row?.user_id === 'string' && row.user_id && row.user_id !== ownerUserId) {
      collabSet.add(row.user_id);
    }
  }

  return {
    ownerUserId,
    collaboratorUserIds: [...collabSet],
  };
}
