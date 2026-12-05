import type { Database } from '../db/client.js';
import type { DbCronJob } from '../db/queries.js';
import {
  listActiveSharesForUser,
  resolveEffectiveShareCoverage,
  shareTargetFromSessionName,
  type ShareAuthorizationSnapshot,
  type ShareTarget,
} from '../db/tab-sharing.js';
import {
  resolveHttpShareAccessForCoveredSession,
  resolveServerMemberAccessOrShareDeny,
} from '../routes/share-http-auth.js';
import {
  EXTERNAL_CLI_RESTRICTED_CRON_ACTION_TYPE,
  isExternalCliRestrictedPersistedCronAction,
} from '../../../shared/cron-types.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../../shared/imcodes-send.js';
import { expandTeamWithDescendants } from '../security/effective-team-membership.js';

export type CronProvenanceRow = { creator_user_id: string; shared: boolean };

export async function lockSharedAuthorizationRowsForClaim(
  tx: Database,
  serverId: string,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0 || typeof (tx as { query?: unknown })?.query !== 'function') return;
  await tx.query(
    'SELECT id FROM server_shares WHERE server_id = $1 AND target_user_id = ANY($2::text[]) FOR SHARE',
    [serverId, userIds],
  );
  await tx.query(
    'SELECT id FROM session_shares WHERE server_id = $1 AND target_user_id = ANY($2::text[]) FOR SHARE',
    [serverId, userIds],
  );
  await tx.query(
    'SELECT id FROM sub_session_shares WHERE server_id = $1 AND target_user_id = ANY($2::text[]) FOR SHARE',
    [serverId, userIds],
  );
  // Lock machine_groups first, then team_members, matching the global claim lock order after *_shares.
  const groupRows = await tx.query<{ team_id?: string }>(
    'SELECT team_id FROM machine_groups WHERE server_id = $1 FOR SHARE',
    [serverId],
  );
  const teamIds = Array.isArray(groupRows)
    ? [...new Set(groupRows.map((row) => row.team_id).filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : [];
  if (teamIds.length > 0) {
    const lockTeamIds = await expandTeamWithDescendants(tx, teamIds);
    await tx.query(
      'SELECT team_id, user_id FROM team_members WHERE team_id = ANY($1::text[]) AND user_id = ANY($2::text[]) FOR SHARE',
      [lockTeamIds, userIds],
    );
  }
}

export type SharedCronDispatchAuth =
  | { authorized: false }
  | {
      authorized: true;
      exactTargetSessionName?: string;
      participantActorUserId?: string;
      participantSnapshot?: ShareAuthorizationSnapshot;
    };

export interface SharedCronAuthDeps {
  isWholeServerShareUser: (db: Database, serverId: string, userId: string, now?: number) => Promise<boolean>;
}

/**
 * Verify whether a shared-provenance cron job's creator (or triggering participant)
 * still holds effective authority to dispatch `job` on `job.server_id` at `now`.
 * Shared by both cron dispatch claim verification and immediate revocation pausing.
 */
export async function verifySharedCronCreatorStillAuthorized(
  db: Database,
  job: DbCronJob,
  now: number,
  prov: CronProvenanceRow | null,
  deps: SharedCronAuthDeps,
): Promise<SharedCronDispatchAuth> {
  let parsedRawAction: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(job.action);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsedRawAction = parsed as Record<string, unknown>;
    }
  } catch {
    if (prov?.creator_user_id === IMCODES_EXTERNAL_CLI_SENDER) return { authorized: false };
  }

  if (prov?.creator_user_id === IMCODES_EXTERNAL_CLI_SENDER) {
    if (!prov.shared) return { authorized: false };
    return isExternalCliRestrictedPersistedCronAction(parsedRawAction)
      ? { authorized: true }
      : { authorized: false };
  }

  // Wrapped external-CLI restricted actions must NEVER be dispatched without verified external-CLI provenance
  // (e.g. legacy manual trigger shapes with missing or overwritten provenance).
  if (parsedRawAction?.type === EXTERNAL_CLI_RESTRICTED_CRON_ACTION_TYPE) {
    return { authorized: false };
  }

  if (!prov || !prov.shared || prov.creator_user_id === job.user_id) return { authorized: true };

  const member = await resolveServerMemberAccessOrShareDeny(db, {
    serverId: job.server_id,
    userId: prov.creator_user_id,
    now,
  });
  if (member.ok) {
    if (await deps.isWholeServerShareUser(db, job.server_id, prov.creator_user_id, now)) {
      const coverage = await resolveEffectiveShareCoverage(db, {
        userId: prov.creator_user_id,
        target: { kind: 'server', serverId: job.server_id },
        now,
      });
      if (!coverage || coverage.effectiveRole !== 'participant') return { authorized: false };
      return {
        authorized: true,
        participantActorUserId: prov.creator_user_id,
        participantSnapshot: coverage,
      };
    }
    return { authorized: true };
  }

  const shares = await listActiveSharesForUser(db, prov.creator_user_id, now);
  const participantShares = shares.filter((s) => s.serverId === job.server_id && s.role === 'participant');
  if (participantShares.length === 0) return { authorized: false };

  let matchingMainShareTarget: ShareTarget | null = null;
  for (const s of participantShares) {
    if (s.target.kind === 'main' && s.target.sessionName && job.project_name) {
      const sess = await db.queryOne<{ project_name: string }>(
        'SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
        [job.server_id, s.target.sessionName],
      );
      if (sess?.project_name === job.project_name) {
        matchingMainShareTarget = s.target;
        break;
      }
    }
  }
  const hasMatchingMainShare = matchingMainShareTarget !== null;

  let parsedAction: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(job.action);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsedAction = parsed as Record<string, unknown>;
    }
  } catch {
    return { authorized: false };
  }

  // Non-whole-server shared crons must never use broadcast send semantics,
  // which fan out across all project candidates regardless of target.
  if (parsedAction?.type === 'send' && parsedAction.broadcast === true) {
    return { authorized: false };
  }

  const resolveExactSendTarget = async (allowedPinnedSession: string | null): Promise<string | null> => {
    if (parsedAction?.type !== 'send') return null;
    const rawTarget = typeof parsedAction.target === 'string' ? parsedAction.target.trim() : '';
    if (!rawTarget) return null;
    let canonical: string | null = null;
    if (rawTarget.startsWith('deck_')) {
      canonical = rawTarget;
    } else if (/^(brain|w\d+)$/.test(rawTarget) && job.project_name) {
      canonical = `deck_${job.project_name}_${rawTarget}`;
    } else {
      // Never accept arbitrary label / agentType strings on non-whole-server shared crons.
      return null;
    }
    if (allowedPinnedSession && canonical !== allowedPinnedSession) {
      return null;
    }
    const coveredTarget = shareTargetFromSessionName(job.server_id, canonical);
    if (!coveredTarget) return null;
    const access = await resolveHttpShareAccessForCoveredSession(db, {
      serverId: job.server_id,
      userId: prov.creator_user_id,
      target: coveredTarget,
      now,
    });
    if (access.actor.kind === 'share' && access.actor.effectiveActorRole === 'participant') {
      return canonical;
    }
    if (!allowedPinnedSession && hasMatchingMainShare && job.project_name) {
      if (coveredTarget.kind === 'main') {
        const sess = await db.queryOne<{ project_name: string }>(
          'SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
          [job.server_id, coveredTarget.sessionName],
        );
        if (sess?.project_name === job.project_name) return canonical;
      } else if (coveredTarget.kind === 'subsession') {
        const sub = await db.queryOne<{ parent_session: string | null; closed_at: number | null; execution_clone_metadata: unknown }>(
          'SELECT parent_session, closed_at, execution_clone_metadata FROM sub_sessions WHERE id = $1 AND server_id = $2 LIMIT 1',
          [coveredTarget.subSessionId, job.server_id],
        );
        if (sub && sub.closed_at === null && !sub.execution_clone_metadata && sub.parent_session) {
          const parent = await db.queryOne<{ project_name: string }>(
            'SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
            [job.server_id, sub.parent_session],
          );
          if (parent?.project_name === job.project_name) return canonical;
        }
      }
    }
    return null;
  };

  if (job.target_session_name) {
    const target = shareTargetFromSessionName(job.server_id, job.target_session_name);
    if (!target) return { authorized: false };
    const access = await resolveHttpShareAccessForCoveredSession(db, {
      serverId: job.server_id,
      userId: prov.creator_user_id,
      target,
      now,
    });
    if (access.actor.kind !== 'share' || access.actor.effectiveActorRole !== 'participant') {
      return { authorized: false };
    }
    let exactSendTarget: string | undefined;
    if (parsedAction?.type === 'send') {
      const resolved = await resolveExactSendTarget(hasMatchingMainShare ? null : job.target_session_name);
      if (!resolved) return { authorized: false };
      if (!hasMatchingMainShare && resolved !== job.target_session_name) return { authorized: false };
      exactSendTarget = resolved;
    }
    if (!hasMatchingMainShare && parsedAction?.type === 'p2p') {
      if (Array.isArray(parsedAction.participants) && parsedAction.participants.length > 0) {
        return { authorized: false };
      }
      const entries = Array.isArray(parsedAction.participantEntries) ? parsedAction.participantEntries : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object'
          || (entry as Record<string, unknown>).type !== 'session'
          || (entry as Record<string, unknown>).value !== job.target_session_name) {
          return { authorized: false };
        }
      }
    }
    return {
      authorized: true,
      ...(exactSendTarget ? { exactTargetSessionName: exactSendTarget } : {}),
      participantActorUserId: prov.creator_user_id,
      participantSnapshot: access.actor.coverage,
    };
  }

  if (!hasMatchingMainShare || !matchingMainShareTarget) return { authorized: false };

  let exactMainSendTarget: string | undefined;
  if (parsedAction?.type === 'send') {
    const resolved = await resolveExactSendTarget(null);
    if (!resolved) return { authorized: false };
    exactMainSendTarget = resolved;
  }
  if (parsedAction?.type === 'p2p') {
    const entries = Array.isArray(parsedAction.participantEntries) ? parsedAction.participantEntries : [];
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && (entry as Record<string, unknown>).type === 'session') {
        const value = (entry as Record<string, unknown>).value;
        if (typeof value !== 'string') return { authorized: false };
        const entryTarget = shareTargetFromSessionName(job.server_id, value);
        if (!entryTarget) return { authorized: false };
        const access = await resolveHttpShareAccessForCoveredSession(db, {
          serverId: job.server_id,
          userId: prov.creator_user_id,
          target: entryTarget,
          now,
        });
        if (access.actor.kind !== 'share' || access.actor.effectiveActorRole !== 'participant') {
          return { authorized: false };
        }
      }
    }
  }

  const coverage = await resolveEffectiveShareCoverage(db, {
    userId: prov.creator_user_id,
    target: matchingMainShareTarget,
    now,
  });
  if (!coverage || coverage.effectiveRole !== 'participant') return { authorized: false };
  return {
    authorized: true,
    ...(exactMainSendTarget ? { exactTargetSessionName: exactMainSendTarget } : {}),
    participantActorUserId: prov.creator_user_id,
    participantSnapshot: coverage,
  };
}
