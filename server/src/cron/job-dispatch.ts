/**
 * Cron handler: every minute — find due cron_jobs, dispatch via WsBridge.
 */
import { activeUserExistsSql, loadUserAccess } from '../security/user-status.js';
import { Cron } from 'croner';
import type { Env } from '../env.js';
import type { DbCronJob } from '../db/queries.js';
import { WsBridge } from '../ws/bridge.js';
import { logAudit } from '../security/audit.js';
import { randomHex } from '../security/crypto.js';
import {
  listActiveSharesForUser,
  resolveEffectiveShareCoverage,
  shareTargetFromSessionName,
  type ShareAuthorizationSnapshot,
  type ShareTarget,
} from '../db/tab-sharing.js';
import { resolveServerMemberAccessOrShareDeny, resolveHttpShareAccessForCoveredSession } from '../routes/share-http-auth.js';
import { isWholeServerShareUser } from '../security/server-share-boundary.js';
import { expandTeamWithDescendants } from '../security/effective-team-membership.js';
import {
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  revokeTurnAuthorityGrantByToken,
} from '../share/shared-machine-authority.js';
import type { Database } from '../db/client.js';
import {
  CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
  CRON_EXACT_SEND_CAPABILITY_V1,
  CRON_MSG,
  CRON_STATUS,
  EXTERNAL_CLI_RESTRICTED_CRON_ACTION_TYPE,
  isExternalCliRestrictedPersistedCronAction,
  normalizeCronCompletionPolicy,
  registerCronControlAction,
  wrapExternalCliRestrictedCronAction,
  type CronAction,
  type CronDispatchMessage,
} from '../../../shared/cron-types.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_FIELD,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
} from '../../../shared/shared-machine-authority.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../../shared/imcodes-send.js';
import type { SharedActorEnvelope } from '../../../shared/tab-sharing.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import {
  autoPauseEnterpriseCronJobs,
  checkEnterpriseCronBlocked,
  pauseEnterpriseJobAndCancelExecutions,
} from './enterprise-cron-gate.js';
import logger from '../util/logger.js';

const CRON_DISPATCH_LEASE_MS = 60_000;

type PreparedCronAction =
  | { ok: true; action: CronAction; migratedFromAction?: string }
  | { ok: false; reason: string };

type ClaimedCronJob = DbCronJob & {
  previous_run_at?: number | null;
  /** Stable outbox id; present for transactional claims and recovery. */
  execution_id?: string;
  /** Exact JSON detail stored on the outbox row prior to send settlement. */
  execution_outbox_detail?: string | null;
  /** Provenance read inside the same DB snapshot/transaction as the job row. */
  snapshotProvenance?: CronProvenanceLookup;
};

/** Parse, validate and durably register legacy self-managed actions before use. */
async function prepareCronAction(
  env: Env,
  job: DbCronJob,
  prov: CronProvenanceRow | null = null,
): Promise<PreparedCronAction> {
  let raw: unknown;
  try {
    raw = JSON.parse(job.action);
  } catch {
    return { ok: false, reason: 'invalid_action' };
  }
  const isExternalCliProv = prov?.creator_user_id === IMCODES_EXTERNAL_CLI_SENDER && prov.shared === true;
  let action: CronAction;
  if (isExternalCliProv) {
    if (!isExternalCliRestrictedPersistedCronAction(raw)) {
      return { ok: false, reason: 'invalid_external_cli_cron_action' };
    }
    action = raw.action;
  } else {
    if (
      raw
      && typeof raw === 'object'
      && !Array.isArray(raw)
      && (raw as { type?: unknown }).type === EXTERNAL_CLI_RESTRICTED_CRON_ACTION_TYPE
    ) {
      return { ok: false, reason: 'external_cli_cron_provenance_required' };
    }
    action = raw as CronAction;
  }
  if (action.type !== 'command' || action.selfManaged !== true) return { ok: true, action };
  if (typeof action.command !== 'string') return { ok: false, reason: 'missing_authoritative_body' };
  const registered = registerCronControlAction(
    action,
    job.id,
    normalizeCronCompletionPolicy(job.completion_policy),
  );
  if (!registered.ok) return registered;
  if (registered.migrated) {
    const previousAction = job.action;
    const nextAction = JSON.stringify(
      isExternalCliProv ? wrapExternalCliRestrictedCronAction(registered.action) : registered.action,
    );
    const result = await env.DB.execute(
      'UPDATE cron_jobs SET action = $1, updated_at = $2 WHERE id = $3 AND action = $4',
      [nextAction, Date.now(), job.id, job.action],
    );
    if (result.changes !== 1) return { ok: false, reason: 'cron_control_migration_conflict' };
    job.action = nextAction;
    return { ok: true, action: registered.action, migratedFromAction: previousAction };
  }
  return { ok: true, action: registered.action };
}

export type CronProvenanceRow = { creator_user_id: string; shared: boolean };
export type CronProvenanceLookup =
  | { ok: true; row: CronProvenanceRow | null }
  | { ok: false; error: unknown };

export type DispatchJobNowOptions = {
  verifiedProvenance?: CronProvenanceLookup;
  skipReload?: boolean;
  /** Authorized triggering participant for shared manual runs without overwriting persistent provenance. */
  triggerActorUserId?: string;
};

type CronJobWithJoinedProvenance = DbCronJob & {
  prov_present?: boolean;
  prov_creator_user_id?: string | null;
  prov_shared?: boolean | null;
};

function extractJoinedProvenance(row: CronJobWithJoinedProvenance): CronProvenanceLookup | undefined {
  if (row.prov_present === undefined) return undefined;
  return {
    ok: true,
    row: row.prov_present && row.prov_creator_user_id
      ? { creator_user_id: row.prov_creator_user_id, shared: Boolean(row.prov_shared) }
      : null,
  };
}

export async function readCronJobProvenance(db: Database, jobId: string): Promise<CronProvenanceLookup> {
  if (typeof (db as { queryOne?: unknown })?.queryOne !== 'function') {
    return { ok: true, row: null };
  }
  try {
    const row = await db.queryOne<CronProvenanceRow>(
      'SELECT creator_user_id, shared FROM cron_job_provenance WHERE job_id = $1',
      [jobId],
    );
    return { ok: true, row: row ?? null };
  } catch (error) {
    return { ok: false, error };
  }
}

type SharedCronDispatchAuth =
  | { authorized: false }
  | {
      authorized: true;
      exactTargetSessionName?: string;
      participantActorUserId?: string;
      participantSnapshot?: ShareAuthorizationSnapshot;
    };

