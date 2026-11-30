/**
 * Real PostgreSQL two-connection & WebSocket invalidation integration tests
 * for enterprise sub-department inheritance hooks (Round 3 P0 #1 & P0 #2).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { serve } from '@hono/node-server';
import WebSocket from 'ws';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser } from '../src/db/queries.js';
import { createOrUpdateShare } from '../src/db/tab-sharing.js';
import { signJwt } from '../src/security/crypto.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import type { Env } from '../src/env.js';
import type {
  EffectiveTeamMembership,
  EnterpriseServerPlugin,
  TeamHierarchyScope,
} from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { pauseRevokedSharedCronJobs } from '../src/security/server-share-boundary.js';
import {
  MachineGroupInvalidationRuntime,
  machineGroupInvalidationReady,
  mutateMachineGroupAccess,
} from '../src/services/machine-group-invalidation.js';
import {
  applyMachineGroupInvalidation,
  failClosedMachineGroupConnections,
} from '../src/ws/machine-group-revalidation.js';
import { WsBridge } from '../src/ws/bridge.js';

const wait = async (fn: () => boolean | Promise<boolean>, ms = 6000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition_timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
};

describe('Enterprise sub-department PG two-connection & runtime invalidation integration', () => {
  let db: Database;
  let db2: Database;
  const runId = randomUUID().slice(0, 8);
  const ownerId = `usr-subdept-owner-${runId}`;
  const aliceId = `usr-subdept-alice-${runId}`;
  const carolId = `usr-subdept-carol-${runId}`;
  const deptRd = `dept-rd-${runId}`;
  const deptFe = `dept-fe-${runId}`;
  const deptBe = `dept-be-${runId}`;
  const deptExtra = `dept-extra-${runId}`;
  const fullServerId = `srv-subdept-full-${runId}`;
  const cronJobId = `cron-subdept-${runId}`;
  const jwtKey = `pg-subdept-key-${randomBytes(16).toString('hex')}`;

  function createHierarchyPlugin(): EnterpriseServerPlugin {
    const parentOf = new Map<string, string | null>([
      [deptRd, null],
      [deptFe, deptRd],
      [deptBe, deptRd],
      [deptExtra, null],
    ]);
    return {
      name: 'test-enterprise-subdept-pg',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 1 },
      registerRoutes: () => {},
      async resolveEffectiveTeamMemberships(tx, userId): Promise<EffectiveTeamMembership[]> {
        const direct = await tx.query<{ team_id: string; role: string; name: string }>(
          `SELECT tm.team_id, tm.role, t.name
             FROM team_members tm
             JOIN teams t ON t.id = tm.team_id
            WHERE tm.user_id = $1`,
          [userId],
        );
        const out: EffectiveTeamMembership[] = [];
        for (const row of direct) {
          const role = row.role === 'owner' || row.role === 'admin' ? row.role : 'member';
          out.push({ teamId: row.team_id, role, direct: true, teamName: row.name });
          let cur = parentOf.get(row.team_id) ?? null;
          while (cur) {
            out.push({ teamId: cur, role: 'member', direct: false });
            cur = parentOf.get(cur) ?? null;
          }
        }
        return out;
      },
      async resolveTeamHierarchyScope(_tx, teamId): Promise<TeamHierarchyScope> {
        const ancestors: string[] = [];
        let cur = parentOf.get(teamId) ?? null;
        while (cur) {
          ancestors.push(cur);
          cur = parentOf.get(cur) ?? null;
        }
        const descendants: string[] = [];
        for (const [child, parent] of parentOf) {
          if (parent === teamId) descendants.push(child);
        }
        return { ancestorTeamIds: ancestors, descendantTeamIds: descendants };
      },
    };
  }

  beforeAll(async () => {
    db = createDatabase(process.env.TEST_DATABASE_URL!);
    db2 = createDatabase(process.env.TEST_DATABASE_URL!);
    await runMigrations(db);
    const now = Date.now();
    await createUser(db, ownerId);
    await createUser(db, aliceId);
    await createUser(db, carolId);
    for (const [tid, name] of [
      [deptRd, 'R&D'],
      [deptFe, 'Frontend'],
      [deptBe, 'Backend'],
      [deptExtra, 'Extra'],
    ] as const) {
      await db.execute(
        'INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tid, name, ownerId, 'enterprise', now],
      );
      await db.execute(
        'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)',
        [tid, ownerId, 'owner', now],
      );
    }
    const tokenHash = createHash('sha256').update(`tok-${runId}`).digest('hex');
    await createServer(db, fullServerId, ownerId, 'full-dept-box', tokenHash, undefined, NODE_ROLE.FULL);
    await db.execute(
      'INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3)',
      [fullServerId, deptRd, now],
    );
    await db.execute(
      `INSERT INTO sessions (id, server_id, name, project_name, project_dir, role, agent_type, state, created_at, updated_at)
       VALUES ($1, $2, 'deck_p1_brain', 'p1', '/Users/dev/p1', 'brain', 'claude', 'idle', $3, $3)`,
      [`sess-${runId}`, fullServerId, now],
    );
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, next_run_at, completion_policy, created_at, updated_at)
       VALUES ($1, $2, $3, 'shared-dept-cron', '0 9 * * *', 'p1', 'brain', '{"type":"send","target":"brain","message":"hi"}', 'active', $4, 'recurring', $5, $5)`,
      [cronJobId, fullServerId, ownerId, now + 60_000, now],
    );
    await db.execute(
      `INSERT INTO cron_job_provenance (job_id, creator_user_id, server_id, project_name, shared, created_at)
       VALUES ($1, $2, $3, 'p1', TRUE, $4)`,
      [cronJobId, aliceId, fullServerId, now],
    );
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    WsBridge.disposeAll();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db.close();
    await db2.close();
  });

  it('serializes pauseRevokedSharedCronJobs across two PG connections at the auth-read/pause-write boundary (Round 3 P0 #2)', async () => {
    __setLoadedEnterpriseServerPluginForTests(createHierarchyPlugin());
    const now = Date.now();

    // Case A: sibling INSERT INTO team_members starts BEFORE pauseSingleJob acquires users FOR UPDATE
    // (holding FK FOR KEY SHARE on users(alice)) and commits while pauseSingleJob waits on users lock.
    await db.execute('DELETE FROM team_members WHERE user_id = $1 AND team_id IN ($2, $3, $4)', [aliceId, deptFe, deptBe, deptExtra]);
    await db.execute("UPDATE cron_jobs SET status = 'active' WHERE id = $1", [cronJobId]);

    let insertReady!: () => void;
    const insertReadyPromise = new Promise<void>((r) => { insertReady = r; });
    let allowInsertCommit!: () => void;
    const allowInsertCommitPromise = new Promise<void>((r) => { allowInsertCommit = r; });

    const restoreTx = db2.transaction(async (tx2) => {
      await tx2.execute(
        "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
        [deptBe, aliceId, now],
      );
      insertReady();
      await allowInsertCommitPromise;
    });
    try {
      await insertReadyPromise;

      let pauseFinished = false;
      const pausePromise = pauseRevokedSharedCronJobs(db, { teamId: deptFe, userId: aliceId, now }).then(() => {
        pauseFinished = true;
      });
      // Wait until pauseSingleJob has locked cron_jobs/provenance FOR UPDATE and is blocked on users(aliceId) FOR UPDATE.
      await wait(async () => Boolean(await db2.queryOne(
        `SELECT pid FROM pg_stat_activity WHERE state = 'active' AND wait_event_type = 'Lock' AND query LIKE '%FROM users WHERE id = %FOR UPDATE%'`,
      )));
      expect(pauseFinished).toBe(false);

      allowInsertCommit();
      await restoreTx;
      await pausePromise;
    } finally {
      allowInsertCommit?.();
      await restoreTx.catch(() => {});
    }

    const jobAfterA = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [cronJobId]);
    expect(jobAfterA?.status).toBe('active');

    // Case B: Reverse order — pauseSingleJob acquires users(alice) FOR UPDATE and reads auth=false right BEFORE
    // its UPDATE cron_jobs SET status = 'paused' write. Concurrent INSERT INTO team_members MUST block behind FOR UPDATE
    // and CANNOT commit in the gap between read and pause write.
    await db.execute('DELETE FROM team_members WHERE user_id = $1 AND team_id = $2', [aliceId, deptBe]);
    await db.execute("UPDATE cron_jobs SET status = 'active' WHERE id = $1", [cronJobId]);

    let prePauseReached!: () => void;
    const prePauseReachedPromise = new Promise<void>((r) => { prePauseReached = r; });
    let releasePauseWrite!: () => void;
    const releasePauseWritePromise = new Promise<void>((r) => { releasePauseWrite = r; });

    const origTransaction = db.transaction.bind(db);
    const wrappedDb = {
      ...db,
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      execute: db.execute.bind(db),
      transaction: <T>(fn: (tx: Database) => Promise<T>): Promise<T> =>
        origTransaction(async (tx) => {
          const origExecute = tx.execute.bind(tx);
          const wrappedTx = {
            ...tx,
            query: tx.query.bind(tx),
            queryOne: tx.queryOne.bind(tx),
            execute: async (sql: string, params?: unknown[]) => {
              if (sql.includes("SET status = 'paused'")) {
                prePauseReached();
                await releasePauseWritePromise;
              }
              return origExecute(sql, params);
            },
          } as unknown as Database;
          return fn(wrappedTx);
        }),
    } as unknown as Database;

    const pauseWaitPromise = pauseRevokedSharedCronJobs(wrappedDb, { teamId: deptFe, userId: aliceId, now: now + 10 });
    let concurrentInsert: Promise<void> = Promise.resolve();
    try {
      await prePauseReachedPromise;

      let concurrentCommitted = false;
      concurrentInsert = db2.transaction(async (tx2) => {
        await tx2.execute(
          "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
          [deptBe, aliceId, now + 11],
        );
      }).then(() => { concurrentCommitted = true; });

      await wait(async () => Boolean(await db2.queryOne(
        `SELECT pid FROM pg_stat_activity WHERE state = 'active' AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO team_members%'`,
      )));
      expect(concurrentCommitted).toBe(false);

      releasePauseWrite();
      await pauseWaitPromise;
      await concurrentInsert;
      expect(concurrentCommitted).toBe(true);
    } finally {
      releasePauseWrite?.();
      await Promise.allSettled([pauseWaitPromise, concurrentInsert]);
    }
    const jobAfterB = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [cronJobId]);
    expect(jobAfterB?.status).toBe('paused');

    // Case C: Concurrent machine_groups topology mutation holding machine_group_invalidation_epoch blocks pauseSingleJob
    // via epoch FOR SHARE until committed, preserving active cron when alice already belongs to dept_extra.
    await db.execute('DELETE FROM team_members WHERE user_id = $1 AND team_id = $2', [aliceId, deptBe]);
    await db.execute(
      "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING",
      [deptExtra, aliceId, now],
    );
    await db.execute("UPDATE cron_jobs SET status = 'active' WHERE id = $1", [cronJobId]);

    let epochHeld!: () => void;
    const epochHeldPromise = new Promise<void>((r) => { epochHeld = r; });
    let releaseEpoch!: () => void;
    const releaseEpochPromise = new Promise<void>((r) => { releaseEpoch = r; });
    const topoTx = db2.transaction(async (tx2) => {
      await tx2.execute('UPDATE machine_group_invalidation_epoch SET revision = revision + 1 WHERE singleton = TRUE');
      await tx2.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [fullServerId, deptExtra, now]);
      epochHeld();
      await releaseEpochPromise;
    });
    let pausePromiseC: Promise<void> = Promise.resolve();
    try {
      await epochHeldPromise;

      pausePromiseC = pauseRevokedSharedCronJobs(db, { teamId: deptFe, userId: aliceId, now: now + 20 });
      await wait(async () => Boolean(await db2.queryOne(
        `SELECT pid FROM pg_stat_activity WHERE state = 'active' AND wait_event_type = 'Lock' AND query LIKE '%machine_group_invalidation_epoch%'`,
      )));
      releaseEpoch();
      await topoTx;
      await pausePromiseC;
    } finally {
      releaseEpoch?.();
      await Promise.allSettled([topoTx, pausePromiseC]);
    }
    const jobAfterC = await db.queryOne<{ status: string }>('SELECT status FROM cron_jobs WHERE id = $1', [cronJobId]);
    expect(jobAfterC?.status).toBe('active');
  }, 15_000);

  it('evicts real upgraded group FULL socket on pre-query invalidation failure while keeping owner, explicit share, and no receipt (Round 3 P0 #1)', async () => {
    __setLoadedEnterpriseServerPluginForTests(createHierarchyPlugin());
    const now = Date.now();
    await db.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [fullServerId, deptExtra]);
    await db.execute('DELETE FROM team_members WHERE user_id = $1', [aliceId]);
    await db.execute(
      "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
      [deptFe, aliceId, now],
    );
    await createOrUpdateShare(db, {
      id: `sh-carol-${runId}`,
      target: { kind: 'main', serverId: fullServerId, sessionName: 'deck_p1_brain' },
      targetUserId: carolId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: null,
      now,
    });

    let failPreQuery = false;
    const runtimeDb = {
      ...db,
      transaction: db.transaction.bind(db),
      queryOne: db.queryOne.bind(db),
      execute: db.execute.bind(db),
      query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (failPreQuery && sql.includes('SELECT DISTINCT server_id FROM machine_groups')) {
          throw new Error('pg_prequery_failure');
        }
        return db.query<T>(sql, params);
      },
    } as unknown as Database;

    const errors: unknown[] = [];
    const runtime = new MachineGroupInvalidationRuntime(
      runtimeDb,
      (scope) => applyMachineGroupInvalidation(runtimeDb, scope),
      failClosedMachineGroupConnections,
      undefined,
      (err) => errors.push(err),
    );
    await runtime.start();

    const env = {
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: jwtKey,
      DB: runtimeDb,
      SERVER_URL: 'http://127.0.0.1',
      ALLOWED_ORIGINS: 'http://127.0.0.1',
      NODE_ENV: 'development',
    } as Env;
    const app = buildApp(env);
    const http = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    setupWebSocketUpgrade(http, env);
    if (!http.listening) await new Promise<void>((resolve) => http.once('listening', resolve));
    const port = (http.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const openSockets: WebSocket[] = [];

    const connectStandard = async (userId: string) => {
      const auth = `Bearer ${signJwt({ sub: userId, type: ACCOUNT_SESSION_JWT_TYPE }, jwtKey, 3600)}`;
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify({ serverId: fullServerId }),
      });
      expect(res.status).toBe(200);
      const { ticket } = (await res.json()) as { ticket: string };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/${fullServerId}/ws?ticket=${encodeURIComponent(ticket)}`, {
        origin: 'http://127.0.0.1',
      });
      openSockets.push(ws);
      const frames: Record<string, unknown>[] = [];
      let closed = false;
      ws.on('message', (raw) => frames.push(JSON.parse(String(raw))));
      ws.on('close', () => { closed = true; });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      return { ws, frames, isClosed: () => closed };
    };

    try {
      const aliceClient = await connectStandard(aliceId);
      const ownerClient = await connectStandard(ownerId);
      // Explicit share socket on same bridge
      const carolRes = await fetch(`${baseUrl}/api/shares/ws-ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${signJwt({ sub: carolId, type: ACCOUNT_SESSION_JWT_TYPE }, jwtKey, 3600)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ target: { kind: 'main', serverId: fullServerId, sessionName: 'deck_p1_brain' } }),
      });
      expect(carolRes.status).toBe(200);
      const { ticket: shareTicket } = (await carolRes.json()) as { ticket: string };
      const carolWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/${fullServerId}/ws?ticket=${encodeURIComponent(shareTicket)}`, {
        origin: 'http://127.0.0.1',
      });
      openSockets.push(carolWs);
      const carolFrames: Record<string, unknown>[] = [];
      let carolClosed = false;
      carolWs.on('message', (raw) => carolFrames.push(JSON.parse(String(raw))));
      carolWs.on('close', () => { carolClosed = true; });
      await new Promise<void>((resolve, reject) => {
        carolWs.once('open', resolve);
        carolWs.once('error', reject);
      });

      const bridge = WsBridge.get(fullServerId);
      await wait(() => bridge.browserCount === 3);

      // Fail pre-query lookup inside applyMachineGroupInvalidation when invalidation event arrives
      failPreQuery = true;
      const eventId = `evt-subdept-${runId}`;
      await db.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [deptFe, aliceId]);
      await db.execute(
        `INSERT INTO machine_group_invalidations (id, created_at, team_id, server_id, actor_id, recipients)
         VALUES ($1, $2, $3, NULL, $4, ARRAY[$5]::text[])`,
        [eventId, now, deptFe, aliceId, runtime.receiverId],
      );
      runtime.wake();

      await wait(() => errors.length >= 1 && aliceClient.isClosed());
      expect(machineGroupInvalidationReady(runtimeDb)).toBe(false);
      // No acknowledgement receipt was written!
      const invRow = await db.queryOne<{ acknowledgements: string[] }>(
        'SELECT acknowledgements FROM machine_group_invalidations WHERE id = $1',
        [eventId],
      );
      expect(invRow?.acknowledgements).not.toContain(runtime.receiverId);

      // Owner and explicit share socket stay open and still receive broadcasts; evicted group socket receives nothing
      aliceClient.frames.length = 0;
      ownerClient.frames.length = 0;
      carolFrames.length = 0;
      (bridge as unknown as { broadcastToBrowsers(json: string): void }).broadcastToBrowsers(
        JSON.stringify({ type: 'session.event', session: 'deck_p1_brain', marker: 'post-fail' }),
      );
      await wait(() => ownerClient.frames.some((f) => f.marker === 'post-fail') && carolFrames.some((f) => f.marker === 'post-fail'));
      expect(aliceClient.frames).toEqual([]);
      expect(ownerClient.isClosed()).toBe(false);
      expect(carolClosed).toBe(false);

      // Fresh group-authorized FULL WS upgrade while invalidation runtime is unhealthy is refused with 503
      await db.execute(
        "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING",
        [deptFe, aliceId, now],
      );
      const lateTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${signJwt({ sub: aliceId, type: ACCOUNT_SESSION_JWT_TYPE }, jwtKey, 3600)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ serverId: fullServerId }),
      });
      expect(lateTicketRes.status).toBe(200);
      const { ticket: lateTicket } = (await lateTicketRes.json()) as { ticket: string };
      const upgradeStatus = await new Promise<number>((resolve, reject) => {
        const lateWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/${fullServerId}/ws?ticket=${encodeURIComponent(lateTicket)}`, {
          origin: 'http://127.0.0.1',
        });
        openSockets.push(lateWs);
        lateWs.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        lateWs.once('open', () => resolve(101));
        lateWs.once('error', () => {});
        setTimeout(() => reject(new Error('late_ws_timeout')), 4000);
      });
      expect(upgradeStatus).toBe(503);
    } finally {
      for (const s of openSockets) s.terminate();
      await runtime.stop();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await db.execute('DELETE FROM machine_group_invalidations WHERE id = $1', [`evt-subdept-${runId}`]).catch(() => {});
    }
  }, 15_000);

  it('rejects in-flight WS upgrade when revocation + receipt complete between stale membership read and socket registration (Round 4 P0)', async () => {
    __setLoadedEnterpriseServerPluginForTests(createHierarchyPlugin());
    const now = Date.now();
    await db.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [fullServerId, deptExtra]);
    await db.execute('DELETE FROM team_members WHERE user_id = $1', [aliceId]);
    await db.execute(
      "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
      [deptFe, aliceId, now],
    );

    let pauseNextGroupRead = false;
    let groupReadPaused!: () => void;
    const groupReadPausedPromise = new Promise<void>((r) => { groupReadPaused = r; });
    let releaseGroupRead!: () => void;
    const releaseGroupReadPromise = new Promise<void>((r) => { releaseGroupRead = r; });

    const latchedDb = {
      ...db,
      transaction: db.transaction.bind(db),
      queryOne: db.queryOne.bind(db),
      execute: db.execute.bind(db),
      query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
        const rows = await db.query<T>(sql, params);
        // Fires AFTER resolveEffectiveTeamMemberships already read stale membership in resolveServerGroupMembershipRole.
        if (pauseNextGroupRead && sql === 'SELECT team_id FROM machine_groups WHERE server_id = $1' && params[0] === fullServerId) {
          pauseNextGroupRead = false;
          groupReadPaused();
          await releaseGroupReadPromise;
        }
        return rows;
      },
    } as unknown as Database;

    const runtime = new MachineGroupInvalidationRuntime(
      latchedDb,
      (scope) => applyMachineGroupInvalidation(latchedDb, scope),
      failClosedMachineGroupConnections,
    );
    await runtime.start();

    const env = {
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: jwtKey,
      DB: latchedDb,
      SERVER_URL: 'http://127.0.0.1',
      ALLOWED_ORIGINS: 'http://127.0.0.1',
      NODE_ENV: 'development',
    } as Env;
    const app = buildApp(env);
    const http = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    setupWebSocketUpgrade(http, env);
    if (!http.listening) await new Promise<void>((resolve) => http.once('listening', resolve));
    const port = (http.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const openSockets: WebSocket[] = [];

    try {
      // Connect owner socket only so WsBridge exists while alice has NOT registered yet.
      const ownerTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${signJwt({ sub: ownerId, type: ACCOUNT_SESSION_JWT_TYPE }, jwtKey, 3600)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ serverId: fullServerId }),
      });
      expect(ownerTicketRes.status).toBe(200);
      const { ticket: ownerTicket } = (await ownerTicketRes.json()) as { ticket: string };
      const ownerWs = new WebSocket(`ws://127.0.0.1:${port}/api/server/${fullServerId}/ws?ticket=${encodeURIComponent(ownerTicket)}`, {
        origin: 'http://127.0.0.1',
      });
      openSockets.push(ownerWs);
      const ownerFrames: Record<string, unknown>[] = [];
      ownerWs.on('message', (raw) => ownerFrames.push(JSON.parse(String(raw))));
      await new Promise<void>((resolve, reject) => {
        ownerWs.once('open', resolve);
        ownerWs.once('error', reject);
      });

      const bridge = WsBridge.get(fullServerId);
      await wait(() => bridge.browserCount === 1);

      // Mint WS ticket while alice is still a member, then pause her WS upgrade's resolveServerWebSocketAccess
      // RIGHT AFTER membership read (at machine_groups read).
      const aliceTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${signJwt({ sub: aliceId, type: ACCOUNT_SESSION_JWT_TYPE }, jwtKey, 3600)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ serverId: fullServerId }),
      });
      expect(aliceTicketRes.status).toBe(200);
      const { ticket: aliceTicket } = (await aliceTicketRes.json()) as { ticket: string };

      pauseNextGroupRead = true;
      const aliceFrames: Record<string, unknown>[] = [];
      let aliceOpened = false;
      const aliceUpgradeStatusPromise = new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/server/${fullServerId}/ws?ticket=${encodeURIComponent(aliceTicket)}`, {
          origin: 'http://127.0.0.1',
        });
        openSockets.push(ws);
        ws.on('message', (raw) => aliceFrames.push(JSON.parse(String(raw))));
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('open', () => { aliceOpened = true; resolve(101); });
        ws.once('error', () => {});
        setTimeout(() => reject(new Error('alice_upgrade_timeout')), 8000);
      });

      await groupReadPausedPromise;

      // Revoke alice's membership and complete durable invalidation + receipt WHILE stale auth check is suspended!
      await mutateMachineGroupAccess(
        latchedDb,
        { teamId: deptFe, actorId: aliceId },
        async (tx) => {
          await tx.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [deptFe, aliceId]);
        },
        (scope) => applyMachineGroupInvalidation(latchedDb, scope),
      );
      const receiptRow = await db.queryOne<{ complete: boolean }>(
        'SELECT recipients <@ acknowledgements AS complete FROM machine_group_invalidations WHERE actor_id = $1 ORDER BY created_at DESC LIMIT 1',
        [aliceId],
      );
      expect(receiptRow?.complete).toBe(true);

      // Now release stale machine_groups read (which still saw old membership -> returns standard/member).
      releaseGroupRead();
      const status = await aliceUpgradeStatusPromise;
      expect(aliceOpened).toBe(false);
      expect(status).toBe(403);
      expect(bridge.browserCount).toBe(1);

      ownerFrames.length = 0;
      (bridge as unknown as { broadcastToBrowsers(json: string): void }).broadcastToBrowsers(
        JSON.stringify({ type: 'session.event', session: 'deck_p1_brain', marker: 'post-revoke-race' }),
      );
      await wait(() => ownerFrames.some((f) => f.marker === 'post-revoke-race'));
      expect(aliceFrames).toEqual([]);
    } finally {
      releaseGroupRead?.();
      for (const s of openSockets) s.terminate();
      await runtime.stop();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await db.execute('DELETE FROM machine_group_invalidations WHERE actor_id = $1', [aliceId]).catch(() => {});
    }
  }, 15_000);
});
