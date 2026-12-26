import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser as createUserRow, setControlledNodeTargetGroupRedeemReady } from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import type {
  EnterpriseAccountBindingLimitContext,
  EnterprisePolicyDecision,
  EnterpriseServerPlugin,
} from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { bindRoutes } from '../src/routes/bind.js';
import { createEnrollRoutes } from '../src/routes/enroll.js';
import { qrAuthRoutes } from '../src/routes/qr-auth.js';
import { createArtifactCatalog } from '../src/services/controlled-node-artifact-catalog.js';
import { encryptBotConfig, sha256Hex } from '../src/security/crypto.js';
import {
  ANONYMOUS_USER_ID,
  QR_AUTH_MODE,
  QR_AUTH_STATUS,
  SERVER_CLAIM_STATE,
} from '../../shared/anonymous-qr-auth.js';
import { controlledNodeArtifactFilename, CONTROLLED_NODE_TICKET_DELIVERY } from '../../shared/controlled-node-artifacts.js';
import { EXPECTED_USER_ID_HEADER } from '../../shared/http-header-names.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const hex = (n: number) => randomBytes(n).toString('hex');

const ENCRYPTION_KEY = 'abcdef0123456789'.repeat(2);
const JWT_KEY = 'test-signing-key-32chars-padding!!';

const DENY_DECISION: EnterprisePolicyDecision = {
  allowed: false,
  status: 403,
  error: 'account_binding_limit_reached',
  reason: 'limit_exceeded',
};

function makeDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makePlugin(
  hook: (tx: Database, ctx: EnterpriseAccountBindingLimitContext) => Promise<EnterprisePolicyDecision>,
): EnterpriseServerPlugin {
  return {
    name: 'test-binding-limit-pg-plugin',
    schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
    checkAccountBindingLimitInTx: hook,
    registerRoutes() {},
  };
}