export async function readCronJobAndProvenanceLocked(
  db: Database,
  jobId: string,
): Promise<{ job: DbCronJob | null; provenance: CronProvenanceLookup }> {
  if (typeof (db as { queryOne?: unknown })?.queryOne !== 'function') {
    return { job: null, provenance: { ok: true, row: null } };
  }
  // Consistent lock order: lock cron_jobs row FIRST (blocking behind any concurrent
  // writer that already locked cron_jobs before mutating cron_job_provenance),
  // then start a fresh READ COMMITTED statement to read cron_job_provenance so
  // EvalPlanQual on a single LEFT JOIN ... FOR UPDATE OF j can never pair a
  // refetched j with a statement-start snapshot of provenance.
  const job = await db.queryOne<DbCronJob>(
    'SELECT * FROM cron_jobs WHERE id = $1 FOR UPDATE',
    [jobId],
  );
  if (!job) return { job: null, provenance: { ok: true, row: null } };
  const provenance = await readCronJobProvenance(db, job.id);
  return { job, provenance };
}

async function readCronJobAndProvenanceSnapshot(
  db: Database,
  jobId: string,
): Promise<{ job: DbCronJob | null; provenance: CronProvenanceLookup }> {
  if (typeof (db as { queryOne?: unknown })?.queryOne !== 'function') {
    return { job: null, provenance: { ok: true, row: null } };
  }
  const row = await db.queryOne<CronJobWithJoinedProvenance>(
    `SELECT j.*,
            p.creator_user_id AS prov_creator_user_id,
            p.shared AS prov_shared,
            (p.job_id IS NOT NULL) AS prov_present
       FROM cron_jobs j
       LEFT JOIN cron_job_provenance p ON p.job_id = j.id
      WHERE j.id = $1`,
    [jobId],
  );
  if (!row) return { job: null, provenance: { ok: true, row: null } };
  const joinedProv = extractJoinedProvenance(row);
  if (joinedProv) return { job: row, provenance: joinedProv };
  const provenance = await readCronJobProvenance(db, row.id);
  return { job: row, provenance };
}

async function verifySharedCronCreatorStillAuthorized(
  db: Database,
  job: DbCronJob,
  now: number,
  prov: CronProvenanceRow | null,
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
    if (await isWholeServerShareUser(db, job.server_id, prov.creator_user_id, now)) {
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

type CronDispatchAuthorityFields = {
  [OWNER_MACHINE_AUTHORITY_FIELD]?: string;
  [SHARED_MACHINE_AUTHORITY_FIELD]?: string;
  sharedActor?: SharedActorEnvelope;
};

function buildExternalCliCronActorEnvelope(
  job: DbCronJob,
  targetSessionName: string,
  actionId: string,
): SharedActorEnvelope {
  const target = targetSessionName.startsWith('deck_sub_')
    ? { kind: 'subsession' as const, serverId: job.server_id, subSessionId: targetSessionName }
    : { kind: 'main' as const, serverId: job.server_id, sessionName: targetSessionName };
  return {
    actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
    actorDisplayName: IMCODES_EXTERNAL_CLI_SENDER,
    snapshot: {
      target,
      effectiveRole: 'participant',
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: [],
      primaryShareId: null,
      authorizedAt: job.created_at,
    },
    primaryShareId: null,
    effectiveActorRole: 'participant',
    actionId,
    origin: 'server-member',
    authorizedAt: job.created_at,
  };
}

async function issueCronDispatchAuthority(
  env: Env,
  job: DbCronJob,
  executionId: string,
  prov: CronProvenanceRow | null,
  auth: Extract<SharedCronDispatchAuth, { authorized: true }>,
  bridge: ReturnType<typeof WsBridge.get>,
): Promise<CronDispatchAuthorityFields> {
  const targetSessionName = job.target_session_name?.trim()
    || (job.project_name ? `deck_${job.project_name}_${job.target_role ?? 'brain'}` : '');
  const actionId = `cron-${job.id}-${executionId}`;

  if (prov?.creator_user_id === IMCODES_EXTERNAL_CLI_SENDER) {
    // External-CLI restricted crons always run under least-privilege participant restriction
    // with zero owner or shared-machine authority, never elevating back into owner turns.
    return targetSessionName
      ? { sharedActor: buildExternalCliCronActorEnvelope(job, targetSessionName, actionId) }
      : {};
  }

  if (!env.JWT_SIGNING_KEY || typeof (env.DB as { queryOne?: unknown })?.queryOne !== 'function') {
    return {};
  }
  if (!targetSessionName) return {};
  const canMintTurnAuthority = typeof (bridge as { hasDaemonCapability?: unknown }).hasDaemonCapability === 'function'
    && (bridge as { hasDaemonCapability: (cap: string) => boolean }).hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1);
  const expectedGen = typeof (bridge as { daemonConnectionGeneration?: unknown }).daemonConnectionGeneration === 'function'
    ? (bridge as { daemonConnectionGeneration: () => number }).daemonConnectionGeneration()
    : undefined;

  if (auth.participantActorUserId && auth.participantSnapshot) {
    const shareTarget = auth.participantSnapshot.target;
    let token: string | null = canMintTurnAuthority
      ? await issueSharedMachineAuthorityForSession(env.DB, {
          actorUserId: auth.participantActorUserId,
          sourceServerId: job.server_id,
          sessionName: targetSessionName,
          shareTarget,
          actionId,
          signingKey: env.JWT_SIGNING_KEY,
        })
      : null;
    if (token && (!bridge.isDaemonConnected() || (expectedGen !== undefined && bridge.daemonConnectionGeneration?.() !== expectedGen))) {
      revokeTurnAuthorityGrantByToken(job.server_id, token);
      token = null;
    }
    const sharedActor: SharedActorEnvelope = {
      actorUserId: auth.participantActorUserId,
      actorDisplayName: auth.participantActorUserId,
      snapshot: auth.participantSnapshot,
      primaryShareId: auth.participantSnapshot.primaryShareId ?? null,
      effectiveActorRole: 'participant',
      actionId,
      origin: shareTarget.kind === 'server' ? 'shared-server' : 'shared-tab',
      authorizedAt: auth.participantSnapshot.authorizedAt,
    };
    return {
      sharedActor,
      ...(token ? { [SHARED_MACHINE_AUTHORITY_FIELD]: token } : {}),
    };
  }

  if (prov?.shared && prov.creator_user_id !== job.user_id) return {};
  if (!canMintTurnAuthority) return {};
  let token = await issueOwnerMachineAuthorityForSession(env.DB, {
    actorUserId: job.user_id,
    sourceServerId: job.server_id,
    sessionName: targetSessionName,
    actionId,
    signingKey: env.JWT_SIGNING_KEY,
  });
  if (token && (!bridge.isDaemonConnected() || (expectedGen !== undefined && bridge.daemonConnectionGeneration?.() !== expectedGen))) {
    revokeTurnAuthorityGrantByToken(job.server_id, token);
    token = null;
  }
  return token ? { [OWNER_MACHINE_AUTHORITY_FIELD]: token } : {};
}

function revokeCronDispatchAuthority(serverId: string, fields: CronDispatchAuthorityFields): void {
  const ownerToken = fields[OWNER_MACHINE_AUTHORITY_FIELD];
  if (typeof ownerToken === 'string' && ownerToken) {
    revokeTurnAuthorityGrantByToken(serverId, ownerToken);
  }
  const sharedToken = fields[SHARED_MACHINE_AUTHORITY_FIELD];
  if (typeof sharedToken === 'string' && sharedToken) {
    revokeTurnAuthorityGrantByToken(serverId, sharedToken);
  }
}

function sendCronDispatchFrame(
  bridge: ReturnType<typeof WsBridge.get>,
  payload: string,
  expectedGen?: number,
): { sent: true } | { sent: false; error: unknown } {
  const sendImmediate = (bridge as { sendCronDispatchNow?: (msg: string, expectedGeneration?: number) => boolean }).sendCronDispatchNow;
  if (typeof sendImmediate === 'function') {
    try {
      const ok = sendImmediate.call(bridge, payload, expectedGen);
      return ok ? { sent: true } : { sent: false, error: new Error('daemon_send_failed') };
    } catch (err) {
      return { sent: false, error: err };
    }
  }
  try {
    bridge.sendToDaemon(payload);
    return { sent: true };
  } catch (err) {
    return { sent: false, error: err };
  }
}

async function areJobPrincipalsActive(
  db: Database,
  job: DbCronJob,
  persistentProv: CronProvenanceRow | null,
  actingUserId?: string | null,
): Promise<boolean> {
  if (typeof (db as { queryOne?: unknown })?.queryOne !== 'function') {
    return true;
  }
  const owner = await loadUserAccess(db, job.user_id);
  if (!owner || !isUserStatusActive(owner.status)) {
    return false;
  }
  const creatorId = persistentProv?.creator_user_id;
  if (persistentProv?.shared && creatorId && creatorId !== IMCODES_EXTERNAL_CLI_SENDER && creatorId !== job.user_id) {
    const creator = await loadUserAccess(db, creatorId);
    if (!creator || !isUserStatusActive(creator.status)) {
      return false;
    }
  }
  if (actingUserId && actingUserId !== IMCODES_EXTERNAL_CLI_SENDER && actingUserId !== job.user_id && actingUserId !== creatorId) {
    const actor = await loadUserAccess(db, actingUserId);
    if (!actor || !isUserStatusActive(actor.status)) {
      return false;
    }
  }
  return true;
}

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

function shareTargetEquals(a: ShareTarget | undefined, b: ShareTarget | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.kind !== b.kind || a.serverId !== b.serverId) return false;
  if (a.kind === 'main' && b.kind === 'main') return a.sessionName === b.sessionName;
  if (a.kind === 'subsession' && b.kind === 'subsession') return a.subSessionId === b.subSessionId;
  return true;
}

