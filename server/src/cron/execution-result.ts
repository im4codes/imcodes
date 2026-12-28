import type { Database } from '../db/client.js';
import {
  CRON_COMPLETION_POLICY,
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_RECEIPT_STATES,
  CRON_STATUS,
  normalizeCronCompletionPolicy,
  type CronCompletionPolicy,
  type CronReceiptState,
} from '../../../shared/cron-types.js';
import { maybeAutoIngestCronReport } from '../work-reports/auto-ingest.js';

export { CRON_RECEIPT_STATES, type CronReceiptState };

/**
 * What a daemon may write into `cron_executions`.
 *
 * `cron.command_result` / `cron.p2p_linked` carry a job id and an execution id chosen by the daemon. Execution ids are visible to
 * share participants (the cron routes list them), so the id alone must never be the key: every statement is bound to the jobs of the
 * AUTHENTICATED server, or a daemon of another user could overwrite a victim's execution rows. It also must not be able to set the
 * scheduler's own states -- `pending_dispatch` makes the dispatcher run the job's action again.
 */
export const CRON_DISPATCHER_OWNED_STATUSES: ReadonlySet<string> = new Set([
  'pending_dispatch',
  'dispatching',
  'sending',
  'awaiting_retry',
]);

export const CRON_PENDING_EXECUTION_STATUSES = [
  'pending_dispatch',
  'dispatching',
  'sending',
  'awaiting_retry',
] as const;

/** Maximum total busy-retry / unconfirmed-receipt window for final or until_complete occurrences (24 hours). */
export const CRON_BUSY_RETRY_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Lease duration after WS write before an unconfirmed scheduled dispatch is re-checked/recovered. */
export const CRON_RECEIPT_WAIT_LEASE_MS = 60_000;

/** Max wait for daemon completion output after daemon confirmed it accepted execution into its ledger (20 min). */
export const CRON_ACCEPTED_WAIT_LEASE_MS = 20 * 60 * 1000;

/** Max unconfirmed-receipt recovery window for non-final recurring occurrences (15 min, capped before nextRunAt). */
export const CRON_NON_FINAL_RECEIPT_WINDOW_MS = 15 * 60 * 1000;

/** Fixed detail emitted by pre-v2 daemons when ledger deduplicates an already-accepted executionId without `ledgerState`. */
export const LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL = 'Cron execution already accepted; duplicate dispatch ignored';

export function resolveCronResultLedgerState(input: {
  status?: string;
  ledgerState?: 'accepted' | 'delivered' | 'failed';
  detail: string;
}): 'accepted' | 'delivered' | 'failed' | undefined {
  if (input.ledgerState) return input.ledgerState;
  if (input.status === 'dispatched' && input.detail === LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL) {
    return 'accepted';
  }
  return undefined;
}

export interface CronOutboxDetail {
  triggerKind?: string;
  manual?: boolean;
  previousRunAt?: number | null;
  nextRunAt?: number;
  claimedAt?: number;
  lateCatchUp?: boolean;
  retryCount?: number;
  retryDeadline?: number;
  lastBusyDetail?: string;
}

export interface CronOccurrenceMeta {
  triggerKind?: string;
  manual?: boolean;
  scheduledAt?: number;
  nextRunAt?: number | null;
  expiresAt?: number | null;
  isFinalOccurrence?: boolean;
  completionPolicy?: CronCompletionPolicy;
  lateCatchUp?: boolean;
  retryCount?: number;
  retryDeadline?: number | null;
  lastBusyDetail?: string | null;
  dispatchedAttemptAt?: number | null;
  skippedBusyExecutionId?: string | null;
  dispatchedWithoutLedgerV2?: boolean;
  logicalOccurrenceId?: string | null;
  execSendCount?: number;
  unconfirmedPriorSend?: boolean;
  lastSendConfirmedSkippedBusy?: boolean;
}

export interface CronExecutionResultUpdate {
  sql: string;
  params: unknown[];
}

export interface ApplyCronExecutionResultOutcome {
  updated: boolean;
  stateChanged: boolean;
  retrying: boolean;
  expired: boolean;
}

