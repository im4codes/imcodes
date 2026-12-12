import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import {
  CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
  CRON_STATUS,
} from '../../shared/cron-types.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { signJwt } from '../src/security/crypto.js';

const JWT_KEY = 'test-signing-key-cron-outbox-32ch!';

const mockSendToDaemon = vi.fn();
const mockIsDaemonConnected = vi.fn(() => true);
const mockPublishResourceChanged = vi.fn();

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    publishResourceChanged: (...args: unknown[]) => mockPublishResourceChanged(...args),
    get: () => ({
      isDaemonConnected: mockIsDaemonConnected,
      sendToDaemon: mockSendToDaemon,
      hasDaemonCapability: () => false,
      daemonConnectionGeneration: () => 1,
    }),
  },
}));

vi.mock('../src/security/audit.js', () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

interface SimUser {
  id: string;
  status: string;
  managed_enterprise_id: string | null;
}

interface SimServer {
  id: string;
  user_id: string;
}

interface SimJob {
  id: string;
  server_id: string;
  user_id: string;
  name: string;
  cron_expr: string;
  project_name: string | null;
  target_role: string;
  target_session_name: string | null;
  action: string;
  timezone: string | null;
  status: string;
  last_run_at: number | null;
  next_run_at: number | null;
  expires_at: number | null;
  completion_policy: string;
  created_at: number;
  updated_at: number | null;
}

interface SimExec {
  id: string;
  job_id: string;
  status: string;
  detail: string | null;
  created_at: number;
  claim_lease_expires_at: number | null;
  trigger_kind?: string | null;
  receipt_state?: string | null;
  occurrence_meta?: string | null;
}

interface SimProv {
  job_id: string;
  creator_user_id: string;
  server_id: string;
  project_name: string | null;
  shared: boolean;
}

/**
 * Stateful in-memory PostgreSQL-semantics simulator for cron_jobs, cron_executions,
 * users (with toggleable managed_enterprise_id column), servers, and provenance.
 */
function makeOutboxSimDb(opts: { hasEnterpriseColumn?: boolean } = {}) {
  const hasEnterpriseColumn = opts.hasEnterpriseColumn ?? false;
  const users = new Map<string, SimUser>();
  const servers = new Map<string, SimServer>();
  const jobs = new Map<string, SimJob>();
  const executions = new Map<string, SimExec>();
  const provenance = new Map<string, SimProv>();
  const sqlLog: string[] = [];

  // Optional hooks to inject concurrent state races between queries
  let onBeforeCasUpdate: ((execId: string) => void) | null = null;
  let onBeforeSendRevert: ((execId: string) => void) | null = null;

  const isEnterpriseJob = (job: SimJob): boolean => {
    if (!hasEnterpriseColumn) return false;
    const owner = users.get(job.user_id);
    if (owner?.managed_enterprise_id != null) return true;
    const srv = servers.get(job.server_id);
    if (srv && users.get(srv.user_id)?.managed_enterprise_id != null) return true;
    const prov = provenance.get(job.id);
    if (prov && users.get(prov.creator_user_id)?.managed_enterprise_id != null) return true;
    return false;
  };

  const assertEnterpriseSqlSafety = (sql: string) => {
    const s = sql.toLowerCase();
    if (!hasEnterpriseColumn && !s.includes('information_schema.columns') && s.includes('managed_enterprise_id')) {
      throw new Error('PG 42703: column "managed_enterprise_id" does not exist');
    }
  };

  const db: Database = {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      sqlLog.push(sql);
      assertEnterpriseSqlSafety(sql);
      const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();

      if (s.includes('information_schema.columns') && s.includes('managed_enterprise_id')) {
        return (hasEnterpriseColumn ? { present: 1 } : null) as T | null;
      }
      if (s.startsWith('select managed_enterprise_id from users where id = $1')) {
        const u = users.get(String(params[0]));
        return (u ? { managed_enterprise_id: u.managed_enterprise_id } : null) as T | null;
      }
      if (
        s.startsWith('select status, sessions_valid_after from users where id = $1') ||
        (s.startsWith('select status, sessions_valid_after') && s.includes('from users where id = $1'))
      ) {
        const u = users.get(String(params[0]));
        return (u ? { status: u.status, sessions_valid_after: 0, password_must_change: false } : null) as T | null;
      }
      if (s.startsWith('select (select u.status from users u where u.id = $1) as actor_status')) {
        const actor = users.get(String(params[0]));
        const srv = servers.get(String(params[1]));
        const owner = srv ? users.get(srv.user_id) : undefined;
        return {
          actor_status: actor?.status ?? null,
          owner_status: owner?.status ?? null,
        } as T;
      }
      if (s.includes('from servers where id')) {
        const srv = servers.get(String(params[0]));
        if (!srv) return (s.startsWith('select exists') ? { exists: false } : null) as T | null;
        const owner = users.get(srv.user_id);
        return { exists: true, user_id: srv.user_id, owner_status: owner?.status ?? 'active', actor_status: 'active' } as T;
      }
      if (s.includes('from cron_jobs j left join cron_job_provenance')) {
        const j = jobs.get(String(params[0]));
        if (!j) return null;
        const p = provenance.get(j.id);
        return {
          ...j,
          prov_creator_user_id: p?.creator_user_id ?? null,
          prov_shared: p ? p.shared : null,
          prov_present: Boolean(p),
        } as T;
      }
      if (s.includes('from cron_job_provenance where job_id')) {
        return (provenance.get(String(params[0])) ?? null) as T | null;
      }
      if (s.includes('from cron_executions where id = $1 and job_id = $2')) {
        const exec = executions.get(String(params[0]));
        if (exec && exec.job_id === String(params[1])) return exec as T;
        return null;
      }
      if (s.includes('from cron_jobs where id')) {
        return (jobs.get(String(params[0])) ?? null) as T | null;
      }
      if (s.startsWith('select exists (select 1 from server_members') || s.startsWith('select role from server_members')) {
        return null;
      }
      return null;
    },

    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      sqlLog.push(sql);
      assertEnterpriseSqlSafety(sql);
      const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();

      if (s.includes('from cron_executions e join cron_jobs j')) {
        const nowParam = Number(params[0]);
        const fallbackCutoff = Number(params[1]);
        const activeJobStatus = String(params[2] ?? 'active');
        const matched: Array<Record<string, unknown>> = [];
        for (const e of executions.values()) {
          const j = jobs.get(e.job_id);
          if (!j) continue;
          const isManual = e.trigger_kind === 'manual'
            || (e.trigger_kind == null && (e.detail?.includes('"triggerKind":"manual"') || e.detail?.includes('"manual":true')));
          const leaseExpired =
            (e.claim_lease_expires_at !== null && e.claim_lease_expires_at <= nowParam)
            || (e.claim_lease_expires_at === null && e.created_at <= fallbackCutoff);
          if (isManual) {
            if (!(['pending_dispatch', 'dispatching', 'sending'].includes(e.status) && leaseExpired)) continue;
          } else {
            const owner = users.get(j.user_id);
            if (!owner || owner.status !== 'active' || j.status !== activeJobStatus) continue;
            const retryOrPendingDue = (e.status === 'pending_dispatch' || e.status === 'awaiting_retry')
              && (e.claim_lease_expires_at === null || e.claim_lease_expires_at <= nowParam);
            const dispatchedReceiptDue = e.status === 'dispatched'
              && (e.receipt_state === 'awaiting_receipt' || e.receipt_state === 'accepted')
              && e.claim_lease_expires_at !== null
              && e.claim_lease_expires_at <= nowParam;
            if (!(retryOrPendingDue || dispatchedReceiptDue || ((e.status === 'dispatching' || e.status === 'sending') && leaseExpired))) {
              continue;
            }
          }
          matched.push({
            ...j,
            execution_id: e.id,
            execution_status: e.status,
            execution_detail: e.detail,
            execution_trigger_kind: e.trigger_kind ?? null,
            execution_claim_lease_expires_at: e.claim_lease_expires_at,
            execution_created_at: e.created_at,
            execution_receipt_state: e.receipt_state ?? null,
            execution_occurrence_meta: e.occurrence_meta ?? null,
          });
        }
        matched.sort((a, b) => Number(a.created_at) - Number(b.created_at));
        return matched.slice(0, 50) as T[];
      }

      if (s.includes('from server_shares')) {
        if (params.includes('u-personal-member')) {
          return [{
            id: 'share-ee-1',
            server_id: 'srv-ee',
            target_kind: 'server',
            target_user_id: 'u-personal-member',
            role: 'participant',
            created_by: 'u-ee-owner',
            created_at: 1,
            updated_at: 1,
            expires_at: null,
            revoked_at: null,
          }] as T[];
        }
        return [] as T[];
      }

      if (s.includes('from cron_jobs') && s.includes('next_run_at <= $1')) {
        const nowParam = Number(params[0]);
        const activeStatus = String(params[1]);
        const due: Array<Record<string, unknown>> = [];
        for (const j of jobs.values()) {
          const owner = users.get(j.user_id);
          if (
            j.status === activeStatus
            && j.next_run_at !== null
            && j.next_run_at <= nowParam
            && (j.expires_at === null || j.next_run_at <= j.expires_at)
            && owner?.status === 'active'
          ) {
            due.push({ ...j, previous_run_at: j.last_run_at });
          }
        }
        return due as T[];
      }

      return [] as T[];
    },

    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      sqlLog.push(sql);
      assertEnterpriseSqlSafety(sql);
      const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();

      if (s.startsWith('insert into cron_jobs')) {
        jobs.set(String(params[0]), {
          id: String(params[0]),
          server_id: String(params[1]),
          user_id: String(params[2]),
          name: String(params[3]),
          cron_expr: String(params[4]),
          project_name: (params[5] as string | null) ?? null,
          target_role: String(params[6]),
          target_session_name: (params[7] as string | null) ?? null,
          action: String(params[8]),
          timezone: (params[9] as string | null) ?? null,
          status: String(params[10]),
          last_run_at: null,
          next_run_at: Number(params[11]),
          expires_at: params[12] != null ? Number(params[12]) : null,
          completion_policy: String(params[13]),
          created_at: Number(params[14]),
          updated_at: Number(params[14]),
        });
        return { changes: 1 };
      }

      if (s.startsWith('insert into cron_job_provenance')) {
        provenance.set(String(params[0]), {
          job_id: String(params[0]),
          creator_user_id: String(params[1]),
          server_id: String(params[2]),
          project_name: (params[3] as string | null) ?? null,
          shared: Boolean(params[4]),
        });
        return { changes: 1 };
      }

      if (s.startsWith('insert into cron_executions')) {
        executions.set(String(params[0]), {
          id: String(params[0]),
          job_id: String(params[1]),
          status: String(params[2]),
          detail: (params[3] as string | null) ?? null,
          created_at: Number(params[4]),
          claim_lease_expires_at: params[5] != null ? Number(params[5]) : null,
          trigger_kind: params[6] != null ? String(params[6]) : null,
          receipt_state: null,
          occurrence_meta: params[7] != null ? String(params[7]) : null,
        });
        return { changes: 1 };
      }

      // autoPauseEnterpriseCronJobs cancel executions
      if (s.startsWith('update cron_executions set status = $1, detail = $2, claim_lease_expires_at = null where status in')) {
        let count = 0;
        const allowed = new Set([String(params[2]), String(params[3]), String(params[4])]);
        for (const e of executions.values()) {
          const j = jobs.get(e.job_id);
          if (j && allowed.has(e.status) && isEnterpriseJob(j)) {
            e.status = String(params[0]);
            e.detail = (params[1] as string | null) ?? null;
            e.claim_lease_expires_at = null;
            count++;
          }
        }
        return { changes: count };
      }

      // autoPauseEnterpriseCronJobs pause cron_jobs
      if (s.startsWith('update cron_jobs set status = $1, updated_at = $2 where status = $3')) {
        let count = 0;
        for (const j of jobs.values()) {
          if (j.status === String(params[2]) && isEnterpriseJob(j)) {
            j.status = String(params[0]);
            j.updated_at = Number(params[1]);
            count++;
          }
        }
        return { changes: count };
      }

      // pauseEnterpriseJobAndCancelExecutions
      if (s.startsWith('update cron_jobs set status = $1, updated_at = $2 where id = $3 and status = $4')) {
        const j = jobs.get(String(params[2]));
        if (j && j.status === String(params[3])) {
          j.status = String(params[0]);
          j.updated_at = Number(params[1]);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (s.startsWith('update cron_executions set status = $1, detail = $2, claim_lease_expires_at = null where job_id = $3 and status in')) {
        let count = 0;
        const allowed = new Set([String(params[3]), String(params[4]), String(params[5])]);
        for (const e of executions.values()) {
          if (e.job_id === String(params[2]) && allowed.has(e.status)) {
            e.status = String(params[0]);
            e.detail = (params[1] as string | null) ?? null;
            e.claim_lease_expires_at = null;
            count++;
          }
        }
        return { changes: count };
      }

      // claimExecutionForSend pre-send CAS
      if (s.startsWith('update cron_executions set status = $1, claim_lease_expires_at = $3') && s.includes('where id = $2 and job_id = $4')) {
        const execId = String(params[1]);
        onBeforeCasUpdate?.(execId);
        const e = executions.get(execId);
        if (!e || e.job_id !== String(params[3])) return { changes: 0 };
        if (e.status !== String(params[4]) && e.status !== String(params[5])) return { changes: 0 };
        const j = jobs.get(e.job_id);
        if (!j) return { changes: 0 };
        const owner = users.get(j.user_id);
        if (!owner || owner.status !== 'active') return { changes: 0 };
        if (s.includes("and j.status = 'active'") && j.status !== 'active') return { changes: 0 };
        const hasOccMetaParam = s.includes('occurrence_meta = $');
        const userStartIdx = hasOccMetaParam ? 7 : 6;
        if (params.length > userStartIdx) {
          const creator = users.get(String(params[userStartIdx]));
          if (!creator || creator.status !== 'active') return { changes: 0 };
        }
        e.status = String(params[0]);
        e.claim_lease_expires_at = Number(params[2]);
        if (hasOccMetaParam && params[6] != null) {
          e.occurrence_meta = String(params[6]);
        }
        return { changes: 1 };
      }

      // send error revert sending -> pending_dispatch
      if (s.startsWith('update cron_executions set status = $1, claim_lease_expires_at = null') && s.includes('where id = $2 and status = $3')) {
        const execId = String(params[1]);
        onBeforeSendRevert?.(execId);
        const e = executions.get(execId);
        if (!e || e.status !== String(params[2])) return { changes: 0 };
        e.status = String(params[0]);
        e.claim_lease_expires_at = null;
        if (s.includes('occurrence_meta = $') && params[3] != null) {
          e.occurrence_meta = String(params[3]);
        }
        return { changes: 1 };
      }

      // post-send sending -> dispatched (preserving receipt detail if changed during sending)
      if (s.startsWith('update cron_executions set status = $1, detail = case when detail is not distinct from $2')) {
        const e = executions.get(String(params[2]));
        if (!e || e.status !== String(params[3])) return { changes: 0 };
        e.status = String(params[0]);
        if ((e.detail ?? null) === (params[1] ?? null)) {
          e.detail = params.length >= 5 ? ((params[4] as string | null) ?? null) : null;
        }
        if (s.includes('receipt_state = coalesce')) {
          if (!e.receipt_state || e.receipt_state === 'awaiting_receipt' || e.receipt_state === 'accepted') {
            e.claim_lease_expires_at = params[5] != null ? Number(params[5]) : null;
          } else {
            e.claim_lease_expires_at = null;
          }
          e.receipt_state = e.receipt_state ?? String(params[6]);
          e.occurrence_meta = e.occurrence_meta ?? (params[7] != null ? String(params[7]) : null);
        } else {
          e.claim_lease_expires_at = null;
        }
        return { changes: 1 };
      }
      if (s.startsWith('update cron_executions set status = $1, detail = $2, claim_lease_expires_at = null where id = $3 and status = $4')) {
        const e = executions.get(String(params[2]));
        if (!e || e.status !== String(params[3])) return { changes: 0 };
        e.status = String(params[0]);
        e.detail = (params[1] as string | null) ?? null;
        e.claim_lease_expires_at = null;
        return { changes: 1 };
      }

      // recoverPendingDispatches manual terminate or scheduled claim
      if (s.startsWith('update cron_executions set status = $1, detail = $2, claim_lease_expires_at = null where id = $3 and status in')) {
        const e = executions.get(String(params[2]));
        const allowed = new Set([String(params[3]), String(params[4]), String(params[5])]);
        if (!e || !allowed.has(e.status)) return { changes: 0 };
        e.status = String(params[0]);
        e.detail = (params[1] as string | null) ?? null;
        e.claim_lease_expires_at = null;
        return { changes: 1 };
      }
      if (s.startsWith('update cron_executions set status = $1, detail = $2, claim_lease_expires_at = $3')) {
        const e = executions.get(String(params[3]));
        const allowed = s.includes('occurrence_meta')
          ? new Set([params[4], params[5], params[6], params[7], params[9]].filter((v) => v != null).map(String))
          : new Set(params.slice(4).map(String));
        if (!e || !allowed.has(e.status)) return { changes: 0 };
        e.status = String(params[0]);
        e.detail = (params[1] as string | null) ?? null;
        e.claim_lease_expires_at = Number(params[2]);
        if (s.includes('occurrence_meta') && e.occurrence_meta == null && params[8] != null) {
          e.occurrence_meta = String(params[8]);
        }
        return { changes: 1 };
      }
      if (s.startsWith('update cron_executions set status = $1, receipt_state = $2, detail = $3, claim_lease_expires_at = null where id = $4')) {
        const e = executions.get(String(params[3]));
        const allowed = new Set(params.slice(5).map(String));
        if (!e || !allowed.has(e.status)) return { changes: 0 };
        e.status = String(params[0]);
        e.receipt_state = params[1] != null ? String(params[1]) : null;
        e.detail = (params[2] as string | null) ?? null;
        e.claim_lease_expires_at = null;
        return { changes: 1 };
      }

      // claimDueJobs update
      if (s.startsWith('update cron_jobs set last_run_at = $1, next_run_at = $2 where id = $3')) {
        const j = jobs.get(String(params[2]));
        if (!j || j.status !== String(params[3]) || (j.next_run_at ?? Infinity) > Number(params[0])) {
          return { changes: 0 };
        }
        j.last_run_at = Number(params[0]);
        j.next_run_at = Number(params[1]);
        return { changes: 1 };
      }

      if (s.startsWith('update cron_jobs set status = $1, updated_at = $2 where updated_at is not distinct from $3 and id = $4')) {
        const j = jobs.get(String(params[3]));
        if (!j) return { changes: 0 };
        j.status = String(params[0]);
        j.updated_at = Number(params[1]);
        return { changes: 1 };
      }

      if (s.startsWith('delete from cron_jobs where id = $1')) {
        const id = String(params[0]);
        if (!jobs.has(id)) return { changes: 0 };
        jobs.delete(id);
        return { changes: 1 };
      }

      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  } as unknown as Database;

  return {
    db,
    users,
    servers,
    jobs,
    executions,
    provenance,
    sqlLog,
    setOnBeforeCasUpdate: (fn: ((execId: string) => void) | null) => { onBeforeCasUpdate = fn; },
    setOnBeforeSendRevert: (fn: ((execId: string) => void) | null) => { onBeforeSendRevert = fn; },
  };
}

describe('cron PG outbox hardening & v1 enterprise fail-closed gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsDaemonConnected.mockReturnValue(true);
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('dispatchJobNow inserts pending_dispatch BEFORE sendToDaemon and transitions sending -> dispatched', async () => {
    const { dispatchJobNow } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-personal', { id: 'u-personal', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-personal' });
    sim.jobs.set('job-1', {
      id: 'job-1', server_id: 'srv-1', user_id: 'u-personal', name: 'Personal',
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/ping' }),
      timezone: null, status: 'active', last_run_at: null, next_run_at: now + 60_000, expires_at: null,
      completion_policy: 'recurring', created_at: now, updated_at: now,
    });

    const events: string[] = [];
    const origExec = sim.db.execute;
    sim.db.execute = async (sql, params = []) => {
      const s = sql.toLowerCase().trim();
      if (s.startsWith('insert into cron_executions')) events.push(`insert:${params[2]}`);
      if (s.startsWith('update cron_executions') && params[0] === 'sending') events.push('cas:sending');
      if (s.startsWith('update cron_executions') && params[0] === 'dispatched') events.push('done:dispatched');
      return origExec(sql, params);
    };
    mockSendToDaemon.mockImplementationOnce(() => {
      events.push('ws:send');
      const [exec] = [...sim.executions.values()];
      expect(exec?.status).toBe('sending');
      expect(exec?.claim_lease_expires_at).toEqual(expect.any(Number));
    });

    await dispatchJobNow({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env, sim.jobs.get('job-1')! as never);

    expect(events).toEqual(['insert:pending_dispatch', 'cas:sending', 'ws:send', 'done:dispatched']);
    const [exec] = [...sim.executions.values()];
    expect(exec?.status).toBe('dispatched');
    expect(exec?.claim_lease_expires_at).toBeNull();
  });

  it('dispatchJobNow preserves fast receipt detail written during sending on settle', async () => {
    const { dispatchJobNow } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-personal', { id: 'u-personal', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-personal' });
    sim.jobs.set('job-fast', {
      id: 'job-fast', server_id: 'srv-1', user_id: 'u-personal', name: 'FastReceipt',
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/fast' }),
      timezone: null, status: 'active', last_run_at: null, next_run_at: now + 60_000, expires_at: null,
      completion_policy: 'recurring', created_at: now, updated_at: now,
    });

    mockSendToDaemon.mockImplementationOnce(() => {
      const [exec] = [...sim.executions.values()];
      // Fast receipt without status arrives right after send, updating detail while status is still 'sending'
      exec!.detail = 'p2p:fast-discussion-id';
    });

    await dispatchJobNow({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env, sim.jobs.get('job-fast')! as never);
    const [exec] = [...sim.executions.values()];
    expect(exec?.status).toBe('dispatched');
    expect(exec?.detail).toBe('p2p:fast-discussion-id');
  });

  it('dispatchJobNow aborts at 0 CAS rows without calling sendToDaemon if user disabled before CAS', async () => {
    const { dispatchJobNow } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-1', { id: 'u-1', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-1' });
    sim.jobs.set('job-race', {
      id: 'job-race', server_id: 'srv-1', user_id: 'u-1', name: 'Race',
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/ping' }),
      timezone: null, status: 'active', last_run_at: null, next_run_at: now + 60_000, expires_at: null,
      completion_policy: 'recurring', created_at: now, updated_at: now,
    });

    // Simulate user being disabled concurrently just before CAS UPDATE runs
    sim.setOnBeforeCasUpdate(() => {
      sim.users.get('u-1')!.status = 'disabled';
    });

    await expect(dispatchJobNow({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env, sim.jobs.get('job-race')! as never))
      .rejects.toThrow('cron_dispatch_aborted');
    expect(mockSendToDaemon).not.toHaveBeenCalled();
  });

  it('sendToDaemon exception reverts sending -> pending_dispatch, without overriding cancelled', async () => {
    const { dispatchJobNow } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-1', { id: 'u-1', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-1' });
    sim.jobs.set('job-err', {
      id: 'job-err', server_id: 'srv-1', user_id: 'u-1', name: 'Err',
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/ping' }),
      timezone: null, status: 'active', last_run_at: null, next_run_at: now + 60_000, expires_at: null,
      completion_policy: 'recurring', created_at: now, updated_at: now,
    });

    // Case 1: plain WS throw reverts sending -> pending_dispatch
    mockSendToDaemon.mockImplementationOnce(() => {
      throw new Error('ws_closed');
    });
    await expect(dispatchJobNow({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env, sim.jobs.get('job-err')! as never))
      .rejects.toThrow('ws_closed');
    const firstExec = [...sim.executions.values()][0]!;
    expect(firstExec.status).toBe('pending_dispatch');
    expect(firstExec.claim_lease_expires_at).toBeNull();

    // Case 2: concurrently cancelled mid-throw must remain 'cancelled'
    sim.executions.clear();
    mockSendToDaemon.mockImplementationOnce(() => {
      throw new Error('ws_closed_2');
    });
    sim.setOnBeforeSendRevert((execId) => {
      sim.executions.get(execId)!.status = 'cancelled';
    });
    await expect(dispatchJobNow({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env, sim.jobs.get('job-err')! as never))
      .rejects.toThrow('ws_closed_2');
    const secondExec = [...sim.executions.values()][0]!;
    expect(secondExec.status).toBe('cancelled');
  });

  it('recoverPendingDispatches recovers active expired scheduled rows, skips paused/non-expired/dispatched/cancelled, and marks crashed manual rows error', async () => {
    const { jobDispatchCron } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-1', { id: 'u-1', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-1' });

    const mkJob = (id: string, status: string) => ({
      id, server_id: 'srv-1', user_id: 'u-1', name: id,
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: `/${id}` }),
      timezone: null, status, last_run_at: null, next_run_at: now + 3_600_000, expires_at: null,
      completion_policy: 'recurring', created_at: now - 120_000, updated_at: now - 120_000,
    });

    sim.jobs.set('j-active-exp', mkJob('j-active-exp', 'active'));
    sim.jobs.set('j-paused-exp', mkJob('j-paused-exp', 'paused'));
    sim.jobs.set('j-live-lease', mkJob('j-live-lease', 'active'));
    sim.jobs.set('j-done-cancel', mkJob('j-done-cancel', 'active'));
    sim.jobs.set('j-manual-crash', mkJob('j-manual-crash', 'active'));

    // 1. Expired 'sending' on active scheduled job -> recovered & dispatched
    sim.executions.set('e-active-exp', {
      id: 'e-active-exp', job_id: 'j-active-exp', status: 'sending',
      detail: JSON.stringify({ triggerKind: 'scheduled', previousRunAt: null, nextRunAt: now + 3_600_000 }),
      created_at: now - 10_000, claim_lease_expires_at: now - 1,
    });
    // 2. Expired 'sending' on paused scheduled job -> NOT recovered or dispatched
    sim.executions.set('e-paused-exp', {
      id: 'e-paused-exp', job_id: 'j-paused-exp', status: 'sending',
      detail: JSON.stringify({ triggerKind: 'scheduled', previousRunAt: null, nextRunAt: now + 3_600_000 }),
      created_at: now - 10_000, claim_lease_expires_at: now - 1,
    });
    // 3. Non-expired lease -> untouched
    sim.executions.set('e-live', {
      id: 'e-live', job_id: 'j-live-lease', status: 'sending',
      detail: JSON.stringify({ triggerKind: 'scheduled' }),
      created_at: now - 10_000, claim_lease_expires_at: now + 50_000,
    });
    // 4. Dispatched & cancelled -> never re-dispatched
    sim.executions.set('e-disp', {
      id: 'e-disp', job_id: 'j-done-cancel', status: 'dispatched',
      detail: null, created_at: now - 120_000, claim_lease_expires_at: now - 1000,
    });
    sim.executions.set('e-canc', {
      id: 'e-canc', job_id: 'j-done-cancel', status: 'cancelled',
      detail: null, created_at: now - 120_000, claim_lease_expires_at: now - 1000,
    });
    // 5. Expired crashed manual row -> terminated as 'error', never re-dispatched
    sim.executions.set('e-manual-crash', {
      id: 'e-manual-crash', job_id: 'j-manual-crash', status: 'sending',
      detail: JSON.stringify({ triggerKind: 'manual' }),
      created_at: now - 70_000, claim_lease_expires_at: now - 1,
    });

    await jobDispatchCron({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env);

    expect(mockSendToDaemon).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(mockSendToDaemon.mock.calls[0]![0] as string) as { jobId: string; executionId: string };
    expect(sent.jobId).toBe('j-active-exp');
    expect(sent.executionId).toBe('e-active-exp');

    expect(sim.executions.get('e-active-exp')?.status).toBe('dispatched');
    expect(sim.executions.get('e-paused-exp')?.status).toBe('sending');
    expect(sim.executions.get('e-live')?.status).toBe('sending');
    expect(sim.executions.get('e-disp')?.status).toBe('dispatched');
    expect(sim.executions.get('e-canc')?.status).toBe('cancelled');
    expect(sim.executions.get('e-manual-crash')?.status).toBe('error');
    expect(sim.executions.get('e-manual-crash')?.detail).toBe('manual_dispatch_expired');
  });

  it('scheduled pre-send CAS aborts send if job becomes paused before CAS', async () => {
    const { jobDispatchCron } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-1', { id: 'u-1', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-1' });
    sim.jobs.set('j-pause-race', {
      id: 'j-pause-race', server_id: 'srv-1', user_id: 'u-1', name: 'PauseRace',
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/ping' }),
      timezone: null, status: 'active', last_run_at: null, next_run_at: now - 1000, expires_at: null,
      completion_policy: 'recurring', created_at: now - 10_000, updated_at: now - 10_000,
    });

    sim.setOnBeforeCasUpdate(() => {
      sim.jobs.get('j-pause-race')!.status = CRON_STATUS.PAUSED;
    });

    await jobDispatchCron({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    expect(mockSendToDaemon).not.toHaveBeenCalled();
  });

  it('recoverPendingDispatches does not starve behind 55 earlier paused rows', async () => {
    const { jobDispatchCron } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    sim.users.set('u-1', { id: 'u-1', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-1' });
    for (let i = 0; i < 55; i++) {
      const jid = `j-paused-${i}`;
      sim.jobs.set(jid, {
        id: jid, server_id: 'srv-1', user_id: 'u-1', name: jid,
        cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
        action: JSON.stringify({ type: 'command', command: '/paused' }),
        timezone: null, status: 'paused', last_run_at: null, next_run_at: now + 3_600_000, expires_at: null,
        completion_policy: 'recurring', created_at: now - 500_000 + i, updated_at: now - 500_000 + i,
      });
      sim.executions.set(`e-paused-${i}`, {
        id: `e-paused-${i}`, job_id: jid, status: 'sending',
        detail: JSON.stringify({ triggerKind: 'scheduled' }), created_at: now - 500_000 + i,
        claim_lease_expires_at: now - 10_000, trigger_kind: 'scheduled',
      });
    }
    sim.jobs.set('j-active-56', {
      id: 'j-active-56', server_id: 'srv-1', user_id: 'u-1', name: 'active-56',
      cron_expr: '0 9 * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/ok56' }),
      timezone: null, status: 'active', last_run_at: null, next_run_at: now + 3_600_000, expires_at: null,
      completion_policy: 'recurring', created_at: now, updated_at: now,
    });
    sim.executions.set('e-active-56', {
      id: 'e-active-56', job_id: 'j-active-56', status: 'sending',
      detail: JSON.stringify({ triggerKind: 'scheduled' }), created_at: now - 10_000,
      claim_lease_expires_at: now - 1, trigger_kind: 'scheduled',
    });

    await jobDispatchCron({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockSendToDaemon.mock.calls[0]![0] as string).executionId).toBe('e-active-56');
  });

  it('enterprise gate refuses create/edit/enable/trigger across all 3 actions and auto-pauses historical jobs while standalone public DB executes zero enterprise queries', async () => {
    const { cronApiRoutes } = await import('../src/routes/cron-api.js');
    const { dispatchJobNow, jobDispatchCron } = await import('../src/cron/job-dispatch.js');

    // 1. Standalone public DB (no managed_enterprise_id column, no plugin) works cleanly with zero column errors
    const pubSim = makeOutboxSimDb({ hasEnterpriseColumn: false });
    const now = Date.now();
    pubSim.users.set('u-pub', { id: 'u-pub', status: 'active', managed_enterprise_id: null });
    pubSim.servers.set('srv-pub', { id: 'srv-pub', user_id: 'u-pub' });

    const pubApp = new Hono<{ Bindings: Env }>();
    pubApp.use('*', async (c, next) => { c.env = { DB: pubSim.db, JWT_SIGNING_KEY: JWT_KEY } as Env; await next(); });
    pubApp.route('/api/cron', cronApiRoutes);

    const pubHeaders = { Authorization: `Bearer ${signJwt({ sub: 'u-pub', type: 'web' }, JWT_KEY, 3600)}`, 'Content-Type': 'application/json' };
    const pubCreateRes = await pubApp.request('/api/cron', {
      method: 'POST',
      headers: pubHeaders,
      body: JSON.stringify({
        name: 'pub-job', cronExpr: '0 * * * *', serverId: 'srv-pub', projectName: 'proj', targetRole: 'brain',
        action: { type: 'command', command: '/ok' },
      }),
    });
    expect(pubCreateRes.status).toBe(201);
    // Standalone public DB never runs SELECT managed_enterprise_id FROM users
    expect(pubSim.sqlLog.some((q) => q.toLowerCase().includes('select managed_enterprise_id'))).toBe(false);

    // 2. Enterprise DB (managed_enterprise_id present) blocks all 3 actions & enterprise shared daemon
    const eeSim = makeOutboxSimDb({ hasEnterpriseColumn: true });
    eeSim.users.set('u-ee-emp', { id: 'u-ee-emp', status: 'active', managed_enterprise_id: 'ent-1' });
    eeSim.users.set('u-ee-owner', { id: 'u-ee-owner', status: 'active', managed_enterprise_id: 'ent-1' });
    eeSim.users.set('u-personal-member', { id: 'u-personal-member', status: 'active', managed_enterprise_id: null });
    eeSim.servers.set('srv-ee', { id: 'srv-ee', user_id: 'u-ee-owner' });
    eeSim.servers.set('srv-personal', { id: 'srv-personal', user_id: 'u-personal-member' });

    const eeApp = new Hono<{ Bindings: Env }>();
    eeApp.use('*', async (c, next) => { c.env = { DB: eeSim.db, JWT_SIGNING_KEY: JWT_KEY } as Env; await next(); });
    eeApp.route('/api/cron', cronApiRoutes);

    const empHeaders = { Authorization: `Bearer ${signJwt({ sub: 'u-ee-emp', type: 'web' }, JWT_KEY, 3600)}`, 'Content-Type': 'application/json' };
    const actions = [
      { type: 'command', command: '/echo' },
      { type: 'send', target: 'brain', message: 'hi' },
      { type: 'p2p', topic: 'sync', mode: 'audit', participants: ['brain'] },
    ];
    for (const action of actions) {
      const res = await eeApp.request('/api/cron', {
        method: 'POST',
        headers: empHeaders,
        body: JSON.stringify({
          name: `ee-${action.type}`, cronExpr: '0 * * * *', serverId: 'srv-ee', projectName: 'proj', targetRole: 'brain', action,
        }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });
    }
    // Managed employee cannot create cron even on a personal server
    const empOnPersonal = await eeApp.request('/api/cron', {
      method: 'POST',
      headers: empHeaders,
      body: JSON.stringify({
        name: 'ee-on-pers', cronExpr: '0 * * * *', serverId: 'srv-personal', projectName: 'proj', targetRole: 'brain',
        action: { type: 'command', command: '/x' },
      }),
    });
    expect(empOnPersonal.status).toBe(403);
    expect(await empOnPersonal.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });

    // Non-enterprise shared member targeting an enterprise shared daemon is also refused
    const persHeaders = { Authorization: `Bearer ${signJwt({ sub: 'u-personal-member', type: 'web' }, JWT_KEY, 3600)}`, 'Content-Type': 'application/json' };
    const sharedOnEe = await eeApp.request('/api/cron', {
      method: 'POST',
      headers: persHeaders,
      body: JSON.stringify({
        name: 'pers-on-ee', cronExpr: '0 * * * *', serverId: 'srv-ee', projectName: 'proj', targetRole: 'brain',
        action: { type: 'command', command: '/x' },
      }),
    });
    expect(sharedOnEe.status).toBe(403);
    expect(await sharedOnEe.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });
    expect(eeSim.jobs.size).toBe(0);

    // Seed historical enterprise job + queued execution -> edit, enable, trigger refused; DELETE & pause allowed; jobDispatchCron auto-pauses
    eeSim.jobs.set('hist-ee-job', {
      id: 'hist-ee-job', server_id: 'srv-ee', user_id: 'u-ee-owner', name: 'Historical EE',
      cron_expr: '0 * * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/legacy' }),
      timezone: null, status: 'paused', last_run_at: null, next_run_at: now - 1000, expires_at: null,
      completion_policy: 'recurring', created_at: now - 10_000, updated_at: now - 10_000,
    });
    const eeOwnerHeaders = { Authorization: `Bearer ${signJwt({ sub: 'u-ee-owner', type: 'web' }, JWT_KEY, 3600)}`, 'Content-Type': 'application/json' };

    const putRes = await eeApp.request('/api/cron/hist-ee-job', {
      method: 'PUT',
      headers: eeOwnerHeaders,
      body: JSON.stringify({ name: 'Renamed' }),
    });
    expect(putRes.status).toBe(403);
    expect(await putRes.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });

    const enableRes = await eeApp.request('/api/cron/hist-ee-job/status', {
      method: 'PATCH',
      headers: eeOwnerHeaders,
      body: JSON.stringify({ status: 'active' }),
    });
    expect(enableRes.status).toBe(403);
    expect(await enableRes.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });

    const trigRes = await eeApp.request('/api/cron/hist-ee-job/trigger', {
      method: 'POST',
      headers: eeOwnerHeaders,
    });
    expect(trigRes.status).toBe(403);
    expect(await trigRes.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });

    // Direct dispatchJobNow auto-pauses active historical job and refuses with error code
    eeSim.jobs.get('hist-ee-job')!.status = 'active';
    eeSim.executions.set('hist-ee-exec', {
      id: 'hist-ee-exec', job_id: 'hist-ee-job', status: 'pending_dispatch',
      detail: JSON.stringify({ triggerKind: 'scheduled' }), created_at: now - 5000, claim_lease_expires_at: null,
    });
    await expect(dispatchJobNow({ DB: eeSim.db, JWT_SIGNING_KEY: JWT_KEY } as Env, eeSim.jobs.get('hist-ee-job')! as never))
      .rejects.toThrow(CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR);
    expect(eeSim.jobs.get('hist-ee-job')?.status).toBe('paused');
    expect(eeSim.executions.get('hist-ee-exec')?.status).toBe('cancelled');
    expect(mockSendToDaemon).not.toHaveBeenCalled();

    // jobDispatchCron auto-pauses historical active enterprise jobs & cancels queued executions
    eeSim.jobs.get('hist-ee-job')!.status = 'active';
    eeSim.executions.set('hist-ee-exec-2', {
      id: 'hist-ee-exec-2', job_id: 'hist-ee-job', status: 'dispatching',
      detail: JSON.stringify({ triggerKind: 'scheduled' }), created_at: now - 70_000, claim_lease_expires_at: now - 10,
    });
    await jobDispatchCron({ DB: eeSim.db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    expect(eeSim.jobs.get('hist-ee-job')?.status).toBe('paused');
    expect(eeSim.executions.get('hist-ee-exec-2')?.status).toBe('cancelled');
    expect(mockSendToDaemon).not.toHaveBeenCalled();

    // Non-enterprise shared member triggering historical job whose persistent creator is managed enterprise -> 403!
    eeSim.jobs.set('hist-ee-creator-job', {
      id: 'hist-ee-creator-job', server_id: 'srv-ee', user_id: 'u-personal-member', name: 'HistEECreator',
      cron_expr: '0 * * * *', project_name: 'proj', target_role: 'brain', target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/legacy' }),
      timezone: null, status: 'paused', last_run_at: null, next_run_at: now + 60_000, expires_at: null,
      completion_policy: 'recurring', created_at: now - 10_000, updated_at: now - 10_000,
    });
    eeSim.provenance.set('hist-ee-creator-job', {
      job_id: 'hist-ee-creator-job', creator_user_id: 'u-ee-emp', server_id: 'srv-ee', project_name: 'proj', shared: true,
    });
    // Temporarily own srv-ee by personal member so shared participant triggers owner's job cleanly -> persistent creator MUST still block!
    eeSim.servers.get('srv-ee')!.user_id = 'u-personal-member';
    const trigPersistentEe = await eeApp.request('/api/cron/hist-ee-creator-job/trigger', {
      method: 'POST',
      headers: persHeaders,
    });
    expect(trigPersistentEe.status).toBe(403);
    expect(await trigPersistentEe.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });
    eeSim.servers.get('srv-ee')!.user_id = 'u-ee-owner';
    eeSim.jobs.delete('hist-ee-creator-job');
    eeSim.provenance.delete('hist-ee-creator-job');

    // Historical enterprise cron deletion remains allowed for cleanup
    const delRes = await eeApp.request('/api/cron/hist-ee-job', {
      method: 'DELETE',
      headers: eeOwnerHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(eeSim.jobs.has('hist-ee-job')).toBe(false);
  });

  it('claims missed occurrence past expires_at with late_catch_up detail and defers expiry until grace/result', async () => {
    const { jobDispatchCron } = await import('../src/cron/job-dispatch.js');
    const sim = makeOutboxSimDb();
    const now = Date.now();
    sim.users.set('u-owner', { id: 'u-owner', status: 'active', managed_enterprise_id: null });
    sim.servers.set('srv-1', { id: 'srv-1', user_id: 'u-owner' });
    sim.jobs.set('job-late-1', {
      id: 'job-late-1',
      server_id: 'srv-1',
      user_id: 'u-owner',
      name: 'LateOneShot',
      cron_expr: '0 9 * * *',
      project_name: 'proj',
      target_role: 'brain',
      target_session_name: null,
      action: JSON.stringify({ type: 'command', command: '/late' }),
      timezone: null,
      status: 'active',
      last_run_at: null,
      next_run_at: now - 120_000,
      expires_at: now - 30_000,
      completion_policy: 'until_complete',
      created_at: now - 300_000,
      updated_at: now - 300_000,
    });

    await jobDispatchCron({ DB: sim.db, JWT_SIGNING_KEY: JWT_KEY } as Env);

    expect(mockSendToDaemon).toHaveBeenCalledTimes(1);
    const execs = [...sim.executions.values()].filter((e) => e.job_id === 'job-late-1');
    expect(execs).toHaveLength(1);
    expect(execs[0]!.status).toBe('dispatched');
    expect(execs[0]!.detail).toBe('late_catch_up');
    // Job stays active until COMMAND_RESULT or receipt grace sweep
    expect(sim.jobs.get('job-late-1')?.status).toBe('active');
  });
});
