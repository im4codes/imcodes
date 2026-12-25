import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser } from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import { createMachineExecRoutes, machineExecAuditIntentStore } from '../src/routes/machine-exec.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { bindRoutes } from '../src/routes/bind.js';
import { signJwt } from '../src/security/crypto.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import {
  bumpDbAdmissionEpochAndNotify,
  getMachineAdmissionCacheStats,
  invalidateMachineAdmissionCacheAndNotify,
} from '../src/share/machine-admission-cache.js';

const JWT_KEY = 'test-jwt-signing-key-padding-32bytes';
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function instrumentDb(db: Database): { db: Database; counts: { queries: number; authOrRoutingReads: number; auditWrites: number } } {
  const counts = { queries: 0, authOrRoutingReads: 0, auditWrites: 0 };
  const origQuery = db.query.bind(db);
  const origQueryOne = db.queryOne.bind(db);
  const origExecute = db.execute.bind(db);
  const classify = (sql: string) => {
    counts.queries += 1;
    const lower = sql.toLowerCase();
    if (lower.includes('machine_exec_audit')) {
      counts.auditWrites += 1;
    } else if (lower.includes('select') || lower.includes('from servers') || lower.includes('from team_members')) {
      counts.authOrRoutingReads += 1;
    }
  };
  const wrapped = Object.create(db) as Database;
  wrapped.query = (async (sql: string, params?: unknown[]) => {
    classify(sql);
    return origQuery(sql, params);
  }) as Database['query'];
  wrapped.queryOne = (async (sql: string, params?: unknown[]) => {
    classify(sql);
    return origQueryOne(sql, params);
  }) as Database['queryOne'];
  wrapped.execute = (async (sql: string, params?: unknown[]) => {
    classify(sql);
    return origExecute(sql, params);
  }) as Database['execute'];
  return { db: wrapped, counts };
}

function buildApp(db: Database, dispatchCount: { n: number }) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    await next();
  });
  app.route('/api/machine/exec', createMachineExecRoutes(async () => {
    dispatchCount.n += 1;
    return {
      online: true,
      result: { ok: true, exitCode: 0, stdout: 'ok', stderr: '', truncated: false, timedOut: false, durationMs: 1 },
    };
  }, machineExecAuditIntentStore));
  app.route('/api/machines', machinesRoutes);
  app.route('/api/bind', bindRoutes);
  return app;
}