function cronAuthEnvelopeMatches(expected: SharedCronDispatchAuth, actual: SharedCronDispatchAuth): boolean {
  if (!expected.authorized || !actual.authorized) return expected.authorized === actual.authorized;
  if ((expected.exactTargetSessionName ?? null) !== (actual.exactTargetSessionName ?? null)) return false;
  if ((expected.participantActorUserId ?? null) !== (actual.participantActorUserId ?? null)) return false;
  const expSnap = expected.participantSnapshot;
  const actSnap = actual.participantSnapshot;
  if (!expSnap && !actSnap) return true;
  if (!expSnap || !actSnap) return false;
  if (expSnap.effectiveRole !== actSnap.effectiveRole) return false;
  if ((expSnap.primaryShareId ?? null) !== (actSnap.primaryShareId ?? null)) return false;
  if (expSnap.historyCutoffAt !== actSnap.historyCutoffAt) return false;
  if (!shareTargetEquals(expSnap.target, actSnap.target)) return false;
  const expIds = [...expSnap.coveringShareIds].sort();
  const actIds = [...actSnap.coveringShareIds].sort();
  return expIds.length === actIds.length && expIds.every((id, idx) => id === actIds[idx]);
}

async function claimExecutionForSend(
  db: Database,
  params: {
    executionId: string;
    job: DbCronJob;
    persistentProv: CronProvenanceRow | null;
    triggerActorUserId?: string;
    expectedAuth?: SharedCronDispatchAuth;
    expectedPersistentAuth?: SharedCronDispatchAuth;
    acceptedMigratedFromAction?: string;
    leaseExpiresAt: number;
    requireActiveJob: boolean;
  },
): Promise<{ claimed: true } | { claimed: false; enterpriseDisabled?: boolean; shareRevoked?: boolean; scopeChanged?: boolean }> {
  const { executionId, job, persistentProv, triggerActorUserId, expectedAuth, expectedPersistentAuth, acceptedMigratedFromAction, leaseExpiresAt, requireActiveJob } = params;
  const txFn = (db as Database & { transaction?: <T>(fn: (tx: Database) => Promise<T>) => Promise<T> }).transaction;
  const inTransaction = typeof txFn === 'function';
  const runClaim = async (tx: Database): Promise<{ claimed: true } | { claimed: false; enterpriseDisabled?: boolean; shareRevoked?: boolean; scopeChanged?: boolean }> => {
    let freshJob = job;
    let freshProv = persistentProv;
    const hasQueryOne = typeof (tx as { queryOne?: unknown })?.queryOne === 'function';
    if (inTransaction && hasQueryOne) {
      const locked = await readCronJobAndProvenanceLocked(tx, job.id);
      if (!locked.job || !locked.provenance.ok) {
        await tx.execute(
          'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
          ['cancelled', 'job_not_found', executionId, 'pending_dispatch', 'dispatching'],
        ).catch(() => {});
        return { claimed: false };
      }
      freshJob = locked.job;
      freshProv = locked.provenance.row;

      const actionMatches = freshJob.action === job.action
        || (acceptedMigratedFromAction !== undefined && freshJob.action === acceptedMigratedFromAction);
      // Abort if job action, routing target, or persistent provenance drifted since authority/payload preparation.
      if (
        !actionMatches
        || freshJob.target_role !== job.target_role
        || (freshJob.target_session_name ?? null) !== (job.target_session_name ?? null)
        || (freshJob.project_name ?? null) !== (job.project_name ?? null)
        || (freshProv?.creator_user_id ?? null) !== (persistentProv?.creator_user_id ?? null)
        || Boolean(freshProv?.shared) !== Boolean(persistentProv?.shared)
      ) {
        return { claimed: false };
      }
      if (requireActiveJob && freshJob.status !== CRON_STATUS.ACTIVE) {
        return { claimed: false };
      }

      const lockUsers = [...new Set([
        freshJob.user_id,
        freshProv?.creator_user_id,
        triggerActorUserId,
      ].filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== IMCODES_EXTERNAL_CLI_SENDER))];
      if (lockUsers.length > 0 && typeof (tx as { query?: unknown })?.query === 'function') {
        await tx.query('SELECT id FROM users WHERE id = ANY($1::text[]) FOR SHARE', [lockUsers]);
      }

      const sharedUsersToLock = [...new Set([
        ...(freshProv?.shared && freshProv.creator_user_id && freshProv.creator_user_id !== IMCODES_EXTERNAL_CLI_SENDER && freshProv.creator_user_id !== freshJob.user_id
          ? [freshProv.creator_user_id]
          : []),
        ...(triggerActorUserId && triggerActorUserId !== IMCODES_EXTERNAL_CLI_SENDER && triggerActorUserId !== freshJob.user_id
          ? [triggerActorUserId]
          : []),
      ])];
      await lockSharedAuthorizationRowsForClaim(tx, freshJob.server_id, sharedUsersToLock);
    }

    // Refresh wall-clock time AFTER acquiring row locks so timed share expirations
    // that crossed while blocked on locks or earlier work fail closed before CAS.
    const claimNow = Date.now();
    const enterpriseBlock = await checkEnterpriseCronBlocked(tx, {
      actorUserId: triggerActorUserId,
      jobOwnerUserId: freshJob.user_id,
      creatorUserId: freshProv?.creator_user_id,
      serverId: freshJob.server_id,
    });
    if (enterpriseBlock.blocked) {
      await pauseEnterpriseJobAndCancelExecutions(tx, freshJob.id, claimNow);
      return { claimed: false, enterpriseDisabled: true };
    }
    const principalsActive = await areJobPrincipalsActive(tx, freshJob, freshProv, triggerActorUserId);
    if (!principalsActive) {
      await tx.execute(
        'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
        ['cancelled', 'user_inactive', executionId, 'pending_dispatch', 'dispatching'],
      ).catch(() => {});
      return { claimed: false };
    }

    const effectiveProv: CronProvenanceRow | null = (
      triggerActorUserId
      && freshProv?.creator_user_id !== IMCODES_EXTERNAL_CLI_SENDER
      && triggerActorUserId !== freshJob.user_id
    )
      ? { creator_user_id: triggerActorUserId, shared: true }
      : freshProv;

    const auth = await verifySharedCronCreatorStillAuthorized(tx, freshJob, claimNow, effectiveProv);
    if (!auth.authorized) {
      await tx.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, claimNow, freshJob.id]).catch(() => {});
      await tx.execute(
        'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
        ['error', 'share_revoked', executionId, 'pending_dispatch', 'dispatching'],
      ).catch(() => {});
      return { claimed: false, shareRevoked: true };
    }
    let persistentAuth: SharedCronDispatchAuth | null = null;
    if (freshProv?.shared && freshProv.creator_user_id && freshProv.creator_user_id !== effectiveProv?.creator_user_id) {
      persistentAuth = await verifySharedCronCreatorStillAuthorized(tx, freshJob, claimNow, freshProv);
      if (!persistentAuth.authorized) {
        await tx.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, claimNow, freshJob.id]).catch(() => {});
        await tx.execute(
          'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
          ['error', 'share_revoked', executionId, 'pending_dispatch', 'dispatching'],
        ).catch(() => {});
        return { claimed: false, shareRevoked: true };
      }
    }

    const casNow = Date.now();
    const snapshotExpiredAtCas = (snap?: ShareAuthorizationSnapshot | null): boolean =>
      snap?.nextCoverageRecheckAt != null && snap.nextCoverageRecheckAt <= casNow;
    if (snapshotExpiredAtCas(auth.participantSnapshot) || snapshotExpiredAtCas(persistentAuth?.participantSnapshot)) {
      await tx.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, casNow, freshJob.id]).catch(() => {});
      await tx.execute(
        'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
        ['error', 'share_revoked', executionId, 'pending_dispatch', 'dispatching'],
      ).catch(() => {});
      return { claimed: false, shareRevoked: true };
    }

    if (
      (expectedAuth && !cronAuthEnvelopeMatches(expectedAuth, auth))
      || (expectedPersistentAuth && persistentAuth && !cronAuthEnvelopeMatches(expectedPersistentAuth, persistentAuth))
    ) {
      // Authorization scope or target envelope shifted (e.g. group membership removed -> narrowed tab share):
      // discard the stale pre-lock payload so scheduled ticks retry cleanly with post-revoke scope.
      if (requireActiveJob) {
        await tx.execute(
          'UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2 AND status IN ($3, $4)',
          ['pending_dispatch', executionId, 'pending_dispatch', 'dispatching'],
        ).catch(() => {});
      } else {
        await tx.execute(
          'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
          ['cancelled', 'auth_scope_changed', executionId, 'pending_dispatch', 'dispatching'],
        ).catch(() => {});
      }
      return { claimed: false, scopeChanged: true };
    }

    const extraActiveUsers = [...new Set([
      ...(freshProv?.shared && freshProv.creator_user_id && freshProv.creator_user_id !== IMCODES_EXTERNAL_CLI_SENDER && freshProv.creator_user_id !== freshJob.user_id
        ? [freshProv.creator_user_id]
        : []),
      ...(triggerActorUserId && triggerActorUserId !== IMCODES_EXTERNAL_CLI_SENDER && triggerActorUserId !== freshJob.user_id
        ? [triggerActorUserId]
        : []),
    ])];

    const sqlParams: unknown[] = [
      'sending',
      executionId,
      leaseExpiresAt,
      freshJob.id,
      'pending_dispatch',
      'dispatching',
    ];
    let creatorClause = '';
    for (const uid of extraActiveUsers) {
      sqlParams.push(uid);
      creatorClause += ` AND ${activeUserExistsSql(`$${sqlParams.length}`)}`;
    }
    const activeJobClause = requireActiveJob ? ` AND j.status = '${CRON_STATUS.ACTIVE}'` : '';
    const upd = await tx.execute(
      `UPDATE cron_executions
          SET status = $1,
              claim_lease_expires_at = $3
        WHERE id = $2
          AND job_id = $4
          AND status IN ($5, $6)
          AND EXISTS (
            SELECT 1
              FROM cron_jobs j
             WHERE j.id = cron_executions.job_id
               AND ${activeUserExistsSql('j.user_id')}${activeJobClause}
          )${creatorClause}`,
      sqlParams,
    );
    return upd.changes === 1 ? { claimed: true } : { claimed: false };
  };

  if (inTransaction) {
    return await txFn!.call(db, runClaim) as { claimed: true } | { claimed: false; enterpriseDisabled?: boolean; shareRevoked?: boolean };
  }
  return runClaim(db);
}