describe('checkAccountBindingLimitInTx real PostgreSQL integration', () => {
  let db: Database;
  let tempDir: string;
  let env: Env;
  let app: Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>;
  const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;

  async function seedUserWithApiKey(tag: string) {
    const userId = `u_${tag}_${hex(6)}`;
    const apiKey = `deck_${hex(16)}`;
    const keyId = `k_${hex(8)}`;
    await createUserRow(db, userId, null, null, null, `${tag}_${hex(4)}`);
    await db.execute(
      `INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, 'test', $4)`,
      [keyId, userId, sha256Hex(apiKey), Date.now()],
    );
    return { userId, apiKey, keyId };
  }

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error('TEST_DATABASE_URL is required for PostgreSQL integration tests');
    db = createDatabase(url, { max: 12, statementTimeoutMs: 10_000 });
    await runMigrations(db);
    await setControlledNodeTargetGroupRedeemReady(db, true);

    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-binding-limit-pg-'));
    const bin = Buffer.from('fake-edge-binary-pg');
    const digest = sha(bin.toString('utf8'));
    const fileName = controlledNodeArtifactFilename('linux', 'x64', 'edge')!;
    writeFileSync(join(tempDir, fileName), bin);
    writeFileSync(
      join(tempDir, `${fileName}.manifest.json`),
      JSON.stringify({
        schemaVersion: 1,
        build: { version: '1.0.0', commit: 'abc1234', builtAt: '2026-01-01T00:00:00.000Z' },
        artifact: {
          fileName,
          os: 'linux',
          arch: 'x64',
          abiProfile: 'edge',
          size: bin.length,
          sha256: digest,
        },
      }),
    );
    process.env.IMCODES_NODE_EXE_DIR = tempDir;

    env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'development',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    } as Env;

    const catalog = createArtifactCatalog();
    app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.use('*', async (c, next) => {
      c.env = env;
      await next();
    });
    app.route('/api/enroll', createEnrollRoutes(catalog));
    app.route('/api/qr-auth', qrAuthRoutes);
    app.route('/api/bind', bindRoutes);
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
  });

  afterAll(async () => {
    __setLoadedEnterpriseServerPluginForTests(null);
    if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
    else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (db) await db.close();
  });

  it('does not deadlock when stable remote_link /v2/ticket and new /v2/redeem run concurrently under a per-account advisory lock', async () => {
    for (const withTeam of [false, true]) {
      const { userId, apiKey } = await seedUserWithApiKey(withTeam ? 'dl_team' : 'dl_noteam');
      let teamId: string | undefined;
      if (withTeam) {
        teamId = `t_${hex(8)}`;
        await db.execute(
          `INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1, 'Ops', $2, $3)`,
          [teamId, userId, Date.now()],
        );
        await db.execute(
          `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
          [teamId, userId, Date.now()],
        );
      }

      const headers = {
        Authorization: `Bearer ${apiKey}`,
        [EXPECTED_USER_ID_HEADER]: userId,
        'Content-Type': 'application/json',
      };
      const ticketBody = {
        version: 2,
        os: 'linux',
        arch: 'x64',
        abiProfile: 'edge',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        ...(teamId ? { teamId } : {}),
      };

      // Mint initial stable remote link first (allow).
      __setLoadedEnterpriseServerPluginForTests(
        makePlugin(async () => ({ allowed: true })),
      );
      const mintRes = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers,
        body: JSON.stringify(ticketBody),
      });
      expect(mintRes.status).toBe(200);
      const mintJson = await mintRes.json() as { ticketId: string };
      const enrRow = await db.queryOne<{ encrypted_code: string }>(
        'SELECT encrypted_code FROM controlled_node_enrollments_v2 WHERE id = $1',
        [mintJson.ticketId],
      );
      expect(enrRow).not.toBeNull();
      // Read the enroll code by decrypting encrypted_code with the same helper.
      const { decryptBotConfig } = await import('../src/security/crypto.js');
      const enrollCode = decryptBotConfig(enrRow!.encrypted_code, ENCRYPTION_KEY).enrollCode;

      // Now run concurrent ticket reuse (same remote_link row) + new install redeem
      // while the hook takes a real PostgreSQL per-account advisory xact lock and
      // forces overlap between the two transactions.
      const firstEntered = makeDeferred();
      const releaseFirst = makeDeferred();
      let entered = 0;

      __setLoadedEnterpriseServerPluginForTests(
        makePlugin(async (tx, ctx) => {
          await tx.queryOne(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`acct_limit:${ctx.userId}`],
          );
          entered += 1;
          if (entered === 1) {
            firstEntered.resolve();
            await releaseFirst.promise;
          }
          return { allowed: true };
        }),
      );

      const redeemPromise = app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          enrollToken: enrollCode,
          installId: `inst-concurrent-${hex(4)}`,
          nodeTokenHash: hex(32),
          hostname: 'linux-dl-1',
          os: 'linux',
          arch: 'x64',
          abiProfile: 'edge',
        }),
      });
      await firstEntered.promise;
      const ticketPromise = app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers,
        body: JSON.stringify(ticketBody),
      });
      // Give the second request time to reach the shared lock / row lock if it could invert order.
      await new Promise((r) => setTimeout(r, 80));
      releaseFirst.resolve();

      const [redeemRes, ticketRes] = await Promise.all([redeemPromise, ticketPromise]);
      expect(redeemRes.status).toBe(200);
      expect(ticketRes.status).toBe(200);
    }
  });

  it('leaves zero database writes (including artifact descriptor updated_at) on denied /v2/ticket and succeeds when allowed', async () => {
    const { userId, apiKey } = await seedUserWithApiKey('tkt_nowrite');
    const teamId = `t_${hex(8)}`;
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1, 'Ops', $2, $3)`,
      [teamId, userId, Date.now()],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [teamId, userId, Date.now()],
    );
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      [EXPECTED_USER_ID_HEADER]: userId,
      'Content-Type': 'application/json',
    };
    const body = { version: 2, os: 'linux', arch: 'x64', abiProfile: 'edge' };

    // First create a baseline row so updated_at mutation would be observable.
    const baseline = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(baseline.status).toBe(200);
    const beforeDesc = await db.queryOne<{ updated_at: string }>(
      `SELECT updated_at FROM controlled_node_artifact_variants WHERE os = 'linux' AND arch = 'x64' AND abi_profile = 'edge'`,
    );
    expect(beforeDesc).not.toBeNull();
    const beforeCount = await db.queryOne<{ c: string }>(
      `SELECT count(*)::text AS c FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1`,
      [userId],
    );

    await new Promise((r) => setTimeout(r, 15));
    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => DENY_DECISION));

    const deniedNoTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(deniedNoTeam.status).toBe(403);
    expect(await deniedNoTeam.json()).toEqual({
      error: 'account_binding_limit_reached',
      reason: 'limit_exceeded',
    });

    const deniedTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, teamId }),
    });
    expect(deniedTeam.status).toBe(403);

    const afterDenyDesc = await db.queryOne<{ updated_at: string }>(
      `SELECT updated_at FROM controlled_node_artifact_variants WHERE os = 'linux' AND arch = 'x64' AND abi_profile = 'edge'`,
    );
    const afterDenyCount = await db.queryOne<{ c: string }>(
      `SELECT count(*)::text AS c FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1`,
      [userId],
    );
    expect(afterDenyDesc?.updated_at).toBe(beforeDesc?.updated_at);
    expect(afterDenyCount?.c).toBe(beforeCount?.c);

    // Positive allow cases update descriptor and insert tickets.
    await new Promise((r) => setTimeout(r, 15));
    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => ({ allowed: true })));
    const allowNoTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(allowNoTeam.status).toBe(200);
    const allowTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, teamId }),
    });
    expect(allowTeam.status).toBe(200);

    const afterAllowDesc = await db.queryOne<{ updated_at: string }>(
      `SELECT updated_at FROM controlled_node_artifact_variants WHERE os = 'linux' AND arch = 'x64' AND abi_profile = 'edge'`,
    );
    const afterAllowCount = await db.queryOne<{ c: string }>(
      `SELECT count(*)::text AS c FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1`,
      [userId],
    );
    expect(Number(afterAllowDesc?.updated_at)).toBeGreaterThan(Number(beforeDesc?.updated_at));
    expect(Number(afterAllowCount?.c)).toBe(Number(beforeCount?.c) + 2);
  });

  it('preserves single-use ticket on denied /v2/redeem and allows exact idempotent replay including concurrent-limit race', async () => {
    const { userId } = await seedUserWithApiKey('rdm_pg');
    const enrollToken = `tok_${hex(16)}`;
    const now = Date.now();
    const ticketId = (await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, delivery, consumed_count, max_consumes, ticket_expires_at,
          expires_at, reusable, created_at, abi_profile, abi_variants, with_remote_desktop)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, 'browser', 0, 1, $6, $6, FALSE, $7, 'edge', '{}'::jsonb, FALSE)
       RETURNING id`,
      [
        sha256Hex(hex(16)),
        sha256Hex(enrollToken),
        userId,
        'a'.repeat(64),
        encryptBotConfig({ enrollCode: enrollToken, serverUrl: 'https://app.im.codes' }, ENCRYPTION_KEY),
        now + 60_000,
        now,
      ],
    ))!.id;

    const redeemBody = {
      version: 2,
      enrollToken,
      installId: `inst_${hex(6)}`,
      nodeTokenHash: hex(32),
      hostname: 'pg-box-1',
      os: 'linux',
      arch: 'x64',
      abiProfile: 'edge',
    };

    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => DENY_DECISION));
    const denied = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(denied.status).toBe(403);
    const ticketAfterDeny = await db.queryOne<{ used_at: string | null }>(
      'SELECT used_at FROM controlled_node_enrollments_v2 WHERE id = $1',
      [ticketId],
    );
    expect(ticketAfterDeny?.used_at).toBeNull();
    const serversAfterDeny = await db.queryOne<{ c: string }>(
      'SELECT count(*)::text AS c FROM servers WHERE user_id = $1',
      [userId],
    );
    expect(serversAfterDeny?.c).toBe('0');

    // Concurrent race: first install succeeds and fills account limit; second identical
    // request waits on advisory lock, hook denies, route re-checks idempotent match and returns 200.
    let createdCount = 0;
    const firstInHook = makeDeferred();
    const releaseFirst = makeDeferred();
    let callIdx = 0;
    __setLoadedEnterpriseServerPluginForTests(
      makePlugin(async (tx, ctx) => {
        await tx.queryOne(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`acct_limit:${ctx.userId}`],
        );
        callIdx += 1;
        if (callIdx === 1) {
          firstInHook.resolve();
          await releaseFirst.promise;
          createdCount += 1;
          return { allowed: true };
        }
        return createdCount >= 1 ? DENY_DECISION : { allowed: true };
      }),
    );

    const p1 = app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    await firstInHook.promise;
    const p2 = app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    await new Promise((r) => setTimeout(r, 60));
    releaseFirst.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const j1 = await r1.json() as { serverId: string; nodeId: string };
    const j2 = await r2.json() as { serverId: string; nodeId: string };
    expect(j1.serverId).toBe(j2.serverId);
    expect(j1.nodeId).toBe(j2.nodeId);

    // Subsequent replay must not call hook at all.
    const spy = vi.fn(async () => DENY_DECISION);
    __setLoadedEnterpriseServerPluginForTests(makePlugin(spy));
    const replay = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redeemBody),
    });
    expect(replay.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();

    // Genuine token-reuse conflict (different installId, same nodeTokenHash) must
    // still return 409 without invoking the hook even when the account limit denies.
    const conflictSpy = vi.fn(async () => DENY_DECISION);
    __setLoadedEnterpriseServerPluginForTests(makePlugin(conflictSpy));
    const conflict = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...redeemBody, installId: `inst_other_${hex(6)}` }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'redeem_failed' });
    expect(conflictSpy).not.toHaveBeenCalled();
  });

  it('does not turn concurrent same-install /v2/redeem into 409 when request B commits right after request A unlocked pre-read', async () => {
    const { userId, apiKey } = await seedUserWithApiKey('rdm_snap');
    const mintRes = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        [EXPECTED_USER_ID_HEADER]: userId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        version: 2,
        os: 'linux',
        arch: 'x64',
        abiProfile: 'edge',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(mintRes.status).toBe(200);
    const mintJson = await mintRes.json() as { ticketId: string };
    const enrRow = await db.queryOne<{ encrypted_code: string }>(
      'SELECT encrypted_code FROM controlled_node_enrollments_v2 WHERE id = $1',
      [mintJson.ticketId],
    );
    expect(enrRow).not.toBeNull();
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const enrollToken = decryptBotConfig(enrRow!.encrypted_code, ENCRYPTION_KEY).enrollCode;

    const redeemBody = {
      version: 2,
      enrollToken,
      installId: `inst_snap_${hex(6)}`,
      nodeTokenHash: hex(32),
      hostname: 'pg-snap-box',
      os: 'linux',
      arch: 'x64',
      abiProfile: 'edge',
    };

    // Intercept request A's transaction right after the unlocked pre-read snapshot
    // returns (before the hook or FOR UPDATE executes), let request B fully commit
    // the exact same installId + nodeTokenHash, then resume request A.
    const aAfterPreRead = makeDeferred();
    const releaseA = makeDeferred();
    let intercepted = false;
    let reqATx: Database | null = null;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(async (fn) =>
      origTransaction(async (tx) => {
        if (!intercepted) {
          intercepted = true;
          reqATx = tx;
          const origQueryOne = tx.queryOne.bind(tx);
          tx.queryOne = async <T = unknown>(sql: string, params?: unknown[]): Promise<T | null> => {
            const res = await origQueryOne<T>(sql, params);
            if (sql.includes('reused_token_present')) {
              aAfterPreRead.resolve();
              await releaseA.promise;
            }
            return res;
          };
        }
        return fn(tx);
      }),
    );

    try {
      // Simulate account reaching its limit right after request B creates the single node:
      // request A must still return 200 idempotent replay (never 409 and never 403).
      let allowCount = 0;
      __setLoadedEnterpriseServerPluginForTests(
        makePlugin(async (tx) => {
          if (tx === reqATx) return DENY_DECISION;
          allowCount += 1;
          return allowCount === 1 ? { allowed: true } : DENY_DECISION;
        }),
      );

      const reqAPromise = app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(redeemBody),
      });
      await aAfterPreRead.promise;

      const reqBRes = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(redeemBody),
      });
      expect(reqBRes.status).toBe(200);
      const bJson = await reqBRes.json() as { serverId: string; nodeId: string };

      releaseA.resolve();
      const reqARes = await reqAPromise;
      expect(reqARes.status).toBe(200);
      const aJson = await reqARes.json() as { serverId: string; nodeId: string };
      expect(aJson.serverId).toBe(bJson.serverId);
      expect(aJson.nodeId).toBe(bJson.nodeId);

      const servers = await db.query<{ id: string }>(
        'SELECT id FROM servers WHERE user_id = $1',
        [userId],
      );
      expect(servers).toHaveLength(1);
    } finally {
      releaseA.resolve();
      txSpy.mockRestore();
    }

    // Genuine token reuse conflict with a different installId still returns 409.
    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => ({ allowed: true })));
    const conflictRes = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...redeemBody, installId: `inst_diff_${hex(6)}` }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: 'redeem_failed' });
  });

  it('enforces hook atomically on /v2/direct, /qr-auth/confirm, /bind/confirm, /bind/direct and skips /bind/rebind', async () => {
    const { userId, apiKey } = await seedUserWithApiKey('other_pg');
    const authHeaders = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const now = Date.now();

    // Seed anonymous unclaimed server + QR session
    const anonServerId = `srv_anon_${hex(8)}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, display_name, token_hash, status, node_role, claim_state, anonymous_expires_at, created_at)
       VALUES ($1, $2, 'anon-pg', 'anon-pg', $3, 'offline', 'full', $4, $5, $6)`,
      [anonServerId, ANONYMOUS_USER_ID, hex(32), SERVER_CLAIM_STATE.UNCLAIMED, now + 60_000, now],
    );
    const qrId = hex(16);
    const qrSecret = hex(16);
    await db.execute(
      `INSERT INTO qr_auth_sessions (id, secret_hash, poll_secret_hash, mode, target_server_id, expected_claim_state, status, expires_at, created_at, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '127.0.0.1')`,
      [qrId, sha256Hex(qrSecret), sha256Hex(hex(16)), QR_AUTH_MODE.CLAIM_ONLY, anonServerId, SERVER_CLAIM_STATE.UNCLAIMED, QR_AUTH_STATUS.PENDING, now + 60_000, now],
    );

    // Seed pending bind code
    const bindCode = hex(4).toUpperCase();
    await db.execute(
      `INSERT INTO pending_binds (code, user_id, server_name, expires_at, created_at) VALUES ($1, $2, 'pg-bind', $3, $4)`,
      [bindCode, userId, now + 60_000, now],
    );

    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => DENY_DECISION));
    expect((await app.request('/api/enroll/v2/direct', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        installId: `di_${hex(4)}`,
        nodeTokenHash: hex(32),
        hostname: 'pg-direct',
        os: 'linux',
        arch: 'x64',
        abiProfile: 'edge',
      }),
    })).status).toBe(403);
    expect((await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sessionId: qrId, qrSecret }),
    })).status).toBe(403);
    expect((await app.request('/api/bind/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: bindCode }),
    })).status).toBe(403);
    expect((await app.request('/api/bind/direct', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ serverName: 'pg-direct-full' }),
    })).status).toBe(403);

    // Verify zero side effects across all denied paths
    expect((await db.queryOne<{ user_id: string; claim_state: string }>(
      'SELECT user_id, claim_state FROM servers WHERE id = $1',
      [anonServerId],
    ))).toEqual({ user_id: ANONYMOUS_USER_ID, claim_state: SERVER_CLAIM_STATE.UNCLAIMED });
    expect((await db.queryOne<{ status: string }>(
      'SELECT status FROM qr_auth_sessions WHERE id = $1',
      [qrId],
    ))?.status).toBe(QR_AUTH_STATUS.PENDING);
    expect((await db.queryOne<{ code: string }>(
      'SELECT code FROM pending_binds WHERE code = $1',
      [bindCode],
    ))?.code).toBe(bindCode);
    expect((await db.queryOne<{ c: string }>(
      'SELECT count(*)::text AS c FROM servers WHERE user_id = $1',
      [userId],
    ))?.c).toBe('0');

    // Allow creates the server on /bind/confirm, then /rebind succeeds even when hook throws.
    __setLoadedEnterpriseServerPluginForTests(makePlugin(async () => ({ allowed: true })));
    const bindOk = await app.request('/api/bind/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: bindCode }),
    });
    expect(bindOk.status).toBe(200);
    const { serverId } = await bindOk.json() as { serverId: string };

    const rebindSpy = vi.fn(async () => {
      throw new Error('must_not_call_on_rebind');
    });
    __setLoadedEnterpriseServerPluginForTests(makePlugin(rebindSpy));
    const rebindOk = await app.request('/api/bind/rebind', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ serverId, serverName: 'pg-bind-renamed' }),
    });
    expect(rebindOk.status).toBe(200);
    expect(rebindSpy).not.toHaveBeenCalled();
  });
});
