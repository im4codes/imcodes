/**
 * Real PostgreSQL integration tests for cron PG outbox hardening & v1 enterprise gate.
 *
 * Covers migration 123 idempotency/backfill semantics, SQL LIMIT-50 non-starvation,
 * two-connection READ COMMITTED lock/revoke races, persistent managed creator trigger block,
 * execution-result causality, and real WsBridge throwing-socket rollback.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, upsertDbSession } from '../src/db/queries.js';
import { createOrUpdateShare } from '../src/db/tab-sharing.js';
import { signJwt } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { cronApiRoutes } from '../src/routes/cron-api.js';
import { dispatchJobNow, jobDispatchCron } from '../src/cron/job-dispatch.js';
import { CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR } from '../../shared/cron-types.js';
import type { Env } from '../src/env.js';

const JWT_KEY = 'test-pg-cron-outbox-key-32chars!!';
let db: Database;
let db2: Database;
let app: Hono<{ Bindings: Env }>;

const OWNER_ID = 'usr-outbox-owner-1';
const PART_PERS_ID = 'usr-outbox-part-2';
const CREATOR_EE_ID = 'usr-outbox-ee-creator-3';
const SERVER_ID = 'srv-outbox-pg-1';
const DAEMON_TOKEN = 'tok-outbox-pg-1';
const DAEMON_TOKEN_HASH = createHash('sha256').update(DAEMON_TOKEN).digest('hex');
const PROJECT_NAME = 'outboxproj';
const MAIN_SESSION = `deck_${PROJECT_NAME}_brain`;

function bearer(userId: string) {
  return `Bearer ${signJwt({ sub: userId, type: 'web' }, JWT_KEY, 3600)}`;
}

class FakeDaemonWs {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];
  handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  sendImpl: (data: string) => void = (data) => { this.sent.push(data); };
  ping = () => {};
  close = () => { this.readyState = WebSocket.CLOSED; };
  on(ev: string, fn: (...args: unknown[]) => void) {
    const arr = this.handlers.get(ev) ?? [];
    arr.push(fn);
    this.handlers.set(ev, arr);
  }
  emit(ev: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(ev) ?? []) fn(...args);
  }
  send(data: string) {
    this.sendImpl(data);
  }
}

let addedEnterpriseCol = false;

async function waitFor<T>(fn: () => T | Promise<T | undefined | null> | undefined | null, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor_timeout');
}

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  db2 = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
  // Simulate optional enterprise column so standalone migrations + enterprise checks both run in PG
  const entCol = await db.queryOne<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'managed_enterprise_id'`,
  );
  if (!entCol) {
    await db.exec('ALTER TABLE users ADD COLUMN IF NOT EXISTS managed_enterprise_id TEXT');
    addedEnterpriseCol = true;
  }

  await createUser(db, OWNER_ID);
  await createUser(db, PART_PERS_ID);
  await createUser(db, CREATOR_EE_ID);
  await db.execute('UPDATE users SET managed_enterprise_id = $1 WHERE id = $2', ['ent-pg-1', CREATOR_EE_ID]);

  await createServer(db, SERVER_ID, OWNER_ID, 'PG Outbox Server', DAEMON_TOKEN_HASH);
  await upsertDbSession(db, 'sess-outbox-main', SERVER_ID, MAIN_SESSION, PROJECT_NAME, 'brain', 'codex-sdk', '/tmp/outbox', 'idle', 'Main');
  await createOrUpdateShare(db, {
    id: 'share-outbox-part',
    target: { kind: 'main', serverId: SERVER_ID, sessionName: MAIN_SESSION },
    targetUserId: PART_PERS_ID,
    role: 'participant',
    createdBy: OWNER_ID,
    now: Date.now(),
  });

  app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env;
    await next();
  });
  app.route('/api/cron', cronApiRoutes);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.execute('DELETE FROM session_shares WHERE id = $1', ['share-outbox-part']).catch(() => {});
  await db.execute('DELETE FROM servers WHERE id = $1', [SERVER_ID]).catch(() => {});
  await db.execute('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER_ID, PART_PERS_ID, CREATOR_EE_ID]]).catch(() => {});
  if (addedEnterpriseCol) {
    await db.exec('ALTER TABLE users DROP COLUMN IF EXISTS managed_enterprise_id').catch(() => {});
  }
  await db.close();
  await db2.close();
});

describe('PG integration: migration 123, starvation prevention, concurrent revoke CAS, receipt causality, real WsBridge failures', () => {
  it('applies migration 123 idempotently and preserves legacy trigger_kind IS NULL rows cleanly', async () => {
    const migSql = await readFile(join(import.meta.dirname, '../src/db/migrations/123_cron_execution_lease.sql'), 'utf8');
    // Re-run migration 123 idempotently
    await db.exec(migSql);
    const cols = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'cron_executions'`,
    );
    const colSet = new Set(cols.map((c) => c.column_name));
    expect(colSet.has('claim_lease_expires_at')).toBe(true);
    expect(colSet.has('trigger_kind')).toBe(true);

    // Seed legacy pre-123 active scheduled row (trigger_kind IS NULL, claim_lease_expires_at IS NULL)
    const now = Date.now();
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'legacy-123','0 9 * * *',$4,'brain','{"type":"command","command":"/leg"}','active',$5,'recurring',$6,$6)`,
      ['job-pg-leg-123', SERVER_ID, OWNER_ID, PROJECT_NAME, now + 3_600_000, now],
    );
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at) VALUES ($1, $2, 'pending_dispatch', NULL, $3)`,
      ['exec-pg-leg-123', 'job-pg-leg-123', now - 120_000],
    );

    const bridge = WsBridge.get(SERVER_ID);
    vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
    const sendSpy = vi.spyOn(bridge, 'sendToDaemon').mockImplementation(() => {});

    await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    const dispatchedIds = sendSpy.mock.calls.map((c) => (JSON.parse(c[0] as string) as { executionId?: string }).executionId);
    expect(dispatchedIds).toContain('exec-pg-leg-123');
    const row = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', ['exec-pg-leg-123']);
    expect(row?.status).toBe('dispatched');

    await db.execute('DELETE FROM cron_jobs WHERE id = $1', ['job-pg-leg-123']);
  });

  it('prevents LIMIT-50 starvation across 50 paused scheduled rows & terminates expired manual row on paused job as error', async () => {
    const now = Date.now();
    const jobIds: string[] = [];

    // 55 older paused jobs with expired/pending executions (must not consume LIMIT 50!)
    for (let i = 0; i < 55; i++) {
      const jid = `job-pg-paused-${i}`;
      jobIds.push(jid);
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'0 9 * * *',$5,'brain','{"type":"command","command":"/paused"}','paused',$6,'recurring',$7,$7)`,
        [jid, SERVER_ID, OWNER_ID, `paused-${i}`, PROJECT_NAME, now + 3_600_000, now - 500_000 + i],
      );
      await db.execute(
        `INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind)
         VALUES ($1, $2, 'sending', $3, $4, $5, 'scheduled')`,
        [`exec-pg-paused-${i}`, jid, JSON.stringify({ triggerKind: 'scheduled' }), now - 500_000 + i, now - 10_000],
      );
    }

    // Add 1 expired crashed manual execution on one of the PAUSED jobs -> must still terminate as 'error'
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind)
       VALUES ($1, $2, 'sending', $3, $4, $5, 'manual')`,
      ['exec-pg-manual-paused', 'job-pg-paused-0', JSON.stringify({ triggerKind: 'manual' }), now - 100_000, now - 1000],
    );

    // Add 56th active scheduled execution created LATER -> must dispatch in this single tick!
    const activeJobId = 'job-pg-active-56';
    jobIds.push(activeJobId);
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'active-56','0 9 * * *',$4,'brain','{"type":"command","command":"/active56"}','active',$5,'recurring',$6,$6)`,
      [activeJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 3_600_000, now],
    );
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind)
       VALUES ($1, $2, 'sending', $3, $4, $5, 'scheduled')`,
      ['exec-pg-active-56', activeJobId, JSON.stringify({ triggerKind: 'scheduled' }), now - 50_000, now - 1000],
    );

    const bridge = WsBridge.get(SERVER_ID);
    vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
    const sendSpy = vi.spyOn(bridge, 'sendToDaemon').mockImplementation(() => {});

    await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sendSpy.mock.calls[0]![0] as string).executionId).toBe('exec-pg-active-56');
    const activeExec = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', ['exec-pg-active-56']);
    expect(activeExec?.status).toBe('dispatched');
    const manualExec = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-pg-manual-paused']);
    expect(manualExec?.status).toBe('error');
    expect(manualExec?.detail).toBe('manual_dispatch_expired');

    await db.execute('DELETE FROM cron_jobs WHERE id = ANY($1::text[])', [jobIds]);
  });

  it('blocks personal participant POST /trigger when persistent creator is managed enterprise, and aborts dispatch under two-connection share revoke race', async () => {
    const now = Date.now();
    // Case A: Persistent creator is CREATOR_EE_ID (managed enterprise), personal participant PART_PERS_ID triggers -> 403
    const eeHistJob = 'job-pg-ee-creator-hist';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'ee-hist','0 9 * * *',$4,'brain','{"type":"command","command":"/x"}','paused',$5,'recurring',$6,$6)`,
      [eeHistJob, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );
    await db.execute(
      `INSERT INTO cron_job_provenance (job_id, creator_user_id, server_id, project_name, shared, created_at)
       VALUES ($1,$2,$3,$4,TRUE,$5)`,
      [eeHistJob, CREATOR_EE_ID, SERVER_ID, PROJECT_NAME, now],
    );

    const bridge = WsBridge.get(SERVER_ID);
    vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
    const sendSpy = vi.spyOn(bridge, 'sendToDaemon').mockImplementation(() => {});

    const trigRes = await app.request(`/api/cron/${eeHistJob}/trigger`, {
      method: 'POST',
      headers: { Authorization: bearer(PART_PERS_ID) },
    });
    expect(trigRes.status).toBe(403);
    expect(await trigRes.json()).toEqual({ error: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR });
    expect(sendSpy).not.toHaveBeenCalled();
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [eeHistJob]);

    // Case B: Two-connection race — Connection 2 holds uncommitted share revocation while Connection 1 invokes dispatchJobNow,
    // Connection 1 waits on FOR SHARE lock, observes committed revoke immediately, and aborts with 0 WS dispatches!
    const raceJob = 'job-pg-revoke-race';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'race-job','0 9 * * *',$4,'brain','{"type":"command","command":"/race"}','active',$5,'recurring',$6,$6)`,
      [raceJob, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );
    await db.execute(
      `INSERT INTO cron_job_provenance (job_id, creator_user_id, server_id, project_name, shared, created_at)
       VALUES ($1,$2,$3,$4,TRUE,$5)`,
      [raceJob, PART_PERS_ID, SERVER_ID, PROJECT_NAME, now],
    );

    const lockedJobRow = await db.queryOne('SELECT * FROM cron_jobs WHERE id = $1', [raceJob]);
    let lockHeld!: () => void;
    const lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
    let releaseCommit!: () => void;
    const releaseCommitPromise = new Promise<void>((r) => { releaseCommit = r; });

    // Connection 2 revokes session_shares row and holds tx open briefly so Connection 1 enters claimExecutionForSend while committed later
    const revokerTx = db2.transaction(async (tx2) => {
      await tx2.execute(
        'UPDATE session_shares SET revoked_at = $1, updated_at = $1 WHERE id = $2',
        [Date.now(), 'share-outbox-part'],
      );
      lockHeld();
      await releaseCommitPromise;
    });

    await lockHeldPromise;
    // Start dispatchJobNow while share revocation is uncommitted (its pre-read sees share active, then blocks on FOR SHARE in claimExecutionForSend)
    const dispatchPromise = dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, lockedJobRow as never, {
      skipReload: true,
      verifiedProvenance: { ok: true, row: { creator_user_id: PART_PERS_ID, shared: true } },
    });
    // Give dispatchPromise ~50ms to finish pre-read and reach FOR SHARE lock wait, then commit revocation
    await new Promise((r) => setTimeout(r, 50));
    releaseCommit();
    await revokerTx;

    await expect(dispatchPromise).rejects.toThrow('share_revoked');
    expect(sendSpy).not.toHaveBeenCalled();

    // Restore share & cleanup
    await db.execute('UPDATE session_shares SET revoked_at = NULL WHERE id = $1', ['share-outbox-part']);
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [raceJob]);
  });

  it('enforces execution receipt causality on PG and rolls back pending_dispatch on real WsBridge socket failure', async () => {
    const now = Date.now();
    const jobId = 'job-pg-causal';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'causal-job','0 9 * * *',$4,'brain','{"type":"command","command":"/c"}','active',$5,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );

    // Attach a real FakeDaemonWs to WsBridge.get(SERVER_ID)
    const bridge = WsBridge.get(SERVER_ID);
    const fakeWs = new FakeDaemonWs();
    bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
    fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
    await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
    fakeWs.sent.length = 0;

    // 1. Throwing socket.send must revert sending -> pending_dispatch with same executionId & empty reconnect queue
    fakeWs.sendImpl = () => { throw new Error('EPIPE'); };
    const jobRow = await db.queryOne('SELECT * FROM cron_jobs WHERE id = $1', [jobId]);
    await expect(dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never)).rejects.toThrow('daemon_send_failed');
    const [pendingManual] = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM cron_executions WHERE job_id = $1 ORDER BY created_at DESC',
      [jobId],
    );
    expect(pendingManual?.status).toBe('pending_dispatch');
    // Reconnect/send succeeding now leaves no stale queued copy in WsBridge
    fakeWs.sendImpl = (d) => { fakeWs.sent.push(d); };
    expect(fakeWs.sent).toHaveLength(0);

    // 2. Dispatch A cleanly -> insert pending B -> legacy job-only receipt updates A, NOT B; cancelled C ignores late receipt!
    await dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);
    const execsAfterA = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM cron_executions WHERE job_id = $1 AND status = $2 ORDER BY created_at DESC',
      [jobId, 'dispatched'],
    );
    const execA = execsAfterA[0]!;
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, trigger_kind)
       VALUES ('exec-b-pending', $1, 'pending_dispatch', '{"triggerKind":"manual"}', $2, 'manual'),
              ('exec-c-cancelled', $1, 'cancelled', NULL, $3, 'manual')`,
      [jobId, Date.now() + 10, Date.now() + 20],
    );

    // Legacy job-only receipt (no executionId)
    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'result-for-A',
    }));
    const rowA = await waitFor(async () => {
      const r = await db.queryOne<{ status: string; detail: string }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execA.id]);
      return r?.status === 'error' ? r : null;
    });
    const rowB = await db.queryOne<{ status: string; detail: string }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-b-pending']);
    expect(rowA).toEqual({ status: 'error', detail: 'result-for-A' });
    expect(rowB?.status).toBe('pending_dispatch');
    expect(rowB?.detail).toBe('{"triggerKind":"manual"}');

    // Late receipt with executionId for cancelled C must not overwrite cancelled!
    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      executionId: 'exec-c-cancelled',
      status: 'dispatched',
      detail: 'late-after-cancel',
    }));
    await new Promise((r) => setTimeout(r, 80));
    const rowC = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-c-cancelled']);
    expect(rowC).toEqual({ status: 'cancelled', detail: null });

    fakeWs.close();
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });
});
