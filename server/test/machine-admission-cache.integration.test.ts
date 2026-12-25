import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { createDatabase, DatabaseExecuteTimeoutError, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser } from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import { bindRoutes } from '../src/routes/bind.js';
import { createMachineExecRoutes, machineExecAuditIntentStore } from '../src/routes/machine-exec.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { serverRoutes } from '../src/routes/server.js';
import { tabSharingRoutes } from '../src/routes/tab-sharing.js';
import { teamRoutes } from '../src/routes/team.js';
import { signJwt } from '../src/security/crypto.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import {
  createMachineExecAuditIntentWithEpoch,
  flushMachineExecAuditBuffer,
  getMachineExecAuditBufferStats,
  recordMachineActionAuthorized,
} from '../src/security/machine-exec-audit.js';
import {
  getMachineAdmissionCacheStats,
  invalidateMachineAdmissionCache,
} from '../src/share/machine-admission-cache.js';

const JWT_KEY = 'test-jwt-signing-key-padding-32bytes';
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function instrumentDb(db: Database): {
  db: Database;
  counts: { queries: number; independentAuthRoutingSelects: number; epochReads: number; auditWrites: number };
} {
  const counts = { queries: 0, independentAuthRoutingSelects: 0, epochReads: 0, auditWrites: 0 };
  const origQuery = db.query.bind(db);
  const origQueryOne = db.queryOne.bind(db);
  const origExecute = db.execute.bind(db);
  const origExecuteWithTimeout = db.executeWithTimeout.bind(db);
  const classify = (sql: string) => {
    counts.queries += 1;
    const lower = sql.toLowerCase();
    if (lower.includes('machine_exec_audit') || lower.includes('record_machine_exec_intent_with_epochs')) {
      counts.auditWrites += 1;
    } else if (lower.includes('from machine_admission_epochs')) {
      counts.epochReads += 1;
    } else if (lower.includes('select') || lower.includes('from servers') || lower.includes('from team_members')) {
      counts.independentAuthRoutingSelects += 1;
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
  wrapped.executeWithTimeout = (async (sql: string, params?: unknown[], timeoutMs?: number) => {
    classify(sql);
    return origExecuteWithTimeout(sql, params, timeoutMs ?? 10_000);
  }) as Database['executeWithTimeout'];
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
  app.route('/api/server', serverRoutes);
  app.route('/api', tabSharingRoutes);
  app.route('/api/team', teamRoutes);
  app.route('/api/bind', bindRoutes);
  return app;
}

const bearerJwt = (userId: string) => ({
  'content-type': 'application/json',
  authorization: `Bearer ${signJwt({ sub: userId, role: 'member', iat: Math.floor(Date.now() / 1000) }, JWT_KEY)}`,
});

const daemonHeaders = (serverId: string, token: string) => ({
  'content-type': 'application/json',
  'X-Server-Id': serverId,
  authorization: `Bearer ${token}`,
});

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

  it('proves 0 steady-state independent selects across numeric nodeId & cross-user shares, atomic PG triggers/rollback, zero heartbeat churn, and all 8 write routes with dropped NOTIFY', async () => {
    const userId = `u_${hex(4)}`;
    const owner2Id = `o2_${hex(4)}`;
    const srcId = `src_${hex(4)}`;
    const tgtId = `tgt_${hex(4)}`;
    const tgt2Id = `tgt2_${hex(4)}`;
    const srcToken = `tok_${hex(8)}`;
    const nodeId = String(1_000_000_000 + (parseInt(hex(3), 16) % 8_000_000_000));
    const node2Id = String(2_000_000_000 + (parseInt(hex(3), 16) % 7_000_000_000));

    await Promise.all([createUser(dbA, userId), createUser(dbA, owner2Id)]);
    await createServer(dbA, srcId, userId, 'source', sha256(srcToken));
    await createServer(dbA, tgtId, userId, 'target', sha256(hex(16)));
    await createServer(dbA, tgt2Id, owner2Id, 'target2', sha256(hex(16)));
    await dbA.execute(
      `UPDATE servers SET node_role = $2, node_id = $3, exec_enabled = true WHERE id = $1`,
      [tgtId, NODE_ROLE.CONTROLLED, nodeId],
    );
    await dbA.execute(
      `UPDATE servers SET node_role = $2, node_id = $3, exec_enabled = true WHERE id = $1`,
      [tgt2Id, NODE_ROLE.CONTROLLED, node2Id],
    );

    // Seed high `__global__` AND high `user:owner2Id` epochs to prove SUM + symmetric keys!
    await dbA.execute(
      `INSERT INTO machine_admission_epochs (scope_key, epoch, updated_at)
       VALUES ('__global__', 50, $1), ($2, 42, $1)
       ON CONFLICT (scope_key) DO UPDATE SET epoch = GREATEST(machine_admission_epochs.epoch, EXCLUDED.epoch), updated_at = EXCLUDED.updated_at`,
      [Date.now(), `user:${owner2Id}`],
    );

    const podA = instrumentDb(dbA);
    const podB = instrumentDb(dbB);
    const dispatchA = { n: 0 };
    const dispatchB = { n: 0 };
    const appA = buildApp(podA.db, dispatchA);
    const appB = buildApp(podB.db, dispatchB);
    const srcHdrs = daemonHeaders(srcId, srcToken);

    // 1. Cold + steady-state with numeric nodeId on Pod B.
    const coldB = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo cold' }),
    });
    expect(coldB.status).toBe(200);
    const coldReads = podB.counts.independentAuthRoutingSelects;
    expect(coldReads).toBeGreaterThan(0);

    await flushMachineExecAuditBuffer(podB.db);
    podB.counts.independentAuthRoutingSelects = 0;
    podB.counts.epochReads = 0;
    podB.counts.auditWrites = 0;
    for (let i = 2; i <= 10; i++) {
      const res = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: `echo ${i}` }),
      });
      expect(res.status).toBe(200);
    }
    expect(podB.counts.independentAuthRoutingSelects).toBe(0);
    expect(podB.counts.auditWrites).toBe(0);
    await flushMachineExecAuditBuffer(podB.db);
    expect(podB.counts.auditWrites).toBe(1);
    console.info(`[PG18 measured] coldReads=${coldReads}, steadyIndependentAuthRoutingSelects=${podB.counts.independentAuthRoutingSelects}, steadyEpochReads=${podB.counts.epochReads}, flushedBatchAuditWrites=${podB.counts.auditWrites}`);

    // 2. Heartbeat / status update does NOT fire servers trigger (zero epoch churn!).
    const epochBeforeHb = await dbA.queryOne<{ epoch: string }>(
      `SELECT COALESCE(epoch, 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = $1`,
      [`server:${tgtId}`],
    );
    await dbA.execute(
      `UPDATE servers SET status = 'online', last_heartbeat_at = $2 WHERE id = $1`,
      [tgtId, Date.now()],
    );
    const epochAfterHb = await dbA.queryOne<{ epoch: string }>(
      `SELECT COALESCE(epoch, 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = $1`,
      [`server:${tgtId}`],
    );
    expect(epochAfterHb?.epoch).toBe(epochBeforeHb?.epoch);

    // 3. Transaction ROLLBACK leaves epoch untouched and Pod B keeps allowing.
    await dbA.transaction(async (tx) => {
      await tx.execute(`UPDATE servers SET exec_enabled = false WHERE id = $1`, [tgtId]);
      throw new Error('force_rollback');
    }).catch(() => {});
    const epochAfterRb = await dbA.queryOne<{ epoch: string }>(
      `SELECT COALESCE(epoch, 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = $1`,
      [`server:${tgtId}`],
    );
    expect(epochAfterRb?.epoch).toBe(epochBeforeHb?.epoch);
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo still-ok' }),
    })).status).toBe(200);

    // 4. Write route #1a: POST /api/machines/:id/exec-enabled (false) — Pod B has NO LISTEN connection!
    expect((await appA.request(`/api/machines/${tgtId}/exec-enabled`, {
      method: 'POST', headers: bearerJwt(userId), body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    expect(getMachineAdmissionCacheStats(podB.db).admission.size).toBe(1);
    const beforeDis = dispatchB.n;
    const blockedDis = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-disable' }),
    });
    expect(blockedDis.status).toBe(403);
    expect(await blockedDis.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'exec_disabled' });
    expect(dispatchB.n).toBe(beforeDis);

    // 5. Re-enable (off -> on) & prove numeric nodeId AND internal serverId BOTH recover 0 independent selects!
    expect((await appA.request(`/api/machines/${tgtId}/exec-enabled`, {
      method: 'POST', headers: bearerJwt(userId), body: JSON.stringify({ enabled: true }),
    })).status).toBe(200);
    invalidateMachineAdmissionCache(podB.db, { serverId: tgtId, reason: 'rewarm_check' });
    // Warm numeric nodeId
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo warm-num' }),
    })).status).toBe(200);
    podB.counts.independentAuthRoutingSelects = 0;
    for (let i = 0; i < 10; i++) {
      expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: `echo num-${i}` }),
      })).status).toBe(200);
    }
    expect(podB.counts.independentAuthRoutingSelects).toBe(0);
    // Warm canonical serverId
    expect((await appB.request(`/api/machine/exec?serverId=${tgtId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo warm-id' }),
    })).status).toBe(200);
    podB.counts.independentAuthRoutingSelects = 0;
    for (let i = 0; i < 10; i++) {
      expect((await appB.request(`/api/machine/exec?serverId=${tgtId}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: `echo id-${i}` }),
      })).status).toBe(200);
    }
    expect(podB.counts.independentAuthRoutingSelects).toBe(0);

    // 6. Write route #1b: POST /api/machines/exec-enabled (global kill-switch)
    expect((await appA.request('/api/machines/exec-enabled', {
      method: 'POST', headers: bearerJwt(userId), body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-killswitch' }),
    })).status).toBe(403);

    // 7. Cross-user share with target owner having non-zero epoch (user:owner2Id = 42) + steady-state 0 selects!
    const teamId = `tm_${hex(4)}`;
    await dbA.execute(`INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1, 'Ops', $2, $3)`, [teamId, owner2Id, Date.now()]);
    await dbA.execute(`INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3), ($1, $4, 'member', $3)`, [teamId, owner2Id, Date.now(), userId]);
    await dbA.execute(`INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3)`, [tgt2Id, teamId, Date.now()]);
    // Enable CLI control on source host for `teamId` (so userId can execute on team-shared tgt2Id!)
    expect((await appA.request(`/api/server/${srcId}/cli-control`, {
      method: 'PATCH', headers: bearerJwt(userId), body: JSON.stringify({ enabled: true, teamIds: [teamId] }),
    })).status).toBe(200);
    // Warm cross-user CLI-controlled target on Pod B
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo cross-warm' }),
    })).status).toBe(200);
    podB.counts.independentAuthRoutingSelects = 0;
    for (let i = 0; i < 10; i++) {
      expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: `echo cross-${i}` }),
      })).status).toBe(200);
    }
    expect(podB.counts.independentAuthRoutingSelects).toBe(0);

    // 8. Write route #3: PATCH /api/server/:id/cli-control (narrow teamIds -> [])
    expect((await appA.request(`/api/server/${srcId}/cli-control`, {
      method: 'PATCH', headers: bearerJwt(userId), body: JSON.stringify({ enabled: true, teamIds: [] }),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-cli-narrow' }),
    })).status).toBe(403);

    // Re-authorize CLI team, re-warm, then write route #4: POST /api/machines/desk-binding (remove machine_groups)
    expect((await appA.request(`/api/server/${srcId}/cli-control`, {
      method: 'PATCH', headers: bearerJwt(userId), body: JSON.stringify({ enabled: true, teamIds: [teamId] }),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo rewarm-grp' }),
    })).status).toBe(200);
    expect((await appA.request(`/api/machines/desk-binding?serverId=${tgt2Id}`, {
      method: 'POST', headers: bearerJwt(owner2Id), body: JSON.stringify({ teamId, member: false }),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-grp' }),
    })).status).toBe(403);

    // Re-bind machine group, re-warm, then write route #5: DELETE /api/team/:id/member/:memberId
    expect((await appA.request(`/api/machines/desk-binding?serverId=${tgt2Id}`, {
      method: 'POST', headers: bearerJwt(owner2Id), body: JSON.stringify({ teamId, member: true }),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo rewarm-mem' }),
    })).status).toBe(200);
    expect((await appA.request(`/api/team/${teamId}/member/${userId}`, {
      method: 'DELETE', headers: bearerJwt(owner2Id),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-mem' }),
    })).status).toBe(403);

    // 9. Write route #6: POST + DELETE /api/server/:serverId/shares/:shareId (with CLI control disabled so direct share is the sole grant)
    expect((await appA.request(`/api/server/${srcId}/cli-control`, {
      method: 'PATCH', headers: bearerJwt(userId), body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    const shareRes = await appA.request(`/api/server/${tgt2Id}/shares`, {
      method: 'POST',
      headers: bearerJwt(owner2Id),
      body: JSON.stringify({ target: { kind: 'server', serverId: tgt2Id }, targetUserId: userId, role: 'participant', execGranted: true }),
    });
    expect(shareRes.status).toBe(201);
    const { share } = (await shareRes.json()) as { share: { id: string } };
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo share-ok' }),
    })).status).toBe(200);
    expect((await appA.request(`/api/server/${tgt2Id}/shares/${share.id}`, {
      method: 'DELETE', headers: bearerJwt(owner2Id),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${tgt2Id}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-share' }),
    })).status).toBe(403);

    // 10. Write route #7: PATCH /api/server/:id/my-private-device-policy (blocks own private device AND bumps epoch!)
    await dbA.execute(`UPDATE servers SET exec_enabled = true WHERE id = $1`, [tgtId]);
    const privBefore = await dbA.queryOne<{ epoch: string }>(
      `SELECT COALESCE(epoch, 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = $1`,
      [`server:${srcId}`],
    );
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo pre-priv-block' }),
    })).status).toBe(200);
    expect((await appA.request(`/api/server/${srcId}/my-private-device-policy`, {
      method: 'PATCH', headers: bearerJwt(userId), body: JSON.stringify({ blockPrivateDevices: true }),
    })).status).toBe(200);
    const privAfter = await dbA.queryOne<{ epoch: string }>(
      `SELECT COALESCE(epoch, 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = $1`,
      [`server:${srcId}`],
    );
    expect(Number(privAfter?.epoch ?? '0')).toBeGreaterThan(Number(privBefore?.epoch ?? '0'));
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-priv' }),
    })).status).toBe(403);
    // Turn self-protection back off so step 11 tests revoke cleanly.
    expect((await appA.request(`/api/server/${srcId}/my-private-device-policy`, {
      method: 'PATCH', headers: bearerJwt(userId), body: JSON.stringify({ blockPrivateDevices: false }),
    })).status).toBe(200);

    // 11. Write route #2: POST /api/machines/:id/revoke (without any manual test invalidation!)
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo pre-revoke' }),
    })).status).toBe(200);
    expect((await appA.request(`/api/machines/${tgtId}/revoke`, {
      method: 'POST', headers: bearerJwt(userId),
    })).status).toBe(200);
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-revoke' }),
    })).status).toBe(403);

    // 12. Write route #8a: Bearer token rotation (PG trigger automatically bumps epoch, NO manual bump!)
    await dbA.execute(`UPDATE servers SET exec_enabled = true, revoked_at = NULL WHERE id = $1`, [tgtId]);
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo pre-rotate' }),
    })).status).toBe(200);
    await dbA.execute(`UPDATE servers SET token_hash = $2 WHERE id = $1`, [srcId, sha256(`rotated_${hex(8)}`)]);
    const beforeRot = dispatchB.n;
    const blockedRot = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo block-rotate' }),
    });
    expect(blockedRot.status).toBe(403);
    expect(await blockedRot.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'scoped_auth' });
    expect(dispatchB.n).toBe(beforeRot);

    // 13. Write route #8b: Account disable (PG trigger automatically bumps __global__ + user:userId!)
    const freshTok = `tok2_${hex(8)}`;
    await dbA.execute(`UPDATE servers SET token_hash = $2 WHERE id = $1`, [srcId, sha256(freshTok)]);
    const srcHdrs2 = daemonHeaders(srcId, freshTok);
    expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs2, body: JSON.stringify({ command: 'echo pre-disable' }),
    })).status).toBe(200);
    await dbA.execute(`UPDATE users SET status = 'disabled' WHERE id = $1`, [userId]);
    const blockedAcc = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
      method: 'POST', headers: srcHdrs2, body: JSON.stringify({ command: 'echo block-disable-user' }),
    });
    expect(blockedAcc.status).toBe(403);
    expect(await blockedAcc.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'scoped_auth' });
  });

  it('R3 P0-1: observes revocation committed while intent INSERT is blocked on a BEFORE INSERT trigger/lock (with allowed control)', async () => {
    const userId = `ulock_${hex(4)}`;
    const srcId = `slock_${hex(4)}`;
    const tgtId = `tlock_${hex(4)}`;
    const srcToken = `tkl_${hex(8)}`;
    const nodeId = String(3_000_000_000 + (parseInt(hex(3), 16) % 5_000_000_000));
    const lockKey = 987654321;

    await createUser(dbA, userId);
    await createServer(dbA, srcId, userId, 'source', sha256(srcToken));
    await createServer(dbA, tgtId, userId, 'target', sha256(hex(16)));
    await dbA.execute(
      `UPDATE servers SET node_role = $2, node_id = $3, exec_enabled = true WHERE id = $1`,
      [tgtId, NODE_ROLE.CONTROLLED, nodeId],
    );

    // Install test-only BEFORE INSERT trigger that waits on a transaction advisory lock ONLY for `tgtId`.
    await dbA.execute(`
      CREATE OR REPLACE FUNCTION test_block_intent_insert() RETURNS TRIGGER AS $$
      BEGIN
        IF NEW.target_server_id = '${tgtId}' THEN
          PERFORM pg_advisory_xact_lock(${lockKey});
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await dbA.execute(`DROP TRIGGER IF EXISTS trg_test_block_intent_insert ON machine_exec_audit`);
    await dbA.execute(`
      CREATE TRIGGER trg_test_block_intent_insert
        BEFORE INSERT ON machine_exec_audit
        FOR EACH ROW EXECUTE FUNCTION test_block_intent_insert();
    `);

    const podB = instrumentDb(dbB);
    const dispatchB = { n: 0 };
    const appB = buildApp(podB.db, dispatchB);
    const srcHdrs = daemonHeaders(srcId, srcToken);

    try {
      // Warm Pod B cache.
      expect((await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo warm-lock' }),
      })).status).toBe(200);
      expect(getMachineAdmissionCacheStats(podB.db).admission.size).toBe(1);

      const waitForBlocked = async () => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const row = await dbA.queryOne<{ waiting: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM pg_locks
                WHERE locktype = 'advisory' AND objid = $1 AND NOT granted
             ) AS waiting`,
            [lockKey],
          );
          if (row?.waiting) return;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('timed_out_waiting_for_advisory_lock_waiter');
      };

      // 1) Control case: A holds lock without revoking, commits -> direct SQL intent helper returns unchanged epoch,
      //    and async buffered route succeeds (200) with dispatch delta = 1.
      const beforeCtrl = dispatchB.n;
      const epochCtrlBefore = await dbB.queryOne<{ epoch: string }>(
        `SELECT COALESCE(SUM(epoch), 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = ANY($1::text[])`,
        [['__global__', `server:${tgtId}`]],
      );
      let releaseCtrl!: () => void;
      let ctrlLockAcquired!: () => void;
      const ctrlAcquired = new Promise<void>((resolve) => { ctrlLockAcquired = resolve; });
      const ctrlHeld = new Promise<void>((resolve) => { releaseCtrl = resolve; });
      const txCtrl = dbA.transaction(async (tx) => {
        await tx.execute(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);
        ctrlLockAcquired();
        await ctrlHeld;
      });
      await ctrlAcquired;
      const ctrlIntent = createMachineExecAuditIntentWithEpoch(dbB, {
        correlationId: `cid_ctrl_${hex(6)}`,
        userId,
        sourceServerId: srcId,
        targetServerId: tgtId,
        commandSha256: sha256('echo ctrl-allow'),
        commandLength: 15,
        shell: 'sh',
        now: Date.now(),
      }, ['__global__', `server:${tgtId}`], ['__global__', `server:${srcId}`]);
      await waitForBlocked();
      releaseCtrl();
      await txCtrl;
      const ctrlEpochs = await ctrlIntent;
      expect(Number(ctrlEpochs.admissionEpoch ?? 0)).toBe(Number(epochCtrlBefore?.epoch ?? 0));
      const reqCtrl = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo ctrl-allow' }),
      });
      expect(reqCtrl.status).toBe(200);
      expect(dispatchB.n).toBe(beforeCtrl + 1);

      // 2) Revoke-while-blocked case (direct SQL VOLATILE function): A holds lock, helper blocks inside BEFORE INSERT trigger,
      //    A disables exec_enabled and commits -> post-INSERT SELECT inside VOLATILE function observes the new epoch.
      const beforeRev = dispatchB.n;
      let releaseRev!: () => void;
      let lockAcquired!: () => void;
      const revAcquired = new Promise<void>((resolve) => { lockAcquired = resolve; });
      const revProceed = new Promise<void>((resolve) => { releaseRev = resolve; });
      const txRev = dbA.transaction(async (tx) => {
        await tx.execute(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);
        lockAcquired();
        await revProceed;
        await tx.execute(`UPDATE servers SET exec_enabled = false WHERE id = $1`, [tgtId]);
      });
      await revAcquired;
      const epochBefore = await dbB.queryOne<{ epoch: string }>(
        `SELECT COALESCE(SUM(epoch), 0)::text AS epoch FROM machine_admission_epochs WHERE scope_key = ANY($1::text[])`,
        [['__global__', `server:${tgtId}`]],
      );
      const intentPromise = createMachineExecAuditIntentWithEpoch(dbB, {
        correlationId: `cid_blk_${hex(6)}`,
        userId,
        sourceServerId: srcId,
        targetServerId: tgtId,
        commandSha256: sha256('echo must-block-delayed'),
        commandLength: 24,
        shell: 'sh',
        now: Date.now(),
      }, ['__global__', `server:${tgtId}`], ['__global__', `server:${srcId}`]);
      await waitForBlocked();
      releaseRev();
      await txRev;
      const postInsertEpochs = await intentPromise;
      expect(Number(postInsertEpochs.admissionEpoch ?? 0)).toBeGreaterThan(Number(epochBefore?.epoch ?? 0));

      // 3) Async buffered route still catches revocation committed via Pod A before its read-only epoch read.
      const resRev = await appB.request(`/api/machine/exec?serverId=${nodeId}`, {
        method: 'POST', headers: srcHdrs, body: JSON.stringify({ command: 'echo must-block-delayed' }),
      });
      expect(resRev.status).toBe(403);
      expect(await resRev.json()).toMatchObject({ outcome: 'not_dispatched', reason: 'exec_disabled' });
      expect(dispatchB.n).toBe(beforeRev);
    } finally {
      await dbA.execute(`DROP TRIGGER IF EXISTS trg_test_block_intent_insert ON machine_exec_audit`);
      await dbA.execute(`DROP FUNCTION IF EXISTS test_block_intent_insert()`);
    }
  });

  it('R2 P0-3: isolates deleted-user FK violation (23503) in PG18 batch so healthy user audit rows persist', async () => {
    const healthyUser = `uh_${hex(4)}`;
    const deletedUser = `ud_${hex(4)}`;
    const healthyCid = `cid_ok_${hex(6)}`;
    const deletedCid = `cid_del_${hex(6)}`;
    const srcId = `src_${hex(4)}`;
    const tgtId = `tgt_${hex(4)}`;

    await createUser(dbA, healthyUser);
    await createUser(dbA, deletedUser);
    await dbA.execute('DELETE FROM users WHERE id = $1', [deletedUser]);

    await flushMachineExecAuditBuffer(dbA);
    await recordMachineActionAuthorized(dbA, {
      correlationId: deletedCid,
      userId: deletedUser,
      sourceServerId: srcId,
      targetServerId: tgtId,
      commandSha256: sha256('deleted-user-cmd'),
      commandLength: 16,
      shell: 'exec',
      now: Date.now(),
    });
    await recordMachineActionAuthorized(dbA, {
      correlationId: healthyCid,
      userId: healthyUser,
      sourceServerId: srcId,
      targetServerId: tgtId,
      commandSha256: sha256('healthy-user-cmd'),
      commandLength: 16,
      shell: 'exec',
      now: Date.now(),
    });
    await flushMachineExecAuditBuffer(dbA);

    const rows = await dbA.query<{ correlation_id: string; user_id: string }>(
      `SELECT correlation_id, user_id FROM machine_exec_audit WHERE correlation_id = ANY($1::text[])`,
      [[deletedCid, healthyCid]],
    );
    expect(rows).toEqual([{ correlation_id: healthyCid, user_id: healthyUser }]);
    expect(getMachineExecAuditBufferStats(dbA).poisonDropped).toBeGreaterThanOrEqual(1);
    expect(getMachineExecAuditBufferStats(dbA).queued).toBe(0);
  });

  it('R4 P0: cancels slow INSERT server-side before retry with zero pg_stat_activity overlap and enforces cooldown on unconfirmed disconnect', async () => {
    const tbl = `r4_audit_overlap_${hex(4)}`;
    const writerDb = createDatabase(process.env.TEST_DATABASE_URL!, { max: 1 });
    await dbA.execute(`CREATE TABLE ${tbl} (id text PRIMARY KEY)`);
    try {
      // 1) Normal executeWithTimeout: server-side statement_timeout (72ms < 120ms) cancels slow INSERT.
      let firstErr: unknown;
      try {
        await writerDb.executeWithTimeout(
          `INSERT INTO ${tbl} (id) SELECT $1 FROM pg_sleep(1.5)`,
          ['slow-1'],
          120,
        );
      } catch (err) {
        firstErr = err;
      }
      expect(firstErr).toBeInstanceOf(DatabaseExecuteTimeoutError);
      expect((firstErr as DatabaseExecuteTimeoutError).serverConfirmedCanceled).toBe(true);

      // Immediately after timeout returns, PostgreSQL MUST have 0 active INSERTs on this table.
      const activeAfterCancel = await dbA.queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE state = 'active' AND pid <> pg_backend_pid() AND query LIKE $1`,
        [`%INSERT INTO ${tbl}%`],
      );
      expect(Number(activeAfterCancel?.n ?? '0')).toBe(0);

      // Next healthy write succeeds cleanly without overlapping.
      await writerDb.executeWithTimeout(
        `INSERT INTO ${tbl} (id) VALUES ($1)`,
        ['fast-2'],
        500,
      );

      // Even after 1.6s (longer than pg_sleep(1.5)), the canceled INSERT never committed.
      await new Promise((r) => setTimeout(r, 1_600));
      const committed = await dbA.query<{ id: string }>(`SELECT id FROM ${tbl} ORDER BY id`);
      expect(committed.map((r) => r.id)).toEqual(['fast-2']);

      // 2) Forced unconfirmed client disconnect: enforces server-deadline cooldown before next retry.
      let unconfErr: unknown;
      try {
        await writerDb.executeWithTimeout(
          `INSERT INTO ${tbl} (id) SELECT $1 FROM pg_sleep(0.3)`,
          ['unc-1'],
          40,
          { statementTimeoutMs: 250 },
        );
      } catch (err) {
        unconfErr = err;
      }
      expect(unconfErr).toBeInstanceOf(DatabaseExecuteTimeoutError);
      expect((unconfErr as DatabaseExecuteTimeoutError).serverConfirmedCanceled).toBe(false);
      const retryAfter = (unconfErr as DatabaseExecuteTimeoutError).retryNotBeforeMs!;
      expect(retryAfter).toBeGreaterThan(Date.now());

      // Immediate retry refuses to overlap while the old server-side window is still active.
      await expect(
        writerDb.executeWithTimeout(`INSERT INTO ${tbl} (id) VALUES ($1)`, ['blocked-overlap'], 500),
      ).rejects.toThrow(/db_execute_cooldown_/);

      // After cooldown expires, healthy writes resume cleanly.
      const waitMs = Math.max(0, retryAfter - Date.now() + 20);
      await new Promise((r) => setTimeout(r, waitMs));
      await writerDb.executeWithTimeout(`INSERT INTO ${tbl} (id) VALUES ($1)`, ['after-cool-3'], 500);
      const finalIds = (await dbA.query<{ id: string }>(`SELECT id FROM ${tbl} ORDER BY id`)).map((r) => r.id);
      expect(finalIds).toContain('fast-2');
      expect(finalIds).toContain('after-cool-3');
    } finally {
      await writerDb.close().catch(() => {});
      await dbA.execute(`DROP TABLE IF EXISTS ${tbl}`);
    }
  });
});
