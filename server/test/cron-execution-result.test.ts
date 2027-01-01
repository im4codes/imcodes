/**
 * tsk_854675e1e2: `cron.command_result` carried a job id / execution id chosen by the daemon and the UPDATE keyed on it alone, so a
 * daemon of another user who knew an execution id (the cron routes list them to share participants) could overwrite its detail, or
 * set `pending_dispatch` and make the dispatcher run the victim's action again.
 */
import { describe, expect, it } from 'vitest';
import {
  CRON_BUSY_RETRY_MAX_WINDOW_MS,
  LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL,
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
    expect(latest.sql).toContain("status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy', 'skipped_ok')");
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
    expect(q.sql).toContain("status IN ('dispatched', 'manual_trigger', 'partial', 'skipped_busy', 'skipped_ok')");
    // Simulate exact predicate from LEGACY_SENT_STATUS_PREDICATE:
    const legacyEligible = new Set(['dispatched', 'manual_trigger', 'partial', 'skipped_busy', 'skipped_ok']);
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
      occurrence_meta: null as string | null,
      receipt_state: 'awaiting_receipt' as string | null,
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
        if (sql.includes("SET status = 'skipped_busy'")) {
          exec.status = 'skipped_busy';
          exec.receipt_state = null;
          exec.detail = String(params[0]);
          exec.claim_lease_expires_at = null;
          return { changes: 1 };
        }
        if (sql.includes('UPDATE cron_executions') && sql.includes('SET status = $1')) {
          if (exec.status === 'awaiting_retry') return { changes: 0 };
          exec.status = String(params[0]);
          exec.receipt_state = null;
          exec.detail = params[1] as string | null;
          exec.occurrence_meta = params[2] as string | null;
          exec.claim_lease_expires_at = Number(params[3]);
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
    expect(exec.detail).toBe('session busy');
    expect(exec.claim_lease_expires_at).toBe(baseNow + 1000 + computeCronBusyRetryDelayMs(1));
    expect(JSON.parse(exec.occurrence_meta!).retryDeadline).toBe(baseNow + 120_000);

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

  it('escalates retryCount in occurrence_meta across busy retries and stops once occurrence_meta classifies non-final recurring', async () => {
    const baseNow = 1_700_000_000_000;
    const job = {
      id: 'job-meta',
      server_id: 'srv-A',
      status: 'active',
      // Live job.next_run_at is already past expires_at (a later occurrence was claimed)
      next_run_at: baseNow + 900_000,
      expires_at: baseNow + 300_000,
      completion_policy: 'recurring',
    };
    const occ1Exec = {
      id: 'exec-occ1',
      job_id: 'job-meta',
      status: 'dispatched',
      detail: null as string | null,
      created_at: baseNow,
      trigger_kind: 'scheduled',
      receipt_state: 'awaiting_receipt',
      occurrence_meta: JSON.stringify({
        triggerKind: 'scheduled',
        nextRunAt: baseNow + 60_000,
        expiresAt: baseNow + 300_000,
        isFinalOccurrence: false,
        completionPolicy: 'recurring',
        retryCount: 0,
        retryDeadline: null,
      }),
    };
    const ucExec = {
      id: 'exec-uc-multi',
      job_id: 'job-uc-multi',
      status: 'dispatched',
      detail: null as string | null,
      created_at: baseNow,
      trigger_kind: 'scheduled',
      receipt_state: 'awaiting_receipt',
      occurrence_meta: JSON.stringify({
        triggerKind: 'scheduled',
        nextRunAt: baseNow + 600_000,
        expiresAt: null,
        isFinalOccurrence: false,
        completionPolicy: 'until_complete',
        retryCount: 5,
        retryDeadline: baseNow + 600_000,
      }),
    };
    const ucJob = {
      id: 'job-uc-multi',
      server_id: 'srv-A',
      status: 'active',
      next_run_at: baseNow + 600_000,
      expires_at: null,
      completion_policy: 'until_complete',
    };
    const execs = new Map<string, typeof occ1Exec>([
      ['exec-occ1', occ1Exec],
      ['exec-uc-multi', ucExec],
    ]);
    const jobsMap = new Map<string, typeof job>([
      ['job-meta', job],
      ['job-uc-multi', ucJob],
    ]);

    const mockDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM cron_jobs')) return (jobsMap.get(String(params[0])) ?? null) as T;
        if (sql.includes('FROM cron_executions')) return (execs.get(String(params[0])) ?? null) as T;
        return null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SET status = 'skipped_busy'")) {
          const e = execs.get(String(params[1]));
          if (!e) return { changes: 0 };
          e.status = 'skipped_busy';
          e.receipt_state = null as unknown as string;
          e.detail = String(params[0]);
          return { changes: 1 };
        }
        if (sql.includes('SET status = $1')) {
          const e = execs.get(String(params[4]));
          if (!e) return { changes: 0 };
          e.status = String(params[0]);
          e.detail = String(params[1]);
          e.occurrence_meta = String(params[2]);
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    } as unknown as Database;

    // 1. Old non-final recurring occurrence must NOT misclassify as final even though live job.next_run_at > expires_at
    const oldRecOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-meta',
      executionId: 'exec-occ1',
      status: 'skipped_busy',
      detail: 'old recurring busy',
      now: baseNow + 10_000,
    });
    expect(oldRecOutcome.retrying).toBe(false);
    expect(occ1Exec.status).toBe('skipped_busy');

    // 2. until_complete increments retryCount 5 -> 6 and uses 55s backoff
    const ucOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-uc-multi',
      executionId: 'exec-uc-multi',
      status: 'skipped_busy',
      detail: 'still busy 6',
      now: baseNow + 100_000,
    });
    expect(ucOutcome.retrying).toBe(true);
    expect(JSON.parse(ucExec.occurrence_meta!).retryCount).toBe(6);
    expect(computeCronBusyRetryDelayMs(6)).toBe(55_000);
  });

  it('treats legacy duplicate-accepted receipts without ledgerState as unconfirmed accepted (never confirmed/expired), while normal legacy receipts confirm', async () => {
    const baseNow = 1_700_000_000_000;
    const jobDup = {
      id: 'job-leg-dup',
      server_id: 'srv-A',
      status: 'active',
      next_run_at: baseNow + 3_600_000,
      expires_at: baseNow + 60_000,
      completion_policy: 'until_complete',
    };
    const jobReal = {
      id: 'job-leg-real',
      server_id: 'srv-A',
      status: 'active',
      next_run_at: baseNow + 3_600_000,
      expires_at: baseNow + 60_000,
      completion_policy: 'until_complete',
    };
    const execDup = {
      id: 'exec-leg-dup',
      job_id: 'job-leg-dup',
      status: 'dispatched',
      detail: null as string | null,
      receipt_state: 'awaiting_receipt' as string | null,
      claim_lease_expires_at: baseNow + 60_000 as number | null,
      created_at: baseNow,
      trigger_kind: 'scheduled',
      occurrence_meta: JSON.stringify({
        triggerKind: 'scheduled',
        nextRunAt: baseNow + 3_600_000,
        expiresAt: baseNow + 60_000,
        isFinalOccurrence: true,
        completionPolicy: 'until_complete',
        dispatchedAttemptAt: baseNow,
        retryDeadline: baseNow + 86_400_000,
      }),
    };
    const execReal = {
      ...execDup,
      id: 'exec-leg-real',
      job_id: 'job-leg-real',
    };
    const jobs = new Map([
      [jobDup.id, jobDup],
      [jobReal.id, jobReal],
    ]);
    const execs = new Map([
      [execDup.id, execDup],
      [execReal.id, execReal],
    ]);
    const mockDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM cron_executions e') && sql.includes('JOIN cron_jobs j')) {
          const e = execs.get(String(params[0]));
          const j = e ? jobs.get(e.job_id) : null;
          if (!e || !j || e.job_id !== String(params[1]) || j.server_id !== String(params[2])) return null;
          return { ...e, next_run_at: j.next_run_at, expires_at: j.expires_at, completion_policy: j.completion_policy } as T;
        }
        if (sql.includes('FROM cron_jobs WHERE id = $1 AND server_id = $2')) {
          const j = jobs.get(String(params[0]));
          return (j && j.server_id === String(params[1]) ? j : null) as T;
        }
        if (sql.includes('SELECT 1 AS ok FROM cron_executions')) {
          const jid = String(params[0]);
          const hasPending = [...execs.values()].some((e) =>
            e.job_id === jid
            && (['pending_dispatch', 'dispatching', 'sending', 'awaiting_retry'].includes(e.status)
              || (e.status === 'dispatched' && (e.receipt_state === 'awaiting_receipt' || e.receipt_state === 'accepted')))
          );
          return (hasPending ? { ok: 1 } : null) as T;
        }
        return null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        const norm = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (norm.startsWith('update cron_executions set receipt_state = $1, claim_lease_expires_at = $2, occurrence_meta = coalesce')) {
          const e = execs.get(String(params[3]));
          if (!e || (e.receipt_state !== null && e.receipt_state !== 'awaiting_receipt')) return { changes: 0 };
          e.receipt_state = String(params[0]);
          e.claim_lease_expires_at = Number(params[1]);
          e.occurrence_meta = String(params[2]);
          return { changes: 1 };
        }
        if (norm.startsWith('update cron_executions set status = $1, receipt_state = $2, detail = $3')) {
          const e = execs.get(String(params[3]));
          if (!e) return { changes: 0 };
          e.status = String(params[0]);
          e.receipt_state = (params[1] as string | null) ?? null;
          e.detail = String(params[2]);
          e.claim_lease_expires_at = null;
          return { changes: 1 };
        }
        if (norm.startsWith('update cron_executions set detail = $1, status = $2')) {
          const e = execs.get(String(params[3]));
          if (!e) return { changes: 0 };
          e.detail = String(params[0]);
          e.status = String(params[1]);
          return { changes: 1 };
        }
        if (norm.startsWith('update cron_executions set receipt_state = $1, claim_lease_expires_at = null where id = $2')) {
          const e = execs.get(String(params[1]));
          if (!e) return { changes: 0 };
          e.receipt_state = String(params[0]);
          e.claim_lease_expires_at = null;
          return { changes: 1 };
        }
        if (norm.startsWith('update cron_jobs set status = $1')) {
          const j = jobs.get(String(params[2]));
          if (!j || j.server_id !== String(params[3]) || j.status !== String(params[4])) return { changes: 0 };
          const hasPending = [...execs.values()].some((e) =>
            e.job_id === j.id
            && (['pending_dispatch', 'dispatching', 'sending', 'awaiting_retry'].includes(e.status)
              || (e.status === 'dispatched' && (e.receipt_state === 'awaiting_receipt' || e.receipt_state === 'accepted')))
          );
          if (hasPending) return { changes: 0 };
          j.status = String(params[0]);
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    } as unknown as Database;

    // 1. Legacy duplicate-accepted receipt (NO ledgerState) must set receipt_state='accepted' (NOT 'confirmed'), keep job active
    const dupOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: jobDup.id,
      executionId: execDup.id,
      status: 'dispatched',
      detail: LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL,
      now: baseNow + 10_000,
    });
    expect(dupOutcome).toEqual({ updated: true, stateChanged: true, retrying: false, expired: false });
    expect(execDup.receipt_state).toBe('accepted');
    expect(execDup.status).toBe('dispatched');
    expect(jobDup.status).toBe('active');

    // Once the accepted wait window passes without confirmation, a replayed duplicate receipt moves cleanly to uncertain error + expires job
    const dupExpiredOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: jobDup.id,
      executionId: execDup.id,
      status: 'dispatched',
      detail: LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL,
      now: baseNow + 25 * 60_000,
    });
    expect(dupExpiredOutcome).toEqual({ updated: true, stateChanged: true, retrying: false, expired: true });
    expect(execDup.status).toBe('error');
    expect(execDup.receipt_state).toBe('uncertain');
    expect(jobDup.status).toBe('expired');

    // 2. Normal legacy real-delivery receipt (NO ledgerState) still confirms and expires the final job
    const realOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: jobReal.id,
      executionId: execReal.id,
      status: 'dispatched',
      detail: JSON.stringify({ dispatchId: 'd-leg-1', deliveries: [{ target: 'deck_a_w1', status: 'delivered' }] }),
      now: baseNow + 70_000,
    });
    expect(realOutcome).toEqual({ updated: true, stateChanged: true, retrying: false, expired: true });
    expect(execReal.status).toBe('dispatched');
    expect(execReal.receipt_state).toBe('confirmed');
    expect(jobReal.status).toBe('expired');
  });

  it('transitions accepted preCheck execution to terminal confirmed skipped_ok, settles expiry, and blocks late overwrites', async () => {
    const baseNow = 1_700_000_000_000;
    const job = {
      id: 'job-ok',
      server_id: 'srv-A',
      status: 'active',
      next_run_at: baseNow + 60_000,
      expires_at: baseNow + 30_000,
      completion_policy: 'recurring',
    };
    const exec = {
      id: 'exec-ok',
      job_id: 'job-ok',
      status: 'dispatched',
      detail: 'late_catch_up' as string | null,
      occurrence_meta: null as string | null,
      receipt_state: 'accepted' as string | null,
      created_at: baseNow,
      claim_lease_expires_at: baseNow + 20 * 60_000 as number | null,
      trigger_kind: 'scheduled',
    };
    const mockDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: async <T = unknown>(sql: string, params: unknown[]) => {
        if (sql.includes('FROM cron_jobs')) return job as T;
        if (sql.includes('FROM cron_executions')) {
          return (params[0] === exec.id && params[1] === exec.job_id ? exec : null) as T;
        }
        return null;
      },
      execute: async (sql: string, params: unknown[]) => {
        if (sql.startsWith('UPDATE cron_executions SET detail = $1, status = $2')) {
          if (exec.status === 'skipped_ok' || exec.receipt_state === 'uncertain') return { changes: 0 };
          exec.detail = String(params[0]);
          exec.status = String(params[1]);
          return { changes: 1 };
        }
        if (sql.includes('SET receipt_state = $1') && sql.includes('claim_lease_expires_at = NULL')) {
          exec.receipt_state = String(params[0]);
          exec.claim_lease_expires_at = null;
          return { changes: 1 };
        }
        if (sql.startsWith('UPDATE cron_jobs')) {
          job.status = String(params[0]);
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    } as unknown as Database;

    const okOutcome = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-ok',
      executionId: 'exec-ok',
      status: 'skipped_ok',
      ledgerState: 'delivered',
      detail: 'Check OK (exit=0, 12ms); alert suppressed',
      now: baseNow + 2_000,
    });
    expect(okOutcome).toEqual({ updated: true, stateChanged: true, retrying: false, expired: true });
    expect(exec.status).toBe('skipped_ok');
    expect(exec.receipt_state).toBe('confirmed');
    expect(exec.claim_lease_expires_at).toBeNull();
    expect(exec.detail).toBe('Check OK (exit=0, 12ms); alert suppressed');
    expect(job.status).toBe('expired');

    const lateDup = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-ok',
      executionId: 'exec-ok',
      status: 'dispatched',
      ledgerState: 'delivered',
      detail: 'late duplicate',
      now: baseNow + 5_000,
    });
    expect(lateDup).toEqual({ updated: false, stateChanged: false, retrying: false, expired: false });
    expect(exec.status).toBe('skipped_ok');
  });

  it('replaces JSON outbox detail with readable queued detail on delivered receipt and allows final assistant text overwrite', async () => {
    const baseNow = 1_700_000_000_000;
    const job = {
      id: 'job-q-detail',
      server_id: 'srv-A',
      status: 'active',
      completion_policy: 'recurring',
      next_run_at: baseNow + 3_600_000,
      expires_at: null,
    };
    const exec = {
      id: 'exec-q-detail',
      job_id: 'job-q-detail',
      status: 'dispatched',
      detail: JSON.stringify({ triggerKind: 'scheduled', claimedAt: baseNow }) as string | null,
      occurrence_meta: null as string | null,
      receipt_state: 'awaiting_receipt' as string | null,
      created_at: baseNow,
      claim_lease_expires_at: baseNow + 60_000 as number | null,
      trigger_kind: 'scheduled',
    };
    const mockDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: async <T = unknown>(sql: string, params: unknown[]) => {
        if (sql.includes('FROM cron_jobs')) return job as T;
        if (sql.includes('FROM cron_executions')) {
          return (params[0] === exec.id && params[1] === exec.job_id ? exec : null) as T;
        }
        return null;
      },
      execute: async (sql: string, params: unknown[]) => {
        if (sql.includes("receipt_state = $1") && sql.includes("detail LIKE '{%'")) {
          if (exec.detail === null || exec.detail === 'late_catch_up' || exec.detail.startsWith('{')) {
            exec.detail = String(params[1]);
          }
          exec.receipt_state = String(params[0]);
          exec.claim_lease_expires_at = null;
          return { changes: 1 };
        }
        if (sql.startsWith('UPDATE cron_executions SET detail = $1')) {
          exec.detail = String(params[0]);
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    } as unknown as Database;

    const queuedConfirm = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-q-detail',
      executionId: 'exec-q-detail',
      status: 'dispatched',
      ledgerState: 'delivered',
      detail: 'Queued for immediate delivery when deck_proj_brain becomes idle',
      now: baseNow + 1_000,
    });
    expect(queuedConfirm.updated).toBe(true);
    expect(exec.receipt_state).toBe('confirmed');
    expect(exec.claim_lease_expires_at).toBeNull();
    expect(exec.detail).toBe('Queued for immediate delivery when deck_proj_brain becomes idle');

    // Three hours later, when idle arrives and turn completes, final assistant text overwrites detail
    const finalResult = await applyCronExecutionResult(mockDb, {
      authenticatedServerId: 'srv-A',
      jobId: 'job-q-detail',
      executionId: 'exec-q-detail',
      detail: 'All checks green after waiting 3h',
      now: baseNow + 3 * 3_600_000,
    });
    expect(finalResult.updated).toBe(true);
    expect(exec.detail).toBe('All checks green after waiting 3h');
  });
});
