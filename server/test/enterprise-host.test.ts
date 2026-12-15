import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  MIGRATIONS_ADVISORY_LOCK_SQL,
  MIGRATIONS_ADVISORY_SHARED_LOCK_SQL,
  isEnterpriseMigrationFile,
  parseEnterpriseMigrationNumber,
  runMigrations,
} from '../src/db/migrate.js';
import {
  ENTERPRISE_SCHEMA_GUARD_ERRORS,
  ENTERPRISE_SCHEMA_LOCK_CONTENTION_CODE,
  EnterpriseSchemaGuardError,
  EnterpriseSchemaGuardLockContentionError,
  __setLoadedEnterpriseServerPluginForTests,
  assertEnterpriseSchemaCompat,
  assertEnterpriseSchemaGuardInTx,
  checkEnterpriseSchemaAtStartup,
  getClusterPubSubBus,
  getDistributedRateLimiter,
  getEphemeralTokenStore,
  getLoadedEnterpriseServerPlugin,
  getPresenceRouteStore,
  isEnterpriseDrainRequested,
  loadEnterpriseServerPlugin,
  markEnterpriseDrainRequested,
  notifyEnterpriseIceRelayEvent,
  readAppliedEeMigrationState,
  readMaxAppliedEeMigration,
  resetEnterpriseDrainForTests,
  resolveEnterpriseIceServerAuthority,
  withEnterpriseGuardedTransaction,
} from '../src/enterprise-host.js';
import { MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL } from '../src/db/migrate.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { buildEnterpriseHostDeps } from '../src/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeMigrationDb(initialApplied: string[] = []) {
  const executedSql: string[] = [];
  const applied = new Set(initialApplied);
  const queries: Array<{ sql: string; params?: unknown[] }> = [];

  const tx = {
    async queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
      queries.push({ sql, params });
      return null;
    },
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      queries.push({ sql, params });
      if (sql.includes('FROM _migrations')) {
        return [...applied].sort().map((name) => ({ name })) as T[];
      }
      return [];
    },
    async exec(sql: string): Promise<void> {
      executedSql.push(sql);
    },
    async execute(sql: string, params?: unknown[]): Promise<{ changes: number; lastInsertRowid: number }> {
      queries.push({ sql, params });
      if (sql.includes('INSERT INTO _migrations') && typeof params?.[0] === 'string') {
        applied.add(params[0]);
      }
      return { changes: 1, lastInsertRowid: 0 };
    },
  };

  const db = {
    async transaction<T>(fn: (txDb: Database) => Promise<T>): Promise<T> {
      return fn(tx as unknown as Database);
    },
  } as unknown as Database;

  return { db, executedSql, applied, queries };
}