export type CronWindowEvaluation =
  | { active: true; effectiveDeadline: number | null; isFinalOccurrence: boolean; completionPolicy: CronCompletionPolicy; nextRunAt: number | null }
  | {
      active: false;
      terminalStatus: 'error' | 'skipped_busy';
      terminalReceiptState: CronReceiptState | null;
      terminalDetail: string;
      isFinalOccurrence: boolean;
      effectiveDeadline: number | null;
    };

const OWN_JOB = 'job_id IN (SELECT id FROM cron_jobs WHERE server_id = $SERVER)';
const TARGETABLE_WITH_ID_PREDICATE = `status NOT IN ('pending_dispatch', 'dispatching', 'cancelled') AND status NOT IN ('awaiting_retry', 'error', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}') AND (receipt_state IS NULL OR receipt_state <> 'uncertain')`;
// Legacy job-only receipts (no executionId) must match only statuses that prove the execution
// actually left the server (excluding pre-send/local failures such as 'error': manual_dispatch_expired / share_revoked).
const LEGACY_SENT_STATUS_PREDICATE = `status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}')`;

export function parseCronOutboxDetail(raw: string | null | undefined): CronOutboxDetail {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as CronOutboxDetail;
  } catch {
    return {};
  }
}

export function parseCronOccurrenceMeta(
  rawMeta: string | null | undefined,
  fallbackDetail?: string | null,
): CronOccurrenceMeta {
  const fromMeta = parseCronOutboxDetail(rawMeta) as CronOccurrenceMeta;
  if (rawMeta && Object.keys(fromMeta).length > 0) {
    return fromMeta;
  }
  const fromDetail = parseCronOutboxDetail(fallbackDetail);
  return {
    ...(typeof fromDetail.triggerKind === 'string' ? { triggerKind: fromDetail.triggerKind } : {}),
    ...(fromDetail.manual === true ? { manual: true } : {}),
    ...(typeof fromDetail.nextRunAt === 'number' ? { nextRunAt: fromDetail.nextRunAt } : {}),
    ...(fromDetail.lateCatchUp === true ? { lateCatchUp: true } : {}),
    ...(typeof fromDetail.retryCount === 'number' ? { retryCount: fromDetail.retryCount } : {}),
    ...(typeof fromDetail.retryDeadline === 'number' ? { retryDeadline: fromDetail.retryDeadline } : {}),
    ...(typeof fromDetail.lastBusyDetail === 'string' ? { lastBusyDetail: fromDetail.lastBusyDetail } : {}),
  };
}

export function isCronFinalOccurrence(job: {
  expires_at?: number | string | null;
  next_run_at?: number | string | null;
}): boolean {
  const expiresAt = job.expires_at != null ? Number(job.expires_at) : null;
  if (expiresAt === null || !Number.isFinite(expiresAt)) return false;
  const nextRunAt = job.next_run_at != null ? Number(job.next_run_at) : null;
  return nextRunAt === null || !Number.isFinite(nextRunAt) || nextRunAt > expiresAt;
}

/**
 * Bounded backoff for `skipped_busy` retries:
 * - retries 1..5: 30s (so every 1-minute dispatcher tick retries immediately without clock-drift skips)
 * - retries 6..15: 55s
 * - retries 16+: 180s (3 min)
 */
export function computeCronBusyRetryDelayMs(retryAttempt: number): number {
  if (retryAttempt <= 5) return 30_000;
  if (retryAttempt <= 15) return 55_000;
  return 180_000;
}

/**
 * Unified deadline/supersession check shared by recovery (`recoverPendingDispatches`),
 * pre-send CAS (`claimExecutionForSend`), and receipt settlement (`applyCronExecutionResult`).
 * Always classifies by the occurrence's own immutable `occurrence_meta` (falling back to job
 * columns only for legacy rows lacking `occurrence_meta`).
 */