/** Immediately dispatch a single cron job (for manual "Run Now" trigger). */
export async function dispatchJobNow(
  env: Env,
  passedJob: DbCronJob,
  opts?: DispatchJobNowOptions,
): Promise<void> {
  let job = passedJob;
  let provenance: CronProvenanceLookup;
  if (opts?.skipReload && opts.verifiedProvenance) {
    provenance = opts.verifiedProvenance;
  } else if (typeof (env.DB as { queryOne?: unknown })?.queryOne === 'function') {
    const loaded = await readCronJobAndProvenanceSnapshot(env.DB, passedJob.id);
    if (!loaded.job) {
      throw new Error('cron_not_found');
    }
    job = loaded.job;
    provenance = loaded.provenance;
  } else {
    provenance = await readCronJobProvenance(env.DB, passedJob.id);
  }
  if (!provenance.ok) {
    throw provenance.error instanceof Error ? provenance.error : new Error('cron_provenance_read_failed');
  }
  const now = Date.now();
  const triggerActorUserId = opts?.triggerActorUserId;
  const enterpriseBlock = await checkEnterpriseCronBlocked(env.DB, {
    actorUserId: triggerActorUserId,
    jobOwnerUserId: job.user_id,
    creatorUserId: provenance.row?.creator_user_id,
    serverId: job.server_id,
  });
  if (enterpriseBlock.blocked) {
    await pauseEnterpriseJobAndCancelExecutions(env.DB, job.id, now);
    throw new Error(CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR);
  }
  if (!await areJobPrincipalsActive(env.DB, job, provenance.row, triggerActorUserId)) {
    throw new Error('user_inactive');
  }
  const effectiveAuthProv: CronProvenanceRow | null = (
    triggerActorUserId
    && provenance.row?.creator_user_id !== IMCODES_EXTERNAL_CLI_SENDER
    && triggerActorUserId !== job.user_id
  )
    ? { creator_user_id: triggerActorUserId, shared: true }
    : provenance.row;
  const auth = await verifySharedCronCreatorStillAuthorized(env.DB, job, now, effectiveAuthProv);
  if (!auth.authorized) {
    await env.DB.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, now, job.id]).catch(() => {});
    await logExecution(env, randomHex(12), job.id, 'error', 'share_revoked');
    throw new Error('share_revoked');
  }
  let persistentAuth: SharedCronDispatchAuth | undefined;
  if (provenance.row?.shared && provenance.row.creator_user_id && provenance.row.creator_user_id !== effectiveAuthProv?.creator_user_id) {
    persistentAuth = await verifySharedCronCreatorStillAuthorized(env.DB, job, now, provenance.row);
    if (!persistentAuth.authorized) {
      await env.DB.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, now, job.id]).catch(() => {});
      await logExecution(env, randomHex(12), job.id, 'error', 'share_revoked');
      throw new Error('share_revoked');
    }
  }
  const prepared = await prepareCronAction(env, job, effectiveAuthProv);
  if (!prepared.ok) {
    await logExecution(env, randomHex(12), job.id, 'error', prepared.reason);
    throw new Error(prepared.reason);
  }
  const action = auth.exactTargetSessionName && prepared.action.type === 'send'
    ? { ...prepared.action, target: auth.exactTargetSessionName }
    : prepared.action;

  const bridge = WsBridge.get(job.server_id);
  if (!bridge.isDaemonConnected()) {
    await logExecution(env, randomHex(12), job.id, 'skipped_offline');
    throw new Error('daemon_offline');
  }
  const expectedGen = typeof (bridge as { daemonConnectionGeneration?: unknown }).daemonConnectionGeneration === 'function'
    ? (bridge as { daemonConnectionGeneration: () => number }).daemonConnectionGeneration()
    : undefined;
  if (auth.exactTargetSessionName && action.type === 'send') {
    const supportsExact = typeof (bridge as { hasDaemonCapability?: unknown }).hasDaemonCapability === 'function'
      && (bridge as { hasDaemonCapability: (cap: string) => boolean }).hasDaemonCapability(CRON_EXACT_SEND_CAPABILITY_V1);
    if (!supportsExact) {
      await logExecution(env, randomHex(12), job.id, 'error', 'daemon_upgrade_required_exact_cron_send');
      throw new Error('daemon_upgrade_required_exact_cron_send');
    }
  }

  if (!job.target_role) {
    logger.warn({ jobId: job.id }, 'Cron manual trigger: target_role is NULL, defaulting to brain');
  }
  const executionId = randomHex(12);
  const insertNow = Date.now();
  const outboxDetail = JSON.stringify({ triggerKind: 'manual', previousRunAt: job.last_run_at, nextRunAt: job.next_run_at });
  await env.DB.execute(
    'INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [
      executionId,
      job.id,
      'pending_dispatch',
      outboxDetail,
      insertNow,
      insertNow + CRON_DISPATCH_LEASE_MS,
      'manual',
    ],
  );
  const authorityFields = await issueCronDispatchAuthority(env, job, executionId, effectiveAuthProv, auth, bridge);
  const claim = await claimExecutionForSend(env.DB, {
    executionId,
    job,
    persistentProv: provenance.row,
    expectedAuth: auth,
    ...(persistentAuth ? { expectedPersistentAuth: persistentAuth } : {}),
    ...(triggerActorUserId ? { triggerActorUserId } : {}),
    ...(prepared.migratedFromAction !== undefined ? { acceptedMigratedFromAction: prepared.migratedFromAction } : {}),
    leaseExpiresAt: Date.now() + CRON_DISPATCH_LEASE_MS,
    requireActiveJob: false,
  });
  if (!claim.claimed) {
    revokeCronDispatchAuthority(job.server_id, authorityFields);
    if (claim.enterpriseDisabled) throw new Error(CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR);
    if (claim.shareRevoked) throw new Error('share_revoked');
    throw new Error('cron_dispatch_aborted');
  }
  const msg: CronDispatchMessage = {
    type: CRON_MSG.DISPATCH,
    jobId: job.id,
    executionId,
    jobName: job.name,
    serverId: job.server_id,
    projectName: job.project_name ?? '',
    targetRole: job.target_role ?? 'brain',
    cronExpr: job.cron_expr,
    timezone: job.timezone,
    expiresAt: job.expires_at,
    completionPolicy: normalizeCronCompletionPolicy(job.completion_policy),
    previousRunAt: job.last_run_at,
    nextRunAt: job.next_run_at,
    ...(job.target_session_name ? { targetSessionName: job.target_session_name } : {}),
    ...(auth.exactTargetSessionName ? { exactTargetSessionName: auth.exactTargetSessionName } : {}),
    ...authorityFields,
    action,
  };
  const finishSettlement = typeof (bridge as { beginCronDispatchSettlement?: (jobId: string, executionId?: string) => () => void }).beginCronDispatchSettlement === 'function'
    ? (bridge as { beginCronDispatchSettlement: (jobId: string, executionId?: string) => () => void }).beginCronDispatchSettlement(job.id, executionId)
    : () => {};
  try {
    const sendResult = sendCronDispatchFrame(bridge, JSON.stringify(msg), expectedGen);
    if (!sendResult.sent) {
      revokeCronDispatchAuthority(job.server_id, authorityFields);
      await env.DB.execute(
        'UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2 AND status = $3',
        ['pending_dispatch', executionId, 'sending'],
      ).catch(() => {});
      throw (sendResult.error instanceof Error ? sendResult.error : new Error('daemon_send_failed'));
    }

    await env.DB.execute(
      'UPDATE cron_executions SET status = $1, detail = CASE WHEN detail IS NOT DISTINCT FROM $2 THEN NULL ELSE detail END, claim_lease_expires_at = NULL WHERE id = $3 AND status = $4',
      ['dispatched', outboxDetail, executionId, 'sending'],
    );
  } finally {
    finishSettlement();
  }
  logger.info({ jobId: job.id, jobName: job.name }, 'Cron job manually triggered');
}