describe('enterprise migration helpers & host loader', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    resetEnterpriseDrainForTests();
    delete process.env.IMCODES_ENTERPRISE_SERVER_ENTRY;
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates and parses canonical ee_NNN_*.sql filenames only', () => {
    expect(isEnterpriseMigrationFile('ee_001_enterprise_core.sql')).toBe(true);
    expect(isEnterpriseMigrationFile('ee_010_more-columns.v2.sql')).toBe(true);
    expect(isEnterpriseMigrationFile('001_init.sql')).toBe(false);
    expect(isEnterpriseMigrationFile('._ee_001_enterprise_core.sql')).toBe(false);
    expect(isEnterpriseMigrationFile('ee_01_short.sql')).toBe(false);
    expect(isEnterpriseMigrationFile('ee_001_bad.SQL')).toBe(false);
    expect(isEnterpriseMigrationFile('ee_001_.sql')).toBe(false);

    expect(parseEnterpriseMigrationNumber('ee_001_enterprise_core.sql')).toBe(1);
    expect(parseEnterpriseMigrationNumber('ee_012_audit.sql')).toBe(12);
    expect(parseEnterpriseMigrationNumber('ee_000_test.sql')).toBeNull();
    expect(isEnterpriseMigrationFile('ee_000_test.sql')).toBe(true);
    expect(parseEnterpriseMigrationNumber('001_init.sql')).toBeNull();
  });

  it('runs public migrations before sorted ee_NNN_* migrations under the advisory lock', async () => {
    const eeDir = createTempDir('imcodes-ee-mig-');
    cleanupDirs.push(eeDir);
    writeFileSync(join(eeDir, 'ee_010_second.sql'), '-- EE_010');
    writeFileSync(join(eeDir, 'ee_002_first.sql'), '-- EE_002');
    writeFileSync(join(eeDir, 'README.md'), 'ignore non-migration file');

    const { db, executedSql, queries } = makeFakeMigrationDb();
    await runMigrations(db, { extraDirs: [eeDir], requireEnterpriseMigrations: true });

    expect(queries[0]?.sql).toBe(MIGRATIONS_ADVISORY_LOCK_SQL);
    const ee002Idx = executedSql.indexOf('-- EE_002');
    const ee010Idx = executedSql.indexOf('-- EE_010');
    expect(ee002Idx).toBeGreaterThan(0);
    expect(ee010Idx).toBeGreaterThan(ee002Idx);
    // Public migrations must run before ee_002
    const lastPublicIdx = ee002Idx - 1;
    expect(lastPublicIdx).toBeGreaterThan(1);
  });

  it('fails loudly when configured enterprise migration dirs are missing, empty, or contain duplicate filenames', async () => {
    const { db } = makeFakeMigrationDb();
    await expect(runMigrations(db, { extraDirs: [join(tmpdir(), 'nonexistent-ee-dir-xyz')] })).rejects.toThrow(
      /unavailable/i,
    );

    const emptyDir = createTempDir('imcodes-ee-empty-');
    cleanupDirs.push(emptyDir);
    await expect(
      runMigrations(db, { extraDirs: [emptyDir], requireEnterpriseMigrations: true }),
    ).rejects.toThrow(/No ee_NNN_\*\.sql migrations/);

    // Counterexample: a non-empty enterprise dir must NOT mask another empty enterprise dir
    const nonEmptyDir = createTempDir('imcodes-ee-nonempty-');
    cleanupDirs.push(nonEmptyDir);
    writeFileSync(join(nonEmptyDir, 'ee_001_ok.sql'), '-- EE_001');
    await expect(
      runMigrations(db, { extraDirs: [emptyDir, nonEmptyDir], requireEnterpriseMigrations: true }),
    ).rejects.toThrow(emptyDir);
    await expect(
      runMigrations(db, { extraDirs: [], requireEnterpriseMigrations: true }),
    ).rejects.toThrow(/No ee_NNN_\*\.sql/);

    // Counterexample: ee_000_* must never execute as a valid enterprise migration
    const zeroDir = createTempDir('imcodes-ee-zero-');
    cleanupDirs.push(zeroDir);
    writeFileSync(join(zeroDir, 'ee_000_reserved.sql'), '-- ZERO');
    await expect(runMigrations(db, { extraDirs: [zeroDir] })).rejects.toThrow(/ee_000_\*/);

    const dirA = createTempDir('imcodes-ee-dup-a-');
    const dirB = createTempDir('imcodes-ee-dup-b-');
    cleanupDirs.push(dirA, dirB);
    writeFileSync(join(dirA, 'ee_001_core.sql'), '-- A');
    writeFileSync(join(dirB, 'ee_001_core.sql'), '-- B');
    await expect(runMigrations(db, { extraDirs: [dirA, dirB] })).rejects.toThrow(/Duplicate migration filename/);
  });

  it('returns null when IMCODES_ENTERPRISE_SERVER_ENTRY is unset and loads/validates ESM plugin when set', async () => {
    expect(await loadEnterpriseServerPlugin()).toBeNull();
    expect(getLoadedEnterpriseServerPlugin()).toBeNull();

    const pluginDir = createTempDir('imcodes-ee-plugin-');
    cleanupDirs.push(pluginDir);
    const pluginFile = join(pluginDir, 'plugin.mjs');
    writeFileSync(
      pluginFile,
      `export function createEnterprisePlugin() {
        return {
          name: 'test-enterprise',
          schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 3 },
          migrationsDir: ${JSON.stringify(pluginDir)},
          registerRoutes() {},
        };
      }\n`,
    );

    process.env.IMCODES_ENTERPRISE_SERVER_ENTRY = pluginFile;
    const loaded = await loadEnterpriseServerPlugin();
    expect(loaded?.name).toBe('test-enterprise');
    expect(getLoadedEnterpriseServerPlugin()).toBe(loaded);

    const badFile = join(pluginDir, 'bad.mjs');
    writeFileSync(badFile, `export function createEnterprisePlugin() { return { name: '', schemaCompat: { minRequiredEeMigration: 2, maxSupportedEeMigration: 1 } }; }\n`);
    await expect(loadEnterpriseServerPlugin(badFile)).rejects.toThrow(/Invalid plugin/);
  });

  it('reads _migrations safely and enforces fail-closed 503 schema guards under shared advisory lock', async () => {
    const missingTableDb = {
      async queryOne() {
        const err = new Error('relation "_migrations" does not exist') as Error & { code?: string };
        err.code = '42P01';
        throw err;
      },
    } as unknown as Database;
    expect(await readMaxAppliedEeMigration(missingTableDb)).toBe(0);

    const plugin: EnterpriseServerPlugin = {
      name: 'ee-test',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      registerRoutes: vi.fn(),
    };

    expect(() => assertEnterpriseSchemaCompat(0, null)).not.toThrow();
    expect(() => assertEnterpriseSchemaCompat(1, null)).toThrowError(EnterpriseSchemaGuardError);
    try {
      assertEnterpriseSchemaCompat(1, null);
    } catch (err) {
      expect((err as EnterpriseSchemaGuardError).status).toBe(503);
      expect((err as EnterpriseSchemaGuardError).code).toBe(ENTERPRISE_SCHEMA_GUARD_ERRORS.PLUGIN_REQUIRED);
    }

    expect(() => assertEnterpriseSchemaCompat(1, plugin)).not.toThrow();
    expect(() => assertEnterpriseSchemaCompat(2, plugin)).not.toThrow();
    try {
      assertEnterpriseSchemaCompat(0, plugin);
      throw new Error('expected mismatch');
    } catch (err) {
      expect(err).toBeInstanceOf(EnterpriseSchemaGuardError);
      expect((err as EnterpriseSchemaGuardError).status).toBe(503);
      expect((err as EnterpriseSchemaGuardError).code).toBe(ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH);
    }
    try {
      assertEnterpriseSchemaCompat(3, plugin);
      throw new Error('expected mismatch');
    } catch (err) {
      expect((err as EnterpriseSchemaGuardError).status).toBe(503);
      expect((err as EnterpriseSchemaGuardError).code).toBe(ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH);
    }

    const callOrder: string[] = [];
    const tx = {
      async queryOne<T = Record<string, unknown>>(sql: string): Promise<T | null> {
        callOrder.push(sql);
        if (sql.includes('MAX(')) {
          return { max_ee: '2' } as unknown as T;
        }
        return null;
      },
    } as unknown as Database;

    __setLoadedEnterpriseServerPluginForTests(plugin);
    expect(await assertEnterpriseSchemaGuardInTx(tx)).toBe(2);
    expect(callOrder[0]).toBe(MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
    expect(callOrder[1]).toContain("to_regclass('_migrations')");
    expect(callOrder[2]).toContain('FROM _migrations');

    const startupDb = {
      async transaction<T>(fn: (dbTx: Database) => Promise<T>): Promise<T> {
        return fn(tx);
      },
    } as unknown as Database;
    expect(await checkEnterpriseSchemaAtStartup(startupDb, plugin)).toBe(2);

    // Counterexample: missing `_migrations` inside PostgreSQL transaction must NOT abort the txn (no 25P02)
    let pgTxAborted = false;
    const pgSqlLog: string[] = [];
    const pgMissingTableTx = {
      async queryOne<T = Record<string, unknown>>(sql: string): Promise<T | null> {
        pgSqlLog.push(sql);
        if (pgTxAborted) {
          const err = new Error('current transaction is aborted, commands ignored until end of transaction block') as Error & { code?: string };
          err.code = '25P02';
          throw err;
        }
        if (sql.includes("to_regclass('_migrations')")) {
          return { rel: null } as unknown as T;
        }
        if (sql.includes('FROM _migrations')) {
          pgTxAborted = true;
          const err = new Error('relation "_migrations" does not exist') as Error & { code?: string };
          err.code = '42P01';
          throw err;
        }
        if (sql === 'SELECT 1 AS ok') {
          return { ok: 1 } as unknown as T;
        }
        return null;
      },
    } as unknown as Database;

    __setLoadedEnterpriseServerPluginForTests(null);
    expect(await assertEnterpriseSchemaGuardInTx(pgMissingTableTx, null)).toBe(0);
    expect(pgTxAborted).toBe(false);
    expect(pgSqlLog[0]).toBe(MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
    expect(pgSqlLog[1]).toContain("to_regclass('_migrations')");
    expect(await pgMissingTableTx.queryOne<{ ok: number }>('SELECT 1 AS ok')).toEqual({ ok: 1 });

    // Counterexample: ee_000_* or invalid ee_* rows in _migrations fail closed (cannot masquerade as 0)
    const zeroEeTx = {
      async queryOne<T = Record<string, unknown>>(sql: string): Promise<T | null> {
        if (sql.includes("to_regclass('_migrations')")) {
          return { rel: '_migrations' } as unknown as T;
        }
        if (sql.includes('FROM _migrations')) {
          return { ee_count: 1, min_ee: 0, max_ee: 0 } as unknown as T;
        }
        return null;
      },
    } as unknown as Database;
    expect(await readAppliedEeMigrationState(zeroEeTx)).toEqual({
      hasAnyEeRows: true,
      hasInvalidOrZeroEeRow: true,
      maxEe: 0,
    });
    await expect(assertEnterpriseSchemaGuardInTx(zeroEeTx, null)).rejects.toMatchObject({
      status: 503,
      code: ENTERPRISE_SCHEMA_GUARD_ERRORS.PLUGIN_REQUIRED,
    });
    const minZeroPlugin: EnterpriseServerPlugin = {
      name: 'ee-zero-compat',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
      registerRoutes: vi.fn(),
    };
    await expect(assertEnterpriseSchemaGuardInTx(zeroEeTx, minZeroPlugin)).rejects.toMatchObject({
      status: 503,
      code: ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH,
    });

    // Empty `_migrations` (truly no ee_* rows) with no plugin still passes cleanly
    const emptyEeTx = {
      async queryOne<T = Record<string, unknown>>(sql: string): Promise<T | null> {
        if (sql.includes("to_regclass('_migrations')")) {
          return { rel: '_migrations' } as unknown as T;
        }
        if (sql.includes('FROM _migrations')) {
          return { ee_count: 0, min_ee: null, max_ee: 0 } as unknown as T;
        }
        return null;
      },
    } as unknown as Database;
    expect(await assertEnterpriseSchemaGuardInTx(emptyEeTx, null)).toBe(0);
  });

  it('tracks readiness drain state explicitly', () => {
    expect(isEnterpriseDrainRequested()).toBe(false);
    markEnterpriseDrainRequested();
    expect(isEnterpriseDrainRequested()).toBe(true);
    resetEnterpriseDrainForTests();
    expect(isEnterpriseDrainRequested()).toBe(false);
  });

  it('tries xact shared lock at most once on dedicated connections and retries cleanly outside tx via withEnterpriseGuardedTransaction', async () => {
    const calls: string[] = [];
    let attempt = 0;
    let rolledBack = false;
    let tryLockAcquired = false;
    let sessionLockReleased = false;

    const dedicatedConn = {
      hasPool: () => false,
      isDedicatedConnection: () => true,
      async queryOne<T = Record<string, unknown>>(sql: string): Promise<T | null> {
        calls.push(sql);
        if (sql === MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL) {
          return { acquired: tryLockAcquired } as unknown as T;
        }
        if (sql.includes('pg_try_advisory_lock_shared')) {
          tryLockAcquired = true;
          return { acquired: true } as unknown as T;
        }
        if (sql.includes('pg_advisory_unlock_shared')) {
          sessionLockReleased = true;
          return { unlocked: true } as unknown as T;
        }
        if (sql.includes("to_regclass('_migrations')")) {
          return { rel: '_migrations', has_status: true } as unknown as T;
        }
        if (sql.includes('FROM _migrations')) {
          return { ee_count: 0, dirty_ee_count: 0, min_ee: null, max_ee: 0 } as unknown as T;
        }
        return null;
      },
      async execute(sql: string) {
        calls.push(sql);
        return { changes: 1 };
      },
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        calls.push('BEGIN');
        try {
          const out = await fn(dedicatedConn as unknown as Database);
          calls.push('COMMIT');
          return out;
        } catch (err) {
          rolledBack = true;
          calls.push('ROLLBACK');
          throw err;
        }
      },
    } as unknown as Database;

    // 1. Direct call on dedicated connection tries ONCE and fails immediately without sleeping
    await expect(
      dedicatedConn.transaction(async (tx) => {
        await tx.execute('UPDATE machine_group_invalidation_epoch SET revision = revision + 1');
        return assertEnterpriseSchemaGuardInTx(tx, null);
      }),
    ).rejects.toThrowError(EnterpriseSchemaGuardLockContentionError);
    expect(rolledBack).toBe(true);
    expect(calls.filter((c) => c === MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL)).toHaveLength(1);

    // 2. withEnterpriseGuardedTransaction catches contention after rollback, acquires session lock outside tx, and retries cleanly
    calls.length = 0;
    rolledBack = false;
    tryLockAcquired = false;
    const poolDb = {
      hasPool: () => true,
      async withConnection<T>(fn: (conn: Database) => Promise<T>): Promise<T> {
        return fn(dedicatedConn);
      },
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        return dedicatedConn.transaction(fn);
      },
    } as unknown as Database;

    const res = await withEnterpriseGuardedTransaction(poolDb, async (tx) => {
      attempt += 1;
      await tx.execute('UPDATE demo SET v = 1');
      const ee = await assertEnterpriseSchemaGuardInTx(tx, null);
      return { attempt, ee };
    });

    expect(res).toEqual({ attempt: 2, ee: 0 });
    expect(rolledBack).toBe(true);
    expect(sessionLockReleased).toBe(true);
    expect(ENTERPRISE_SCHEMA_LOCK_CONTENTION_CODE).toBe('enterprise_schema_migration_in_progress');
  });

  it('exposes cluster extension accessors cleanly when unconfigured or loaded, and rejects malformed hook shapes', async () => {
    expect(getClusterPubSubBus()).toBeNull();
    expect(getPresenceRouteStore()).toBeNull();
    expect(getDistributedRateLimiter()).toBeNull();
    expect(getEphemeralTokenStore()).toBeNull();

    const pluginDir = createTempDir('imcodes-ee-cluster-hooks-');
    cleanupDirs.push(pluginDir);

    const validFile = join(pluginDir, 'valid-cluster.mjs');
    writeFileSync(
      validFile,
      `export function createEnterprisePlugin() {
        return {
          name: 'test-cluster-ee',
          schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 1 },
          clusterPubSubBus: { publish: async () => {}, subscribe: async () => () => {} },
          presenceRouteStore: { recordLease: async () => {}, getRoute: async () => null, clearLease: async () => {} },
          distributedRateLimiter: { checkWindow: async () => true, consumeJtiOnce: async () => true },
          ephemeralTokenStore: { put: async () => {}, get: async () => null, consumeOnce: async () => null, delete: async () => {} },
          registerRoutes() {},
        };
      }\n`,
    );
    const loaded = await loadEnterpriseServerPlugin(validFile);
    expect(loaded).not.toBeNull();
    expect(getClusterPubSubBus()).toBe(loaded!.clusterPubSubBus);
    expect(getPresenceRouteStore()).toBe(loaded!.presenceRouteStore);
    expect(getDistributedRateLimiter()).toBe(loaded!.distributedRateLimiter);
    expect(getEphemeralTokenStore()).toBe(loaded!.ephemeralTokenStore);

    const badPubSubFile = join(pluginDir, 'bad-pubsub.mjs');
    writeFileSync(
      badPubSubFile,
      `export function createEnterprisePlugin() {
        return {
          name: 'bad-pubsub',
          schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 1 },
          clusterPubSubBus: { publish: async () => {} },
          registerRoutes() {},
        };
      }\n`,
    );
    await expect(loadEnterpriseServerPlugin(badPubSubFile)).rejects.toThrow(/clusterPubSubBus\.subscribe/);

    const badTokenStoreFile = join(pluginDir, 'bad-token-store.mjs');
    writeFileSync(
      badTokenStoreFile,
      `export function createEnterprisePlugin() {
        return {
          name: 'bad-token-store',
          schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 1 },
          ephemeralTokenStore: { put: async () => {}, get: async () => null, delete: async () => {} },
          registerRoutes() {},
        };
      }\n`,
    );
    await expect(loadEnterpriseServerPlugin(badTokenStoreFile)).rejects.toThrow(/ephemeralTokenStore\.consumeOnce/);
  });

  it('exposes auth, email, and session helpers on buildEnterpriseHostDeps', () => {
    const deps = buildEnterpriseHostDeps({
      env: {
        BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      },
    });
    const expectedFunctions = [
      'sendEmail',
      'getEmailConfigStatus',
      'isEmailAuthEnabled',
      'issueUserAuthSession',
      'resolveAccountAuth',
      'checkAuthLockout',
      'recordAuthFailure',
      'logAuthAudit',
      'verifyPassword',
      'validatePasswordComplexity',
      'getSetting',
      'getUserByUsername',
      'getUserById',
      'withEnterpriseGuardedTransaction',
      'isEnterpriseSchemaGuardHttpError',
      'mapPgUniqueConstraintError',
      'nextSessionValidAfter',
      'publishAccountRevocationTx',
      'updateActiveRemoteDesktopIceServers',
    ] as const;
    for (const key of expectedFunctions) {
      expect(typeof deps[key]).toBe('function');
    }
  });

  it('forwards resolveEnterpriseIceServerAuthority and notifyEnterpriseIceRelayEvent safely and catches hook errors', async () => {
    const db = {} as Database;
    expect(await resolveEnterpriseIceServerAuthority(db, {
      purpose: 'remote_desktop',
      userId: 'u-1',
    })).toBeNull();
    await expect(notifyEnterpriseIceRelayEvent(db, {
      type: 'route_connected',
      purpose: 'remote_desktop',
      userId: 'u-1',
      serverId: 'srv-1',
      sessionId: 'sess-1',
      pathKind: 'relay',
    })).resolves.toBeUndefined();

    const events: unknown[] = [];
    const plugin: EnterpriseServerPlugin = {
      name: 'ice-events-ee',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      async resolveIceServerAuthority(passedDb, ctx) {
        if (!passedDb) return null;
        return {
          iceServers: [`stun:${ctx.purpose}.example.test:3478`],
          credentialExpiresAt: 123_456,
        };
      },
      async onIceRelayEvent(passedDb, event) {
        events.push({ passedDb, event });
        throw new Error('non-fatal telemetry failure');
      },
    };
    __setLoadedEnterpriseServerPluginForTests(plugin);

    expect(await resolveEnterpriseIceServerAuthority(null, {
      purpose: 'remote_desktop',
      userId: 'u-1',
    })).toBeNull();
    expect(await resolveEnterpriseIceServerAuthority(db, {
      purpose: 'direct_file',
      userId: 'u-1',
      leaseId: 'lease-1',
    })).toEqual({
      iceServers: ['stun:direct_file.example.test:3478'],
      credentialExpiresAt: 123_456,
    });

    await expect(notifyEnterpriseIceRelayEvent(db, {
      type: 'route_released',
      purpose: 'remote_desktop',
      userId: 'u-1',
      serverId: 'srv-1',
      sessionId: 'sess-1',
      reason: 'closed',
    })).resolves.toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      passedDb: db,
      event: {
        type: 'route_released',
        purpose: 'remote_desktop',
        userId: 'u-1',
        serverId: 'srv-1',
        sessionId: 'sess-1',
        reason: 'closed',
      },
    });
  });
});