export function evaluateCronExecutionWindow(input: {
  executionStatus: string;
  receiptState?: string | null;
  detail?: string | null;
  occurrenceMeta?: string | null;
  createdAt: number;
  jobNextRunAt?: number | string | null;
  jobExpiresAt?: number | string | null;
  jobCompletionPolicy?: string | null;
  now: number;
}): CronWindowEvaluation {
  const meta = parseCronOccurrenceMeta(input.occurrenceMeta, input.detail);
  const isFinalOccurrence = typeof meta.isFinalOccurrence === 'boolean'
    ? meta.isFinalOccurrence
    : isCronFinalOccurrence({ expires_at: input.jobExpiresAt, next_run_at: input.jobNextRunAt });
  const completionPolicy = meta.completionPolicy ?? normalizeCronCompletionPolicy(input.jobCompletionPolicy);
  const isUntilComplete = completionPolicy === CRON_COMPLETION_POLICY.UNTIL_COMPLETE;
  const rawNextRun = meta.nextRunAt !== undefined ? meta.nextRunAt : input.jobNextRunAt;
  const occNextRunAt = rawNextRun != null && Number.isFinite(Number(rawNextRun)) ? Number(rawNextRun) : null;
  const retryCount = typeof meta.retryCount === 'number' ? meta.retryCount : 0;
  const isRetryDerived = retryCount > 0 || input.executionStatus === 'awaiting_retry';
  const isUnconfirmedDispatched = input.executionStatus === 'dispatched'
    || input.receiptState === CRON_RECEIPT_STATES.AWAITING_RECEIPT
    || input.receiptState === CRON_RECEIPT_STATES.ACCEPTED;

  let effectiveDeadline: number | null = null;
  if (isFinalOccurrence || isUntilComplete) {
    const base = typeof meta.retryDeadline === 'number'
      ? meta.retryDeadline
      : input.createdAt + CRON_BUSY_RETRY_MAX_WINDOW_MS;
    effectiveDeadline = !isFinalOccurrence && occNextRunAt !== null ? Math.min(base, occNextRunAt) : base;
  } else if (isUnconfirmedDispatched) {
    const base = input.createdAt + CRON_NON_FINAL_RECEIPT_WINDOW_MS;
    effectiveDeadline = occNextRunAt !== null ? Math.min(base, occNextRunAt) : base;
  }

  if (input.receiptState === CRON_RECEIPT_STATES.ACCEPTED) {
    const acceptedBase = typeof meta.dispatchedAttemptAt === 'number' ? meta.dispatchedAttemptAt : input.createdAt;
    const acceptedMax = acceptedBase + CRON_ACCEPTED_WAIT_LEASE_MS;
    effectiveDeadline = effectiveDeadline !== null ? Math.min(effectiveDeadline, acceptedMax) : acceptedMax;
  }

  const superseded = !isFinalOccurrence
    && occNextRunAt !== null
    && input.now >= occNextRunAt
    && (isRetryDerived || isUnconfirmedDispatched);
  const expiredByDeadline = effectiveDeadline !== null && input.now >= effectiveDeadline;

  if (expiredByDeadline || superseded) {
    if (isUnconfirmedDispatched) {
      return {
        active: false,
        terminalStatus: 'error',
        terminalReceiptState: CRON_RECEIPT_STATES.UNCERTAIN,
        terminalDetail: input.receiptState === CRON_RECEIPT_STATES.ACCEPTED
          ? 'Cron execution accepted by daemon, final outcome unconfirmed (receipt_uncertain)'
          : 'Cron delivery unconfirmed before retry/receipt deadline (receipt_uncertain)',
        isFinalOccurrence,
        effectiveDeadline,
      };
    }
    const readableExistingDetail = typeof input.detail === 'string' && !input.detail.trim().startsWith('{')
      ? input.detail
      : null;
    return {
      active: false,
      terminalStatus: 'skipped_busy',
      terminalReceiptState: null,
      terminalDetail: meta.lastBusyDetail ?? readableExistingDetail ?? 'Cron busy retry window expired',
      isFinalOccurrence,
      effectiveDeadline,
    };
  }

  return {
    active: true,
    effectiveDeadline,
    isFinalOccurrence,
    completionPolicy,
    nextRunAt: occNextRunAt,
  };
}