/**
 * Claim due occurrences before doing any external work.
 *
 * The old dispatcher only advanced `last_run_at` in the claim statement and
 * advanced `next_run_at` after sending to the daemon.  A process crash (or a
 * pod restart) in that window left the same occurrence due, so the next tick
 * sent it again.  Keep the lock, schedule advancement, and returned claim in
 * one transaction; once it commits, a restart can only observe the following
 * occurrence.  The send itself remains outside the transaction so a slow or
 * disconnected daemon never holds a row lock.
 */
async function claimDueJobs(
  env: Env,
  now: number,
): Promise<ClaimedCronJob[]> {
  const selectDue = async (db: typeof env.DB): Promise<ClaimedCronJob[]> => (
    db.query<ClaimedCronJob>(
      `SELECT *, last_run_at AS previous_run_at
         FROM cron_jobs
        WHERE status = $2 AND next_run_at <= $1
          AND (expires_at IS NULL OR expires_at >= $1)
          AND ${activeUserExistsSql('cron_jobs.user_id')}
        ORDER BY next_run_at ASC
        LIMIT 50
        FOR UPDATE SKIP LOCKED`,
      [now, CRON_STATUS.ACTIVE],
    )
  );

  // Production Database always exposes transaction().  Keep the direct path
  // for the small database-shaped test seams and older embedders; it still
  // advances each occurrence before its external send (see the loop below).
  const transaction = (env.DB as typeof env.DB & {
    transaction?: <T>(fn: (tx: typeof env.DB) => Promise<T>) => Promise<T>;
  }).transaction;
  if (typeof transaction === 'function') {
    return await transaction.call(env.DB, async (tx) => {
      const jobs = await selectDue(tx);
      const claimed: ClaimedCronJob[] = [];
      for (const job of jobs) {
        const snapshotProvenance = await readCronJobProvenance(tx, job.id);
        const enterpriseBlock = await checkEnterpriseCronBlocked(tx, {
          jobOwnerUserId: job.user_id,
          creatorUserId: snapshotProvenance.ok ? snapshotProvenance.row?.creator_user_id : undefined,
          serverId: job.server_id,
        });
        if (enterpriseBlock.blocked) {
          await pauseEnterpriseJobAndCancelExecutions(tx, job.id, now);
          continue;
        }
        const nextRun = calculateNextRun(job.cron_expr, now, job.timezone);
        const result = await tx.execute(
          'UPDATE cron_jobs SET last_run_at = $1, next_run_at = $2 WHERE id = $3 AND status = $4 AND next_run_at <= $1',
          [now, nextRun, job.id, CRON_STATUS.ACTIVE],
        );
        if (result.changes !== 1) continue;
        const executionId = randomHex(12);
        const outboxDetail = JSON.stringify({ triggerKind: 'scheduled', previousRunAt: job.last_run_at, nextRunAt: nextRun });
        // cron_executions doubles as a small durable outbox.  The schedule
        // claim and its dispatch intent commit together, so a restart can
        // recover the intent even if it dies before the WS send.
        await tx.execute(
          'INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind) VALUES ($1, $2, $3, $4, $5, NULL, $6)',
          [executionId, job.id, 'pending_dispatch', outboxDetail, now, 'scheduled'],
        );
        claimed.push({
          ...job,
          last_run_at: now,
          next_run_at: nextRun,
          execution_id: executionId,
          execution_outbox_detail: outboxDetail,
          snapshotProvenance,
        });
      }
      return claimed;
    }) as ClaimedCronJob[];
  }

  // Compatibility fallback: the query's row lock is released when the query
  // returns, so advance each row immediately before it is sent.  Real
  // deployments use the transactional path above.
  const jobs = await env.DB.query<DbCronJob & { previous_run_at?: number | null }>(
    `WITH due AS (
       SELECT id, last_run_at AS previous_run_at FROM cron_jobs
       WHERE status = $2 AND next_run_at <= $1
         AND (expires_at IS NULL OR expires_at >= $1)
         AND ${activeUserExistsSql('cron_jobs.user_id')}
       ORDER BY next_run_at ASC
       LIMIT 50
       FOR UPDATE SKIP LOCKED
     )
     UPDATE cron_jobs SET last_run_at = $1
     FROM due WHERE cron_jobs.id = due.id
     RETURNING cron_jobs.*, due.previous_run_at`,
    [now, CRON_STATUS.ACTIVE],
  );
  return jobs;
}

