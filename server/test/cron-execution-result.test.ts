/**
 * tsk_854675e1e2: `cron.command_result` carried a job id / execution id chosen by the daemon and the UPDATE keyed on it alone, so a
 * daemon of another user who knew an execution id (the cron routes list them to share participants) could overwrite its detail, or
 * set `pending_dispatch` and make the dispatcher run the victim's action again.
 */
import { describe, expect, it } from 'vitest';
import {
  CRON_BUSY_RETRY_MAX_WINDOW_MS,
  applyCronExecutionResult,
  buildCronExecutionResultUpdate,
  computeCronBusyRetryDelayMs,
} from '../src/cron/execution-result.js';
import type { Database } from '../src/db/client.js';

describe('buildCronExecutionResultUpdate', () => {
  it('binds every statement to the jobs of the authenticated server and protects outbox/cancelled states', () => {
    const withExecution = buildCronExecutionResultUpdate({ authenticatedServerId: 'srv-A', jobId: 'job-1', executionId: 'exec-1', status: 'error', detail: 'd' })!;
    expect(withExecution.sql).toContain('job_id IN (SELECT id FROM cron_jobs WHERE server_id = $3)');
    expect(withExecution.sql).toContain("status NOT IN ('pending_dispatch', 'dispatching', 'cancelled')");
    expect(withExecution.params).toContain('srv-A');
    expect(withExecution.params).toEqual(['d', 'error', 'srv-A', 'exec-1', 'job-1']);

    const latest = buildCronExecutionResultUpdate({ authenticatedServerId: 'srv-A', jobId: 'job-1', detail: 'd' })!;
    expect(latest.sql).toContain('cron_jobs WHERE server_id = $2');
    expect(latest.sql).toContain('job_id = $3');
    expect(latest.sql).toContain("status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy')");
    expect(latest.sql).not.toContain("'error'");
    expect(latest.params).toEqual(['d', 'srv-A', 'job-1']);
  });

  it('never lets a daemon set the dispatcher\'s own states (pending_dispatch re-runs the job)', () => {
    for (const status of ['pending_dispatch', 'dispatching', 'sending', 'awaiting_retry']) {
      expect(buildCronExecutionResultUpdate({ authenticatedServerId: 'srv-A', jobId: 'j', executionId: 'e', status, detail: 'd' })).toBeNull();
    }
    expect(buildCronExecutionResultUpdate({ authenticatedServerId: 'srv-A', jobId: 'j', executionId: 'e', status: 'skipped_busy', detail: 'd' })).not.toBeNull();
  });

  it('writes nothing without an authenticated server or a job', () => {
    expect(buildCronExecutionResultUpdate({ authenticatedServerId: '', jobId: 'j', detail: 'd' })).toBeNull();
    expect(buildCronExecutionResultUpdate({ authenticatedServerId: 's', jobId: '', detail: 'd' })).toBeNull();
  });

  it('legacy job-only SQL never targets newer never-sent error rows such as manual_dispatch_expired', () => {
    const execs = [
      { id: 'exec-a', job_id: 'job-1', server_id: 'srv-A', status: 'dispatched', detail: null as string | null, created_at: 1000 },
      { id: 'exec-b', job_id: 'job-1', server_id: 'srv-A', status: 'error', detail: 'manual_dispatch_expired', created_at: 2000 },
    ];
    const q = buildCronExecutionResultUpdate({ authenticatedServerId: 'srv-A', jobId: 'job-1', detail: 'p2p:disc-a' })!;
    expect(q.sql).toContain("status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy')");
    // Simulate exact predicate from LEGACY_SENT_STATUS_PREDICATE:
    const legacyEligible = new Set(['dispatched', 'manual_trigger', 'partial', 'skipped_busy']);
    const picked = execs
      .filter((e) => e.job_id === q.params[2] && e.server_id === q.params[1] && legacyEligible.has(e.status))
      .sort((x, y) => y.created_at - x.created_at)[0];
    expect(picked?.id).toBe('exec-a');
    picked!.detail = String(q.params[0]);
    expect(execs[0]!.detail).toBe('p2p:disc-a');
    expect(execs[1]!.detail).toBe('manual_dispatch_expired');
  });

  it('bounds awaiting_retry by next_run_at for until_complete jobs and settles terminal error to expired on final occurrences', async () => {
    const baseNow = 1_700_000_000_000;
    const job = {
      id: 'job-uc',
      server_id: 'srv-A',
      status: 'active',
      next_run_at: baseNow + 120_000,
      expires_at: null as number | null,
      completion_policy: 'until_complete',
    };
    const exec = {
      id: 'exec-uc',
      job_id: 'job-uc',
      status: 'dispatched',
      detail: JSON.stringify({ triggerKind: 'scheduled' }) as string | null,
      created_at: baseNow,
      claim_lease_expires_at: null as number | null,
      trigger_kind: 'scheduled',
    };
    const mockDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: async <T = unknown>(sql: string) => {
        if (sql.includes('FROM cron_jobs')) return job as T;
        if (sql.includes('FROM cron_executions')) return exec as T;
        return null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('UPDATE cron_executions') && sql.includes('SET status = $1')) {
          if (exec.status === 'awaiting_retry') return { changes: 0 };
          exec.status = String(params[0]);
          exec.detail = params[1] as string | null;
          exec.claim_lease_expires_at = Number(params[2]);
          return { changes: 1 };
        }
        if (sql.includes('UPDATE cron_executions SET detail = $1')) {
          exec.detail = String(params[0]);
          if (sql.includes(', status = $2')) exec.status = String(params[1]);
          return { changes: 1 };
        }
        if (sql.includes('UPDATE cron_jobs') && sql.includes('SET status = $1')) {
          if (job.expires_at !== null && (job.next_run_at === null || job.next_run_at > job.expires_at)) {
            job.status = String(params[0]);
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        return { changes: 1 };
      },
    } as unknown as Database;

    const retryOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-uc',
      executionId: 'exec-uc',
      status: 'skipped_busy',
      detail: 'session busy',
      now: baseNow + 1000,
    });
    expect(retryOutcome).toEqual({ updated: true, stateChanged: true, retrying: true, expired: false });
    expect(exec.status).toBe('awaiting_retry');
    expect(exec.claim_lease_expires_at).toBe(baseNow + 1000 + computeCronBusyRetryDelayMs(1));
    expect(JSON.parse(exec.detail!).retryDeadline).toBe(baseNow + 120_000);

    // Once past next_run_at, skipped_busy does not schedule another retry backlog
    exec.status = 'dispatched';
    const exhaustedOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-uc',
      executionId: 'exec-uc',
      status: 'skipped_busy',
      detail: 'still busy',
      now: baseNow + 125_000,
    });
    expect(exhaustedOutcome.retrying).toBe(false);
    expect(exec.status).toBe('skipped_busy');

    // Final occurrence permanent error marks job expired
    job.expires_at = baseNow + 50_000;
    job.next_run_at = baseNow + 200_000;
    exec.status = 'dispatched';
    const errOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-uc',
      executionId: 'exec-uc',
      status: 'error',
      detail: 'Cron target session not found: gone',
      now: baseNow + 60_000,
    });
    expect(errOutcome.expired).toBe(true);
    expect(job.status).toBe('expired');
    expect(CRON_BUSY_RETRY_MAX_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
  });
});