/** Update of the execution a daemon reports on, or null when nothing may be written. */
export function buildCronExecutionResultUpdate(input: {
  authenticatedServerId: string;
  jobId: string;
  executionId?: string;
  status?: string;
  detail: string;
}): CronExecutionResultUpdate | null {
  if (!input.authenticatedServerId || !input.jobId) return null;
  if (input.status && CRON_DISPATCHER_OWNED_STATUSES.has(input.status)) return null;
  const params: unknown[] = [input.detail];
  const next = (value: unknown): string => { params.push(value); return `$${params.length}`; };
  const setStatus = input.status ? `, status = ${next(input.status)}` : '';
  const server = next(input.authenticatedServerId);
  const own = OWN_JOB.replace('$SERVER', server);
  if (input.executionId) {
    const execution = next(input.executionId);
    const job = next(input.jobId);
    return {
      sql: `UPDATE cron_executions SET detail = $1${setStatus} WHERE id = ${execution} AND job_id = ${job} AND ${own} AND ${TARGETABLE_WITH_ID_PREDICATE}`,
      params,
    };
  }
  const job = next(input.jobId);
  return {
    sql: `UPDATE cron_executions SET detail = $1${setStatus} WHERE id = (
             SELECT id FROM cron_executions WHERE job_id = ${job} AND ${own} AND ${LEGACY_SENT_STATUS_PREDICATE} AND (receipt_state IS NULL OR receipt_state <> 'uncertain') ORDER BY created_at DESC LIMIT 1
           ) AND ${LEGACY_SENT_STATUS_PREDICATE} AND (receipt_state IS NULL OR receipt_state <> 'uncertain')`,
    params,
  };
}

/**
 * Mark an active cron job `expired` once its final permitted occurrence has passed (`next_run_at > expires_at`)
 * AND no pending, retrying, or unconfirmed (`awaiting_receipt` / `accepted`) execution rows remain for it.
 */
export async function settleCronJobExpiryAfterExecution(
  db: Database,
  authenticatedServerId: string,
  jobId: string,
  now = Date.now(),
): Promise<boolean> {
  if (!authenticatedServerId || !jobId) return false;
  const res = await db.execute(
    `UPDATE cron_jobs
        SET status = $1,
            updated_at = $2
      WHERE id = $3
        AND server_id = $4
        AND status = $5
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
        )`,
    [CRON_STATUS.EXPIRED, now, jobId, authenticatedServerId, CRON_STATUS.ACTIVE],
  ).catch(() => ({ changes: 0 }));
  return (res.changes ?? 0) > 0;
}

/**
 * Apply a daemon execution receipt (`cron.command_result` / `cron.p2p_linked`), deferring expiry
 * and scheduling bounded `awaiting_retry` when `skipped_busy` hits:
 *  - a final/one-shot occurrence (`occurrence_meta.isFinalOccurrence`), or
 *  - an `until_complete` scheduled occurrence (retried until delivered, superseded by its nextRunAt, or 24h cap).
 * Non-final `recurring` occurrences always skip immediately without backlog retries even if a later
 * occurrence was already claimed. Late/duplicate receipts never overwrite confirmed or uncertain states.
 */