async function recoverPendingDispatches(env: Env): Promise<ClaimedCronJob[]> {
  // Older database-shaped test seams and embedders do not have the
  // transaction/outbox contract; their CTE claim remains the compatibility
  // path and has no recoverable intent rows.
  if (typeof (env.DB as typeof env.DB & { transaction?: unknown }).transaction !== 'function') return [];
  const transaction = (env.DB as typeof env.DB & {
    transaction?: <T>(fn: (tx: typeof env.DB) => Promise<T>) => Promise<T>;
  }).transaction!;
  const now = Date.now();
  return transaction.call<typeof env.DB, [(tx: typeof env.DB) => Promise<ClaimedCronJob[]>], Promise<ClaimedCronJob[]>>(env.DB, async (tx) => {
    const rows = await tx.query<ClaimedCronJob & {
      execution_status?: string | null;
      execution_detail?: string | null;
      execution_trigger_kind?: string | null;
      execution_claim_lease_expires_at?: number | string | null;
    }>(
      `SELECT j.*,
              e.id AS execution_id,
              e.status AS execution_status,
              e.detail AS execution_detail,
              e.trigger_kind AS execution_trigger_kind,
              e.claim_lease_expires_at AS execution_claim_lease_expires_at
         FROM cron_executions e
         JOIN cron_jobs j ON j.id = e.job_id
        WHERE (
          (
            (
              e.trigger_kind = 'scheduled'
              OR (
                e.trigger_kind IS NULL
                AND (e.detail IS NULL OR (e.detail NOT LIKE '%"triggerKind":"manual"%' AND e.detail NOT LIKE '%"manual":true%'))
              )
            )
            AND j.status = $3
            AND ${activeUserExistsSql('j.user_id')}
            AND (
              e.status = 'pending_dispatch'
              OR (
                e.status IN ('dispatching', 'sending')
                AND (
                  (e.claim_lease_expires_at IS NOT NULL AND e.claim_lease_expires_at <= $1)
                  OR (e.claim_lease_expires_at IS NULL AND e.created_at <= $2)
                )
              )
            )
          )
          OR
          (
            (
              e.trigger_kind = 'manual'
              OR (
                e.trigger_kind IS NULL
                AND (e.detail LIKE '%"triggerKind":"manual"%' OR e.detail LIKE '%"manual":true%')
              )
            )
            AND e.status IN ('pending_dispatch', 'dispatching', 'sending')
            AND (
              (e.claim_lease_expires_at IS NOT NULL AND e.claim_lease_expires_at <= $1)
              OR (e.claim_lease_expires_at IS NULL AND e.created_at <= $2)
            )
          )
        )
        ORDER BY e.created_at ASC
        LIMIT 50
        FOR UPDATE OF e, j SKIP LOCKED`,
      [now, now - CRON_DISPATCH_LEASE_MS, CRON_STATUS.ACTIVE],
    );
    const claimed: ClaimedCronJob[] = [];
    for (const row of rows.filter((candidate) => typeof candidate.execution_id === 'string' && candidate.execution_id.length > 0)) {
      let detail: { triggerKind?: string; manual?: boolean; previousRunAt?: number | null; nextRunAt?: number } = {};
      try {
        detail = row.execution_detail ? JSON.parse(row.execution_detail) as typeof detail : {};
      } catch { /* malformed outbox detail is handled as the current job */ }

      const isManual = row.execution_trigger_kind === 'manual'
        || (row.execution_trigger_kind == null && (detail.triggerKind === 'manual' || detail.manual === true));
      if (isManual) {
        await tx.execute(
          'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5, $6)',
          ['error', 'manual_dispatch_expired', row.execution_id, 'pending_dispatch', 'dispatching', 'sending'],
        );
        continue;
      }

      const snapshotProvenance = await readCronJobProvenance(tx, row.id);
      const enterpriseBlock = await checkEnterpriseCronBlocked(tx, {
        jobOwnerUserId: row.user_id,
        creatorUserId: snapshotProvenance.ok ? snapshotProvenance.row?.creator_user_id : undefined,
        serverId: row.server_id,
      });
      if (enterpriseBlock.blocked) {
        await pauseEnterpriseJobAndCancelExecutions(tx, row.id, now);
        continue;
      }

      if (row.status !== CRON_STATUS.ACTIVE) {
        continue;
      }

      const recoveredDetail = JSON.stringify({ ...detail, claimedAt: now });
      await tx.execute(
        'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = $3 WHERE id = $4 AND status IN ($5, $6, $7)',
        ['dispatching', recoveredDetail, now + CRON_DISPATCH_LEASE_MS, row.execution_id, 'pending_dispatch', 'dispatching', 'sending'],
      );
      claimed.push({
        ...row,
        execution_outbox_detail: recoveredDetail,
        ...(detail.previousRunAt !== undefined ? { previous_run_at: detail.previousRunAt } : {}),
        ...(detail.nextRunAt !== undefined ? { next_run_at: detail.nextRunAt } : {}),
        snapshotProvenance,
      });
    }
    return claimed;
  });
}

