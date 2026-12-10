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
import {
  CRON_DELIVERY_LEDGER_CAPABILITY_V2,
  CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
  CRON_EXACT_SEND_CAPABILITY_V1,
} from '../../shared/cron-types.js';
import { LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL } from '../src/cron/execution-result.js';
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

  it('blocks concurrent team_members delete & machine_groups unlink races, and drops wide payload on downgrade to narrow tab share', async () => {
    const now = Date.now();
    const teamId = 'team-outbox-pg-1';
    const grpUserId = 'usr-outbox-grp-member';
    const jobId = 'job-pg-grp-race';
    await createUser(db, grpUserId);
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1, 'Outbox PG Team', $2, $3) ON CONFLICT DO NOTHING`,
      [teamId, OWNER_ID, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING`,
      [teamId, grpUserId, now],
    );
    await db.execute(
      `INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [SERVER_ID, teamId, now],
    );
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'grp-race-job','0 9 * * *',$4,'brain','{"type":"send","target":"brain","message":"hi"}','active',$5,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );
    await db.execute(
      `INSERT INTO cron_job_provenance (job_id, creator_user_id, server_id, project_name, shared, created_at)
       VALUES ($1,$2,$3,$4,TRUE,$5)`,
      [jobId, grpUserId, SERVER_ID, PROJECT_NAME, now],
    );

    const bridge = WsBridge.get(SERVER_ID);
    vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
    vi.spyOn(bridge, 'hasDaemonCapability').mockImplementation((cap) => cap === CRON_EXACT_SEND_CAPABILITY_V1 || cap === 'turn_authority_revoke_v1');
    const sendSpy = vi.spyOn(bridge, 'sendToDaemon').mockImplementation(() => {});

    // Case A: Concurrent team_members DELETE while dispatchJobNow waits on FOR SHARE -> rejects share_revoked, 0 WS sends
    const jobRow = await db.queryOne('SELECT * FROM cron_jobs WHERE id = $1', [jobId]);
    let lockHeld!: () => void;
    let lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
    let releaseCommit!: () => void;
    let releaseCommitPromise = new Promise<void>((r) => { releaseCommit = r; });

    const delMemberTx = db2.transaction(async (tx2) => {
      await tx2.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [teamId, grpUserId]);
      lockHeld();
      await releaseCommitPromise;
    });
    await lockHeldPromise;
    const p1 = dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never, {
      skipReload: true,
      verifiedProvenance: { ok: true, row: { creator_user_id: grpUserId, shared: true } },
    });
    await new Promise((r) => setTimeout(r, 50));
    releaseCommit();
    await delMemberTx;
    await expect(p1).rejects.toThrow('share_revoked');
    expect(sendSpy).not.toHaveBeenCalled();

    // Restore team_members & active status, test Case B: machine_groups unlink race
    await db.execute('INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)', [teamId, grpUserId, 'member', now]);
    await db.execute('UPDATE cron_jobs SET status = $1 WHERE id = $2', ['active', jobId]);

    lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
    releaseCommitPromise = new Promise<void>((r) => { releaseCommit = r; });
    const unlinkTx = db2.transaction(async (tx2) => {
      await tx2.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [SERVER_ID, teamId]);
      lockHeld();
      await releaseCommitPromise;
    });
    await lockHeldPromise;
    const p2 = dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, { ...(jobRow as Record<string, unknown>), status: 'active' } as never, {
      skipReload: true,
      verifiedProvenance: { ok: true, row: { creator_user_id: grpUserId, shared: true } },
    });
    await new Promise((r) => setTimeout(r, 50));
    releaseCommit();
    await unlinkTx;
    await expect(p2).rejects.toThrow('share_revoked');
    expect(sendSpy).not.toHaveBeenCalled();

    // Case C: Full-node group permission downgrades to a narrow session_share during scheduled dispatch ->
    // pre-lock wide payload MUST be discarded (0 sends on downgrade tick), and next tick sends ONLY narrow shared-tab payload!
    await db.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [SERVER_ID, teamId, now]);
    await createOrUpdateShare(db, {
      id: 'share-outbox-narrow-grp',
      target: { kind: 'main', serverId: SERVER_ID, sessionName: MAIN_SESSION },
      targetUserId: grpUserId,
      role: 'participant',
      createdBy: OWNER_ID,
      now,
    });
    await db.execute('DELETE FROM cron_executions WHERE job_id = $1', [jobId]);
    await db.execute('UPDATE cron_jobs SET status = $1, next_run_at = $2, last_run_at = NULL WHERE id = $3', ['active', now - 1000, jobId]);

    lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
    releaseCommitPromise = new Promise<void>((r) => { releaseCommit = r; });
    const downgradeTx = db2.transaction(async (tx2) => {
      await tx2.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [teamId, grpUserId]);
      lockHeld();
      await releaseCommitPromise;
    });
    await lockHeldPromise;

    const schedPromise = jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    await new Promise((r) => setTimeout(r, 80));
    releaseCommit();
    await downgradeTx;
    await schedPromise;

    // Crucial invariant: NO old wide-scope payload was dispatched on the downgrade tick!
    expect(sendSpy).not.toHaveBeenCalled();
    const execAfterDowngrade = await db.queryOne<{ id: string; status: string }>(
      'SELECT id, status FROM cron_executions WHERE job_id = $1 ORDER BY created_at DESC LIMIT 1',
      [jobId],
    );
    expect(execAfterDowngrade?.status).toBe('pending_dispatch');

    // Retry tick now dispatches ONLY the narrowed shared-tab envelope & exactTargetSessionName!
    await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const dispatchedMsg = JSON.parse(sendSpy.mock.calls[0]![0] as string) as {
      exactTargetSessionName?: string;
      sharedActor?: { origin?: string; snapshot?: { target?: { kind?: string; sessionName?: string } } };
      action?: { target?: string };
    };
    expect(dispatchedMsg.exactTargetSessionName).toBe(MAIN_SESSION);
    expect(dispatchedMsg.action?.target).toBe(MAIN_SESSION);
    expect(dispatchedMsg.sharedActor?.origin).toBe('shared-tab');
    expect(dispatchedMsg.sharedActor?.snapshot?.target).toEqual({
      kind: 'main',
      serverId: SERVER_ID,
      sessionName: MAIN_SESSION,
    });

    await db.execute('DELETE FROM session_shares WHERE id = $1', ['share-outbox-narrow-grp']);
    await db.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [SERVER_ID, teamId]);
    await db.execute('DELETE FROM teams WHERE id = $1', [teamId]);
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
    await db.execute('DELETE FROM users WHERE id = $1', [grpUserId]);
  });

  it('excludes never-sent error manual_dispatch_expired B from legacy job-only cron.p2p_linked and accepts fast executionId P2P receipts', async () => {
    const now = Date.now();
    const jobId = 'job-pg-p2p-causality';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'p2p-causal','0 9 * * *',$4,'brain','{"type":"p2p","topic":"audit","mode":"audit","participants":["w1"],"rounds":1}','active',$5,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );

    const bridge = WsBridge.get(SERVER_ID);
    const fakeWs = new FakeDaemonWs();
    bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
    fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
    await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
    fakeWs.sent.length = 0;

    // Seed dispatched A (older) + never-sent manual_dispatch_expired error B (newer)
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, trigger_kind)
       VALUES ('exec-p2p-a', $1, 'dispatched', NULL, $2, 'manual'),
              ('exec-p2p-b-never', $1, 'error', 'manual_dispatch_expired', $3, 'manual')`,
      [jobId, now - 10_000, now - 5_000],
    );

    // 1. Legacy job-only cron.p2p_linked (no executionId) must update A, NEVER hijack B!
    fakeWs.emit('message', JSON.stringify({
      type: 'cron.p2p_linked',
      jobId,
      discussionId: 'disc-a',
      runId: 'run-a',
    }));
    const updatedA = await waitFor(async () => {
      const r = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-p2p-a']);
      return r?.detail === 'p2p:disc-a' ? r : null;
    });
    expect(updatedA).toEqual({ status: 'dispatched', detail: 'p2p:disc-a' });
    const untouchedB = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-p2p-b-never']);
    expect(untouchedB).toEqual({ status: 'error', detail: 'manual_dispatch_expired' });

    // 2. Fast executionId-bound cron.p2p_linked arriving while row is still 'sending' updates that exact row and settles cleanly
    const outboxDetail = JSON.stringify({ triggerKind: 'manual' });
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, claim_lease_expires_at, trigger_kind)
       VALUES ('exec-p2p-fast', $1, 'sending', $2, $3, $4, 'manual')`,
      [jobId, outboxDetail, now, now + 30_000],
    );
    fakeWs.emit('message', JSON.stringify({
      type: 'cron.p2p_linked',
      jobId,
      executionId: 'exec-p2p-fast',
      discussionId: 'disc-fast',
      runId: 'run-fast',
    }));
    await waitFor(async () => {
      const r = await db.queryOne<{ detail: string | null }>('SELECT detail FROM cron_executions WHERE id = $1', ['exec-p2p-fast']);
      return r?.detail === 'p2p:disc-fast' ? r : null;
    });
    // Settle sending -> dispatched must preserve fast P2P link detail!
    await db.execute(
      'UPDATE cron_executions SET status = $1, detail = CASE WHEN detail IS NOT DISTINCT FROM $2 THEN NULL ELSE detail END, claim_lease_expires_at = NULL WHERE id = $3 AND status = $4',
      ['dispatched', outboxDetail, 'exec-p2p-fast', 'sending'],
    );
    const settledFast = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-p2p-fast']);
    expect(settledFast).toEqual({ status: 'dispatched', detail: 'p2p:disc-fast' });

    fakeWs.close();
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });

  it('refuses dispatch when a timed main share expires during claim lock wait (post-lock timestamp refresh)', async () => {
    const startNow = Date.now();
    const shareId = 'share-outbox-timed-main';
    const timedUserId = 'usr-outbox-timed-part';
    const jobId = 'job-pg-timed-main';
    const expiresAt = startNow + 180;

    await createUser(db, timedUserId);
    await createOrUpdateShare(db, {
      id: shareId,
      target: { kind: 'main', serverId: SERVER_ID, sessionName: MAIN_SESSION },
      targetUserId: timedUserId,
      role: 'participant',
      createdBy: OWNER_ID,
      expiresAt,
      now: startNow,
    });
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'timed-main-job','0 9 * * *',$4,'brain','{"type":"command","command":"/timed"}','active',$5,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, startNow + 60_000, startNow],
    );
    await db.execute(
      `INSERT INTO cron_job_provenance (job_id, creator_user_id, server_id, project_name, shared, created_at)
       VALUES ($1,$2,$3,$4,TRUE,$5)`,
      [jobId, timedUserId, SERVER_ID, PROJECT_NAME, startNow],
    );

    const bridge = WsBridge.get(SERVER_ID);
    vi.spyOn(bridge, 'isDaemonConnected').mockReturnValue(true);
    const sendSpy = vi.spyOn(bridge, 'sendToDaemon').mockImplementation(() => {});

    const jobRow = await db.queryOne('SELECT * FROM cron_jobs WHERE id = $1', [jobId]);
    let lockHeld!: () => void;
    const lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
    let releaseCommit!: () => void;
    const releaseCommitPromise = new Promise<void>((r) => { releaseCommit = r; });

    // Hold row lock on session_shares while expiresAt passes, without changing expires_at
    const holderTx = db2.transaction(async (tx2) => {
      await tx2.execute('UPDATE session_shares SET updated_at = updated_at WHERE id = $1', [shareId]);
      lockHeld();
      await releaseCommitPromise;
    });
    await lockHeldPromise;

    // Pre-lock read sees share still active (Date.now() < expiresAt), then waits on FOR SHARE
    const dispatchPromise = dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never, {
      skipReload: true,
      verifiedProvenance: { ok: true, row: { creator_user_id: timedUserId, shared: true } },
    });

    // Wait strictly past expiresAt before releasing the lock holder
    while (Date.now() <= expiresAt + 30) {
      await new Promise((r) => setTimeout(r, 25));
    }
    releaseCommit();
    await holderTx;

    await expect(dispatchPromise).rejects.toThrow('share_revoked');
    expect(sendSpy).not.toHaveBeenCalled();

    const pausedJob = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [jobId]);
    expect(pausedJob?.status).toBe('paused');

    await db.execute('DELETE FROM session_shares WHERE id = $1', [shareId]);
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
    await db.execute('DELETE FROM users WHERE id = $1', [timedUserId]);
  });

  it('waits for in-flight sending -> dispatched settlement before applying fast legacy job-only receipt so older A stays intact and B gets the receipt', async () => {
    const now = Date.now();
    const jobId = 'job-pg-settle-barrier';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'settle-barrier','0 9 * * *',$4,'brain','{"type":"command","command":"/sb"}','active',$5,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, trigger_kind)
       VALUES ('exec-a-settled', $1, 'dispatched', NULL, $2, 'manual')`,
      [jobId, now - 10_000],
    );

    const bridge = WsBridge.get(SERVER_ID);
    const fakeWs = new FakeDaemonWs();
    bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
    fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
    await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
    fakeWs.sent.length = 0;

    let settleEntered!: () => void;
    const settleEnteredPromise = new Promise<void>((r) => { settleEntered = r; });
    let allowSettle!: () => void;
    const allowSettlePromise = new Promise<void>((r) => { allowSettle = r; });

    // Proxy db so ONLY B's sending -> dispatched settle UPDATE pauses artificially at allowSettlePromise
    const stalledDb: Database = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      exec: db.exec.bind(db),
      close: db.close.bind(db),
      transaction: db.transaction.bind(db),
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE cron_executions SET status = $1, detail = CASE') && params?.[0] === 'dispatched') {
          settleEntered();
          await allowSettlePromise;
        }
        return db.execute(sql, params);
      },
    } as Database;

    const jobRow = await db.queryOne('SELECT * FROM cron_jobs WHERE id = $1', [jobId]);
    const dispatchPromise = dispatchJobNow({ DB: stalledDb, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);
    await settleEnteredPromise;

    // B's frame has been written on WS, and PG still holds B in 'sending'
    const cronFrames = fakeWs.sent
      .map((s) => JSON.parse(s) as { type?: string; executionId?: string })
      .filter((m) => m.type === 'cron.dispatch');
    expect(cronFrames).toHaveLength(1);
    const execBId = cronFrames[0]!.executionId!;
    expect(execBId).toBeTruthy();

    // Legacy daemon emits fast job-only receipt (NO executionId) BEFORE PG settle finishes
    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'fast-no-id-B',
    }));
    await new Promise((r) => setTimeout(r, 60));

    // Must NOT corrupt older dispatched A while B's settlement is in progress
    const rowAWhileBlocked = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-a-settled']);
    const rowBWhileBlocked = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [execBId]);
    expect(rowAWhileBlocked).toEqual({ status: 'dispatched', detail: null });
    expect(rowBWhileBlocked?.status).toBe('sending');

    // Release settlement -> B becomes dispatched -> waiting legacy receipt runs and lands on B, leaving A intact!
    allowSettle();
    await dispatchPromise;

    const rowBUpdated = await waitFor(async () => {
      const r = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execBId]);
      return r?.status === 'error' ? r : null;
    });
    const rowAFinal = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-a-settled']);
    expect(rowAFinal).toEqual({ status: 'dispatched', detail: null });
    expect(rowBUpdated).toEqual({ status: 'error', detail: 'fast-no-id-B' });

    fakeWs.close();
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });

  it('binds legacy job-only receipt to the actually sent executionId on settlement DB failure and cancellation (0 rows), never falling back to older A', async () => {
    const now = Date.now();
    const jobId = 'job-pg-settle-fail-cancel';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'settle-edge','0 9 * * *',$4,'brain','{"type":"command","command":"/se"}','active',$5,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now + 60_000, now],
    );
    await db.execute(
      `INSERT INTO cron_executions (id, job_id, status, detail, created_at, trigger_kind)
       VALUES ('exec-edge-a', $1, 'dispatched', 'A-result', $2, 'manual')`,
      [jobId, now - 10_000],
    );

    const bridge = WsBridge.get(SERVER_ID);
    const fakeWs = new FakeDaemonWs();
    bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
    fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
    await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());

    // Case 1: Settle UPDATE throws after WS send -> legacy job-only receipt still binds B (in 'sending'), NOT older A!
    fakeWs.sent.length = 0;
    let settleEntered1!: () => void;
    const settleEntered1Promise = new Promise<void>((r) => { settleEntered1 = r; });
    let rejectSettle1!: () => void;
    const rejectSettle1Promise = new Promise<void>((r) => { rejectSettle1 = r; });
    const failingSettleDb: Database = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      exec: db.exec.bind(db),
      close: db.close.bind(db),
      transaction: db.transaction.bind(db),
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE cron_executions SET status = $1, detail = CASE') && params?.[0] === 'dispatched') {
          settleEntered1();
          await rejectSettle1Promise;
          throw new Error('pg_settle_temp_failure');
        }
        return db.execute(sql, params);
      },
    } as Database;

    const jobRow = await db.queryOne('SELECT * FROM cron_jobs WHERE id = $1', [jobId]);
    const dispatch1 = dispatchJobNow({ DB: failingSettleDb, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);
    await settleEntered1Promise;
    const sent1 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch');
    expect(sent1).toHaveLength(1);
    const execB1 = sent1[0]!.executionId!;

    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'B1-result',
    }));
    await new Promise((r) => setTimeout(r, 40));
    rejectSettle1();
    await expect(dispatch1).rejects.toThrow('pg_settle_temp_failure');

    const rowB1 = await waitFor(async () => {
      const r = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execB1]);
      return r?.detail === 'B1-result' ? r : null;
    });
    expect(rowB1).toEqual({ status: 'error', detail: 'B1-result' });
    const rowAAfterCase1 = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-edge-a']);
    expect(rowAAfterCase1).toEqual({ status: 'dispatched', detail: 'A-result' });

    // Case 2: B is cancelled while settle UPDATE is waiting (so settle UPDATE updates 0 rows) ->
    // bound receipt target B has status='cancelled', writes 0 rows, and NEVER falls back to A!
    fakeWs.sent.length = 0;
    let settleEntered2!: () => void;
    const settleEntered2Promise = new Promise<void>((r) => { settleEntered2 = r; });
    let allowSettle2!: () => void;
    const allowSettle2Promise = new Promise<void>((r) => { allowSettle2 = r; });
    const cancelRaceDb: Database = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      exec: db.exec.bind(db),
      close: db.close.bind(db),
      transaction: db.transaction.bind(db),
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE cron_executions SET status = $1, detail = CASE') && params?.[0] === 'dispatched') {
          settleEntered2();
          await allowSettle2Promise;
        }
        return db.execute(sql, params);
      },
    } as Database;

    const dispatch2 = dispatchJobNow({ DB: cancelRaceDb, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);
    await settleEntered2Promise;
    const sent2 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch');
    expect(sent2).toHaveLength(1);
    const execB2 = sent2[0]!.executionId!;

    await db.execute('UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2', ['cancelled', execB2]);
    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'B2-cancelled-result',
    }));
    await new Promise((r) => setTimeout(r, 40));
    allowSettle2();
    await dispatch2;
    await new Promise((r) => setTimeout(r, 80));

    const rowB2 = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execB2]);
    expect(rowB2?.status).toBe('cancelled');
    expect(rowB2?.detail).not.toBe('B2-cancelled-result');
    const rowAAfterCase2 = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-edge-a']);
    expect(rowAAfterCase2).toEqual({ status: 'dispatched', detail: 'A-result' });

    // Case 3 (reversed order): PG settle throws & finishSettlement() COMPLETES BEFORE late job-only receipt arrives ->
    // connection's last-sent executionId (B3) is still retained, updates B3 directly, leaves A untouched!
    fakeWs.sent.length = 0;
    const immediateFailDb: Database = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      exec: db.exec.bind(db),
      close: db.close.bind(db),
      transaction: db.transaction.bind(db),
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE cron_executions SET status = $1, detail = CASE') && params?.[0] === 'dispatched') {
          throw new Error('pg_settle_failed_first');
        }
        return db.execute(sql, params);
      },
    } as Database;
    await expect(dispatchJobNow({ DB: immediateFailDb, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never)).rejects.toThrow('pg_settle_failed_first');
    const sent3 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch');
    expect(sent3).toHaveLength(1);
    const execB3 = sent3[0]!.executionId!;

    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'late-B3-result',
    }));
    const rowB3 = await waitFor(async () => {
      const r = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execB3]);
      return r?.detail === 'late-B3-result' ? r : null;
    });
    expect(rowB3).toEqual({ status: 'error', detail: 'late-B3-result' });
    const rowAAfterCase3 = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-edge-a']);
    expect(rowAAfterCase3).toEqual({ status: 'dispatched', detail: 'A-result' });

    // Case 4 (reversed order): B4 is cancelled BEFORE PG settle runs (settle updates 0 rows and completes BEFORE receipt arrives) ->
    // late job-only receipt arrives AFTER finishSettlement(), still binds B4, writes 0 rows (preserves cancelled B4 & A)!
    fakeWs.sent.length = 0;
    const cancelBeforeSettleDb: Database = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      exec: db.exec.bind(db),
      close: db.close.bind(db),
      transaction: db.transaction.bind(db),
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE cron_executions SET status = $1, detail = CASE') && params?.[0] === 'dispatched') {
          await db.execute('UPDATE cron_executions SET status = $1, claim_lease_expires_at = NULL WHERE id = $2', ['cancelled', params[2]]);
        }
        return db.execute(sql, params);
      },
    } as Database;
    await dispatchJobNow({ DB: cancelBeforeSettleDb, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);
    const sent4 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch');
    expect(sent4).toHaveLength(1);
    const execB4 = sent4[0]!.executionId!;

    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'late-B4-cancelled-result',
    }));
    await new Promise((r) => setTimeout(r, 80));
    const rowB4 = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execB4]);
    expect(rowB4?.status).toBe('cancelled');
    expect(rowB4?.detail).not.toBe('late-B4-cancelled-result');
    const rowAAfterCase4 = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', ['exec-edge-a']);
    expect(rowAAfterCase4).toEqual({ status: 'dispatched', detail: 'A-result' });

    // Case 5 (overlapping A/B dispatches): A writes WS first and stays blocked in PG settle;
    // B writes WS second and settles to 'dispatched' first; B's job-only receipt arrives while A is still pending ->
    // MUST target B immediately and leave A untouched once A settles!
    fakeWs.sent.length = 0;
    let settleAEntered!: () => void;
    const settleAEnteredPromise = new Promise<void>((r) => { settleAEntered = r; });
    let releaseA!: () => void;
    const releaseAPromise = new Promise<void>((r) => { releaseA = r; });
    const stalledADb: Database = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      exec: db.exec.bind(db),
      close: db.close.bind(db),
      transaction: db.transaction.bind(db),
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE cron_executions SET status = $1, detail = CASE') && params?.[0] === 'dispatched') {
          settleAEntered();
          await releaseAPromise;
        }
        return db.execute(sql, params);
      },
    } as Database;

    const dispatchAPromise = dispatchJobNow({ DB: stalledADb, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);
    await settleAEnteredPromise;
    await dispatchJobNow({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env, jobRow as never);

    const overlapFrames = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch');
    expect(overlapFrames).toHaveLength(2);
    const execOverlapA = overlapFrames[0]!.executionId!;
    const execOverlapB = overlapFrames[1]!.executionId!;

    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      status: 'error',
      detail: 'B-busy-result',
    }));

    // Even BEFORE A's settle completes, B receives its receipt!
    const rowOverlapB = await waitFor(async () => {
      const r = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execOverlapB]);
      return r?.status === 'error' ? r : null;
    });
    expect(rowOverlapB).toEqual({ status: 'error', detail: 'B-busy-result' });

    releaseA();
    await dispatchAPromise;
    const rowOverlapA = await db.queryOne<{ status: string; detail: string | null }>('SELECT status, detail FROM cron_executions WHERE id = $1', [execOverlapA]);
    expect(rowOverlapA).toEqual({ status: 'dispatched', detail: null });

    fakeWs.close();
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });

  it('retries skipped_busy one-shot job after expires_at until delivered, exposes pending state via API, and only then marks expired', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 16, 1, 0); // 2026-12-11 00:01 CST
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    try {
      const bridge = WsBridge.get(SERVER_ID);
      const fakeWs = new FakeDaemonWs();
      bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
      fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      fakeWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 1,
        sentAt: baseNow,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      fakeWs.sent.length = 0;

      const jobId = 'job-pg-oneshot-busy-retry';
      const expiresAt = baseNow + 45_000;
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, target_session_name, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'xrvd8de2_xop_inject_0001','1 0 11 12 *',$4,'brain',$5,$6,'Asia/Shanghai','active',$7,$8,'until_complete',$9,$9)`,
        [
          jobId,
          SERVER_ID,
          OWNER_ID,
          PROJECT_NAME,
          MAIN_SESSION,
          JSON.stringify({ type: 'command', command: 'inject payload', onlyWhenIdle: true }),
          baseNow - 1000,
          expiresAt,
          baseNow - 60_000,
        ],
      );

      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const firstDispatches = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === jobId);
      expect(firstDispatches).toHaveLength(1);
      const execId = firstDispatches[0]!.executionId!;

      // Daemon reports skipped_busy while session is busy
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId,
        executionId: execId,
        status: 'skipped_busy',
        detail: `Cron target session is busy: ${MAIN_SESSION} (streaming)`,
      }));

      const retryingExec = await waitFor(async () => {
        const r = await db.queryOne<{ status: string; claim_lease_expires_at: number | string | null }>(
          'SELECT status, claim_lease_expires_at FROM cron_executions WHERE id = $1',
          [execId],
        );
        return r?.status === 'awaiting_retry' ? r : null;
      }, 2000);
      expect(retryingExec.status).toBe('awaiting_retry');
      expect(Number(retryingExec.claim_lease_expires_at)).toBeGreaterThan(baseNow);

      // Job must NOT be marked expired while delivery is still pending
      const midJob = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [jobId]);
      expect(midJob?.status).toBe('active');

      // API reports pending delivery metadata so UI does not render plain expired
      const listRes = await app.request(`/api/cron?serverId=${SERVER_ID}`, {
        headers: { Authorization: bearer(OWNER_ID) },
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json() as { jobs: Array<Record<string, unknown>> };
      const apiJob = listBody.jobs.find((j) => j.id === jobId);
      expect(apiJob?.has_pending_delivery).toBe(true);
      expect(apiJob?.pending_delivery_status).toBe('awaiting_retry');

      // Execution history API sanitizes outbox JSON to human-readable busy detail while retrying
      const histBusyRes = await app.request(`/api/cron/${jobId}/executions`, {
        headers: { Authorization: bearer(OWNER_ID) },
      });
      expect(histBusyRes.status).toBe(200);
      const histBusyBody = await histBusyRes.json() as { executions: Array<{ status: string; detail: string | null }> };
      expect(histBusyBody.executions[0]).toMatchObject({
        status: 'awaiting_retry',
        detail: `Cron target session is busy: ${MAIN_SESSION} (streaming)`,
      });

      // Advance past expiresAt AND retry backoff window -> retry must still dispatch with same executionId
      fakeWs.sent.length = 0;
      vi.setSystemTime(expiresAt + 120_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const retriedDispatches = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === jobId);
      expect(retriedDispatches).toHaveLength(1);
      expect(retriedDispatches[0]!.executionId).toBe(execId);

      // Session is now idle and accepts delivery
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId,
        executionId: execId,
        status: 'dispatched',
        detail: 'Delivered after idle',
      }));

      const settledJob = await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [jobId]);
        return r?.status === 'expired' ? r : null;
      }, 2000);
      expect(settledJob.status).toBe('expired');

      const finalExec = await db.queryOne<{ status: string; detail: string | null }>(
        'SELECT status, detail FROM cron_executions WHERE id = $1',
        [execId],
      );
      expect(finalExec).toEqual({ status: 'dispatched', detail: 'Delivered after idle' });

      fakeWs.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('claims and delivers an unclaimed occurrence whose next_run_at was before expires_at even after expires_at passed', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 16, 10, 0);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    try {
      const bridge = WsBridge.get(SERVER_ID);
      const fakeWs = new FakeDaemonWs();
      bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
      fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      fakeWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 1,
        sentAt: baseNow,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      fakeWs.sent.length = 0;

      const jobId = 'job-pg-late-catchup';
      const dueAt = baseNow - 300_000;
      const expiresAt = baseNow - 60_000; // missed tick: dueAt <= expiresAt < baseNow
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'late-catchup','1 0 11 12 *',$4,'brain','{"type":"command","command":"catch up"}','Asia/Shanghai','active',$5,$6,'recurring',$7,$7)`,
        [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, dueAt, expiresAt, dueAt - 60_000],
      );

      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const dispatches = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === jobId);
      expect(dispatches).toHaveLength(1);
      const execId = dispatches[0]!.executionId!;

      const duringJob = await db.queryOne<{ status: string; next_run_at: number | string | null }>(
        'SELECT status, next_run_at FROM cron_jobs WHERE id = $1',
        [jobId],
      );
      expect(duringJob?.status).toBe('active');
      expect(Number(duringJob?.next_run_at)).toBeGreaterThan(expiresAt);

      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId,
        executionId: execId,
        status: 'dispatched',
        detail: 'Delivered late catch-up',
      }));

      const settledJob = await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [jobId]);
        return r?.status === 'expired' ? r : null;
      }, 2000);
      expect(settledJob.status).toBe('expired');

      // Subsequent tick must not re-fire
      fakeWs.sent.length = 0;
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      expect(fakeWs.sent.filter((s) => s.includes(jobId))).toHaveLength(0);

      fakeWs.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps non-final recurring skipped_busy immediate without retry backlog', async () => {
    const bridge = WsBridge.get(SERVER_ID);
    const fakeWs = new FakeDaemonWs();
    bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
    fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
    await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
    fakeWs.sent.length = 0;

    const now = Date.now();
    const jobId = 'job-pg-recurring-busy-skip';
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
       VALUES ($1,$2,$3,'rec-skip','*/5 * * * *',$4,'brain','{"type":"command","command":"tick","onlyWhenIdle":true}','active',$5,NULL,'recurring',$6,$6)`,
      [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, now - 1000, now - 60_000],
    );

    await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
    const dispatches = fakeWs.sent
      .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
      .filter((m) => m.type === 'cron.dispatch' && m.jobId === jobId);
    expect(dispatches).toHaveLength(1);
    const execId = dispatches[0]!.executionId!;

    fakeWs.emit('message', JSON.stringify({
      type: 'cron.command_result',
      jobId,
      executionId: execId,
      status: 'skipped_busy',
      detail: 'busy',
    }));

    const skippedExec = await waitFor(async () => {
      const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [execId]);
      return r?.status === 'skipped_busy' ? r : null;
    }, 2000);
    expect(skippedExec.status).toBe('skipped_busy');

    fakeWs.close();
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });

  it('recovers lost awaiting_receipt frames, prevents earlier receipt from expiring unconfirmed final send, and records receipt_uncertain on expiry without late override', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 17, 0, 0);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    try {
      const bridge = WsBridge.get(SERVER_ID);
      const fakeWs = new FakeDaemonWs();
      bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
      fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      fakeWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 1,
        sentAt: baseNow,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      fakeWs.sent.length = 0;

      // Part A: lost skipped_busy receipt -> stays awaiting_receipt until 60s lease, recovers with SAME executionId, then delivers past 20m & expires!
      const jobId = 'job-pg-lost-receipt-recover';
      const expiresAt = baseNow + 30_000;
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'lost-receipt','1 0 11 12 *',$4,'brain','{"type":"command","command":"run","onlyWhenIdle":true}','Asia/Shanghai','active',$5,$6,'until_complete',$7,$7)`,
        [jobId, SERVER_ID, OWNER_ID, PROJECT_NAME, baseNow - 1000, expiresAt, baseNow - 60_000],
      );

      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const sent1 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch' && m.jobId === jobId);
      expect(sent1).toHaveLength(1);
      const execId = sent1[0]!.executionId!;

      const afterWs = await db.queryOne<{ status: string; receipt_state: string | null }>(
        'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
        [execId],
      );
      expect(afterWs).toEqual({ status: 'dispatched', receipt_state: 'awaiting_receipt' });

      // API shows pending delivery while awaiting_receipt even though status='dispatched'
      const apiMid = await app.request(`/api/cron?serverId=${SERVER_ID}`, { headers: { Authorization: bearer(OWNER_ID) } });
      const apiMidBody = await apiMid.json() as { jobs: Array<Record<string, unknown>> };
      expect(apiMidBody.jobs.find((j) => j.id === jobId)?.pending_delivery_status).toBe('awaiting_receipt');

      // Advance 20 minutes (> 15m old sweep!) with NO receipt yet -> must still recover (NOT expire!), NOT lose message
      fakeWs.sent.length = 0;
      vi.setSystemTime(baseNow + 20 * 60_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const recovered = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string }).filter((m) => m.type === 'cron.dispatch' && m.jobId === jobId);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.executionId).toBe(execId);

      // Earlier occurrence receipt on a sibling row must NOT expire job while execId is unconfirmed!
      await db.execute(
        `INSERT INTO cron_executions (id, job_id, status, detail, created_at, trigger_kind, receipt_state)
         VALUES ('exec-prev-confirmed', $1, 'dispatched', NULL, $2, 'scheduled', 'awaiting_receipt')`,
        [jobId, baseNow - 120_000],
      );
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId,
        executionId: 'exec-prev-confirmed',
        status: 'dispatched',
        detail: 'prev ok',
      }));
      await new Promise((r) => setTimeout(r, 60));
      const jobStillActive = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [jobId]);
      expect(jobStillActive?.status).toBe('active');

      // Now advance past 24h without ever confirming execId -> must explicitly mark error + receipt_uncertain, NOT dispatched
      vi.setSystemTime(baseNow + 25 * 60 * 60_000);
      fakeWs.sent.length = 0;
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      expect(fakeWs.sent.filter((s) => s.includes(jobId))).toHaveLength(0);

      const uncertainExec = await db.queryOne<{ status: string; receipt_state: string | null; detail: string | null }>(
        'SELECT status, receipt_state, detail FROM cron_executions WHERE id = $1',
        [execId],
      );
      expect(uncertainExec?.status).toBe('error');
      expect(uncertainExec?.receipt_state).toBe('uncertain');
      expect(uncertainExec?.detail).toContain('receipt_uncertain');

      const expiredJob = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [jobId]);
      expect(expiredJob?.status).toBe('expired');

      // Late COMMAND_RESULT after terminal uncertain must NOT overwrite status/detail
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId,
        executionId: execId,
        status: 'dispatched',
        detail: 'late spoofed delivery',
      }));
      await new Promise((r) => setTimeout(r, 60));
      const afterLate = await db.queryOne<{ status: string; receipt_state: string | null; detail: string | null }>(
        'SELECT status, receipt_state, detail FROM cron_executions WHERE id = $1',
        [execId],
      );
      expect(afterLate?.status).toBe('error');
      expect(afterLate?.receipt_state).toBe('uncertain');

      fakeWs.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies delayed skipped_busy by original occurrence_meta (not live next_run_at) and never regresses next_run_at on offline retry', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 18, 0, 30);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    try {
      const bridge = WsBridge.get(SERVER_ID);
      const fakeWs = new FakeDaemonWs();
      bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
      fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      fakeWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 1,
        sentAt: baseNow,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      fakeWs.sent.length = 0;

      // Case 1 (P0 #2): ordinary recurring job fires non-final Occ1, then final Occ2 is claimed (live job.next_run_at > expires_at),
      // then delayed skipped_busy arrives for Occ1 -> Occ1 MUST stay skipped_busy (NOT retry as final!) and NOT expire Occ2!
      const recJobId = 'job-pg-occ-meta-recurring';
      const recExpiresAt = baseNow + 55_000;
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'occ-meta-rec','* * * * *',$4,'brain','{"type":"command","command":"tick","onlyWhenIdle":true}','UTC','active',$5,$6,'recurring',$7,$7)`,
        [recJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, baseNow - 1000, recExpiresAt, baseNow - 60_000],
      );
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const occ1 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string }).find((m) => m.type === 'cron.dispatch' && m.jobId === recJobId)!;
      expect(occ1).toBeTruthy();

      // Advance past minute 1 (35s later, still within occ1's 60s receipt lease) so Occ2 (final, nextRunAt > recExpiresAt) claims
      fakeWs.sent.length = 0;
      vi.setSystemTime(baseNow + 35_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const occ2 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string }).find((m) => m.type === 'cron.dispatch' && m.jobId === recJobId)!;
      expect(occ2).toBeTruthy();
      expect(occ2.executionId).not.toBe(occ1.executionId);

      // Delayed skipped_busy arrives for Occ1 -> stays skipped_busy (NOT awaiting_retry!), job stays active for Occ2
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: recJobId,
        executionId: occ1.executionId,
        status: 'skipped_busy',
        detail: 'occ1 late busy',
      }));
      const occ1Row = await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [occ1.executionId]);
        return r?.status === 'skipped_busy' ? r : null;
      }, 2000);
      expect(occ1Row.status).toBe('skipped_busy');
      const recJobMid = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [recJobId]);
      expect(recJobMid?.status).toBe('active');

      // Case 2 (P0 #3): until_complete 5m recurring job busy -> awaiting_retry -> daemon offline during recovery ->
      // next_run_at arrives and claims OccB; offline OccA in pending_dispatch NEVER regresses cron_jobs.next_run_at
      // and is terminated as skipped_busy instead of dispatching past its nextRunAt!
      const ucJobId = 'job-pg-offline-no-regress';
      const t0 = Date.UTC(2026, 11, 10, 19, 0, 0);
      vi.setSystemTime(t0);
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'uc-offline','*/5 * * * *',$4,'brain','{"type":"command","command":"uc","onlyWhenIdle":true}','UTC','active',$5,NULL,'until_complete',$6,$6)`,
        [ucJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, t0 - 1000, t0 - 60_000],
      );
      fakeWs.sent.length = 0;
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const ucExec1 = fakeWs.sent.map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string }).find((m) => m.type === 'cron.dispatch' && m.jobId === ucJobId)!.executionId!;

      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: ucJobId,
        executionId: ucExec1,
        status: 'skipped_busy',
        detail: 'busy at t0',
      }));
      await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [ucExec1]);
        return r?.status === 'awaiting_retry' ? r : null;
      }, 2000);

      // Disconnect daemon -> recoverPendingDispatches moves ucExec1 -> dispatching -> offline reverts to pending_dispatch
      fakeWs.close();
      fakeWs.emit('close');
      await waitFor(() => !bridge.isDaemonConnected());
      vi.setSystemTime(t0 + 40_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const jobAfterOffline = await db.queryOne<{ next_run_at: number | string }>('SELECT next_run_at FROM cron_jobs WHERE id = $1', [ucJobId]);
      expect(Number(jobAfterOffline?.next_run_at)).toBe(t0 + 5 * 60_000);
      const ucExec1Offline = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [ucExec1]);
      expect(ucExec1Offline?.status).toBe('pending_dispatch');

      // Reconnect daemon PAST t0 + 5m: ucExec1 MUST terminate as skipped_busy (NOT bypass deadline/supersession!),
      // and ONLY OccB (new executionId) dispatches while next_run_at advances cleanly to t0 + 10m!
      const fakeWs2 = new FakeDaemonWs();
      bridge.handleDaemonConnection(fakeWs2 as never, db, {} as never);
      fakeWs2.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      fakeWs2.sent.length = 0;

      vi.setSystemTime(t0 + 5 * 60_000 + 5_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const sentAfterReconnect = fakeWs2.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === ucJobId);
      expect(sentAfterReconnect).toHaveLength(1);
      expect(sentAfterReconnect[0]!.executionId).not.toBe(ucExec1);

      const ucExec1Final = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [ucExec1]);
      expect(ucExec1Final?.status).toBe('skipped_busy');
      const jobAfterOccB = await db.queryOne<{ next_run_at: number | string }>('SELECT next_run_at FROM cron_jobs WHERE id = $1', [ucJobId]);
      expect(Number(jobAfterOccB?.next_run_at)).toBe(t0 + 10 * 60_000);

      fakeWs2.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = ANY($1::text[])', [[recJobId, ucJobId]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles legacy daemon version skew: rotates proven skipped_busy retries safely and rejects legacy duplicate-accepted receipts as unconfirmed', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 20, 0, 0);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    const busyJobId = 'job-pg-legacy-busy';
    const dupJobId = 'job-pg-legacy-dup';
    try {
      // Legacy daemon connects WITHOUT CRON_DELIVERY_LEDGER_CAPABILITY_V2
      const bridge = WsBridge.get(SERVER_ID);
      const fakeWs = new FakeDaemonWs();
      bridge.handleDaemonConnection(fakeWs as never, db, {} as never);
      fakeWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      fakeWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 2,
        sentAt: baseNow,
        capabilities: [CRON_EXACT_SEND_CAPABILITY_V1],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_EXACT_SEND_CAPABILITY_V1));
      expect(bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2)).toBe(false);
      fakeWs.sent.length = 0;

      // Job 1: one-shot job hits skipped_busy on legacy daemon -> rotates to fresh retry executionId -> legacy real receipt confirms & expires
      const expiresAt = baseNow + 45_000;
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, target_session_name, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'legacy-oneshot-busy','1 0 11 12 *',$4,'brain',$5,$6,'Asia/Shanghai','active',$7,$8,'until_complete',$9,$9)`,
        [
          busyJobId,
          SERVER_ID,
          OWNER_ID,
          PROJECT_NAME,
          MAIN_SESSION,
          JSON.stringify({ type: 'command', command: 'legacy retry cmd', onlyWhenIdle: true }),
          baseNow - 1000,
          expiresAt,
          baseNow - 60_000,
        ],
      );

      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const firstSent = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .find((m) => m.type === 'cron.dispatch' && m.jobId === busyJobId)!;
      expect(firstSent).toBeTruthy();
      const exec1 = firstSent.executionId!;

      // Legacy daemon sends skipped_busy (no ledgerState, and old SQLite ledger retained exec1)
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: busyJobId,
        executionId: exec1,
        status: 'skipped_busy',
        detail: `Cron target session is busy: ${MAIN_SESSION} (streaming)`,
      }));
      await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [exec1]);
        return r?.status === 'awaiting_retry' ? r : null;
      }, 2000);

      // Even if a legacy daemon replays duplicate-accepted for exec1 prematurely, it is NEVER marked confirmed
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: busyJobId,
        executionId: exec1,
        status: 'dispatched',
        detail: LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL,
      }));
      await new Promise((r) => setTimeout(r, 80));
      const stillRetrying = await db.queryOne<{ status: string; receipt_state: string | null }>(
        'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
        [exec1],
      );
      expect(stillRetrying).toEqual({ status: 'awaiting_retry', receipt_state: null });

      // Advance past expiresAt + retry backoff: legacy-compatible rotation supersedes exec1 and sends fresh exec2
      fakeWs.sent.length = 0;
      vi.setSystemTime(expiresAt + 120_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);

      const retriedSent = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === busyJobId);
      expect(retriedSent).toHaveLength(1);
      const exec2 = retriedSent[0]!.executionId!;
      expect(exec2).not.toBe(exec1);

      const exec1Superseded = await db.queryOne<{ status: string; receipt_state: string | null }>(
        'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
        [exec1],
      );
      expect(exec1Superseded).toEqual({ status: 'skipped_busy', receipt_state: null });

      // Normal legacy delivery receipt (NO ledgerState) arrives for exec2 -> confirms and settles job to expired
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: busyJobId,
        executionId: exec2,
        status: 'dispatched',
        detail: JSON.stringify({ dispatchId: 'leg-disp-1', deliveries: [{ target: MAIN_SESSION, status: 'delivered' }] }),
      }));
      const settledBusyJob = await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [busyJobId]);
        return r?.status === 'expired' ? r : null;
      }, 2000);
      expect(settledBusyJob.status).toBe('expired');
      const exec2Final = await db.queryOne<{ status: string; receipt_state: string | null }>(
        'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
        [exec2],
      );
      expect(exec2Final).toEqual({ status: 'dispatched', receipt_state: 'confirmed' });

      // Job 2: unconfirmed dispatched recovery keeps same executionId; legacy duplicate-accepted response
      // (without ledgerState) must move to receipt_state='accepted', NEVER 'confirmed' or silent expiry,
      // and transition to explicit 'error' / 'uncertain' after its bounded wait expires.
      const dupNow = expiresAt + 125_000;
      vi.setSystemTime(dupNow);
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'legacy-dup-accept','1 0 11 12 *',$4,'brain','{"type":"command","command":"dup check"}','Asia/Shanghai','active',$5,$6,'until_complete',$7,$7)`,
        [dupJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, dupNow - 1000, dupNow + 30_000, dupNow - 60_000],
      );
      fakeWs.sent.length = 0;
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const dupFirst = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .find((m) => m.type === 'cron.dispatch' && m.jobId === dupJobId)!;
      const dupExecId = dupFirst.executionId!;

      // Advance 65s so unconfirmed receipt lease expires -> recovery replays SAME dupExecId
      fakeWs.sent.length = 0;
      vi.setSystemTime(dupNow + 65_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const dupReplay = fakeWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .find((m) => m.type === 'cron.dispatch' && m.jobId === dupJobId)!;
      expect(dupReplay.executionId).toBe(dupExecId);

      // Legacy daemon replies with fixed duplicate-accepted message (no ledgerState)
      fakeWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: dupJobId,
        executionId: dupExecId,
        status: 'dispatched',
        detail: LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL,
      }));
      const acceptedRow = await waitFor(async () => {
        const r = await db.queryOne<{ status: string; receipt_state: string | null; claim_lease_expires_at: number | string | null }>(
          'SELECT status, receipt_state, claim_lease_expires_at FROM cron_executions WHERE id = $1',
          [dupExecId],
        );
        return r?.receipt_state === 'accepted' ? r : null;
      }, 2000);
      expect(acceptedRow.status).toBe('dispatched');
      expect(Number(acceptedRow.claim_lease_expires_at)).toBeGreaterThan(dupNow + 65_000);
      const dupJobStillActive = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [dupJobId]);
      expect(dupJobStillActive?.status).toBe('active');

      // Advance past 20m accepted wait lease -> settles explicitly as error / uncertain + expired (never false confirmed)
      vi.setSystemTime(dupNow + 22 * 60_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const uncertainRow = await db.queryOne<{ status: string; receipt_state: string | null }>(
        'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
        [dupExecId],
      );
      expect(uncertainRow).toEqual({ status: 'error', receipt_state: 'uncertain' });
      const dupJobSettled = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [dupJobId]);
      expect(dupJobSettled?.status).toBe('expired');

      fakeWs.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = ANY($1::text[])', [[busyJobId, dupJobId]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never rotates executionId after V2 busy -> same-ID resend -> lost receipt or sending crash when daemon later downgrades to legacy', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 21, 0, 0);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    const v2DowngradeJobId = 'job-pg-v2-busy-downgrade';
    const v2CrashJobId = 'job-pg-v2-sending-crash-downgrade';
    try {
      const bridge = WsBridge.get(SERVER_ID);
      const v2Ws = new FakeDaemonWs();
      bridge.handleDaemonConnection(v2Ws as never, db, {} as never);
      v2Ws.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      v2Ws.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 1,
        sentAt: baseNow,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      v2Ws.sent.length = 0;

      // Case A: V2 busy -> same-ID resend delivers but receipt is lost -> daemon reconnects WITHOUT V2 capability
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'v2-busy-downgrade','1 0 11 12 *',$4,'brain','{"type":"command","command":"v2 downgrade","onlyWhenIdle":true}','Asia/Shanghai','active',$5,$6,'until_complete',$7,$7)`,
        [v2DowngradeJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, baseNow - 1000, baseNow + 45_000, baseNow - 60_000],
      );
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const firstA = v2Ws.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .find((m) => m.type === 'cron.dispatch' && m.jobId === v2DowngradeJobId)!;
      const execA = firstA.executionId!;

      // V2 reports skipped_busy (clears SQLite ledger and must NOT record skippedBusyExecutionId)
      v2Ws.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: v2DowngradeJobId,
        executionId: execA,
        status: 'skipped_busy',
        detail: 'busy on v2',
      }));
      const retryRowA = await waitFor(async () => {
        const r = await db.queryOne<{ status: string; occurrence_meta: string | null }>(
          'SELECT status, occurrence_meta FROM cron_executions WHERE id = $1',
          [execA],
        );
        return r?.status === 'awaiting_retry' ? r : null;
      }, 2000);
      expect(JSON.parse(retryRowA.occurrence_meta!).skippedBusyExecutionId).toBeNull();

      // V2 retry sends SAME execA and daemon executes it, but receipt is lost
      v2Ws.sent.length = 0;
      vi.setSystemTime(baseNow + 35_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const resentA = v2Ws.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === v2DowngradeJobId);
      expect(resentA).toHaveLength(1);
      expect(resentA[0]!.executionId).toBe(execA);

      // Simulate daemon downgrade/reconnect WITHOUT CRON_DELIVERY_LEDGER_CAPABILITY_V2
      v2Ws.close();
      v2Ws.emit('close');
      await waitFor(() => !bridge.isDaemonConnected());

      const legacyWs = new FakeDaemonWs();
      bridge.handleDaemonConnection(legacyWs as never, db, {} as never);
      legacyWs.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      legacyWs.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 2,
        sentAt: baseNow + 100_000,
        capabilities: [CRON_EXACT_SEND_CAPABILITY_V1],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_EXACT_SEND_CAPABILITY_V1));
      expect(bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2)).toBe(false);
      legacyWs.sent.length = 0;

      // Receipt lease expires after downgrade -> recovery MUST replay SAME execA (no new executionId!)
      vi.setSystemTime(baseNow + 105_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const downgradeReplays = legacyWs.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === v2DowngradeJobId);
      expect(downgradeReplays).toHaveLength(1);
      expect(downgradeReplays[0]!.executionId).toBe(execA);

      const execCountA = await db.queryOne<{ cnt: number | string }>('SELECT COUNT(*) AS cnt FROM cron_executions WHERE job_id = $1', [v2DowngradeJobId]);
      expect(Number(execCountA?.cnt)).toBe(1);

      // Legacy daemon replies with duplicate-accepted -> stays accepted (NOT confirmed / expired)
      legacyWs.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: v2DowngradeJobId,
        executionId: execA,
        status: 'dispatched',
        detail: LEGACY_CRON_DUPLICATE_ACCEPTED_DETAIL,
      }));
      const acceptedAfterDowngrade = await waitFor(async () => {
        const r = await db.queryOne<{ status: string; receipt_state: string | null }>(
          'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
          [execA],
        );
        return r?.receipt_state === 'accepted' ? r : null;
      }, 2000);
      expect(acceptedAfterDowngrade.status).toBe('dispatched');

      // Case B: V2 busy -> same-ID resend crashes right in `sending` BEFORE settle -> downgrade to legacy
      legacyWs.close();
      legacyWs.emit('close');
      await waitFor(() => !bridge.isDaemonConnected());

      const v2Ws2 = new FakeDaemonWs();
      bridge.handleDaemonConnection(v2Ws2 as never, db, {} as never);
      v2Ws2.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      v2Ws2.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 3,
        sentAt: baseNow + 110_000,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      v2Ws2.sent.length = 0;

      const crashNow = baseNow + 115_000;
      vi.setSystemTime(crashNow);
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'v2-crash-sending','1 0 11 12 *',$4,'brain','{"type":"command","command":"v2 crash sending","onlyWhenIdle":true}','Asia/Shanghai','active',$5,$6,'until_complete',$7,$7)`,
        [v2CrashJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, crashNow - 1000, crashNow + 45_000, crashNow - 60_000],
      );
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const execB = v2Ws2.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .find((m) => m.type === 'cron.dispatch' && m.jobId === v2CrashJobId)!.executionId!;

      v2Ws2.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: v2CrashJobId,
        executionId: execB,
        status: 'skipped_busy',
        detail: 'busy before crash',
      }));
      await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_executions WHERE id = $1', [execB]);
        return r?.status === 'awaiting_retry' ? r : null;
      }, 2000);

      // Simulate server crash right after WS write BEFORE sending -> dispatched settle completes
      v2Ws2.sent.length = 0;
      vi.setSystemTime(crashNow + 35_000);
      const origExecute = db.execute.bind(db);
      const execSpy = vi.spyOn(db, 'execute').mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('receipt_state = COALESCE(receipt_state')) {
          throw new Error('simulated crash before settle');
        }
        return origExecute(sql, params);
      });
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      execSpy.mockRestore();

      const stuckSending = await db.queryOne<{ status: string; occurrence_meta: string | null }>(
        'SELECT status, occurrence_meta FROM cron_executions WHERE id = $1',
        [execB],
      );
      expect(stuckSending?.status).toBe('sending');
      const stuckMeta = JSON.parse(stuckSending!.occurrence_meta!);
      expect(stuckMeta.skippedBusyExecutionId).toBeNull();
      expect(stuckMeta.execSendCount).toBe(2);

      // Reconnect as legacy daemon after sending lease expires -> MUST recover with SAME execB!
      v2Ws2.close();
      v2Ws2.emit('close');
      await waitFor(() => !bridge.isDaemonConnected());
      const legacyWs2 = new FakeDaemonWs();
      bridge.handleDaemonConnection(legacyWs2 as never, db, {} as never);
      legacyWs2.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      legacyWs2.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 4,
        sentAt: crashNow + 100_000,
        capabilities: [CRON_EXACT_SEND_CAPABILITY_V1],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_EXACT_SEND_CAPABILITY_V1));
      legacyWs2.sent.length = 0;

      vi.setSystemTime(crashNow + 105_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const recoveredReplaysB = legacyWs2.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === v2CrashJobId);
      expect(recoveredReplaysB).toHaveLength(1);
      expect(recoveredReplaysB[0]!.executionId).toBe(execB);

      // Late skipped_busy arriving after unconfirmed resend must NOT enable busy rotation or retry:
      // keeps SAME execB under bounded accepted state -> uncertain on timeout!
      legacyWs2.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: v2CrashJobId,
        executionId: execB,
        status: 'skipped_busy',
        detail: 'late busy from ambiguous attempt',
      }));
      const lateBusySafe = await waitFor(async () => {
        const r = await db.queryOne<{ status: string; receipt_state: string | null; occurrence_meta: string | null }>(
          'SELECT status, receipt_state, occurrence_meta FROM cron_executions WHERE id = $1',
          [execB],
        );
        return r?.receipt_state === 'accepted' ? r : null;
      }, 2000);
      expect(lateBusySafe.status).toBe('dispatched');
      expect(JSON.parse(lateBusySafe.occurrence_meta!).skippedBusyExecutionId).toBeNull();

      legacyWs2.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = ANY($1::text[])', [[v2DowngradeJobId, v2CrashJobId]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retrying same executionId on V2 daemon when first skipped_busy receipt is lost, second attempt is still busy, and later succeeds idle past expires_at', async () => {
    const baseNow = Date.UTC(2026, 11, 10, 22, 0, 0);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(baseNow);
    const v2RetryLostJobId = 'job-pg-v2-lost-busy-then-busy-then-idle';
    try {
      const bridge = WsBridge.get(SERVER_ID);
      const v2Ws = new FakeDaemonWs();
      bridge.handleDaemonConnection(v2Ws as never, db, {} as never);
      v2Ws.emit('message', JSON.stringify({ type: 'auth', serverId: SERVER_ID, token: DAEMON_TOKEN }));
      await waitFor(() => bridge.isAuthenticated && bridge.isDaemonConnected());
      v2Ws.emit('message', JSON.stringify({
        type: 'daemon.hello',
        daemonId: SERVER_ID,
        helloEpoch: 1,
        sentAt: baseNow,
        capabilities: [CRON_DELIVERY_LEDGER_CAPABILITY_V2],
      }));
      await waitFor(() => bridge.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2));
      v2Ws.sent.length = 0;

      const expiresAt = baseNow + 45_000;
      await db.execute(
        `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, next_run_at, expires_at, completion_policy, created_at, updated_at)
         VALUES ($1,$2,$3,'v2-lost-busy-recover','1 0 11 12 *',$4,'brain','{"type":"command","command":"v2 recover busy","onlyWhenIdle":true}','Asia/Shanghai','active',$5,$6,'until_complete',$7,$7)`,
        [v2RetryLostJobId, SERVER_ID, OWNER_ID, PROJECT_NAME, baseNow - 1000, expiresAt, baseNow - 60_000],
      );

      // 1. Initial V2 dispatch: daemon released ledger on busy, but skipped_busy receipt is lost due to disconnect
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const sent1 = v2Ws.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === v2RetryLostJobId);
      expect(sent1).toHaveLength(1);
      const execId = sent1[0]!.executionId!;

      // 2. 65s later (past expires_at + 60s awaiting_receipt lease): server recovers same execId (unconfirmedPriorSend=true)
      v2Ws.sent.length = 0;
      vi.setSystemTime(baseNow + 65_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const sent2 = v2Ws.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === v2RetryLostJobId);
      expect(sent2).toHaveLength(1);
      expect(sent2[0]!.executionId).toBe(execId);

      // 3. Target is STILL busy on attempt 2 -> V2 daemon deletes ledger & reports skipped_busy -> MUST schedule awaiting_retry (NOT accepted/uncertain!)
      v2Ws.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: v2RetryLostJobId,
        executionId: execId,
        status: 'skipped_busy',
        detail: 'still busy on v2 attempt 2',
      }));
      const retryRow = await waitFor(async () => {
        const r = await db.queryOne<{ status: string; receipt_state: string | null; occurrence_meta: string | null }>(
          'SELECT status, receipt_state, occurrence_meta FROM cron_executions WHERE id = $1',
          [execId],
        );
        return r?.status === 'awaiting_retry' ? r : null;
      }, 2000);
      expect(retryRow.receipt_state).toBeNull();
      const retryMeta = JSON.parse(retryRow.occurrence_meta!);
      expect(retryMeta.unconfirmedPriorSend).toBe(true);
      expect(retryMeta.skippedBusyExecutionId).toBeNull();

      // 4. Advance past 25m (beyond the old 20m accepted ceiling) and retry -> sends SAME execId, target is now idle -> delivers & expires!
      v2Ws.sent.length = 0;
      vi.setSystemTime(baseNow + 25 * 60_000);
      await jobDispatchCron({ DB: db, JWT_SIGNING_KEY: JWT_KEY } as Env);
      const sent3 = v2Ws.sent
        .map((s) => JSON.parse(s) as { type?: string; jobId?: string; executionId?: string })
        .filter((m) => m.type === 'cron.dispatch' && m.jobId === v2RetryLostJobId);
      expect(sent3).toHaveLength(1);
      expect(sent3[0]!.executionId).toBe(execId);

      // Still only 1 logical execution row in cron_executions
      const rowCount = await db.queryOne<{ cnt: number | string }>('SELECT COUNT(*) AS cnt FROM cron_executions WHERE job_id = $1', [v2RetryLostJobId]);
      expect(Number(rowCount?.cnt)).toBe(1);

      v2Ws.emit('message', JSON.stringify({
        type: 'cron.command_result',
        jobId: v2RetryLostJobId,
        executionId: execId,
        status: 'dispatched',
        ledgerState: 'delivered',
        detail: 'delivered on attempt 3 after idle',
      }));
      const expiredJob = await waitFor(async () => {
        const r = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [v2RetryLostJobId]);
        return r?.status === 'expired' ? r : null;
      }, 2000);
      expect(expiredJob.status).toBe('expired');
      const finalExec = await db.queryOne<{ status: string; receipt_state: string | null }>(
        'SELECT status, receipt_state FROM cron_executions WHERE id = $1',
        [execId],
      );
      expect(finalExec).toEqual({ status: 'dispatched', receipt_state: 'confirmed' });

      v2Ws.close();
      await db.execute('DELETE FROM cron_jobs WHERE id = $1', [v2RetryLostJobId]);
    } finally {
      vi.useRealTimers();
    }
  });
});