export async function applyCronExecutionResult(
  db: Database,
  input: {
    authenticatedServerId: string;
    jobId: string;
    executionId?: string;
    status?: string;
    ledgerState?: 'accepted' | 'delivered' | 'failed';
    supportsRetryableBusy?: boolean;
    detail: string;
    now?: number;
  },
): Promise<ApplyCronExecutionResultOutcome> {
  const now = input.now ?? Date.now();
  if (!input.authenticatedServerId || !input.jobId) {
    return { updated: false, stateChanged: false, retrying: false, expired: false };
  }
  if (input.status && CRON_DISPATCHER_OWNED_STATUSES.has(input.status)) {
    return { updated: false, stateChanged: false, retrying: false, expired: false };
  }

  const effectiveLedgerState = resolveCronResultLedgerState(input);
  if (effectiveLedgerState === 'accepted' && !input.executionId) {
    return { updated: false, stateChanged: false, retrying: false, expired: false };
  }

  const hasQueryOne = typeof (db as { queryOne?: unknown })?.queryOne === 'function';

  // Handle duplicate ledger probe responses (`accepted` vs `delivered`, including legacy
  // pre-`ledgerState` duplicate-accepted receipts) without clobbering confirmed or uncertain states.
  if (
    input.executionId
    && (effectiveLedgerState === 'accepted' || effectiveLedgerState === 'delivered')
    && (!input.status || input.status === 'dispatched')
    && hasQueryOne
  ) {
    const existing = await db.queryOne<{
      id: string;
      status: string;
      detail: string | null;
      created_at: number | string;
      receipt_state: string | null;
      occurrence_meta: string | null;
      next_run_at: number | string | null;
      expires_at: number | string | null;
      completion_policy: string;
    }>(
      `SELECT e.id, e.status, e.detail, e.created_at, e.receipt_state, e.occurrence_meta,
              j.next_run_at, j.expires_at, j.completion_policy
         FROM cron_executions e
         JOIN cron_jobs j ON j.id = e.job_id
        WHERE e.id = $1 AND e.job_id = $2 AND j.server_id = $3`,
      [input.executionId, input.jobId, input.authenticatedServerId],
    );
    if (!existing) {
      return { updated: false, stateChanged: false, retrying: false, expired: false };
    }
    if (
      existing.receipt_state === CRON_RECEIPT_STATES.CONFIRMED
      || existing.receipt_state === CRON_RECEIPT_STATES.UNCERTAIN
      || ['cancelled', 'error', 'skipped_busy', CRON_EXECUTION_STATUS_SKIPPED_OK, 'awaiting_retry', 'pending_dispatch', 'dispatching'].includes(existing.status)
    ) {
      return { updated: false, stateChanged: false, retrying: false, expired: false };
    }
    if (effectiveLedgerState === 'accepted') {
      const win = evaluateCronExecutionWindow({
        executionStatus: existing.status,
        receiptState: CRON_RECEIPT_STATES.ACCEPTED,
        detail: existing.detail,
        occurrenceMeta: existing.occurrence_meta,
        createdAt: Number(existing.created_at) || now,
        jobNextRunAt: existing.next_run_at,
        jobExpiresAt: existing.expires_at,
        jobCompletionPolicy: existing.completion_policy,
        now,
      });
      if (!win.active) {
        const expRes = await db.execute(
          `UPDATE cron_executions
              SET status = $1,
                  receipt_state = $2,
                  detail = $3,
                  claim_lease_expires_at = NULL
            WHERE id = $4 AND job_id = $5 AND status IN ('dispatched', 'sending') AND (receipt_state IS NULL OR receipt_state IN ('awaiting_receipt', 'accepted'))`,
          [win.terminalStatus, win.terminalReceiptState, win.terminalDetail, existing.id, input.jobId],
        );
        const updated = (expRes.changes ?? 0) > 0;
        const expired = updated && win.isFinalOccurrence
          ? await settleCronJobExpiryAfterExecution(db, input.authenticatedServerId, input.jobId, now)
          : false;
        if (updated) {
          await maybeAutoIngestCronReport(db, { serverId: input.authenticatedServerId, jobId: input.jobId, executionId: existing.id, status: win.terminalStatus, detail: win.terminalDetail, receiptState: win.terminalReceiptState, reportedAt: now });
        }
        return { updated, stateChanged: updated || expired, retrying: false, expired };
      }
      const meta = parseCronOccurrenceMeta(existing.occurrence_meta, existing.detail);
      const updatedMeta = JSON.stringify({ ...meta, dispatchedAttemptAt: meta.dispatchedAttemptAt ?? now });
      const acceptedLease = win.effectiveDeadline !== null
        ? Math.min(now + CRON_ACCEPTED_WAIT_LEASE_MS, win.effectiveDeadline)
        : now + CRON_ACCEPTED_WAIT_LEASE_MS;
      const res = await db.execute(
        `UPDATE cron_executions
            SET receipt_state = $1,
                claim_lease_expires_at = $2,
                occurrence_meta = COALESCE($3::text, occurrence_meta)
          WHERE id = $4 AND job_id = $5 AND status IN ('dispatched', 'sending') AND (receipt_state IS NULL OR receipt_state = 'awaiting_receipt')`,
        [CRON_RECEIPT_STATES.ACCEPTED, acceptedLease, updatedMeta, existing.id, input.jobId],
      );
      return { updated: (res.changes ?? 0) > 0, stateChanged: (res.changes ?? 0) > 0, retrying: false, expired: false };
    }

    // ledgerState === 'delivered'
    const res = await db.execute(
      `UPDATE cron_executions
          SET status = 'dispatched',
              receipt_state = $1,
              detail = CASE WHEN detail IS NULL OR detail = 'late_catch_up' THEN $2::text ELSE detail END,
              claim_lease_expires_at = NULL
        WHERE id = $3 AND job_id = $4 AND status IN ('dispatched', 'sending') AND (receipt_state IS NULL OR receipt_state IN ('awaiting_receipt', 'accepted'))`,
      [CRON_RECEIPT_STATES.CONFIRMED, input.detail, existing.id, input.jobId],
    );
    const updated = (res.changes ?? 0) > 0;
    const expired = updated
      ? await settleCronJobExpiryAfterExecution(db, input.authenticatedServerId, input.jobId, now)
      : false;
    if (updated) {
      await maybeAutoIngestCronReport(db, { serverId: input.authenticatedServerId, jobId: input.jobId, executionId: existing.id, status: 'dispatched', detail: input.detail, receiptState: CRON_RECEIPT_STATES.CONFIRMED, reportedAt: now });
    }
    return { updated, stateChanged: updated || expired, retrying: false, expired };
  }

  if (input.status === 'skipped_busy' && hasQueryOne) {
    const job = await db.queryOne<{
      id: string;
      status: string;
      next_run_at: number | string | null;
      expires_at: number | string | null;
      completion_policy: string;
    }>(
      'SELECT id, status, next_run_at, expires_at, completion_policy FROM cron_jobs WHERE id = $1 AND server_id = $2',
      [input.jobId, input.authenticatedServerId],
    );

    if (job) {
      const execution = input.executionId
        ? await db.queryOne<{
            id: string;
            status: string;
            detail: string | null;
            created_at: number | string;
            trigger_kind: string | null;
            receipt_state: string | null;
            occurrence_meta: string | null;
          }>(
            `SELECT id, status, detail, created_at, trigger_kind, receipt_state, occurrence_meta
               FROM cron_executions
              WHERE id = $1
                AND job_id = $2`,
            [input.executionId, input.jobId],
          )
        : await db.queryOne<{
            id: string;
            status: string;
            detail: string | null;
            created_at: number | string;
            trigger_kind: string | null;
            receipt_state: string | null;
            occurrence_meta: string | null;
          }>(
            `SELECT id, status, detail, created_at, trigger_kind, receipt_state, occurrence_meta
               FROM cron_executions
              WHERE job_id = $1
                AND ${LEGACY_SENT_STATUS_PREDICATE}
                AND (receipt_state IS NULL OR receipt_state <> 'uncertain')
              ORDER BY created_at DESC
              LIMIT 1`,
            [input.jobId],
          );

      if (!execution) {
        return { updated: false, stateChanged: false, retrying: false, expired: false };
      }
      if (
        execution.receipt_state === CRON_RECEIPT_STATES.CONFIRMED
        || execution.receipt_state === CRON_RECEIPT_STATES.UNCERTAIN
        || ['pending_dispatch', 'dispatching', 'cancelled', 'awaiting_retry', 'error', 'skipped_busy', CRON_EXECUTION_STATUS_SKIPPED_OK].includes(execution.status)
      ) {
        return { updated: false, stateChanged: false, retrying: false, expired: false };
      }

      const occMeta = parseCronOccurrenceMeta(execution.occurrence_meta, execution.detail);
      const isLegacyAttempt = input.supportsRetryableBusy === false || occMeta.dispatchedWithoutLedgerV2 === true;
      if (isLegacyAttempt && occMeta.unconfirmedPriorSend === true) {
        // On legacy daemons without v2 durable ledger tracking, a prior unconfirmed send means
        // a late skipped_busy cannot safely justify ID rotation or blind retries. Keep the same
        // executionId on the bounded accepted -> uncertain safety path.
        const win = evaluateCronExecutionWindow({
          executionStatus: execution.status,
          receiptState: CRON_RECEIPT_STATES.ACCEPTED,
          detail: execution.detail,
          occurrenceMeta: execution.occurrence_meta,
          createdAt: Number(execution.created_at) || now,
          jobNextRunAt: job.next_run_at,
          jobExpiresAt: job.expires_at,
          jobCompletionPolicy: job.completion_policy,
          now,
        });
        if (!win.active) {
          const errRes = await db.execute(
            `UPDATE cron_executions
                SET status = 'error',
                    receipt_state = $1,
                    detail = $2,
                    claim_lease_expires_at = NULL
              WHERE id = $3
                AND job_id = $4
                AND status NOT IN ('pending_dispatch', 'dispatching', 'cancelled', 'awaiting_retry', 'error', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}')
                AND (receipt_state IS NULL OR receipt_state NOT IN ('confirmed', 'uncertain'))`,
            [
              CRON_RECEIPT_STATES.UNCERTAIN,
              'Cron late skipped_busy arrived after unconfirmed resend (receipt_uncertain)',
              execution.id,
              input.jobId,
            ],
          );
          const updated = (errRes.changes ?? 0) > 0;
          const expired = win.isFinalOccurrence
            ? await settleCronJobExpiryAfterExecution(db, input.authenticatedServerId, input.jobId, now)
            : false;
          if (updated) {
            await maybeAutoIngestCronReport(db, { serverId: input.authenticatedServerId, jobId: input.jobId, executionId: execution.id, status: 'error', detail: 'Cron late skipped_busy arrived after unconfirmed resend (receipt_uncertain)', receiptState: CRON_RECEIPT_STATES.UNCERTAIN, reportedAt: now });
          }
          return { updated, stateChanged: updated || expired, retrying: false, expired };
        }
        const safeMeta = JSON.stringify({
          ...occMeta,
          skippedBusyExecutionId: null,
          lastSendConfirmedSkippedBusy: false,
          dispatchedAttemptAt: occMeta.dispatchedAttemptAt ?? now,
          lastBusyDetail: input.detail,
        });
        const acceptedLease = win.effectiveDeadline !== null
          ? Math.min(now + CRON_ACCEPTED_WAIT_LEASE_MS, win.effectiveDeadline)
          : now + CRON_ACCEPTED_WAIT_LEASE_MS;
        const safeRes = await db.execute(
          `UPDATE cron_executions
              SET status = 'dispatched',
                  receipt_state = $1,
                  occurrence_meta = $2,
                  claim_lease_expires_at = $3
            WHERE id = $4
              AND job_id = $5
              AND status NOT IN ('pending_dispatch', 'dispatching', 'cancelled', 'awaiting_retry', 'error', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}')
              AND (receipt_state IS NULL OR receipt_state NOT IN ('confirmed', 'uncertain'))`,
          [CRON_RECEIPT_STATES.ACCEPTED, safeMeta, acceptedLease, execution.id, input.jobId],
        );
        const changed = (safeRes.changes ?? 0) > 0;
        return { updated: changed, stateChanged: changed, retrying: false, expired: false };
      }
      const isScheduled = execution.trigger_kind === 'scheduled'
        || (execution.trigger_kind == null && occMeta.triggerKind !== 'manual' && occMeta.manual !== true);
      const finalOccurrence = typeof occMeta.isFinalOccurrence === 'boolean'
        ? occMeta.isFinalOccurrence
        : isCronFinalOccurrence(job);
      const effectivePolicy = occMeta.completionPolicy ?? normalizeCronCompletionPolicy(job.completion_policy);
      const isUntilComplete = effectivePolicy === CRON_COMPLETION_POLICY.UNTIL_COMPLETE;

      if (isScheduled && job.status === CRON_STATUS.ACTIVE && (finalOccurrence || isUntilComplete)) {
        const nextRetryCount = (typeof occMeta.retryCount === 'number' ? occMeta.retryCount : 0) + 1;
        const createdAt = Number(execution.created_at) || now;
        const baseDeadline = typeof occMeta.retryDeadline === 'number' && Number.isFinite(occMeta.retryDeadline)
          ? occMeta.retryDeadline
          : createdAt + CRON_BUSY_RETRY_MAX_WINDOW_MS;
        const occNextRun = occMeta.nextRunAt !== undefined
          ? occMeta.nextRunAt
          : (job.next_run_at != null ? Number(job.next_run_at) : null);
        const effectiveDeadline = !finalOccurrence && occNextRun != null && Number.isFinite(occNextRun)
          ? Math.min(baseDeadline, occNextRun)
          : baseDeadline;
        const nextRetryAt = now + computeCronBusyRetryDelayMs(nextRetryCount);

        if (now < effectiveDeadline && nextRetryAt < effectiveDeadline) {
          const allowLegacyBusyRotation = isLegacyAttempt && occMeta.unconfirmedPriorSend !== true;
          const nextMeta = JSON.stringify({
            ...occMeta,
            triggerKind: 'scheduled',
            isFinalOccurrence: finalOccurrence,
            completionPolicy: effectivePolicy,
            nextRunAt: occNextRun,
            retryCount: nextRetryCount,
            retryDeadline: effectiveDeadline,
            lastBusyDetail: input.detail,
            lastSendConfirmedSkippedBusy: true,
            skippedBusyExecutionId: allowLegacyBusyRotation ? execution.id : null,
            ...(input.supportsRetryableBusy === false ? { dispatchedWithoutLedgerV2: true } : {}),
          });
          const retryRes = await db.execute(
            `UPDATE cron_executions
                SET status = $1,
                    receipt_state = NULL,
                    detail = $2,
                    occurrence_meta = $3,
                    claim_lease_expires_at = $4
              WHERE id = $5
                AND job_id = $6
                AND status NOT IN ('pending_dispatch', 'dispatching', 'cancelled', 'awaiting_retry', 'error', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}')
                AND (receipt_state IS NULL OR receipt_state NOT IN ('confirmed', 'uncertain'))`,
            ['awaiting_retry', input.detail, nextMeta, nextRetryAt, execution.id, input.jobId],
          );
          const changed = (retryRes.changes ?? 0) > 0;
          return {
            updated: changed,
            stateChanged: changed,
            retrying: changed,
            expired: false,
          };
        }
      }

      // Non-final recurring job or retry window exhausted -> immediate skipped_busy terminal for this execution.
      const skipRes = await db.execute(
        `UPDATE cron_executions
            SET status = 'skipped_busy',
                receipt_state = NULL,
                detail = $1,
                claim_lease_expires_at = NULL
          WHERE id = $2
            AND job_id = $3
            AND status NOT IN ('pending_dispatch', 'dispatching', 'cancelled', 'awaiting_retry', 'error', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}')
            AND (receipt_state IS NULL OR receipt_state NOT IN ('confirmed', 'uncertain'))`,
        [input.detail, execution.id, input.jobId],
      );
      const updated = (skipRes.changes ?? 0) > 0;
      const expired = await settleCronJobExpiryAfterExecution(db, input.authenticatedServerId, input.jobId, now);
      return { updated, stateChanged: updated || expired, retrying: false, expired };
    }
  }

  const update = buildCronExecutionResultUpdate(input);
  if (!update) {
    return { updated: false, stateChanged: false, retrying: false, expired: false };
  }
  let updated = false;
  let updatedExecutionId: string | null = input.executionId ?? null;
  if (!input.executionId && input.status && hasQueryOne) {
    const row = await db.queryOne<{ id: string }>(`${update.sql} RETURNING id`, update.params);
    if (row?.id) {
      updated = true;
      updatedExecutionId = row.id;
    }
  } else {
    const execRes = await db.execute(update.sql, update.params);
    updated = (execRes.changes ?? 0) > 0;
  }
  let expired = false;
  if (updated || input.status !== undefined) {
    if (updated) {
      if (input.executionId) {
        await db.execute(
          `UPDATE cron_executions
              SET receipt_state = $1,
                  claim_lease_expires_at = NULL
            WHERE id = $2
              AND job_id = $3
              AND status NOT IN ('pending_dispatch', 'dispatching', 'sending', 'awaiting_retry')
              AND (receipt_state IS NULL OR receipt_state <> 'uncertain')`,
          [CRON_RECEIPT_STATES.CONFIRMED, input.executionId, input.jobId],
        ).catch(() => {});
      } else {
        await db.execute(
          `UPDATE cron_executions
              SET receipt_state = $1,
                  claim_lease_expires_at = NULL
            WHERE id = (
              SELECT id FROM cron_executions
               WHERE job_id = $2
                 AND status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy', '${CRON_EXECUTION_STATUS_SKIPPED_OK}')
                 AND (receipt_state IS NULL OR receipt_state <> 'uncertain')
               ORDER BY created_at DESC
               LIMIT 1
            )`,
          [CRON_RECEIPT_STATES.CONFIRMED, input.jobId],
        ).catch(() => {});
      }
    }
    expired = await settleCronJobExpiryAfterExecution(db, input.authenticatedServerId, input.jobId, now);
    if (updated && updatedExecutionId && input.status) {
      await maybeAutoIngestCronReport(db, { serverId: input.authenticatedServerId, jobId: input.jobId, executionId: updatedExecutionId, status: input.status, detail: input.detail, receiptState: CRON_RECEIPT_STATES.CONFIRMED, reportedAt: now });
    }
  }
  return {
    updated,
    stateChanged: updated || expired,
    retrying: false,
    expired,
  };
}