export async function jobDispatchCron(env: Env): Promise<void> {
  const now = Date.now();
  await autoPauseEnterpriseCronJobs(env.DB, now);
  // Replay durable intents first.  They were claimed by a prior tick but may
  // not have reached the daemon before a server restart.
  const pendingJobs = await recoverPendingDispatches(env);
  const dueJobs = [...pendingJobs, ...(await claimDueJobs(env, now))];

  // Periodic cleanup of old execution history (~1% of ticks)
  if (Math.random() < 0.01) {
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    await env.DB.execute('DELETE FROM cron_executions WHERE created_at < $1', [thirtyDaysAgo]).catch(() => {});
  }

  for (const job of dueJobs) {
    try {
      const provenance = job.snapshotProvenance ?? await readCronJobProvenance(env.DB, job.id);
      if (!provenance.ok) {
        logger.error({ jobId: job.id, err: provenance.error }, 'Cron provenance read failed; refusing dispatch and keeping pending for retry');
        if (job.execution_id) {
          await env.DB.execute('UPDATE cron_executions SET status = $1 WHERE id = $2 AND status = $3', [
            'pending_dispatch', job.execution_id, 'dispatching',
          ]).catch(() => {});
        } else {
          await logExecution(env, randomHex(12), job.id, 'error', 'provenance_read_failed');
        }
        continue;
      }
      const enterpriseBlock = await checkEnterpriseCronBlocked(env.DB, {
        jobOwnerUserId: job.user_id,
        creatorUserId: provenance.row?.creator_user_id,
        serverId: job.server_id,
      });
      if (enterpriseBlock.blocked) {
        await pauseEnterpriseJobAndCancelExecutions(env.DB, job.id, now);
        continue;
      }
      const jobNow = Date.now();
      const auth = await verifySharedCronCreatorStillAuthorized(env.DB, job, jobNow, provenance.row);
      if (!auth.authorized) {
        logger.info({ jobId: job.id }, 'Pausing shared cron job because creator access was revoked');
        await env.DB.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, jobNow, job.id]).catch(() => {});
        if (job.execution_id) {
          await env.DB.execute('UPDATE cron_executions SET status = $1, detail = $2 WHERE id = $3 AND status = $4', [
            'error', 'share_revoked', job.execution_id, 'dispatching',
          ]);
        }
        await logExecution(env, randomHex(12), job.id, 'error', 'share_revoked');
        continue;
      }
      const prepared = await prepareCronAction(env, job, provenance.row);
      if (!prepared.ok) {
        logger.error({ jobId: job.id, reason: prepared.reason }, 'Cron job has invalid action/control state, marking as error');
        await env.DB.execute('UPDATE cron_jobs SET status = $1 WHERE id = $2', [CRON_STATUS.ERROR, job.id]);
        if (job.execution_id) {
          await env.DB.execute('UPDATE cron_executions SET status = $1, detail = $2 WHERE id = $3 AND status = $4', [
            'error', prepared.reason, job.execution_id, 'dispatching',
          ]);
        }
        await logExecution(env, randomHex(12), job.id, 'error', prepared.reason);
        continue;
      }
      const action = auth.exactTargetSessionName && prepared.action.type === 'send'
        ? { ...prepared.action, target: auth.exactTargetSessionName }
        : prepared.action;

      // Skip if daemon offline (fire-and-forget)
      const bridge = WsBridge.get(job.server_id);
      if (!bridge.isDaemonConnected()) {
        logger.debug({ jobId: job.id }, 'Cron skipped: daemon offline');
        const nextRun = job.next_run_at ?? calculateNextRun(job.cron_expr, now, job.timezone);
        await env.DB.execute('UPDATE cron_jobs SET next_run_at = $1 WHERE id = $2', [nextRun, job.id]);
        if (job.execution_id) {
          await env.DB.execute('UPDATE cron_executions SET status = $1 WHERE id = $2 AND status = $3', [
            'pending_dispatch', job.execution_id, 'dispatching',
          ]);
        } else {
          await logExecution(env, randomHex(12), job.id, 'skipped_offline');
        }
        continue;
      }
      if (auth.exactTargetSessionName && action.type === 'send') {
        const supportsExact = typeof (bridge as { hasDaemonCapability?: unknown }).hasDaemonCapability === 'function'
          && (bridge as { hasDaemonCapability: (cap: string) => boolean }).hasDaemonCapability(CRON_EXACT_SEND_CAPABILITY_V1);
        if (!supportsExact) {
          logger.error({ jobId: job.id }, 'Daemon does not support exact scoped cron send; refusing dispatch');
          if (job.execution_id) {
            await env.DB.execute('UPDATE cron_executions SET status = $1, detail = $2 WHERE id = $3 AND status = $4', [
              'error', 'daemon_upgrade_required_exact_cron_send', job.execution_id, 'dispatching',
            ]);
          }
          await logExecution(env, randomHex(12), job.id, 'error', 'daemon_upgrade_required_exact_cron_send');
          continue;
        }
      }

      // Dispatch to daemon.  Transactional claims already advanced the
      // schedule.  Database-shaped fallback callers claim only last_run_at,
      // so advance next_run_at immediately before this external side effect.
      if (!(env.DB as typeof env.DB & { transaction?: unknown }).transaction) {
        const fallbackNextRun = calculateNextRun(job.cron_expr, now, job.timezone);
        const fallbackExecutionId = randomHex(12);
        const fallbackOutboxDetail = JSON.stringify({ triggerKind: 'scheduled', previousRunAt: job.previous_run_at ?? job.last_run_at, nextRunAt: fallbackNextRun });
        // Compatibility databases without Database.transaction still get one
        // PostgreSQL statement for schedule advancement + outbox insertion;
        // there is no update→insert crash gap. Production always takes the
        // stronger transaction path above.
        await env.DB.execute(
          `WITH claimed AS (
             UPDATE cron_jobs SET next_run_at = $1
              WHERE id = $2 AND last_run_at = $3
              RETURNING id
           )
           INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind)
           SELECT $4, id, $5, $6, $7, NULL, $8 FROM claimed`,
          [fallbackNextRun, job.id, now, fallbackExecutionId, 'pending_dispatch', fallbackOutboxDetail, now, 'scheduled'],
        );
        job.next_run_at = fallbackNextRun;
        job.execution_id = fallbackExecutionId;
        job.execution_outbox_detail = fallbackOutboxDetail;
      }
      if (!job.target_role) {
        logger.warn({ jobId: job.id }, 'Cron: target_role is NULL, defaulting to brain');
      }
      // Use the value written by the claim, rather than recalculating it after
      // the claim, so the payload always describes the durable occurrence.
      const nextRun = job.next_run_at ?? calculateNextRun(job.cron_expr, now, job.timezone);
      const executionId = job.execution_id ?? randomHex(12);
      const expectedGen = typeof (bridge as { daemonConnectionGeneration?: unknown }).daemonConnectionGeneration === 'function'
        ? (bridge as { daemonConnectionGeneration: () => number }).daemonConnectionGeneration()
        : undefined;
      const authorityFields = await issueCronDispatchAuthority(env, job, executionId, provenance.row, auth, bridge);
      const claim = await claimExecutionForSend(env.DB, {
        executionId,
        job,
        persistentProv: provenance.row,
        expectedAuth: auth,
        ...(prepared.migratedFromAction !== undefined ? { acceptedMigratedFromAction: prepared.migratedFromAction } : {}),
        leaseExpiresAt: Date.now() + CRON_DISPATCH_LEASE_MS,
        requireActiveJob: true,
      });
      if (!claim.claimed) {
        revokeCronDispatchAuthority(job.server_id, authorityFields);
        continue;
      }
      const msg: CronDispatchMessage = {
        type: CRON_MSG.DISPATCH,
        jobId: job.id,
        executionId,
        jobName: job.name,
        serverId: job.server_id,
        projectName: job.project_name ?? '',
        targetRole: job.target_role ?? 'brain',
        cronExpr: job.cron_expr,
        timezone: job.timezone,
        expiresAt: job.expires_at,
        completionPolicy: normalizeCronCompletionPolicy(job.completion_policy),
        previousRunAt: Object.prototype.hasOwnProperty.call(job, 'previous_run_at')
          ? job.previous_run_at
          : job.last_run_at,
        nextRunAt: nextRun,
        ...(job.target_session_name ? { targetSessionName: job.target_session_name } : {}),
        ...(auth.exactTargetSessionName ? { exactTargetSessionName: auth.exactTargetSessionName } : {}),
        ...authorityFields,
        action,
      };
      const finishSettlement = typeof (bridge as { beginCronDispatchSettlement?: (jobId: string, executionId?: string) => () => void }).beginCronDispatchSettlement === 'function'
        ? (bridge as { beginCronDispatchSettlement: (jobId: string, executionId?: string) => () => void }).beginCronDispatchSettlement(job.id, executionId)
        : () => {};
      try {
        const sendResult = sendCronDispatchFrame(bridge, JSON.stringify(msg), expectedGen);
        if (!sendResult.sent) {
          revokeCronDispatchAuthority(job.server_id, authorityFields);
          await env.DB.execute(
            'UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2 AND status = $3',
            ['pending_dispatch', executionId, 'sending'],
          ).catch(() => {});
          logger.warn({ jobId: job.id, executionId, err: sendResult.error }, 'Cron dispatch WS send rejected; reverted to pending_dispatch');
          continue;
        }

        // Settle sending -> dispatched (preserving any faster receipt detail) BEFORE expiry & audit writes.
        if (job.execution_id) {
          await env.DB.execute(
            'UPDATE cron_executions SET status = $1, detail = CASE WHEN detail IS NOT DISTINCT FROM $2 THEN NULL ELSE detail END, claim_lease_expires_at = NULL WHERE id = $3 AND status = $4',
            ['dispatched', job.execution_outbox_detail ?? null, job.execution_id, 'sending'],
          );
        } else {
          await logExecution(env, msg.executionId!, job.id, 'dispatched');
        }
      } finally {
        finishSettlement();
      }

      // Auto-expire if next run is past expiration
      if (job.expires_at && nextRun > job.expires_at) {
        await env.DB.execute('UPDATE cron_jobs SET status = $1 WHERE id = $2', [CRON_STATUS.EXPIRED, job.id]);
      }

      await logAudit(
        { userId: job.user_id, serverId: job.server_id, action: 'cron.job.dispatched', details: { jobId: job.id, jobName: job.name } },
        env.DB,
      );
    } catch (err) {
      logger.error({ jobId: job.id, err }, 'Cron job dispatch failed');
    }
  }

  if (dueJobs.length > 0) {
    logger.info({ dispatched: dueJobs.length }, 'Job dispatch cron complete');
  }
}

async function logExecution(env: Env, executionId: string, jobId: string, status: string, detail?: string): Promise<void> {
  await env.DB.execute(
    'INSERT INTO cron_executions (id, job_id, status, detail, created_at) VALUES ($1, $2, $3, $4, $5)',
    [executionId, jobId, status, detail ?? null, Date.now()],
  ).catch((err) => logger.error({ jobId, err }, 'Failed to log cron execution'));
}

function calculateNextRun(cronExpr: string, fromMs: number, timezone?: string | null): number {
  try {
    const opts = timezone ? { timezone } : undefined;
    const job = new Cron(cronExpr, opts);
    const next = job.nextRun(new Date(fromMs));
    return next ? next.getTime() : fromMs + 60_000;
  } catch {
    return fromMs + 60_000;
  }
}
