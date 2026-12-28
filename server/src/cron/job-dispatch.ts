/**
 * Cron handler: every minute — find due cron_jobs, dispatch via WsBridge.
 */
import { activeUserExistsSql, loadUserAccess } from '../security/user-status.js';
import { Cron } from 'croner';
import {
  CRON_ACCEPTED_WAIT_LEASE_MS,
  CRON_RECEIPT_STATES,
  CRON_RECEIPT_WAIT_LEASE_MS,
  evaluateCronExecutionWindow,
  isCronFinalOccurrence,
  parseCronOccurrenceMeta,
  parseCronOutboxDetail,
  settleCronJobExpiryAfterExecution,
  type CronOccurrenceMeta,
} from './execution-result.js';
import type { Env } from '../env.js';
import type { DbCronJob } from '../db/queries.js';
import { WsBridge } from '../ws/bridge.js';
import { logAudit } from '../security/audit.js';
import { randomHex } from '../security/crypto.js';
import {
  type ShareAuthorizationSnapshot,
  type ShareTarget,
} from '../db/tab-sharing.js';
import {
  lockSharedAuthorizationRowsForClaim,
  verifySharedCronCreatorStillAuthorized,
  type CronProvenanceRow,
  type SharedCronDispatchAuth,
} from './shared-cron-auth.js';
import { isWholeServerShareUser } from '../security/server-share-boundary.js';
import {
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  revokeTurnAuthorityGrantByToken,
} from '../share/shared-machine-authority.js';
import type { Database } from '../db/client.js';
import {
  CRON_DELIVERY_LEDGER_CAPABILITY_V2,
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
import { maybeAutoIngestCronReport } from '../work-reports/auto-ingest.js';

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
  /** Immutable per-occurrence metadata JSON stored separately from `detail`. */
  execution_occurrence_meta?: string | null;
  /** Current receipt_state on recovered row (`awaiting_receipt` | `accepted` | ...). */
  execution_receipt_state?: string | null;
  /** Scheduled next_run_at of the recovered occurrence itself (never written back to cron_jobs). */
  occurrence_next_run_at?: number | null;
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

export type { CronProvenanceRow } from './shared-cron-auth.js';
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

export { lockSharedAuthorizationRowsForClaim } from './shared-cron-auth.js';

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
    job: ClaimedCronJob;
    persistentProv: CronProvenanceRow | null;
    triggerActorUserId?: string;
    expectedAuth?: SharedCronDispatchAuth;
    expectedPersistentAuth?: SharedCronDispatchAuth;
    acceptedMigratedFromAction?: string;
    leaseExpiresAt: number;
    requireActiveJob: boolean;
    supportsLedgerV2?: boolean;
  },
): Promise<{ claimed: true; occurrenceMeta?: string; preClaimOccurrenceMeta?: string } | { claimed: false; enterpriseDisabled?: boolean; shareRevoked?: boolean; scopeChanged?: boolean }> {
  const { executionId, job, persistentProv, triggerActorUserId, expectedAuth, expectedPersistentAuth, acceptedMigratedFromAction, leaseExpiresAt, requireActiveJob, supportsLedgerV2 } = params;
  const txFn = (db as Database & { transaction?: <T>(fn: (tx: Database) => Promise<T>) => Promise<T> }).transaction;
  const inTransaction = typeof txFn === 'function';
  const deferredTerminalReports: Array<Parameters<typeof maybeAutoIngestCronReport>[1]> = [];
  const runClaim = async (tx: Database): Promise<{ claimed: true; occurrenceMeta?: string; preClaimOccurrenceMeta?: string } | { claimed: false; enterpriseDisabled?: boolean; shareRevoked?: boolean; scopeChanged?: boolean }> => {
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

    const auth = await verifySharedCronCreatorStillAuthorized(tx, freshJob, claimNow, effectiveProv, {
      isWholeServerShareUser,
    });
    if (!auth.authorized) {
      await tx.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, claimNow, freshJob.id]).catch(() => {});
      const errUpd = await tx.execute(
        'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
        ['error', 'share_revoked', executionId, 'pending_dispatch', 'dispatching'],
      ).catch(() => ({ changes: 0 }));
      if ((errUpd.changes ?? 0) > 0) {
        deferredTerminalReports.push({ serverId: freshJob.server_id, jobId: freshJob.id, executionId, status: 'error', detail: 'share_revoked', reportedAt: claimNow });
      }
      return { claimed: false, shareRevoked: true };
    }
    let persistentAuth: SharedCronDispatchAuth | null = null;
    if (freshProv?.shared && freshProv.creator_user_id && freshProv.creator_user_id !== effectiveProv?.creator_user_id) {
      persistentAuth = await verifySharedCronCreatorStillAuthorized(tx, freshJob, claimNow, freshProv, {
        isWholeServerShareUser,
      });
      if (!persistentAuth.authorized) {
        await tx.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, claimNow, freshJob.id]).catch(() => {});
        const errUpd = await tx.execute(
          'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
          ['error', 'share_revoked', executionId, 'pending_dispatch', 'dispatching'],
        ).catch(() => ({ changes: 0 }));
        if ((errUpd.changes ?? 0) > 0) {
          deferredTerminalReports.push({ serverId: freshJob.server_id, jobId: freshJob.id, executionId, status: 'error', detail: 'share_revoked', reportedAt: claimNow });
        }
        return { claimed: false, shareRevoked: true };
      }
    }

    const casNow = Date.now();
    const snapshotExpiredAtCas = (snap?: ShareAuthorizationSnapshot | null): boolean =>
      snap?.nextCoverageRecheckAt != null && snap.nextCoverageRecheckAt <= casNow;
    if (snapshotExpiredAtCas(auth.participantSnapshot) || snapshotExpiredAtCas(persistentAuth?.participantSnapshot)) {
      await tx.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, casNow, freshJob.id]).catch(() => {});
      const errUpd = await tx.execute(
        'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5)',
        ['error', 'share_revoked', executionId, 'pending_dispatch', 'dispatching'],
      ).catch(() => ({ changes: 0 }));
      if ((errUpd.changes ?? 0) > 0) {
        deferredTerminalReports.push({ serverId: freshJob.server_id, jobId: freshJob.id, executionId, status: 'error', detail: 'share_revoked', reportedAt: casNow });
      }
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

    // Enforce occurrence deadline/supersession inside the same locked transaction boundary
    // before transitioning any retry/recovered execution to `sending`.
    let lockedOccMeta: string | null | undefined;
    let lockedDetail: string | null | undefined;
    if (requireActiveJob && inTransaction && hasQueryOne) {
      const execRow = await tx.queryOne<{
        id: string;
        status: string;
        detail: string | null;
        created_at: number | string;
        trigger_kind: string | null;
        receipt_state: string | null;
        occurrence_meta: string | null;
      }>(
        'SELECT id, status, detail, created_at, trigger_kind, receipt_state, occurrence_meta FROM cron_executions WHERE id = $1 AND job_id = $2 FOR UPDATE',
        [executionId, freshJob.id],
      );
      lockedOccMeta = execRow?.occurrence_meta;
      lockedDetail = execRow?.detail;
      if (execRow && execRow.trigger_kind !== 'manual') {
        const win = evaluateCronExecutionWindow({
          executionStatus: execRow.status,
          receiptState: execRow.receipt_state,
          detail: execRow.detail,
          occurrenceMeta: execRow.occurrence_meta,
          createdAt: Number(execRow.created_at) || casNow,
          jobNextRunAt: freshJob.next_run_at,
          jobExpiresAt: freshJob.expires_at,
          jobCompletionPolicy: freshJob.completion_policy,
          now: casNow,
        });
        if (!win.active) {
          const expRes = await tx.execute(
            'UPDATE cron_executions SET status = $1, receipt_state = $2, detail = $3, claim_lease_expires_at = NULL WHERE id = $4 AND job_id = $5 AND status IN ($6, $7)',
            [win.terminalStatus, win.terminalReceiptState, win.terminalDetail, executionId, freshJob.id, 'pending_dispatch', 'dispatching'],
          );
          if ((expRes.changes ?? 0) > 0) {
            deferredTerminalReports.push({ serverId: freshJob.server_id, jobId: freshJob.id, executionId, status: win.terminalStatus, detail: win.terminalDetail, receiptState: win.terminalReceiptState, reportedAt: casNow });
          }
          if (win.isFinalOccurrence) {
            await settleCronJobExpiryAfterExecution(tx, freshJob.server_id, freshJob.id, casNow);
          }
          return { claimed: false };
        }
      }
    }

    let preClaimOccurrenceMeta: string | undefined;
    let claimedOccurrenceMeta: string | undefined;
    if (requireActiveJob) {
      const rawPrevMeta = lockedOccMeta ?? job.execution_occurrence_meta ?? null;
      const prevMeta = parseCronOccurrenceMeta(rawPrevMeta, lockedDetail ?? job.execution_outbox_detail);
      const prevSendCount = typeof prevMeta.execSendCount === 'number' ? prevMeta.execSendCount : 0;
      const unconfirmedPriorSend = Boolean(
        prevMeta.unconfirmedPriorSend
        || (prevSendCount > 0 && prevMeta.lastSendConfirmedSkippedBusy !== true),
      );
      preClaimOccurrenceMeta = JSON.stringify({
        ...prevMeta,
        skippedBusyExecutionId: null,
      });
      claimedOccurrenceMeta = JSON.stringify({
        ...prevMeta,
        execSendCount: prevSendCount + 1,
        unconfirmedPriorSend,
        lastSendConfirmedSkippedBusy: false,
        skippedBusyExecutionId: null,
        ...(typeof supportsLedgerV2 === 'boolean' ? { dispatchedWithoutLedgerV2: !supportsLedgerV2 } : {}),
      });
    }

    const sqlParams: unknown[] = [
      'sending',
      executionId,
      leaseExpiresAt,
      freshJob.id,
      'pending_dispatch',
      'dispatching',
    ];
    let occMetaClause = '';
    if (claimedOccurrenceMeta !== undefined) {
      sqlParams.push(claimedOccurrenceMeta);
      occMetaClause = `, occurrence_meta = $${sqlParams.length}`;
    }
    let creatorClause = '';
    for (const uid of extraActiveUsers) {
      sqlParams.push(uid);
      creatorClause += ` AND ${activeUserExistsSql(`$${sqlParams.length}`)}`;
    }
    const activeJobClause = requireActiveJob ? ` AND j.status = '${CRON_STATUS.ACTIVE}'` : '';
    const upd = await tx.execute(
      `UPDATE cron_executions
          SET status = $1,
              claim_lease_expires_at = $3${occMetaClause}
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
    return upd.changes === 1
      ? {
          claimed: true,
          ...(claimedOccurrenceMeta !== undefined ? { occurrenceMeta: claimedOccurrenceMeta, preClaimOccurrenceMeta } : {}),
        }
      : { claimed: false };
  };

  const claimRes = inTransaction
    ? await txFn!.call(db, runClaim) as { claimed: true; occurrenceMeta?: string; preClaimOccurrenceMeta?: string } | { claimed: false; enterpriseDisabled?: boolean; shareRevoked?: boolean; scopeChanged?: boolean }
    : await runClaim(db);
  for (const evt of deferredTerminalReports) {
    await maybeAutoIngestCronReport(db, evt);
  }
  return claimRes;
}

/**
 * Atomically supersede an explicitly `skipped_busy` attempt with a fresh `executionId`
 * ONLY when provenance proves zero execution AND the target daemon lacked `cron_delivery_ledger_v2`
 * (so the old executionId remains permanently stuck in its SQLite ledger even across upgrades).
 */
async function rotateLegacyBusyExecutionForRetry(
  db: Database,
  input: {
    jobId: string;
    oldExecutionId: string;
    occMeta: CronOccurrenceMeta;
    outboxDetail: string | null;
    nextRunAt: number | null;
    dispatchedWithoutLedgerV2: boolean;
    now: number;
  },
): Promise<{ rotated: true; executionId: string; occurrenceMeta: string; outboxDetail: string } | { rotated: false }> {
  const retryExecutionId = randomHex(12);
  const {
    skippedBusyExecutionId: _ignoredPrevBusyId,
    dispatchedAttemptAt: _ignoredPrevAttemptAt,
    ...inheritedMeta
  } = input.occMeta;
  const nextMetaStr = JSON.stringify({
    ...inheritedMeta,
    logicalOccurrenceId: input.occMeta.logicalOccurrenceId ?? input.oldExecutionId,
    skippedBusyExecutionId: null,
    dispatchedAttemptAt: null,
    execSendCount: 0,
    unconfirmedPriorSend: false,
    lastSendConfirmedSkippedBusy: false,
    dispatchedWithoutLedgerV2: input.dispatchedWithoutLedgerV2,
  });
  const outboxDetail = input.outboxDetail ?? JSON.stringify({
    triggerKind: 'scheduled',
    ...(input.nextRunAt !== null ? { nextRunAt: input.nextRunAt } : {}),
    claimedAt: input.now,
  });
  const supersedeDetail = input.occMeta.lastBusyDetail ?? 'skipped_busy_superseded_by_retry';

  const runRotate = async (tx: Pick<Database, 'execute'>): Promise<boolean> => {
    const upd = await tx.execute(
      `UPDATE cron_executions
          SET status = 'skipped_busy',
              receipt_state = NULL,
              claim_lease_expires_at = NULL,
              detail = $1
        WHERE id = $2 AND job_id = $3 AND status = 'dispatching'`,
      [supersedeDetail, input.oldExecutionId, input.jobId],
    );
    if ((upd.changes ?? 0) !== 1) return false;
    await tx.execute(
      'INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind, occurrence_meta) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        retryExecutionId,
        input.jobId,
        'dispatching',
        outboxDetail,
        input.now,
        input.now + CRON_DISPATCH_LEASE_MS,
        'scheduled',
        nextMetaStr,
      ],
    );
    return true;
  };

  const txFn = (db as Database & { transaction?: (fn: (tx: Database) => Promise<boolean>) => Promise<boolean> }).transaction;
  const rotated = typeof txFn === 'function'
    ? await txFn.call(db, (tx) => runRotate(tx))
    : await runRotate(db);

  return rotated
    ? { rotated: true, executionId: retryExecutionId, occurrenceMeta: nextMetaStr, outboxDetail }
    : { rotated: false };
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
  const auth = await verifySharedCronCreatorStillAuthorized(env.DB, job, now, effectiveAuthProv, {
    isWholeServerShareUser,
  });
  if (!auth.authorized) {
    await env.DB.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, now, job.id]).catch(() => {});
    await logTerminalCronErrorAndIngest(env, job, 'share_revoked', now);
    throw new Error('share_revoked');
  }
  let persistentAuth: SharedCronDispatchAuth | undefined;
  if (provenance.row?.shared && provenance.row.creator_user_id && provenance.row.creator_user_id !== effectiveAuthProv?.creator_user_id) {
    persistentAuth = await verifySharedCronCreatorStillAuthorized(env.DB, job, now, provenance.row, {
      isWholeServerShareUser,
    });
    if (!persistentAuth.authorized) {
      await env.DB.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, now, job.id]).catch(() => {});
      await logTerminalCronErrorAndIngest(env, job, 'share_revoked', now);
      throw new Error('share_revoked');
    }
  }
  const prepared = await prepareCronAction(env, job, effectiveAuthProv);
  if (!prepared.ok) {
    await logTerminalCronErrorAndIngest(env, job, prepared.reason, now);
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
      await logTerminalCronErrorAndIngest(env, job, 'daemon_upgrade_required_exact_cron_send', now);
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
          AND (expires_at IS NULL OR next_run_at <= expires_at)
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
        const lateCatchUp = job.expires_at != null && now > job.expires_at;
        const isFinal = isCronFinalOccurrence({ expires_at: job.expires_at, next_run_at: nextRun });
        const outboxDetail = JSON.stringify({
          triggerKind: 'scheduled',
          previousRunAt: job.last_run_at,
          nextRunAt: nextRun,
          ...(lateCatchUp ? { lateCatchUp: true } : {}),
        });
        const occurrenceMeta = JSON.stringify({
          triggerKind: 'scheduled',
          scheduledAt: job.next_run_at != null ? Number(job.next_run_at) : now,
          nextRunAt: nextRun,
          expiresAt: job.expires_at != null ? Number(job.expires_at) : null,
          isFinalOccurrence: isFinal,
          completionPolicy: normalizeCronCompletionPolicy(job.completion_policy),
          lateCatchUp,
          retryCount: 0,
          retryDeadline: null,
        });
        // cron_executions doubles as a small durable outbox.  The schedule
        // claim and its dispatch intent commit together, so a restart can
        // recover the intent even if it dies before the WS send.
        await tx.execute(
          'INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind, occurrence_meta) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7)',
          [executionId, job.id, 'pending_dispatch', outboxDetail, now, 'scheduled', occurrenceMeta],
        );
        claimed.push({
          ...job,
          last_run_at: now,
          next_run_at: nextRun,
          execution_id: executionId,
          execution_outbox_detail: outboxDetail,
          execution_occurrence_meta: occurrenceMeta,
          occurrence_next_run_at: nextRun,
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
         AND (expires_at IS NULL OR next_run_at <= expires_at)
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
  const deferredReports: Array<Parameters<typeof maybeAutoIngestCronReport>[1]> = [];
  const claimed = await transaction.call<typeof env.DB, [(tx: typeof env.DB) => Promise<ClaimedCronJob[]>], Promise<ClaimedCronJob[]>>(env.DB, async (tx) => {
    const rows = await tx.query<ClaimedCronJob & {
      execution_status?: string | null;
      execution_detail?: string | null;
      execution_trigger_kind?: string | null;
      execution_claim_lease_expires_at?: number | string | null;
      execution_created_at?: number | string | null;
    }>(
      `SELECT j.*,
              e.id AS execution_id,
              e.status AS execution_status,
              e.detail AS execution_detail,
              e.trigger_kind AS execution_trigger_kind,
              e.claim_lease_expires_at AS execution_claim_lease_expires_at,
              e.created_at AS execution_created_at,
              e.receipt_state AS execution_receipt_state,
              e.occurrence_meta AS execution_occurrence_meta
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
              (e.status = 'pending_dispatch' AND (e.claim_lease_expires_at IS NULL OR e.claim_lease_expires_at <= $1))
              OR (
                e.status = 'awaiting_retry'
                AND (e.claim_lease_expires_at IS NULL OR e.claim_lease_expires_at <= $1)
              )
              OR (
                e.status IN ('dispatching', 'sending')
                AND (
                  (e.claim_lease_expires_at IS NOT NULL AND e.claim_lease_expires_at <= $1)
                  OR (e.claim_lease_expires_at IS NULL AND e.created_at <= $2)
                )
              )
              OR (
                e.status = 'dispatched'
                AND e.receipt_state IN ('awaiting_receipt', 'accepted')
                AND e.claim_lease_expires_at IS NOT NULL
                AND e.claim_lease_expires_at <= $1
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
        const expUpd = await tx.execute(
          'UPDATE cron_executions SET status = $1, detail = $2, claim_lease_expires_at = NULL WHERE id = $3 AND status IN ($4, $5, $6)',
          ['error', 'manual_dispatch_expired', row.execution_id, 'pending_dispatch', 'dispatching', 'sending'],
        );
        if ((expUpd.changes ?? 0) > 0) {
          deferredReports.push({ serverId: row.server_id, jobId: row.id, executionId: row.execution_id, status: 'error', detail: 'manual_dispatch_expired', reportedAt: now });
        }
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

      const occMeta = parseCronOccurrenceMeta(row.execution_occurrence_meta, row.execution_detail);
      const win = evaluateCronExecutionWindow({
        executionStatus: row.execution_status ?? 'pending_dispatch',
        receiptState: row.execution_receipt_state,
        detail: row.execution_detail,
        occurrenceMeta: row.execution_occurrence_meta,
        createdAt: Number((row as { execution_created_at?: number | string | null }).execution_created_at ?? row.created_at ?? now),
        jobNextRunAt: row.next_run_at,
        jobExpiresAt: row.expires_at,
        jobCompletionPolicy: row.completion_policy,
        now,
      });
      if (!win.active) {
        const expUpd = await tx.execute(
          'UPDATE cron_executions SET status = $1, receipt_state = $2, detail = $3, claim_lease_expires_at = NULL WHERE id = $4 AND status IN ($5, $6, $7, $8, $9)',
          [
            win.terminalStatus,
            win.terminalReceiptState,
            win.terminalDetail,
            row.execution_id,
            'pending_dispatch',
            'dispatching',
            'sending',
            'awaiting_retry',
            'dispatched',
          ],
        );
        if (win.isFinalOccurrence) {
          await settleCronJobExpiryAfterExecution(tx, row.server_id, row.id, now);
        }
        if ((expUpd.changes ?? 0) > 0) {
          deferredReports.push({ serverId: row.server_id, jobId: row.id, executionId: row.execution_id, status: win.terminalStatus, detail: win.terminalDetail, receiptState: win.terminalReceiptState, reportedAt: now });
        }
        continue;
      }

      const recoveredDetail = Object.keys(detail).length > 0
        ? JSON.stringify({ ...detail, claimedAt: now })
        : JSON.stringify({ triggerKind: 'scheduled', claimedAt: now });
      const recoveredAlreadySent = row.execution_status === 'sending' || row.execution_status === 'dispatched';
      const nextOccurrenceMeta = row.execution_occurrence_meta ?? JSON.stringify({
        triggerKind: 'scheduled',
        nextRunAt: occMeta.nextRunAt ?? (row.next_run_at != null ? Number(row.next_run_at) : null),
        expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
        isFinalOccurrence: win.isFinalOccurrence,
        completionPolicy: win.completionPolicy,
        ...(occMeta.lateCatchUp ? { lateCatchUp: true } : {}),
        retryCount: occMeta.retryCount ?? 0,
        retryDeadline: occMeta.retryDeadline ?? win.effectiveDeadline,
        ...(recoveredAlreadySent ? { execSendCount: 1, unconfirmedPriorSend: true } : {}),
      });
      await tx.execute(
        `UPDATE cron_executions
            SET status = $1,
                detail = $2,
                claim_lease_expires_at = $3,
                occurrence_meta = COALESCE(occurrence_meta, $9::text)
          WHERE id = $4 AND status IN ($5, $6, $7, $8, $10)`,
        [
          'dispatching',
          recoveredDetail,
          now + CRON_DISPATCH_LEASE_MS,
          row.execution_id,
          'pending_dispatch',
          'dispatching',
          'sending',
          'awaiting_retry',
          nextOccurrenceMeta,
          'dispatched',
        ],
      );
      claimed.push({
        ...row,
        execution_outbox_detail: recoveredDetail,
        execution_occurrence_meta: nextOccurrenceMeta,
        ...(detail.previousRunAt !== undefined ? { previous_run_at: detail.previousRunAt } : {}),
        ...(win.nextRunAt !== null ? { occurrence_next_run_at: win.nextRunAt } : {}),
        snapshotProvenance,
      });
    }
    return claimed;
  });
  for (const evt of deferredReports) {
    await maybeAutoIngestCronReport(env.DB, evt);
  }
  return claimed;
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
          await logTerminalCronErrorAndIngest(env, job, 'provenance_read_failed', now);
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
      const auth = await verifySharedCronCreatorStillAuthorized(env.DB, job, jobNow, provenance.row, {
        isWholeServerShareUser,
      });
      if (!auth.authorized) {
        logger.info({ jobId: job.id }, 'Pausing shared cron job because creator access was revoked');
        await env.DB.execute('UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3', [CRON_STATUS.PAUSED, jobNow, job.id]).catch(() => {});
        await recordCronErrorAndIngest(env, job, 'share_revoked', jobNow);
        continue;
      }
      const prepared = await prepareCronAction(env, job, provenance.row);
      if (!prepared.ok) {
        logger.error({ jobId: job.id, reason: prepared.reason }, 'Cron job has invalid action/control state, marking as error');
        await env.DB.execute('UPDATE cron_jobs SET status = $1 WHERE id = $2', [CRON_STATUS.ERROR, job.id]);
        await recordCronErrorAndIngest(env, job, prepared.reason, jobNow);
        continue;
      }
      const action = auth.exactTargetSessionName && prepared.action.type === 'send'
        ? { ...prepared.action, target: auth.exactTargetSessionName }
        : prepared.action;

      // Skip if daemon offline (fire-and-forget)
      const bridge = WsBridge.get(job.server_id);
      if (!bridge.isDaemonConnected()) {
        logger.debug({ jobId: job.id }, 'Cron skipped: daemon offline');
        if (job.execution_id) {
          // Never overwrite cron_jobs.next_run_at on an already-claimed/recovered execution;
          // only revert the execution outbox row so the existing schedule stays monotonic.
          await env.DB.execute('UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2 AND status = $3', [
            'pending_dispatch', job.execution_id, 'dispatching',
          ]);
        } else {
          const nextRun = job.next_run_at ?? calculateNextRun(job.cron_expr, now, job.timezone);
          await env.DB.execute('UPDATE cron_jobs SET next_run_at = $1 WHERE id = $2', [nextRun, job.id]);
          await logExecution(env, randomHex(12), job.id, 'skipped_offline');
        }
        continue;
      }
      if (auth.exactTargetSessionName && action.type === 'send') {
        const supportsExact = typeof (bridge as { hasDaemonCapability?: unknown }).hasDaemonCapability === 'function'
          && (bridge as { hasDaemonCapability: (cap: string) => boolean }).hasDaemonCapability(CRON_EXACT_SEND_CAPABILITY_V1);
        if (!supportsExact) {
          logger.error({ jobId: job.id }, 'Daemon does not support exact scoped cron send; refusing dispatch');
          await recordCronErrorAndIngest(env, job, 'daemon_upgrade_required_exact_cron_send', jobNow);
          continue;
        }
      }

      // Dispatch to daemon.  Transactional claims already advanced the
      // schedule.  Database-shaped fallback callers claim only last_run_at,
      // so advance next_run_at immediately before this external side effect.
      if (!(env.DB as typeof env.DB & { transaction?: unknown }).transaction) {
        const fallbackNextRun = calculateNextRun(job.cron_expr, now, job.timezone);
        const fallbackExecutionId = randomHex(12);
        const fallbackLateCatchUp = job.expires_at != null && now > job.expires_at;
        const fallbackIsFinal = isCronFinalOccurrence({ expires_at: job.expires_at, next_run_at: fallbackNextRun });
        const fallbackOutboxDetail = JSON.stringify({
          triggerKind: 'scheduled',
          previousRunAt: job.previous_run_at ?? job.last_run_at,
          nextRunAt: fallbackNextRun,
          ...(fallbackLateCatchUp ? { lateCatchUp: true } : {}),
        });
        const fallbackOccurrenceMeta = JSON.stringify({
          triggerKind: 'scheduled',
          scheduledAt: job.next_run_at != null ? Number(job.next_run_at) : now,
          nextRunAt: fallbackNextRun,
          expiresAt: job.expires_at != null ? Number(job.expires_at) : null,
          isFinalOccurrence: fallbackIsFinal,
          completionPolicy: normalizeCronCompletionPolicy(job.completion_policy),
          lateCatchUp: fallbackLateCatchUp,
          retryCount: 0,
          retryDeadline: null,
        });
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
           INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind, occurrence_meta)
           SELECT $4, id, $5, $6, $7, NULL, $8, $9 FROM claimed`,
          [fallbackNextRun, job.id, now, fallbackExecutionId, 'pending_dispatch', fallbackOutboxDetail, now, 'scheduled', fallbackOccurrenceMeta],
        );
        job.next_run_at = fallbackNextRun;
        job.execution_id = fallbackExecutionId;
        job.execution_outbox_detail = fallbackOutboxDetail;
        job.execution_occurrence_meta = fallbackOccurrenceMeta;
        job.occurrence_next_run_at = fallbackNextRun;
      }
      if (!job.target_role) {
        logger.warn({ jobId: job.id }, 'Cron: target_role is NULL, defaulting to brain');
      }
      // Use the occurrence's durable nextRunAt rather than live job.next_run_at
      // so recovered executions describe their original occurrence cleanly.
      let occMeta = parseCronOccurrenceMeta(job.execution_occurrence_meta, job.execution_outbox_detail);
      const supportsLedgerV2 = typeof (bridge as { hasDaemonCapability?: unknown }).hasDaemonCapability === 'function'
        && (bridge as { hasDaemonCapability: (cap: string) => boolean }).hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2);
      if (
        job.execution_id
        && occMeta.skippedBusyExecutionId === job.execution_id
        && occMeta.unconfirmedPriorSend !== true
        && (!supportsLedgerV2 || occMeta.dispatchedWithoutLedgerV2 === true)
      ) {
        const rotated = await rotateLegacyBusyExecutionForRetry(env.DB, {
          jobId: job.id,
          oldExecutionId: job.execution_id,
          occMeta,
          outboxDetail: job.execution_outbox_detail ?? null,
          nextRunAt: job.occurrence_next_run_at ?? occMeta.nextRunAt ?? job.next_run_at ?? null,
          dispatchedWithoutLedgerV2: !supportsLedgerV2,
          now: Date.now(),
        });
        if (!rotated.rotated) {
          continue;
        }
        job.execution_id = rotated.executionId;
        job.execution_outbox_detail = rotated.outboxDetail;
        job.execution_occurrence_meta = rotated.occurrenceMeta;
        job.execution_receipt_state = null;
        occMeta = parseCronOccurrenceMeta(job.execution_occurrence_meta, job.execution_outbox_detail);
      }
      const nextRun = job.occurrence_next_run_at ?? occMeta.nextRunAt ?? job.next_run_at ?? calculateNextRun(job.cron_expr, now, job.timezone);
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
        supportsLedgerV2,
      });
      if (!claim.claimed) {
        revokeCronDispatchAuthority(job.server_id, authorityFields);
        continue;
      }
      if (claim.occurrenceMeta !== undefined) {
        job.execution_occurrence_meta = claim.occurrenceMeta;
        occMeta = parseCronOccurrenceMeta(claim.occurrenceMeta, job.execution_outbox_detail);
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
          if (claim.preClaimOccurrenceMeta !== undefined) {
            await env.DB.execute(
              'UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL, occurrence_meta = $4 WHERE id = $2 AND status = $3',
              ['pending_dispatch', executionId, 'sending', claim.preClaimOccurrenceMeta],
            ).catch(() => {});
          } else {
            await env.DB.execute(
              'UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2 AND status = $3',
              ['pending_dispatch', executionId, 'sending'],
            ).catch(() => {});
          }
          logger.warn({ jobId: job.id, executionId, err: sendResult.error }, 'Cron dispatch WS send rejected; reverted to pending_dispatch');
          continue;
        }

        // Settle sending -> dispatched with an unconfirmed receipt lease (`awaiting_receipt`)
        // unless a fast daemon receipt already confirmed/retried the row during `sending`.
        // Expiry for final occurrences is NEVER marked on WS write; it happens only after
        // daemon confirmation or bounded receipt/retry termination.
        const sendNow = Date.now();
        const outboxMeta = parseCronOutboxDetail(job.execution_outbox_detail);
        const settledDetail = (occMeta.lateCatchUp || outboxMeta.lateCatchUp) ? 'late_catch_up' : null;
        const awaitingLease = sendNow + CRON_RECEIPT_WAIT_LEASE_MS;
        const acceptedLease = typeof occMeta.retryDeadline === 'number' && Number.isFinite(occMeta.retryDeadline)
          ? Math.min(sendNow + CRON_ACCEPTED_WAIT_LEASE_MS, occMeta.retryDeadline)
          : sendNow + CRON_ACCEPTED_WAIT_LEASE_MS;
        const updatedOccMeta = JSON.stringify({
          ...occMeta,
          skippedBusyExecutionId: null,
          lastSendConfirmedSkippedBusy: false,
          dispatchedWithoutLedgerV2: !supportsLedgerV2,
          dispatchedAttemptAt: occMeta.dispatchedAttemptAt ?? sendNow,
        });
        if (job.execution_id) {
          await env.DB.execute(
            `UPDATE cron_executions
                SET status = $1,
                    detail = CASE WHEN detail IS NOT DISTINCT FROM $2::text THEN $5::text ELSE detail END,
                    claim_lease_expires_at = CASE
                      WHEN receipt_state = 'accepted' THEN $9::bigint
                      WHEN receipt_state IS NULL OR receipt_state = 'awaiting_receipt' THEN $6::bigint
                      ELSE NULL::bigint
                    END,
                    receipt_state = COALESCE(receipt_state, $7::text),
                    occurrence_meta = $8::text
              WHERE id = $3 AND status = $4`,
            [
              'dispatched',
              job.execution_outbox_detail ?? null,
              job.execution_id,
              'sending',
              settledDetail,
              awaitingLease,
              CRON_RECEIPT_STATES.AWAITING_RECEIPT,
              updatedOccMeta,
              acceptedLease,
            ],
          );
        } else {
          await logExecution(env, msg.executionId!, job.id, 'dispatched', settledDetail ?? undefined);
          if (job.expires_at && nextRun > job.expires_at) {
            await env.DB.execute('UPDATE cron_jobs SET status = $1 WHERE id = $2', [CRON_STATUS.EXPIRED, job.id]);
          }
        }
      } finally {
        finishSettlement();
      }

      await logAudit(
        { userId: job.user_id, serverId: job.server_id, action: 'cron.job.dispatched', details: { jobId: job.id, jobName: job.name } },
        env.DB,
      );
    } catch (err) {
      logger.error({ jobId: job.id, err }, 'Cron job dispatch failed');
    }
  }

  // Bounded sweep (LIMIT 50) for active jobs whose validity window and final occurrence passed
  // with no remaining pending, retrying, or unconfirmed-receipt execution rows.
  await env.DB.execute(
    `UPDATE cron_jobs
        SET status = $1,
            updated_at = $2
      WHERE id IN (
        SELECT id
          FROM cron_jobs
         WHERE status = $3
           AND expires_at IS NOT NULL
           AND (next_run_at IS NULL OR next_run_at > expires_at)
           AND NOT EXISTS (
             SELECT 1
               FROM cron_executions e
              WHERE e.job_id = cron_jobs.id
                AND (
                  e.status IN ('pending_dispatch', 'dispatching', 'sending', 'awaiting_retry')
                  OR (e.status = 'dispatched' AND e.receipt_state IN ('awaiting_receipt', 'accepted'))
                )
           )
         ORDER BY expires_at ASC
         LIMIT 50
         FOR UPDATE SKIP LOCKED
      )`,
    [CRON_STATUS.EXPIRED, now, CRON_STATUS.ACTIVE],
  ).catch(() => {});

  if (dueJobs.length > 0) {
    logger.info({ dispatched: dueJobs.length }, 'Job dispatch cron complete');
  }
}

async function recordCronErrorAndIngest(env: Env, job: ClaimedCronJob, detail: string, reportedAt: number): Promise<void> {
  if (job.execution_id) {
    const upd = await env.DB.execute('UPDATE cron_executions SET status = $1, detail = $2 WHERE id = $3 AND status = $4', [
      'error', detail, job.execution_id, 'dispatching',
    ]);
    await logExecution(env, randomHex(12), job.id, 'error', detail);
    if ((upd.changes ?? 0) > 0) {
      await maybeAutoIngestCronReport(env.DB, { serverId: job.server_id, jobId: job.id, executionId: job.execution_id, status: 'error', detail, reportedAt });
    }
    return;
  }
  await logTerminalCronErrorAndIngest(env, job, detail, reportedAt);
}

async function logTerminalCronErrorAndIngest(
  env: Env,
  job: Pick<ClaimedCronJob, 'id' | 'server_id'>,
  detail: string,
  reportedAt: number,
): Promise<void> {
  const executionId = randomHex(12);
  const inserted = await logExecution(env, executionId, job.id, 'error', detail);
  if (inserted) {
    await maybeAutoIngestCronReport(env.DB, {
      serverId: job.server_id,
      jobId: job.id,
      executionId,
      status: 'error',
      detail,
      reportedAt,
    });
  }
}

async function logExecution(env: Env, executionId: string, jobId: string, status: string, detail?: string): Promise<boolean> {
  try {
    const res = await env.DB.execute(
      'INSERT INTO cron_executions (id, job_id, status, detail, created_at) VALUES ($1, $2, $3, $4, $5)',
      [executionId, jobId, status, detail ?? null, Date.now()],
    );
    return (res.changes ?? 0) > 0;
  } catch (err) {
    logger.error({ jobId, err }, 'Failed to log cron execution');
    return false;
  }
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