describe('machine-admission-cache (real PostgreSQL 18)', () => {
  let dbA: Database;
  let dbB: Database;

  beforeAll(async () => {
    dbA = createDatabase(process.env.TEST_DATABASE_URL!);
    dbB = createDatabase(process.env.TEST_DATABASE_URL!);
    await runMigrations(dbA);
  });

  afterAll(async () => {
    resetMachineActionGateForTests();
    await dbA.close();
    await dbB.close();
  });

  it('proves 0 steady-state auth/routing PG reads on real PG 18 and enforces zero-window DB epoch barrier across pods even with dropped NOTIFY', async () => {
    const userId = `u_${hex(4)}`;
    const srcId = `src_${hex(4)}`;
    const tgtId = `tgt_${hex(4)}`;
    const srcToken = `tok_${hex(8)}`;
    const nodeId = String(1_000_000_000 + (parseInt(hex(3), 16) % 8_000_000_000));
    await createUser(dbA, userId);
    await createServer(dbA, srcId, userId, 'source', sha256(srcToken));
    await createServer(dbA, tgtId, userId, 'target', sha256(hex(16)));
    await dbA.execute(
      `UPDATE servers SET node_role = $2, node_id = $3, exec_enabled = true WHERE id = $1`,
      [tgtId, NODE_ROLE.CONTROLLED, nodeId],
    );

    const podA = instrumentDb(dbA);
    const podB = instrumentDb(dbB);
    const dispatchA = { n: 0 };
    const dispatchB = { n: 0 };
    const appA = buildApp(podA.db, dispatchA);
    const appB = buildApp(podB.db, dispatchB);
    const headers = {
      'content-type': 'application/json',
      'X-Server-Id': srcId,
      authorization: `Bearer ${srcToken}`,
    };

    // Seed a high `__global__` epoch (simulating prior team/account invalidations on a busy DB)
    // to prove `server:tgtId` bumping 0 -> 1 is NEVER masked by a larger `__global__` epoch.
    await dbA.execute(
      `INSERT INTO machine_admission_epochs (scope_key, epoch, updated_at)
       VALUES ('__global__', 50, $1)
       ON CONFLICT (scope_key) DO UPDATE SET epoch = GREATEST(machine_admission_epochs.epoch, 50), updated_at = EXCLUDED.updated_at`,
      [Date.now()],
    );

    // Cold call on Pod B warms cache.
    const coldB = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'echo cold' }),
    });
    expect(coldB.status).toBe(200);
    const coldReads = podB.counts.authOrRoutingReads;
    expect(coldReads).toBeGreaterThan(0);

    // Steady-state calls #2..#10 on Pod B execute 0 auth/routing PG reads (only durable audit INSERT/UPDATE!).
    podB.counts.queries = 0;
    podB.counts.authOrRoutingReads = 0;
    podB.counts.auditWrites = 0;
    for (let i = 2; i <= 10; i++) {
      const res = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ command: `echo ${i}` }),
      });
      expect(res.status).toBe(200);
    }
    expect(podB.counts.authOrRoutingReads).toBe(0);
    expect(podB.counts.auditWrites).toBe(18); // 9 × (INSERT ... RETURNING + UPDATE settle)
    console.info(`[PG18 measured] coldReads=${coldReads}, steadyAuthOrRoutingReads=${podB.counts.authOrRoutingReads}, steadyAuditWrites=${podB.counts.auditWrites}`);

    // Now simulate DROPPED NOTIFY across pods:
    // Pod A disables exec via real HTTP route + bumps DB epoch (Pod B has NO LISTEN connection!).
    const ownerJwt = signJwt({ sub: userId, role: 'member', iat: Math.floor(Date.now() / 1000) }, JWT_KEY);
    const disableRes = await appA.request(`/api/machines/${tgtId}/exec-enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    // Pod B's in-process cache STILL has the old positive entry (simulating dropped/delayed NOTIFY)!
    expect(getMachineAdmissionCacheStats(podB.db).admission.size).toBe(1);

    // Pod B's VERY NEXT exec_remote sees higher DB epoch inside INSERT ... RETURNING and IMMEDIATELY blocks with 403!
    const beforeDispatchB = dispatchB.n;
    const blockedB = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'echo must-block' }),
    });
    expect(blockedB.status).toBe(403);
    expect(await blockedB.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'exec_disabled' });
    expect(dispatchB.n).toBe(beforeDispatchB);

    // Confirm real audit row settled as `not_dispatched`.
    const lastAudit = await dbA.queryOne<{ outcome: string }>(
      `SELECT outcome FROM machine_exec_audit WHERE target_server_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [tgtId],
    );
    expect(lastAudit?.outcome).toBe('not_dispatched');

    // Re-enable exec + test token rotation DB epoch barrier with zero NOTIFY!
    await dbA.execute('UPDATE servers SET exec_enabled = true WHERE id = $1', [tgtId]);
    await invalidateMachineAdmissionCacheAndNotify(dbA, { serverId: tgtId, reason: 'exec_enabled' });
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'echo rewarm' }),
    })).status).toBe(200);
    expect(getMachineAdmissionCacheStats(podB.db).daemonAuth.size).toBe(1);

    await dbA.execute('UPDATE servers SET token_hash = $2 WHERE id = $1', [srcId, sha256(`rotated_${hex(8)}`)]);
    const bumpedEpoch = await bumpDbAdmissionEpochAndNotify(dbA, { serverId: srcId, userId, reason: 'token_rotated' });
    expect(bumpedEpoch).toBeGreaterThan(0);

    const beforeRotateDispatch = dispatchB.n;
    const blockedRotate = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'echo must-block-token' }),
    });
    expect(blockedRotate.status).toBe(403);
    expect(await blockedRotate.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'scoped_auth' });
    expect(dispatchB.n).toBe(beforeRotateDispatch);
  });
});
