import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { disableUserEndingSessionsTx } from '../src/db/queries.js';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  isEnterpriseDrainRequested,
  resetEnterpriseDrainForTests,
} from '../src/enterprise-host.js';
import { hashPassword, sha256Hex } from '../src/security/crypto.js';
import { hashEmailOtp } from '../src/services/email-auth.js';
import { EMAIL_AUTH_PURPOSE } from '../../shared/email-auth.js';
import { CLIENT_CAPABILITIES_HEADER, DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY } from '../../shared/http-header-names.js';
import { pushStreamHub } from '../src/services/push-stream-hub.js';
import pg from 'pg';
import {
  ACCOUNT_REVOCATION_CHANNEL,
  ENTERPRISE_ACTIVATED_CHANNEL,
  publishAccountRevocationTx,
  startAccountConnectionWatch,
} from '../src/ws/account-watch.js';

function resolveLocalPgBinDir(): string | null {
  const candidates = [
    '/opt/homebrew/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@15/bin',
    '/usr/local/bin',
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl'))) {
      return dir;
    }
  }
  return null;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed to allocate free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor<T>(fn: () => Promise<T | null | false>, timeoutMs = 5_000, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

const PG_BIN_DIR = resolveLocalPgBinDir();
const SIGNING_KEY = 'pg-revocation-test-signing-key-32bytes!';
const ORIGIN = 'http://localhost:3000';

describe.runIf(Boolean(PG_BIN_DIR))('Enterprise PG real LISTEN/NOTIFY, transactional revocation & 073 constraints', () => {
  let pgDataDir = '';
  let pgSocketDir = '';
  let databaseUrl = '';
  let db!: Database;
  let stopWatch: (() => void) | null = null;

  beforeAll(async () => {
    const binDir = PG_BIN_DIR!;
    const port = await allocateFreePort();
    const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
    pgDataDir = mkdtempSync('/tmp/ipgd-');
    pgSocketDir = mkdtempSync('/tmp/ipgs-');
    execFileSync(join(binDir, 'initdb'), ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
      stdio: 'pipe',
      env: pgEnv,
    });
    try {
      execFileSync(
        join(binDir, 'pg_ctl'),
        ['-D', pgDataDir, '-l', join(pgDataDir, 'postgres.log'), '-o', `-k ${pgSocketDir} -p ${port} -h 127.0.0.1`, 'start'],
        { stdio: 'pipe', env: pgEnv },
      );
    } catch (err) {
      const log = existsSync(join(pgDataDir, 'postgres.log')) ? readFileSync(join(pgDataDir, 'postgres.log'), 'utf8') : '';
      throw new Error(`${String(err)}\n${log}`);
    }
    execFileSync(join(binDir, 'createdb'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', 'imcodes_test'], {
      stdio: 'pipe',
      env: pgEnv,
    });
    databaseUrl = `postgresql://postgres@127.0.0.1:${port}/imcodes_test`;
    db = await createDatabase(databaseUrl);
    await runMigrations(db);
  }, 30_000);

  afterAll(async () => {
    stopWatch?.();
    stopWatch = null;
    if (db) {
      await db.close().catch(() => {});
    }
    if (pgDataDir && PG_BIN_DIR) {
      try {
        execFileSync(join(PG_BIN_DIR, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe' });
      } catch { /* ignore */ }
      rmSync(pgDataDir, { recursive: true, force: true });
    }
    if (pgSocketDir) {
      rmSync(pgSocketDir, { recursive: true, force: true });
    }
  }, 20_000);

  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    resetEnterpriseDrainForTests();
    pushStreamHub.stop();
  });

  afterEach(() => {
    stopWatch?.();
    stopWatch = null;
    __setLoadedEnterpriseServerPluginForTests(null);
    resetEnterpriseDrainForTests();
    pushStreamHub.stop();
    vi.restoreAllMocks();
  });

  function makeEnv(overrides?: Partial<Env>): Env {
    return {
      DB: db,
      JWT_SIGNING_KEY: SIGNING_KEY,
      BOT_ENCRYPTION_KEY: '0123456789abcdef'.repeat(2),
      SERVER_URL: ORIGIN,
      ALLOWED_ORIGINS: ORIGIN,
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'development',
      DATABASE_URL: databaseUrl,
      EMAIL_AUTH_ENABLED: 'false',
      ...overrides,
    };
  }

  async function startListenerAndWait(): Promise<void> {
    stopWatch = startAccountConnectionWatch(db, 60_000, { DATABASE_URL: databaseUrl });
    await waitFor(async () => {
      const row = await db.queryOne<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM pg_stat_activity WHERE application_name = 'imcodes-account-watch'",
      );
      return Number(row?.cnt ?? 0) >= 1;
    });
  }

  it('honors real 073 CHECK constraints on disableUserEndingSessionsTx and evicts neighbor replica SSE via PG NOTIFY', async () => {
    const now = Date.now();
    await db.execute(
      `INSERT INTO users (id, username, status, created_at) VALUES ($1, $2, 'active', $3), ($4, $5, 'active', $3)`,
      ['u-073-1', 'u073one', now, 'u-073-2', 'u073two'],
    );
    await db.execute(
      `INSERT INTO remote_desktop_hosts (id, owner_user_id, merge_state, created_at, updated_at)
       VALUES ($1, $2, 'resolved', $3, $3), ($4, $5, 'resolved', $3, $3)`,
      ['host-073-1', 'u-073-1', now, 'host-073-2', 'u-073-2'],
    );
    await db.execute(
      `INSERT INTO remote_desktop_guest_links (
         id, host_id, owner_user_id, token_hash_version, token_hash, creation_request_id,
         normalized_policy_hash, label, attendance, access_mode, expires_at,
         authority_generation, expiry_revision, commit_revision, state, created_at, updated_at
       ) VALUES
         ($1, $2, $3, 'v1', $4, 'req-1', 'pol-1', '', 'attended', 'view', NULL, 1, 1, 1, 'active', $5, $5),
         ($6, $7, $8, 'v1', $9, 'req-2', 'pol-2', '', 'attended', 'view', NULL, 1, 1, 1, 'active', $5, $5)`,
      [
        'gl-073-1', 'host-073-1', 'u-073-1', sha256Hex('gl-tok-1'), now,
        'gl-073-2', 'host-073-2', 'u-073-2', sha256Hex('gl-tok-2'),
      ],
    );
    await db.execute(
      `INSERT INTO remote_desktop_guest_sessions (
         id, link_id, host_id, actor_kind, authority_generation, state, created_at, updated_at
       ) VALUES
         ($1, $2, $3, 'attended_link', 1, 'active', $4, $4),
         ($5, NULL, $3, 'node_password', 1, 'active', $4, $4)`,
      ['gs-073-1', 'gl-073-1', 'host-073-1', now, 'gs-073-anon'],
    );

    const closeTargetSse = vi.fn();
    const closeOtherSse = vi.fn();
    pushStreamHub.subscribe('u-073-1', { send: () => true, close: closeTargetSse, sessionEpoch: 100 });
    pushStreamHub.subscribe('u-073-2', { send: () => true, close: closeOtherSse, sessionEpoch: 100 });

    await startListenerAndWait();

    const disableRes = await db.transaction((tx) => disableUserEndingSessionsTx(tx, 'u-073-1', now + 50));
    expect(disableRes.guestLinksRevoked).toBe(1);

    await waitFor(async () => closeTargetSse.mock.calls.length === 1);
    expect(closeOtherSse).not.toHaveBeenCalled();

    const gl1 = await db.queryOne<{ state: string; authority_generation: string | number; revoked_at: string | number | null }>(
      'SELECT state, authority_generation, revoked_at FROM remote_desktop_guest_links WHERE id = $1',
      ['gl-073-1'],
    );
    expect(gl1?.state).toBe('revoked');
    expect(Number(gl1?.authority_generation)).toBe(2);
    expect(Number(gl1?.revoked_at)).toBe(now + 50);

    const outboxRow = await db.queryOne<{ effect_type: string; host_id: string }>(
      'SELECT effect_type, host_id FROM remote_desktop_guest_outbox WHERE host_id = $1',
      ['host-073-1'],
    );
    expect(outboxRow?.effect_type).toBe('terminal');

    const gs1 = await db.queryOne<{ state: string }>('SELECT state FROM remote_desktop_guest_sessions WHERE id = $1', ['gs-073-1']);
    const gsAnon = await db.queryOne<{ state: string }>('SELECT state FROM remote_desktop_guest_sessions WHERE id = $1', ['gs-073-anon']);
    const gl2 = await db.queryOne<{ state: string }>('SELECT state FROM remote_desktop_guest_links WHERE id = $1', ['gl-073-2']);
    expect(gs1?.state).toBe('closed');
    expect(gsAnon?.state).toBe('active');
    expect(gl2?.state).toBe('active');
  });

  it('delivers session_reset PG NOTIFY only on tx commit for /password/change and /password/reset and evicts stale neighbor replica SSE', async () => {
    const now = Date.now();
    const passHash = await hashPassword('TempPass1!');
    await db.execute(
      `INSERT INTO users (id, username, password_hash, password_must_change, email, email_verified_at, status, sessions_valid_after, created_at)
       VALUES ($1, $2, $3, true, $4, $5, 'active', 0, $5)`,
      ['u-pw-pg', 'upwpg', passHash, 'upwpg@example.com', now],
    );
    await db.execute(
      `INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, 'legacy', $4)`,
      ['k-pw-old', 'u-pw-pg', sha256Hex('deck_pg_legacy_key'), now],
    );

    // Independent PG listener simulating Replica B receiving NOTIFY over TCP
    const replicaB = new pg.Client({ connectionString: databaseUrl, application_name: 'replica-b-probe' });
    const receivedNotifies: Array<{ userId?: string; kind?: string; sessionsValidAfter?: number }> = [];
    replicaB.on('notification', (msg) => {
      if (msg.channel === ACCOUNT_REVOCATION_CHANNEL && msg.payload) {
        receivedNotifies.push(JSON.parse(msg.payload));
      }
    });
    await replicaB.connect();
    await replicaB.query(`LISTEN ${ACCOUNT_REVOCATION_CHANNEL}`);

    try {
      const staleSse = vi.fn();
      const freshSse = vi.fn();
      pushStreamHub.subscribe('u-pw-pg', { send: () => true, close: staleSse, sessionEpoch: 100 });
      pushStreamHub.subscribe('u-pw-pg', { send: () => true, close: freshSse, sessionEpoch: Date.now() + 120_000 });

      await startListenerAndWait();

      // 1) Rolled-back transaction emitting session_reset must NEVER notify neighbor replica or close sockets
      await expect(db.transaction(async (tx) => {
        await publishAccountRevocationTx(tx, 'u-pw-pg', 'session_reset', 9999999999999);
        throw new Error('rollback_before_commit');
      })).rejects.toThrow('rollback_before_commit');
      await new Promise((r) => setTimeout(r, 100));
      expect(receivedNotifies.length).toBe(0);
      expect(staleSse).not.toHaveBeenCalled();

      // 2) Committed PG NOTIFY from another transaction triggers account-watch listener eviction directly
      const remoteEpoch = now + 50;
      await db.transaction(async (tx) => {
        await publishAccountRevocationTx(tx, 'u-pw-pg', 'session_reset', remoteEpoch);
      });
      await waitFor(async () => staleSse.mock.calls.length === 1 && receivedNotifies.length === 1);
      expect(freshSse).not.toHaveBeenCalled();
      expect(receivedNotifies[0]).toMatchObject({ userId: 'u-pw-pg', kind: 'session_reset', sessionsValidAfter: remoteEpoch });

      // 3) Committed /password/change via app route revokes legacy API key AND emits in-tx session_reset NOTIFY to Replica B
      const app = buildApp(makeEnv({
        EMAIL_AUTH_ENABLED: 'true',
        AWS_SES_ACCESS_KEY_ID: 'test-ses-key',
        AWS_SES_SECRET_ACCESS_KEY: 'test-ses-secret',
        AWS_SES_FROM: 'noreply@example.com',
      }));
      const loginRes = await app.request('/api/auth/password/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [CLIENT_CAPABILITIES_HEADER]: DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY,
        },
        body: JSON.stringify({ username: 'upwpg', password: 'TempPass1!', native: true }),
      });
      expect(loginRes.status).toBe(200);
      const { accessToken } = await loginRes.json() as { accessToken: string };

      const changeRes = await app.request('/api/auth/password/change', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ oldPassword: 'TempPass1!', newPassword: 'NewStrongPass9!', native: true }),
      });
      expect(changeRes.status).toBe(200);
      await waitFor(async () => receivedNotifies.length >= 2);
      expect(receivedNotifies[1]).toMatchObject({ userId: 'u-pw-pg', kind: 'session_reset' });
      expect(Number(receivedNotifies[1]?.sessionsValidAfter)).toBeGreaterThan(remoteEpoch);

      // Pre-change API key was revoked inside tx and returns 401
      expect((await app.request('/api/server', { headers: { Authorization: 'Bearer deck_pg_legacy_key' } })).status).toBe(401);

      // 4) Committed /password/reset emits in-tx session_reset NOTIFY to Replica B
      const resetOtp = '654321';
      const otpHash = hashEmailOtp(SIGNING_KEY, EMAIL_AUTH_PURPOSE.PASSWORD_RESET, 'upwpg@example.com', resetOtp);
      await db.execute(
        `INSERT INTO email_verification_codes (id, email, user_id, purpose, code_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        ['evc-reset-1', 'upwpg@example.com', 'u-pw-pg', EMAIL_AUTH_PURPOSE.PASSWORD_RESET, otpHash, Date.now() + 600_000, Date.now()],
      );
      const resetRes = await app.request('/api/auth/password/reset', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'rcc_csrf=pg-csrf-token',
          'X-CSRF-Token': 'pg-csrf-token',
        },
        body: JSON.stringify({ email: 'upwpg@example.com', code: resetOtp, newPassword: 'ResetStrongPass8!' }),
      });
      expect(resetRes.status).toBe(200);
      await waitFor(async () => receivedNotifies.length >= 3);
      expect(receivedNotifies[2]).toMatchObject({ userId: 'u-pw-pg', kind: 'session_reset' });
      expect(freshSse).not.toHaveBeenCalled();
    } finally {
      await replicaB.end().catch(() => {});
    }
  });

  it('keeps compatible replica ready on enterprise notify and drains incompatible replica on live notify or offline reconnect catch-up', async () => {
    await db.execute(
      `INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      ['ee_001_enterprise_init.sql', Date.now()],
    );
    __setLoadedEnterpriseServerPluginForTests({
      name: 'ee-pg-compat',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 3 },
      registerRoutes: () => {},
    });

    const app = buildApp(makeEnv());
    await startListenerAndWait();

    // Case 1: compatible replica stays ready (200) on ENTERPRISE_ACTIVATED_CHANNEL NOTIFY
    await db.execute('SELECT pg_notify($1, $2)', [ENTERPRISE_ACTIVATED_CHANNEL, 'activated']);
    await new Promise((r) => setTimeout(r, 150));
    expect(isEnterpriseDrainRequested()).toBe(false);
    expect((await app.request('/readyz')).status).toBe(200);

    // Case 2: pod goes offline while migration advances beyond maxSupportedEeMigration & NOTIFY fires
    stopWatch?.();
    stopWatch = null;
    await db.execute(
      `INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      ['ee_004_incompatible.sql', Date.now()],
    );
    await db.execute('SELECT pg_notify($1, $2)', [ENTERPRISE_ACTIVATED_CHANNEL, 'activated-offline']);
    expect(isEnterpriseDrainRequested()).toBe(false);

    // Case 3: reconnect catch-up checks schema immediately and marks drain (503) without needing a second NOTIFY
    await startListenerAndWait();
    await waitFor(async () => isEnterpriseDrainRequested());
    expect((await app.request('/readyz')).status).toBe(503);
  });

  it('automatically reconnects after pg_terminate_backend and retries transient schema check errors to compatible or 503 drain', async () => {
    await db.execute(
      `INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      ['ee_001_enterprise_init.sql', Date.now()],
    );
    await db.execute("DELETE FROM _migrations WHERE name LIKE 'ee\\_004%' ESCAPE '\\'");
    __setLoadedEnterpriseServerPluginForTests({
      name: 'ee-pg-compat',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 3 },
      registerRoutes: () => {},
    });

    // Inject transient error ONLY on the 2nd check (first reconnect check after backend kill), then recover cleanly
    let migrationsReads = 0;
    let failNextMigrationsRead = false;
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'queryOne') {
          return async <T = unknown>(sql: string, params?: unknown[]): Promise<T | null> => {
            if (failNextMigrationsRead && sql.includes('FROM _migrations')) {
              failNextMigrationsRead = false;
              migrationsReads += 1;
              throw new Error('transient_pool_timeout');
            }
            if (sql.includes('FROM _migrations')) migrationsReads += 1;
            return target.queryOne<T>(sql, params);
          };
        }
        if (prop === 'transaction') {
          return async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
            return target.transaction(async (realTx) => {
              const txProxy = new Proxy(realTx, {
                get(tTarget, tProp) {
                  if (tProp === 'queryOne') {
                    return async <R = unknown>(sql: string, params?: unknown[]): Promise<R | null> => {
                      if (failNextMigrationsRead && sql.includes('FROM _migrations')) {
                        failNextMigrationsRead = false;
                        migrationsReads += 1;
                        throw new Error('transient_pool_timeout');
                      }
                      if (sql.includes('FROM _migrations')) migrationsReads += 1;
                      return tTarget.queryOne<R>(sql, params);
                    };
                  }
                  const val = Reflect.get(tTarget, tProp, tTarget);
                  return typeof val === 'function' ? val.bind(tTarget) : val;
                },
              });
              return fn(txProxy);
            });
          };
        }
        if (prop === 'withConnection') {
          return async <T>(fn: (conn: Database) => Promise<T>, opts?: { destroyOnError?: boolean }): Promise<T> => {
            return target.withConnection(async (realConn) => {
              const connProxy = new Proxy(realConn, {
                get(cTarget, cProp) {
                  if (cProp === 'transaction') {
                    return async <R>(txFn: (tx: Database) => Promise<R>): Promise<R> =>
                      cTarget.transaction((realTx) => txFn(new Proxy(realTx, {
                        get(tTarget, tProp) {
                          if (tProp === 'queryOne') {
                            return async <Q = unknown>(sql: string, params?: unknown[]): Promise<Q | null> => {
                              if (failNextMigrationsRead && sql.includes('FROM _migrations')) {
                                failNextMigrationsRead = false;
                                migrationsReads += 1;
                                throw new Error('transient_pool_timeout');
                              }
                              if (sql.includes('FROM _migrations')) migrationsReads += 1;
                              return tTarget.queryOne<Q>(sql, params);
                            };
                          }
                          const val = Reflect.get(tTarget, tProp, tTarget);
                          return typeof val === 'function' ? val.bind(tTarget) : val;
                        },
                      })));
                  }
                  const val = Reflect.get(cTarget, cProp, cTarget);
                  return typeof val === 'function' ? val.bind(cTarget) : val;
                },
              });
              return fn(connProxy);
            }, opts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const app = buildApp(makeEnv({ DB: wrappedDb }));
    stopWatch = startAccountConnectionWatch(wrappedDb, 120, { DATABASE_URL: databaseUrl });

    const pid1 = await waitFor(async () => {
      const row = await db.queryOne<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = 'imcodes-account-watch' AND pid <> pg_backend_pid() LIMIT 1",
      );
      return row?.pid ?? null;
    });

    // Path A: Kill listener backend while compatible, fail first reconnect check transiently, then retry -> stays ready (200)
    const baselineReads = migrationsReads;
    failNextMigrationsRead = true;
    await db.queryOne('SELECT pg_terminate_backend($1)', [pid1]);

    const pid2 = await waitFor(async () => {
      const row = await db.queryOne<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = 'imcodes-account-watch' AND pid <> $1 AND pid <> pg_backend_pid() LIMIT 1",
        [pid1],
      );
      return row?.pid ?? null;
    }, 8_000);
    expect(pid2).not.toBe(pid1);

    // Wait for both the failed check AND the automatic retry/sweep check to run
    await waitFor(async () => migrationsReads >= baselineReads + 2, 5_000);
    expect(isEnterpriseDrainRequested()).toBe(false);
    expect((await app.request('/readyz')).status).toBe(200);

    // Path B: Bump schema to incompatible (ee_004), fail first post-reconnect check transiently, terminate backend -> auto-reconnect + retry marks 503 drain!
    await db.execute(
      `INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      ['ee_004_incompatible.sql', Date.now()],
    );
    const readsBeforeKill2 = migrationsReads;
    failNextMigrationsRead = true;
    await db.queryOne('SELECT pg_terminate_backend($1)', [pid2]);

    await waitFor(async () => {
      const row = await db.queryOne<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = 'imcodes-account-watch' AND pid <> $1 AND pid <> pg_backend_pid() LIMIT 1",
        [pid2],
      );
      return row?.pid ?? null;
    }, 8_000);
    await waitFor(async () => migrationsReads >= readsBeforeKill2 + 2 && isEnterpriseDrainRequested(), 6_000);
    expect((await app.request('/readyz')).status).toBe(503);
  });

  it('does not drop an enterprise activation NOTIFY that arrives while an earlier compatible schema check is in flight', async () => {
    await db.execute(
      `INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      ['ee_001_enterprise_init.sql', Date.now()],
    );
    await db.execute("DELETE FROM _migrations WHERE name LIKE 'ee\\_004%' ESCAPE '\\'");
    __setLoadedEnterpriseServerPluginForTests({
      name: 'ee-pg-compat',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 3 },
      registerRoutes: () => {},
    });

    let latchTriggered = false;
    let releaseLatchedCheck!: () => void;
    let resolveStarted!: () => void;
    const latchedCheckStarted = new Promise<void>((r) => { resolveStarted = r; });
    const latchedCheckRelease = new Promise<void>((r) => { releaseLatchedCheck = r; });
    let readCount = 0;

    const interceptMigrationsRead = async <T>(
      fn: () => Promise<T>,
      sql: string,
    ): Promise<T> => {
      const res = await fn();
      if (sql.includes('FROM _migrations')) {
        readCount += 1;
        // Latch the 2nd read (the first live NOTIFY after startup catch-up) AFTER reading compatible ee_001
        if (readCount === 2 && !latchTriggered) {
          latchTriggered = true;
          resolveStarted();
          await latchedCheckRelease;
        }
      }
      return res;
    };

    const latchedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'queryOne') {
          return async <T = unknown>(sql: string, params?: unknown[]) => (
            interceptMigrationsRead(() => target.queryOne<T>(sql, params), sql)
          );
        }
        if (prop === 'transaction') {
          return async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
            return target.transaction(async (realTx) => {
              const txProxy = new Proxy(realTx, {
                get(tTarget, tProp) {
                  if (tProp === 'queryOne') {
                    return async <R = unknown>(sql: string, params?: unknown[]) => (
                      interceptMigrationsRead(() => tTarget.queryOne<R>(sql, params), sql)
                    );
                  }
                  const val = Reflect.get(tTarget, tProp, tTarget);
                  return typeof val === 'function' ? val.bind(tTarget) : val;
                },
              });
              return fn(txProxy);
            });
          };
        }
        if (prop === 'withConnection') {
          return async <T>(fn: (conn: Database) => Promise<T>, opts?: { destroyOnError?: boolean }): Promise<T> => {
            return target.withConnection(async (realConn) => {
              const connProxy = new Proxy(realConn, {
                get(cTarget, cProp) {
                  if (cProp === 'transaction') {
                    return async <R>(txFn: (tx: Database) => Promise<R>): Promise<R> =>
                      cTarget.transaction((realTx) => txFn(new Proxy(realTx, {
                        get(tTarget, tProp) {
                          if (tProp === 'queryOne') {
                            return async <Q = unknown>(sql: string, params?: unknown[]) => (
                              interceptMigrationsRead(() => tTarget.queryOne<Q>(sql, params), sql)
                            );
                          }
                          const val = Reflect.get(tTarget, tProp, tTarget);
                          return typeof val === 'function' ? val.bind(tTarget) : val;
                        },
                      })));
                  }
                  const val = Reflect.get(cTarget, cProp, cTarget);
                  return typeof val === 'function' ? val.bind(cTarget) : val;
                },
              });
              return fn(connProxy);
            }, opts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const app = buildApp(makeEnv({ DB: latchedDb }));
    stopWatch = startAccountConnectionWatch(latchedDb, 60_000, { DATABASE_URL: databaseUrl });

    await waitFor(async () => {
      const row = await db.queryOne<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM pg_stat_activity WHERE application_name = 'imcodes-account-watch'",
      );
      return Number(row?.cnt ?? 0) >= 1 && readCount >= 1;
    });

    // Trigger check #2 (reads ee_001 compatible, then latches BEFORE resolving)
    await db.execute('SELECT pg_notify($1, $2)', [ENTERPRISE_ACTIVATED_CHANNEL, 'compat-in-flight']);
    await latchedCheckStarted;

    // While check #2 is in-flight with a compatible read, commit ee_004 & fire new NOTIFY
    await db.execute(
      `INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      ['ee_004_incompatible.sql', Date.now()],
    );
    await db.execute('SELECT pg_notify($1, $2)', [ENTERPRISE_ACTIVATED_CHANNEL, 'incompat-during-check']);
    await new Promise((r) => setTimeout(r, 120));
    expect(isEnterpriseDrainRequested()).toBe(false);

    // Release stale compatible result; queued rerun MUST execute without a 3rd NOTIFY and drain to 503
    releaseLatchedCheck();
    await waitFor(async () => isEnterpriseDrainRequested(), 5_000);
    expect(readCount).toBeGreaterThanOrEqual(3);
    expect((await app.request('/readyz')).status).toBe(503);
  });
});
