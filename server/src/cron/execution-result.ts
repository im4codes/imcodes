import type { Database } from '../db/client.js';
import {
  CRON_COMPLETION_POLICY,
  CRON_STATUS,
  normalizeCronCompletionPolicy,
} from '../../../shared/cron-types.js';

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

/** Maximum total busy-retry window for a single deferred occurrence (24 hours). */
export const CRON_BUSY_RETRY_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Grace window after WS dispatch before an unacknowledged final occurrence past `expires_at`
 * is swept to `expired` (prevents older daemons or mid-turn disconnects from pinning jobs forever).
 */
export const CRON_DISPATCH_RECEIPT_GRACE_MS = 15 * 60 * 1000;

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

const OWN_JOB = 'job_id IN (SELECT id FROM cron_jobs WHERE server_id = $SERVER)';
const TARGETABLE_WITH_ID_PREDICATE = "status NOT IN ('pending_dispatch', 'dispatching', 'cancelled') AND status <> 'awaiting_retry'";
// Legacy job-only receipts (no executionId) must match only statuses that prove the execution
// actually left the server (excluding pre-send/local failures such as 'error': manual_dispatch_expired / share_revoked).
const LEGACY_SENT_STATUS_PREDICATE = "status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy')";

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
             SELECT id FROM cron_executions WHERE job_id = ${job} AND ${own} AND ${LEGACY_SENT_STATUS_PREDICATE} ORDER BY created_at DESC LIMIT 1
           ) AND ${LEGACY_SENT_STATUS_PREDICATE}`,
    params,
  };
}

/**
 * Mark an active cron job `expired` once its final permitted occurrence has passed (`next_run_at > expires_at`)
 * AND no pending/retrying outbox executions remain for it.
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
             AND e.status IN ('pending_dispatch', 'dispatching', 'sending', 'awaiting_retry')
        )`,
    [CRON_STATUS.EXPIRED, now, jobId, authenticatedServerId, CRON_STATUS.ACTIVE],
  ).catch(() => ({ changes: 0 }));
  return (res.changes ?? 0) > 0;
}

/**
 * Apply a daemon execution receipt (`cron.command_result` / `cron.p2p_linked`), deferring expiry
 * and scheduling a bounded `awaiting_retry` when `skipped_busy` hits:
 *  - a final/one-shot occurrence (`expires_at` set and `next_run_at == null || next_run_at > expires_at`), or
 *  - an `until_complete` scheduled job (retried until delivered, superseded by next due run, or 24h cap).
 * Non-final `recurring` jobs keep immediate `skipped_busy` behavior without backlog retries.
 */
export async function applyCronExecutionResult(
  db: Database,
  input: {
    authenticatedServerId: string;
    jobId: string;
    executionId?: string;
    status?: string;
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

  if (input.status === 'skipped_busy' && typeof (db as { queryOne?: unknown })?.queryOne === 'function') {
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
          }>(
            `SELECT id, status, detail, created_at, trigger_kind
               FROM cron_executions
              WHERE id = $1
                AND job_id = $2
                AND ${TARGETABLE_WITH_ID_PREDICATE}`,
            [input.executionId, input.jobId],
          )
        : await db.queryOne<{
            id: string;
            status: string;
            detail: string | null;
            created_at: number | string;
            trigger_kind: string | null;
          }>(
            `SELECT id, status, detail, created_at, trigger_kind
               FROM cron_executions
              WHERE job_id = $1
                AND ${LEGACY_SENT_STATUS_PREDICATE}
              ORDER BY created_at DESC
              LIMIT 1`,
            [input.jobId],
          );

      if (!execution) {
        return { updated: false, stateChanged: false, retrying: false, expired: false };
      }

      const existingDetail = parseCronOutboxDetail(execution.detail);
      const isScheduled = execution.trigger_kind === 'scheduled'
        || (execution.trigger_kind == null && existingDetail.triggerKind !== 'manual' && existingDetail.manual !== true);
      const finalOccurrence = isCronFinalOccurrence(job);
      const isUntilComplete = normalizeCronCompletionPolicy(job.completion_policy) === CRON_COMPLETION_POLICY.UNTIL_COMPLETE;

      if (isScheduled && job.status === CRON_STATUS.ACTIVE && (finalOccurrence || isUntilComplete)) {
        const nextRetryCount = (typeof existingDetail.retryCount === 'number' ? existingDetail.retryCount : 0) + 1;
        const createdAt = Number(execution.created_at) || now;
        const baseDeadline = typeof existingDetail.retryDeadline === 'number'
          ? existingDetail.retryDeadline
          : createdAt + CRON_BUSY_RETRY_MAX_WINDOW_MS;
        const nextRunAt = job.next_run_at != null ? Number(job.next_run_at) : null;
        const effectiveDeadline = !finalOccurrence && nextRunAt != null && Number.isFinite(nextRunAt)
          ? Math.min(baseDeadline, nextRunAt)
          : baseDeadline;
        const nextRetryAt = now + computeCronBusyRetryDelayMs(nextRetryCount);

        if (now < effectiveDeadline && nextRetryAt < effectiveDeadline) {
          const retryDetail = JSON.stringify({
            ...existingDetail,
            triggerKind: 'scheduled',
            retryCount: nextRetryCount,
            retryDeadline: effectiveDeadline,
            lastBusyDetail: input.detail,
          });
          const retryRes = await db.execute(
            `UPDATE cron_executions
                SET status = $1,
                    detail = $2,
                    claim_lease_expires_at = $3
              WHERE id = $4
                AND job_id = $5
                AND ${TARGETABLE_WITH_ID_PREDICATE}`,
            ['awaiting_retry', retryDetail, nextRetryAt, execution.id, input.jobId],
          );
          return {
            updated: (retryRes.changes ?? 0) > 0,
            stateChanged: (retryRes.changes ?? 0) > 0,
            retrying: (retryRes.changes ?? 0) > 0,
            expired: false,
          };
        }
      }
    }
  }

  const update = buildCronExecutionResultUpdate(input);
  if (!update) {
    return { updated: false, stateChanged: false, retrying: false, expired: false };
  }
  const execRes = await db.execute(update.sql, update.params);
  const updated = (execRes.changes ?? 0) > 0;
  let expired = false;
  if (updated || input.status !== undefined) {
    if (input.executionId && updated) {
      await db.execute(
        'UPDATE cron_executions SET claim_lease_expires_at = NULL WHERE id = $1 AND job_id = $2 AND status NOT IN ($3, $4, $5, $6)',
        [input.executionId, input.jobId, ...CRON_PENDING_EXECUTION_STATUSES],
      ).catch(() => {});
    }
    expired = await settleCronJobExpiryAfterExecution(db, input.authenticatedServerId, input.jobId, now);
  }
  return {
    updated,
    stateChanged: updated || expired,
    retrying: false,
    expired,
  };
}
