/**
 * Schema-safe v1 Enterprise fail-closed cron scope gate.
 *
 * Refuses creating, enabling/updating, dispatching, or executing local daemon cron actions
 * (`command`, `send`, `p2p`) for managed enterprise users (`managed_enterprise_id IS NOT NULL`)
 * and enterprise shared daemons, without assuming enterprise DB columns exist on standalone
 * public deployments.
 */
import type { Database } from '../db/client.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR, CRON_STATUS } from '../../../shared/cron-types.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../../shared/imcodes-send.js';

export interface EnterpriseCronGateCheckInput {
  actorUserId?: string | null;
  jobOwnerUserId?: string | null;
  creatorUserId?: string | null;
  serverId?: string | null;
}

const ENTERPRISE_OWNED_JOB_SQL = `(
  EXISTS (SELECT 1 FROM users u WHERE u.id = cron_jobs.user_id AND u.managed_enterprise_id IS NOT NULL)
  OR EXISTS (
    SELECT 1 FROM servers s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = cron_jobs.server_id AND u.managed_enterprise_id IS NOT NULL
  )
  OR EXISTS (
    SELECT 1 FROM cron_job_provenance p
    JOIN users u ON u.id = p.creator_user_id
    WHERE p.job_id = cron_jobs.id AND u.managed_enterprise_id IS NOT NULL
  )
)`;

/** Returns true only when `users.managed_enterprise_id` exists in the visible PostgreSQL schema. */
export async function hasUsersManagedEnterpriseIdColumn(db: Database): Promise<boolean> {
  if (typeof (db as { queryOne?: unknown })?.queryOne !== 'function') return false;
  const row = await db.queryOne<{ present?: unknown; exists?: unknown }>(
    `SELECT 1 AS present
       FROM information_schema.columns
      WHERE table_schema = ANY(current_schemas(false))
        AND table_name = 'users'
        AND column_name = 'managed_enterprise_id'
      LIMIT 1`,
  ).catch(() => null);
  return Boolean(row && (row.present || row.exists));
}

/** Check whether a single user is enterprise-managed via plugin or schema-guarded DB lookup. */
export async function isUserEnterpriseManaged(
  db: Database,
  userId: string | null | undefined,
  hasColumn?: boolean,
): Promise<boolean> {
  if (!userId || userId === IMCODES_EXTERNAL_CLI_SENDER) return false;
  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.getUserEnterpriseInfo) {
    const info = await plugin.getUserEnterpriseInfo(db, userId);
    if (info) return true;
  }
  const columnPresent = hasColumn ?? await hasUsersManagedEnterpriseIdColumn(db);
  if (!columnPresent || typeof (db as { queryOne?: unknown })?.queryOne !== 'function') {
    return false;
  }
  const row = await db.queryOne<{ managed_enterprise_id?: string | null }>(
    'SELECT managed_enterprise_id FROM users WHERE id = $1',
    [userId],
  );
  return Boolean(row?.managed_enterprise_id);
}

/**
 * Evaluate whether cron creation/mutation/dispatch must be refused fail-closed for
 * enterprise managed accounts or enterprise shared daemons.
 */
export async function checkEnterpriseCronBlocked(
  db: Database,
  input: EnterpriseCronGateCheckInput,
): Promise<{ blocked: boolean; hasColumn: boolean }> {
  const hasColumn = await hasUsersManagedEnterpriseIdColumn(db);
  const plugin = getLoadedEnterpriseServerPlugin();
  const hasQueryOne = typeof (db as { queryOne?: unknown })?.queryOne === 'function';

  // Fast exit when neither enterprise plugin nor enterprise users column is active.
  if (!plugin?.getUserEnterpriseInfo && !hasColumn) {
    return { blocked: false, hasColumn };
  }

  const candidateUsers = new Set<string>();
  for (const id of [input.actorUserId, input.jobOwnerUserId, input.creatorUserId]) {
    if (typeof id === 'string' && id && id !== IMCODES_EXTERNAL_CLI_SENDER) {
      candidateUsers.add(id);
    }
  }

  if (input.serverId && hasQueryOne) {
    const srv = await db.queryOne<{ user_id?: string | null }>(
      'SELECT user_id FROM servers WHERE id = $1',
      [input.serverId],
    );
    if (typeof srv?.user_id === 'string' && srv.user_id) {
      candidateUsers.add(srv.user_id);
    }
  }

  for (const userId of candidateUsers) {
    if (await isUserEnterpriseManaged(db, userId, hasColumn)) {
      return { blocked: true, hasColumn };
    }
  }
  return { blocked: false, hasColumn };
}

/**
 * Pause an enterprise cron job and cancel all queued/in-flight outbox executions.
 */
export async function pauseEnterpriseJobAndCancelExecutions(
  db: Database,
  jobId: string,
  now = Date.now(),
): Promise<void> {
  await db.execute(
    'UPDATE cron_jobs SET status = $1, updated_at = $2 WHERE id = $3 AND status = $4',
    [CRON_STATUS.PAUSED, now, jobId, CRON_STATUS.ACTIVE],
  ).catch(() => {});
  await db.execute(
    `UPDATE cron_executions
        SET status = $1,
            detail = $2,
            claim_lease_expires_at = NULL
      WHERE job_id = $3
        AND status IN ($4, $5, $6, $7)`,
    [
      'cancelled',
      CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
      jobId,
      'pending_dispatch',
      'dispatching',
      'sending',
      'awaiting_retry',
    ],
  ).catch(() => {});
}

/**
 * Auto-pause historical active enterprise/shared cron jobs and cancel their queued
 * outbox executions before claiming/recovering dispatches. Safe no-op when
 * `users.managed_enterprise_id` does not exist on standalone public databases.
 */
export async function autoPauseEnterpriseCronJobs(
  db: Database,
  now = Date.now(),
): Promise<void> {
  const hasColumn = await hasUsersManagedEnterpriseIdColumn(db);
  if (!hasColumn) return;

  const cancelExecSql = `UPDATE cron_executions
     SET status = $1,
         detail = $2,
         claim_lease_expires_at = NULL
   WHERE status IN ($3, $4, $5, $6)
     AND EXISTS (
       SELECT 1 FROM cron_jobs
        WHERE cron_jobs.id = cron_executions.job_id
          AND ${ENTERPRISE_OWNED_JOB_SQL}
     )`;
  const pauseJobsSql = `UPDATE cron_jobs
     SET status = $1,
         updated_at = $2
   WHERE status = $3
     AND ${ENTERPRISE_OWNED_JOB_SQL}`;

  const txFn = (db as Database & { transaction?: <T>(fn: (tx: Database) => Promise<T>) => Promise<T> }).transaction;
  if (typeof txFn === 'function') {
    await txFn.call(db, async (tx) => {
      await tx.execute(cancelExecSql, [
        'cancelled',
        CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
        'pending_dispatch',
        'dispatching',
        'sending',
        'awaiting_retry',
      ]);
      await tx.execute(pauseJobsSql, [CRON_STATUS.PAUSED, now, CRON_STATUS.ACTIVE]);
    });
    return;
  }

  await db.execute(cancelExecSql, [
    'cancelled',
    CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
    'pending_dispatch',
    'dispatching',
    'sending',
    'awaiting_retry',
  ]);
  await db.execute(pauseJobsSql, [CRON_STATUS.PAUSED, now, CRON_STATUS.ACTIVE]);
}
