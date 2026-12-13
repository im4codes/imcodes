/**
 * Real PostgreSQL 18 fault-injection, CIC deadlock prevention, connection eviction,
 * schema/OID introspection, startup switch, and CLI integration tests.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import {
  MigrationChecksumMismatchError,
  MigrationDirtyStateError,
  MigrationPendingError,
  MigrationTransactionControlError,
  PUBLIC_MIGRATIONS_DIR,
  computeMigrationChecksum,
  inspectMigrations,
  isMigrationFile,
  markMigrationResolved,
  runMigrations,
  runMigrationsDetailed,
  sortMigrations,
  verifyMigrationsUpToDate,
  withSessionAdvisoryLock,
} from '../src/db/migrate.js';
import { runMigrateCli } from '../src/db/migrate-cli.js';
import {
  EnterpriseSchemaGuardError,
  EnterpriseSchemaGuardLockContentionError,
  assertEnterpriseSchemaGuardInTx,
  checkEnterpriseSchemaAtStartup,
  withEnterpriseGuardedTransaction,
} from '../src/enterprise-host.js';
import {
  MachineGroupInvalidationRuntime,
  mutateMachineGroupAccess,
} from '../src/services/machine-group-invalidation.js';
import { applyOrVerifyStartupMigrations } from '../src/index.js';

let adminDb: Database;
const tempDirs: string[] = [];
const createdDbs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createIsolatedDatabase(suffix: string): Promise<{ db: Database; dbUrl: string; dbName: string }> {
  const dbName = `imcodes_mig_${suffix}_${randomBytes(4).toString('hex')}`;
  createdDbs.push(dbName);
  await adminDb.exec(`CREATE DATABASE "${dbName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${dbName}`;
  const dbUrl = url.toString();
  const db = createDatabase(dbUrl);
  return { db, dbUrl, dbName };
}

beforeAll(() => {
  adminDb = createDatabase(process.env.TEST_DATABASE_URL!);
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  for (const name of createdDbs) {
    await adminDb.exec(`DROP DATABASE IF EXISTS "${name}"`).catch(() => {});
  }
  await adminDb.close();
});

describe('migration engine PG18 hardening integration', () => {
  it('upgrades legacy 2-column _migrations (including non-public search_path schema), handles empty/tampered checksums, and preserves CRLF parity', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('legacy');
    const schemaDb = createDatabase(`${dbUrl}?options=-csearch_path%3Dmig_custom`);
    const pubDir = makeTempDir('imcodes-mig-legacy-');
    const sql001 = 'CREATE TABLE legacy_items (id TEXT PRIMARY KEY, tag TEXT NOT NULL);\n';
    const sql002Lf = 'ALTER TABLE legacy_items ADD COLUMN note TEXT;\n';
    writeFileSync(join(pubDir, '001_init.sql'), sql001);
    writeFileSync(join(pubDir, '002_note.sql'), sql002Lf);

    try {
      // Simulate legacy 2-column table resolved via non-default search_path schema (`mig_custom`)
      await db.exec('CREATE SCHEMA mig_custom');
      await schemaDb.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
      await schemaDb.exec(sql001);
      await schemaDb.exec(sql002Lf);
      const t0 = Date.now();
      await schemaDb.execute('INSERT INTO _migrations (name, applied_at) VALUES ($1, $2)', ['001_init.sql', t0]);
      await schemaDb.execute('INSERT INTO _migrations (name, applied_at) VALUES ($1, $2)', ['002_note.sql', t0]);

      // Read-only verify/inspect against legacy 2-column table in custom schema must NOT mutate `_migrations`
      await expect(verifyMigrationsUpToDate(schemaDb, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 2 });
      const colsBeforeUp = await schemaDb.query<{ attname: string }>(
        "SELECT attname FROM pg_attribute WHERE attrelid = to_regclass('_migrations')::oid AND attnum > 0 AND NOT attisdropped",
      );
      expect(colsBeforeUp.map((c) => c.attname).sort()).toEqual(['applied_at', 'name']);

      // Run new engine: upgrades columns and backfills NULL checksums
      const res = await runMigrationsDetailed(schemaDb, { publicDir: pubDir, appliedBy: 'test-runner' });
      expect(res.applied).toEqual([]);
      expect(res.backfilledChecksums).toEqual(['001_init.sql', '002_note.sql']);

      const rows = await schemaDb.query<{ name: string; checksum: string; status: string }>(
        'SELECT name, checksum, status FROM _migrations ORDER BY name',
      );
      expect(rows).toEqual([
        { name: '001_init.sql', checksum: computeMigrationChecksum(sql001), status: 'applied' },
        { name: '002_note.sql', checksum: computeMigrationChecksum(sql002Lf), status: 'applied' },
      ]);

      // Converting LF -> CRLF on disk must NOT trigger checksum drift
      writeFileSync(join(pubDir, '002_note.sql'), sql002Lf.replace(/\n/g, '\r\n'));
      await expect(verifyMigrationsUpToDate(schemaDb, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 2 });

      // Empty-string checksum `""` MUST trigger drift error (not silently ignored/backfilled)
      await schemaDb.execute("UPDATE _migrations SET checksum = '' WHERE name = '001_init.sql'");
      await expect(verifyMigrationsUpToDate(schemaDb, { publicDir: pubDir })).rejects.toThrowError(
        MigrationChecksumMismatchError,
      );
      await schemaDb.execute('UPDATE _migrations SET checksum = $1 WHERE name = $2', [
        computeMigrationChecksum(sql001),
        '001_init.sql',
      ]);

      // Tampering with an applied file MUST fail closed on both runMigrations and verify
      writeFileSync(join(pubDir, '002_note.sql'), 'ALTER TABLE legacy_items ADD COLUMN note TEXT; -- tampered\n');
      await expect(runMigrations(schemaDb, { publicDir: pubDir })).rejects.toThrowError(
        MigrationChecksumMismatchError,
      );
      await expect(verifyMigrationsUpToDate(schemaDb, { publicDir: pubDir })).rejects.toThrowError(
        MigrationChecksumMismatchError,
      );
    } finally {
      await schemaDb.close();
      await db.close();
    }
  });

  it('executes -- imcodes:no-transaction CREATE INDEX CONCURRENTLY and handles 3-way write-tx + enterprise guard without deadlock', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('cic_deadlock');
    const writerDb = createDatabase(dbUrl);
    const migConnB = createDatabase(dbUrl);
    const guardConn = createDatabase(dbUrl);
    const routeConn = createDatabase(dbUrl);
    const pubDir = makeTempDir('imcodes-mig-cic-');
    writeFileSync(
      join(pubDir, '001_base.sql'),
      [
        'CREATE TABLE cic_items (id INT PRIMARY KEY, email TEXT, org TEXT);',
        "INSERT INTO cic_items VALUES (1, 'a@example.com', 'org1'), (2, 'b@example.com', 'org1'), (3, 'c@example.com', 'org1');",
      ].join('\n'),
    );

    const eePlugin = {
      name: 'ee-cic-test',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 3 },
      registerRoutes: () => {},
    };

    try {
      await runMigrations(db, { publicDir: pubDir });

      writeFileSync(
        join(pubDir, '002_concurrent_idx.sql'),
        [
          '-- imcodes:no-transaction',
          '-- imcodes:statement-timeout=45s',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cic_items_email ON cic_items (email);',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cic_items_org ON cic_items (org);',
        ].join('\n'),
      );

      // Hold a real write txn on `cic_items` so CIC phase 1 blocks waiting for writers, then commit so CIC enters
      // waiting-for-old-snapshots while second migrator, startup guard, and route guard contend concurrently.
      let releaseWriter!: () => void;
      let markWriterLocked!: () => void;
      const writerLocked = new Promise<void>((r) => {
        markWriterLocked = r;
      });
      const writerDone = writerDb.transaction(async (tx) => {
        await tx.execute("UPDATE cic_items SET org = 'org2' WHERE id = 1");
        markWriterLocked();
        await new Promise<void>((r) => {
          releaseWriter = r;
        });
      });

      await writerLocked;

      const migAPromise = runMigrationsDetailed(db, { publicDir: pubDir });
      // Schedule second migrator, read-only verify, enterprise startup check, and tx route guard while CIC runs
      await new Promise((r) => setTimeout(r, 50));
      const migBPromise = runMigrationsDetailed(migConnB, { publicDir: pubDir });
      const startupGuardPromise = checkEnterpriseSchemaAtStartup(guardConn, eePlugin);
      const routeGuardPromise = withEnterpriseGuardedTransaction(routeConn, async (tx) => {
        await tx.execute("UPDATE cic_items SET org = 'org_before_guard' WHERE id = 2");
        const ee = await assertEnterpriseSchemaGuardInTx(tx, eePlugin);
        await tx.execute("INSERT INTO cic_items VALUES (4, 'd@example.com', 'org2')");
        return ee;
      });
      // Unwrapped direct route call fails immediately with lock contention (never sleeps holding snapshot/locks)
      await expect(
        db.transaction(async (tx) => {
          await tx.execute("UPDATE cic_items SET org = 'should_rollback' WHERE id = 3");
          return assertEnterpriseSchemaGuardInTx(tx, eePlugin);
        }),
      ).rejects.toThrowError(EnterpriseSchemaGuardLockContentionError);

      await new Promise((r) => setTimeout(r, 150));
      releaseWriter();

      const [resA, resB, startupEe, routeEe] = await Promise.all([
        migAPromise,
        migBPromise,
        startupGuardPromise,
        routeGuardPromise,
        writerDone,
      ]);

      // Exact once execution: one applied 002, the other observed 0 pending
      expect([resA.applied.length, resB.applied.length].sort()).toEqual([0, 1]);
      expect(startupEe).toBe(0);
      expect(routeEe).toBe(0);

      const idxs = await db.query<{ indexrelid: string; indisvalid: boolean }>(
        `SELECT indexrelid::regclass::text AS indexrelid, indisvalid
         FROM pg_index
         JOIN pg_class c ON c.oid = indexrelid
         WHERE c.relname IN ('idx_cic_items_email', 'idx_cic_items_org')
         ORDER BY 1`,
      );
      expect(idxs).toEqual([
        { indexrelid: 'idx_cic_items_email', indisvalid: true },
        { indexrelid: 'idx_cic_items_org', indisvalid: true },
      ]);

      const gucs = await db.withConnection((conn) =>
        conn.queryOne<{ lock_timeout: string; statement_timeout: string }>(
          "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout",
        ),
      );
      expect(gucs).toEqual({ lock_timeout: '0', statement_timeout: '15s' });
    } finally {
      await writerDb.close();
      await migConnB.close();
      await guardConn.close();
      await routeConn.close();
      await db.close();
    }
  });

  it('prevents deadlock in production mutateMachineGroupAccess write order (epoch UPDATE + guard) during CREATE INDEX CONCURRENTLY', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('mgi_cic');
    const migDb = createDatabase(dbUrl);
    const writerDb = createDatabase(dbUrl);
    const probeDb = createDatabase(dbUrl);
    const pubDir = makeTempDir('imcodes-mig-mgi-');

    writeFileSync(
      join(pubDir, '001_mgi.sql'),
      `CREATE TABLE machine_group_invalidation_epoch (singleton BOOLEAN PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0);
       INSERT INTO machine_group_invalidation_epoch (singleton, revision) VALUES (TRUE, 0);
       CREATE TABLE machine_group_invalidations (
         id TEXT PRIMARY KEY,
         created_at BIGINT NOT NULL,
         team_id TEXT,
         server_id TEXT,
         actor_id TEXT,
         recipients TEXT[] NOT NULL,
         acknowledgements TEXT[] NOT NULL DEFAULT '{}'
       );
       CREATE TABLE machine_group_invalidation_receivers (id TEXT PRIMARY KEY, expires_at BIGINT NOT NULL);`,
    );

    const eePlugin = {
      name: 'ee-mgi-test',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 5 },
      registerRoutes: () => {},
    };

    const runtime = new MachineGroupInvalidationRuntime(
      db,
      async () => {},
      () => {},
    );

    try {
      await runMigrationsDetailed(migDb, { publicDir: pubDir });
      await runtime.start();

      writeFileSync(
        join(pubDir, '002_cic_epoch.sql'),
        [
          '-- imcodes:no-transaction',
          '-- imcodes:statement-timeout=45s',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_epoch_revision ON machine_group_invalidation_epoch (revision);',
        ].join('\n'),
      );

      let releaseWriter!: () => void;
      let markWriterLocked!: () => void;
      const writerLocked = new Promise<void>((r) => {
        markWriterLocked = r;
      });
      const writerDone = writerDb.transaction(async (tx) => {
        await tx.execute('UPDATE machine_group_invalidation_epoch SET revision = revision + 10 WHERE singleton = TRUE');
        markWriterLocked();
        await new Promise<void>((r) => {
          releaseWriter = r;
        });
      });

      await writerLocked;

      const migPromise = runMigrationsDetailed(migDb, { publicDir: pubDir });
      await new Promise((r) => setTimeout(r, 80));

      let guardChecked = false;
      const mutatePromise = mutateMachineGroupAccess(
        db,
        { serverId: 'srv-1' },
        async (tx) => {
          const ee = await assertEnterpriseSchemaGuardInTx(tx, eePlugin);
          guardChecked = true;
          return ee;
        },
        async () => {},
      );

      await new Promise((r) => setTimeout(r, 150));

      // While waiting on the migration exclusive lock BEFORE BEGIN, `mutateMachineGroupAccess` must NOT hold any table lock or backend_xmin snapshot!
      const waitingLocks = await probeDb.query<{ pid: number }>(
        `SELECT l.pid
         FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
         JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE c.relname = 'machine_group_invalidation_epoch'
           AND l.mode = 'RowExclusiveLock'
           AND a.state = 'idle'
           AND a.backend_xmin IS NOT NULL`,
      );
      expect(waitingLocks).toEqual([]);

      releaseWriter();

      const [migRes] = await Promise.all([migPromise, mutatePromise, writerDone]);
      expect(migRes.applied).toEqual(['002_cic_epoch.sql']);
      expect(guardChecked).toBe(true);

      const idxRow = await probeDb.queryOne<{ indisvalid: boolean }>(
        `SELECT indisvalid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = 'idx_epoch_revision'`,
      );
      expect(idxRow).toEqual({ indisvalid: true });

      const migLedger = await probeDb.queryOne<{ status: string }>(
        "SELECT status FROM _migrations WHERE name = '002_cic_epoch.sql'",
      );
      expect(migLedger).toEqual({ status: 'applied' });

      const epochRow = await probeDb.queryOne<{ revision: number }>(
        'SELECT revision FROM machine_group_invalidation_epoch WHERE singleton = TRUE',
      );
      expect(epochRow).toEqual({ revision: 11 });
    } finally {
      await runtime.stop().catch(() => {});
      await writerDb.close();
      await probeDb.close();
      await migDb.close();
      await db.close();
    }
  });

  it('blocks dirty/unexpected ledger states fail-closed, rejects unknown status in mark-resolved, and rejects dirty ee_* rows in enterprise guard', async () => {
    const { db } = await createIsolatedDatabase('dirty');
    const pubDir = makeTempDir('imcodes-mig-dirty-');
    writeFileSync(join(pubDir, '001_ok.sql'), 'CREATE TABLE dirty_demo (id TEXT PRIMARY KEY);');
    writeFileSync(
      join(pubDir, '002_bad_tx.sql'),
      'ALTER TABLE dirty_demo ADD COLUMN a TEXT; SELECT * FROM nonexistent_table_xyz;',
    );

    const compatPlugin = {
      name: 'ee-dirty-test',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 3 },
      registerRoutes: () => {},
    };

    try {
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrow(/nonexistent_table_xyz/);
      const inspectAfterTxFail = await inspectMigrations(db, { publicDir: pubDir });
      expect(inspectAfterTxFail.dirty).toEqual([]);
      expect(inspectAfterTxFail.applied.map((e) => e.name)).toEqual(['001_ok.sql']);

      writeFileSync(join(pubDir, '002_bad_tx.sql'), 'ALTER TABLE dirty_demo ADD COLUMN a TEXT;');
      await runMigrations(db, { publicDir: pubDir });

      writeFileSync(
        join(pubDir, '003_bad_nontx.sql'),
        [
          '-- imcodes:no-transaction',
          'ALTER TABLE dirty_demo ADD COLUMN b TEXT;',
          'CREATE INDEX CONCURRENTLY idx_missing ON dirty_demo (does_not_exist);',
        ].join('\n'),
      );
      writeFileSync(join(pubDir, '004_after.sql'), 'CREATE TABLE after_dirty (id INT);');

      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrow();
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(MigrationDirtyStateError);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationDirtyStateError,
      );

      // Unexpected status (`bogus`) MUST also block preflight & CANNOT pass markMigrationResolved
      await db.execute("UPDATE _migrations SET status = 'bogus' WHERE name = '003_bad_nontx.sql'");
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationDirtyStateError,
      );
      await expect(markMigrationResolved(db, '003_bad_nontx.sql', { publicDir: pubDir })).rejects.toThrow(
        /only "failed" or "running"/,
      );

      await db.execute("UPDATE _migrations SET status = 'failed' WHERE name = '003_bad_nontx.sql'");
      writeFileSync(
        join(pubDir, '003_bad_nontx.sql'),
        '-- imcodes:no-transaction\nALTER TABLE dirty_demo ADD COLUMN IF NOT EXISTS b TEXT;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dirty_b ON dirty_demo (b);',
      );
      await db.exec('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dirty_b ON dirty_demo (b);');
      await markMigrationResolved(db, '003_bad_nontx.sql', { publicDir: pubDir, appliedBy: 'ops@imcodes' });

      const finalRes = await runMigrationsDetailed(db, { publicDir: pubDir });
      expect(finalRes.applied).toEqual(['004_after.sql']);

      // Enterprise guard MUST reject dirty ee_* rows even when ee_001 is already applied
      await db.execute(
        "INSERT INTO _migrations (name, applied_at, status) VALUES ('ee_001_ok.sql', $1, 'applied'), ('ee_002_fail.sql', $1, 'failed')",
        [Date.now()],
      );
      await expect(checkEnterpriseSchemaAtStartup(db, compatPlugin)).rejects.toThrowError(
        EnterpriseSchemaGuardError,
      );
      await expect(
        db.transaction((tx) => assertEnterpriseSchemaGuardInTx(tx, compatPlugin)),
      ).rejects.toThrowError(EnterpriseSchemaGuardError);
    } finally {
      await db.close();
    }
  });

  it('rejects top-level BEGIN/COMMIT/END/ABORT synonyms before DDL writes while allowing ROLLBACK TO SAVEPOINT and SQL BEGIN ATOMIC functions', async () => {
    const { db } = await createIsolatedDatabase('txctl');
    const pubDir = makeTempDir('imcodes-mig-txctl-');
    writeFileSync(
      join(pubDir, '001_tx_commit.sql'),
      'CREATE TABLE leaked_tx_tbl (id INT); COMMIT; SELECT * FROM nonexistent_table_abc;',
    );

    try {
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationTransactionControlError,
      );
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('leaked_tx_tbl') AS rel")).toEqual({
        rel: null,
      });

      // PG synonym: END AND CHAIN
      writeFileSync(
        join(pubDir, '001_tx_commit.sql'),
        'CREATE TABLE leaked_end_chain (id INT); END AND CHAIN; SELECT * FROM nonexistent_table_abc;',
      );
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationTransactionControlError,
      );
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('leaked_end_chain') AS rel")).toEqual({
        rel: null,
      });

      // PG synonym: ABORT AND CHAIN
      writeFileSync(
        join(pubDir, '001_tx_commit.sql'),
        'CREATE TABLE leaked_abort_chain (id INT); ABORT AND CHAIN; SELECT * FROM nonexistent_table_abc;',
      );
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationTransactionControlError,
      );
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('leaked_abort_chain') AS rel")).toEqual({
        rel: null,
      });
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('_migrations') AS rel")).toEqual({
        rel: '_migrations',
      });
      expect(await db.query("SELECT name FROM _migrations WHERE status = 'applied'")).toEqual([]);

      // SQL routine body containing `AS begin;` followed by top-level `END AND CHAIN` (and CR-terminated `--` comment) must be rejected before ANY DDL
      writeFileSync(
        join(pubDir, '001_tx_commit.sql'),
        'CREATE TABLE audit_partial(id int); CREATE FUNCTION audit_f() RETURNS int LANGUAGE SQL BEGIN ATOMIC SELECT 1 AS begin; END; -- cr\rEND AND CHAIN; SELECT * FROM audit_missing;',
      );
      await expect(runMigrationsDetailed(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationTransactionControlError,
      );
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('audit_partial') AS rel")).toEqual({
        rel: null,
      });
      expect(await db.query("SELECT name FROM _migrations WHERE status = 'applied'")).toEqual([]);

      // Replacing with compliant SQL (including SQL-standard BEGIN ATOMIC ... END function with CASE+alias + ROLLBACK TO SAVEPOINT) succeeds on retry
      writeFileSync(
        join(pubDir, '001_tx_commit.sql'),
        `CREATE TABLE clean_retry_tbl (id INT PRIMARY KEY);
         CREATE OR REPLACE FUNCTION clean_fn(v INT) RETURNS INT LANGUAGE SQL BEGIN ATOMIC
           SELECT CASE WHEN v > 0 THEN v ELSE 0 END AS begin;
         END;
         SAVEPOINT sp1;
         ROLLBACK WORK TO SAVEPOINT sp1;
         RELEASE SAVEPOINT sp1;`,
      );
      await runMigrations(db, { publicDir: pubDir });
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('clean_retry_tbl') AS rel")).toEqual({
        rel: 'clean_retry_tbl',
      });
      expect(await db.queryOne<{ res: number }>('SELECT clean_fn(7) AS res')).toEqual({ res: 7 });

      writeFileSync(
        join(pubDir, '002_nontx_begin.sql'),
        '-- imcodes:no-transaction\nBEGIN;\nCREATE TABLE leaked_nontx_tbl (id INT);',
      );
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationTransactionControlError,
      );
      expect(await db.queryOne<{ rel: string | null }>("SELECT to_regclass('leaked_nontx_tbl') AS rel")).toEqual({
        rel: null,
      });
    } finally {
      await db.close();
    }
  });

  it('evicts PoolClient on set_config restore error and on pg_advisory_unlock=false so subsequent runs get a clean backend PID', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('evict');
    const probeDb = createDatabase(dbUrl);
    const pubDir = makeTempDir('imcodes-mig-evict-');
    writeFileSync(
      join(pubDir, '001_nontx.sql'),
      '-- imcodes:no-transaction\nCREATE TABLE evict_a (id INT PRIMARY KEY);',
    );
    writeFileSync(join(pubDir, '002_after.sql'), 'CREATE TABLE evict_b (id INT PRIMARY KEY);');

    try {
      let poisonedPid = -1;
      let failRestore = true;
      const restorePoisonProxy = new Proxy(db, {
        get(target, prop) {
          if (prop === 'withConnection') {
            return async <T>(fn: (conn: Database) => Promise<T>, opts?: { destroyOnError?: boolean }): Promise<T> =>
              target.withConnection(async (realConn) => {
                const pidRow = await realConn.queryOne<{ pid: number }>('SELECT pg_backend_pid() AS pid');
                poisonedPid = pidRow?.pid ?? -1;
                const connProxy = new Proxy(realConn, {
                  get(cTarget, cProp) {
                    if (cProp === 'queryOne') {
                      return async <R = unknown>(sql: string, params?: unknown[]): Promise<R | null> => {
                        if (failRestore && sql.includes("set_config('lock_timeout'") && params?.[1] === '15s') {
                          failRestore = false;
                          throw new Error('injected_restore_timeout_failure');
                        }
                        return cTarget.queryOne<R>(sql, params);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cTarget);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
                return fn(connProxy);
              }, opts);
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      await expect(runMigrations(restorePoisonProxy, { publicDir: pubDir })).rejects.toThrow(
        'injected_restore_timeout_failure',
      );
      // Must NOT have executed 002_after on the poisoned connection
      expect(await probeDb.queryOne<{ rel: string | null }>("SELECT to_regclass('evict_b') AS rel")).toEqual({
        rel: null,
      });

      // Next borrow gets a brand new PG backend PID (old client destroyed)
      const nextPid = await db.withConnection(async (conn) => {
        const r = await conn.queryOne<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        return r?.pid ?? -1;
      });
      expect(poisonedPid).toBeGreaterThan(0);
      expect(nextPid).not.toBe(poisonedPid);

      // Inject pg_advisory_unlock returning false -> must throw and destroy client
      let unlockPid = -1;
      const unlockFalseProxy = new Proxy(db, {
        get(target, prop) {
          if (prop === 'withConnection') {
            return async <T>(fn: (conn: Database) => Promise<T>, opts?: { destroyOnError?: boolean }): Promise<T> =>
              target.withConnection(async (realConn) => {
                const pidRow = await realConn.queryOne<{ pid: number }>('SELECT pg_backend_pid() AS pid');
                unlockPid = pidRow?.pid ?? -1;
                const connProxy = new Proxy(realConn, {
                  get(cTarget, cProp) {
                    if (cProp === 'queryOne') {
                      return async <R = unknown>(sql: string, params?: unknown[]): Promise<R | null> => {
                        if (sql.includes('pg_advisory_unlock')) {
                          return { unlocked: false } as unknown as R;
                        }
                        return cTarget.queryOne<R>(sql, params);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cTarget);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
                return fn(connProxy);
              }, opts);
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      await expect(
        withSessionAdvisoryLock(unlockFalseProxy, 'exclusive', async () => 'ok'),
      ).rejects.toThrow(/Failed to release session advisory exclusive lock/);

      const afterUnlockPid = await db.withConnection(async (conn) => {
        const r = await conn.queryOne<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        return r?.pid ?? -1;
      });
      expect(unlockPid).toBeGreaterThan(0);
      expect(afterUnlockPid).not.toBe(unlockPid);
      // Lock was released when PG terminated the destroyed backend
      const reacquired = await probeDb.queryOne<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('imcodes:_migrations', 0)) AS acquired",
      );
      expect(reacquired?.acquired).toBe(true);
      await probeDb.queryOne("SELECT pg_advisory_unlock(hashtextextended('imcodes:_migrations', 0))");
    } finally {
      await probeDb.close();
      await db.close();
    }
  });

  it('aborts blocked DDL cleanly at lock_timeout without leaking connection state', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('locktimeout');
    const holderDb = createDatabase(dbUrl);
    const pubDir = makeTempDir('imcodes-mig-lock-');
    writeFileSync(join(pubDir, '001_tbl.sql'), 'CREATE TABLE lock_target (id INT PRIMARY KEY);');

    try {
      await runMigrations(db, { publicDir: pubDir });

      writeFileSync(
        join(pubDir, '002_blocked.sql'),
        '-- imcodes:lock-timeout=150ms\nALTER TABLE lock_target ADD COLUMN note TEXT;',
      );

      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((resolveReady) => {
        const holdPromise = holderDb.transaction(async (tx) => {
          await tx.exec('LOCK TABLE lock_target IN ACCESS EXCLUSIVE MODE');
          resolveReady();
          await new Promise<void>((r) => {
            releaseHolder = r;
          });
        });
        void holdPromise.catch(() => {});
      });

      await holderReady;
      const started = Date.now();
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrow(/lock timeout/i);
      const elapsedMs = Date.now() - started;
      expect(elapsedMs).toBeLessThan(3_000);
      releaseHolder();

      await runMigrations(db, { publicDir: pubDir });
      expect(await db.queryOne<{ ok: number }>('SELECT 1 AS ok')).toEqual({ ok: 1 });
    } finally {
      await holderDb.close();
      await db.close();
    }
  });

  it('drives actual startup applyOrVerifyStartupMigrations selector (false/0, zero-write verify, pending/dirty/drift/ee guard) and CLI mark-resolved on dual public+ee repos', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('startup_cli');
    const eeDir = makeTempDir('imcodes-mig-cli-ee-');
    writeFileSync(join(eeDir, 'ee_001_ent_core.sql'), 'CREATE TABLE ent_core (id TEXT PRIMARY KEY);');
    writeFileSync(
      join(eeDir, 'ee_002_ent_idx.sql'),
      '-- imcodes:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ent_core_id ON ent_core (id);',
    );
    const eePlugin = {
      name: 'ee-startup-test',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      migrationsDir: eeDir,
      registerRoutes: () => {},
    };
    const migOpts = { extraDirs: [eeDir], requireEnterpriseMigrations: true };
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: dbUrl,
      IMCODES_ENTERPRISE_MIGRATIONS_DIR: eeDir,
    };

    try {
      // Both IMCODES_AUTO_MIGRATE=false and 0 refuse pending migrations through actual startup selector
      await expect(
        applyOrVerifyStartupMigrations(db, { IMCODES_AUTO_MIGRATE: 'false' }, migOpts, eePlugin),
      ).rejects.toThrowError(MigrationPendingError);
      await expect(
        applyOrVerifyStartupMigrations(db, { IMCODES_AUTO_MIGRATE: '0' }, migOpts, eePlugin),
      ).rejects.toThrowError(MigrationPendingError);

      expect(await runMigrateCli(['status', '--json', '--require-enterprise'], cliEnv)).toBe(0);
      expect(await runMigrateCli(['plan', '--json', '--require-enterprise'], cliEnv)).toBe(0);
      expect(await runMigrateCli(['verify', '--json', '--require-enterprise'], cliEnv)).toBe(1);

      expect(await runMigrateCli(['up', '--json', '--require-enterprise', '--applied-by=ci-cli'], cliEnv)).toBe(0);
      expect(await runMigrateCli(['verify', '--json', '--require-enterprise'], cliEnv)).toBe(0);

      // Actual startup selector succeeds under IMCODES_AUTO_MIGRATE=false and enforces enterprise schema guard
      await expect(
        applyOrVerifyStartupMigrations(db, { IMCODES_AUTO_MIGRATE: 'false' }, migOpts, eePlugin),
      ).resolves.toBe(2);

      // CLI mark-resolved refuses an already-applied row, succeeds ONLY on failed/running dirty row
      expect(
        await runMigrateCli(['mark-resolved', 'ee_002_ent_idx.sql', '--json', '--require-enterprise'], cliEnv),
      ).toBe(1);

      await db.execute("UPDATE _migrations SET status = 'failed', error_message = 'sim_fail' WHERE name = 'ee_002_ent_idx.sql'");
      await expect(
        applyOrVerifyStartupMigrations(db, { IMCODES_AUTO_MIGRATE: 'false' }, migOpts, eePlugin),
      ).rejects.toThrowError(MigrationDirtyStateError);

      expect(
        await runMigrateCli(['mark-resolved', 'ee_002_ent_idx.sql', '--json', '--require-enterprise', '--applied-by=ops-fix'], cliEnv),
      ).toBe(0);
      expect(await runMigrateCli(['verify', '--json', '--require-enterprise'], cliEnv)).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('upgrades a snapshot of all shipped historical public migrations from legacy 2-column _migrations', async () => {
    const { db } = await createIsolatedDatabase('all_public');
    try {
      await db.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
      const files = sortMigrations((await readdir(PUBLIC_MIGRATIONS_DIR)).filter(isMigrationFile));
      const now = Date.now();
      for (const file of files.slice(0, 50)) {
        const sql = await readFile(join(PUBLIC_MIGRATIONS_DIR, file), 'utf8');
        await db.exec(sql);
        await db.execute('INSERT INTO _migrations (name, applied_at) VALUES ($1, $2)', [file, now]);
      }

      const res = await runMigrationsDetailed(db);
      expect(res.backfilledChecksums).toHaveLength(50);
      expect(res.applied.length).toBe(files.length - 50);
      await expect(verifyMigrationsUpToDate(db)).resolves.toEqual({ appliedCount: files.length });
    } finally {
      await db.close();
    }
  });

  it('installs 133 attribution constraints NOT VALID and validates them in 134 without blocking concurrent RowExclusiveLock writers and stays idempotent on retry', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('133_134_lockfree');
    const writerDb = createDatabase(dbUrl);
    const migDir = makeTempDir('imcodes-mig-133-134-');
    const allPublic = sortMigrations((await readdir(PUBLIC_MIGRATIONS_DIR)).filter(isMigrationFile));
    const idx133 = allPublic.indexOf('133_user_delete_set_null_attribution.sql');
    const idx134 = allPublic.indexOf('134_user_delete_validate_attribution_constraints.sql');
    expect(idx133).toBeGreaterThan(0);
    expect(idx134).toBe(idx133 + 1);

    for (const file of allPublic.slice(0, idx133)) {
      writeFileSync(join(migDir, file), await readFile(join(PUBLIC_MIGRATIONS_DIR, file), 'utf8'));
    }

    let releaseWriter: (() => void) | null = null;
    let writerDone: Promise<void> | null = null;
    try {
      await runMigrationsDetailed(db, { publicDir: migDir });

      // Seed existing attribution rows across pre-133 tables
      const now = Date.now();
      await db.execute('INSERT INTO users (id, username, status, created_at) VALUES ($1, $2, $3, $4)', ['u-attr-1', 'u_attr_1', 'active', now]);
      await db.execute('INSERT INTO users (id, username, status, created_at) VALUES ($1, $2, $3, $4)', ['u-attr-2', 'u_attr_2', 'active', now]);
      await db.execute('INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1, $2, $3, $4)', ['t-attr-1', 'TAttr', 'u-attr-1', now]);
      await db.execute('INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)', ['k-attr-1', 'u-attr-1', 'kh-attr-1', 'lbl', now]);
      await db.execute('INSERT INTO servers (id, user_id, name, token_hash, bound_with_key_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)', ['s-attr-1', 'u-attr-1', 'SAttr', 'th-attr-1', 'k-attr-1', now]);
      await db.execute('INSERT INTO team_invites (id, team_id, token, role, invited_by, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', ['inv-attr-1', 't-attr-1', 'tok-attr-1', 'member', 'u-attr-1', now + 60_000, now]);
      await db.execute('INSERT INTO shared_context_workspaces (id, enterprise_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)', ['ws-attr-1', 't-attr-1', 'WS', 'u-attr-1', now, now]);
      await db.execute('INSERT INTO shared_context_documents (id, enterprise_id, kind, title, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', ['doc-attr-1', 't-attr-1', 'runbook', 'Doc', 'u-attr-1', now, now]);
      await db.execute(
        `INSERT INTO share_audit_events (
           id, server_id, actor_kind, actor_user_id, target_user_id, effective_actor_role,
           target_kind, target_ref, action_type, decision, snapshot, idempotency_key, created_at
         ) VALUES ($1, $2, 'user', $3, $4, 'participant', 'server', $2, 'session.send', 'accepted', '{}'::jsonb, 'idem-sae-1', $5)`,
        ['sae-attr-user', 's-attr-1', 'u-attr-1', 'u-attr-2', now],
      );

      // Apply 133: installs all 14 constraints as NOT VALID (metadata swap, zero full-table scan)
      const sql133 = await readFile(join(PUBLIC_MIGRATIONS_DIR, allPublic[idx133]!), 'utf8');
      writeFileSync(join(migDir, allPublic[idx133]!), sql133);
      await runMigrationsDetailed(db, { publicDir: migDir });

      const post133States = await db.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN (
            'servers_bound_with_key_id_fkey',
            'team_invites_invited_by_fkey',
            'shared_context_workspaces_created_by_fkey',
            'shared_context_documents_created_by_fkey',
            'share_audit_events_actor_user_id_fkey',
            'share_audit_events_target_user_id_fkey',
            'share_audit_events_actor_check'
          )
          ORDER BY conname ASC`,
      );
      expect(post133States).toHaveLength(7);
      expect(post133States.every((r) => r.convalidated === false)).toBe(true);

      // Even before 134 validates existing rows, NOT VALID enforces new writes immediately
      await expect(
        db.execute(
          `INSERT INTO share_audit_events (
             id, server_id, actor_kind, actor_user_id, target_user_id, effective_actor_role,
             target_kind, target_ref, action_type, decision, snapshot, idempotency_key, created_at
           ) VALUES ('sae-bad', 's-attr-1', 'system', 'u-attr-1', 'u-attr-2', 'participant', 'server', 's-attr-1', 'session.send', 'accepted', '{}'::jsonb, 'idem-bad', $1)`,
          [now],
        ),
      ).rejects.toThrow();

      // Hold a RowExclusiveLock via an open INSERT on share_audit_events while 134 validates all constraints
      let markWriterLocked!: () => void;
      const writerLocked = new Promise<void>((r) => { markWriterLocked = r; });
      writerDone = writerDb.transaction(async (tx) => {
        await tx.execute(
          `INSERT INTO share_audit_events (
             id, server_id, actor_kind, actor_user_id, target_user_id, effective_actor_role,
             target_kind, target_ref, action_type, decision, snapshot, idempotency_key, created_at
           ) VALUES ('sae-concurrent', 's-attr-1', 'user', 'u-attr-1', 'u-attr-2', 'participant', 'server', 's-attr-1', 'session.send', 'accepted', '{}'::jsonb, 'idem-conc', $1)`,
          [now],
        );
        markWriterLocked();
        await new Promise<void>((r) => { releaseWriter = r; });
      });
      await writerLocked;

      const sql134 = await readFile(join(PUBLIC_MIGRATIONS_DIR, allPublic[idx134]!), 'utf8');
      writeFileSync(join(migDir, allPublic[idx134]!), sql134);
      const res134 = await Promise.race([
        runMigrationsDetailed(db, { publicDir: migDir }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('134 blocked behind RowExclusiveLock writer')), 5000)),
      ]);
      expect(res134.applied).toEqual([allPublic[idx134]]);

      releaseWriter?.();
      await writerDone;
      releaseWriter = null;
      writerDone = null;

      // Verify all 14 constraints are now validated and idempotent on re-run
      const post134Validated = await db.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN (
            'servers_bound_with_key_id_fkey',
            'team_invites_invited_by_fkey',
            'shared_context_workspaces_created_by_fkey',
            'shared_context_repository_aliases_created_by_fkey',
            'shared_project_enrollments_created_by_fkey',
            'shared_project_members_added_by_fkey',
            'shared_scope_policy_overrides_created_by_fkey',
            'shared_context_documents_created_by_fkey',
            'shared_context_document_versions_created_by_fkey',
            'shared_context_document_bindings_created_by_fkey',
            'share_audit_events_actor_user_id_fkey',
            'share_audit_events_target_user_id_fkey',
            'discussion_orchestration_runs_created_by_user_id_fkey',
            'share_audit_events_actor_check'
          )
          ORDER BY conname ASC`,
      );
      expect(post134Validated).toHaveLength(14);
      expect(post134Validated.every((r) => r.convalidated === true)).toBe(true);

      // Re-run 134 SQL directly to verify retry idempotency after partial/complete run
      await db.exec(sql134);
    } finally {
      releaseWriter?.();
      await writerDone?.catch(() => {});
      await writerDb.close();
      await db.close();
    }
  });

  it('accepts and heals reverted equivalent checksum for 141_live_activity_tokens.sql while keeping arbitrary drift fail-closed', async () => {
    const { db } = await createIsolatedDatabase('equiv141');
    const pubDir = makeTempDir('imcodes-mig-141-');
    const sql141 = await readFile(join(PUBLIC_MIGRATIONS_DIR, '141_live_activity_tokens.sql'), 'utf8');
    const diskChecksum = computeMigrationChecksum(sql141);
    const oldCommitChecksum = '5e6a27e4010d5e38d67a41d62815ad8f18de7d8d9a28ad9e037322f50fc63a53';
    expect(diskChecksum).toBe('009ab1fdb28089ccbde55b522b6ffe570c1c982d736d6b047945aea401087e6d');
    writeFileSync(join(pubDir, '141_live_activity_tokens.sql'), sql141);

    try {
      await db.exec(
        `CREATE TABLE _migrations (
           name TEXT PRIMARY KEY,
           applied_at BIGINT NOT NULL,
           checksum TEXT,
           status TEXT NOT NULL DEFAULT 'applied',
           execution_ms INTEGER,
           applied_by TEXT,
           error_message TEXT
         )`,
      );
      await db.execute(
        `INSERT INTO _migrations (name, applied_at, checksum, status)
         VALUES ('141_live_activity_tokens.sql', $1, $2, 'applied')`,
        [Date.now(), oldCommitChecksum],
      );

      // 1. Read-only inspect & verify succeed without mutating _migrations.checksum
      const report = await inspectMigrations(db, { publicDir: pubDir });
      expect(report.drifted).toEqual([]);
      expect(report.applied.map((e) => e.name)).toEqual(['141_live_activity_tokens.sql']);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 1 });
      const beforeRun = await db.queryOne<{ checksum: string }>('SELECT checksum FROM _migrations WHERE name = $1', ['141_live_activity_tokens.sql']);
      expect(beforeRun?.checksum).toBe(oldCommitChecksum);

      // 2. runMigrationsDetailed heals _migrations.checksum to current disk checksum without re-running SQL
      const detailed = await runMigrationsDetailed(db, { publicDir: pubDir, quiet: true });
      expect(detailed.applied).toEqual([]);
      expect(detailed.backfilledChecksums).toEqual(['141_live_activity_tokens.sql']);
      const afterRun = await db.queryOne<{ checksum: string }>('SELECT checksum FROM _migrations WHERE name = $1', ['141_live_activity_tokens.sql']);
      expect(afterRun?.checksum).toBe(diskChecksum);

      // Subsequent verification still passes
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 1 });

      // 3. Unrecognized DB checksum on 141 still fails closed with MigrationChecksumMismatchError
      await db.execute(
        'UPDATE _migrations SET checksum = $2 WHERE name = $1',
        ['141_live_activity_tokens.sql', 'deadbeef'.repeat(8)],
      );
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(MigrationChecksumMismatchError);
      await expect(runMigrationsDetailed(db, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationChecksumMismatchError);

      // 4. Non-applied status (failed/running) with 5e6a27e4... still fails closed with MigrationDirtyStateError
      await db.execute(
        `UPDATE _migrations SET checksum = $2, status = 'failed' WHERE name = $1`,
        ['141_live_activity_tokens.sql', oldCommitChecksum],
      );
      await expect(runMigrationsDetailed(db, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationDirtyStateError);

      // 5. Mutating disk 141 SQL away from targetChecksum while DB holds 5e6a27e4... still fails closed
      await db.execute(
        `UPDATE _migrations SET checksum = $2, status = 'applied' WHERE name = $1`,
        ['141_live_activity_tokens.sql', oldCommitChecksum],
      );
      writeFileSync(join(pubDir, '141_live_activity_tokens.sql'), `${sql141}\n-- tampered\n`);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(MigrationChecksumMismatchError);
      await expect(runMigrationsDetailed(db, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationChecksumMismatchError);
    } finally {
      await db.close();
    }
  });

  it('accepts and heals equivalent checksum for 148_cross_server_collab.sql while keeping arbitrary drift fail-closed', async () => {
    const { db } = await createIsolatedDatabase('equiv148');
    const pubDir = makeTempDir('imcodes-mig-148-');
    const sql148 = await readFile(join(PUBLIC_MIGRATIONS_DIR, '148_cross_server_collab.sql'), 'utf8');
    const diskChecksum = computeMigrationChecksum(sql148);
    const oldCommitChecksum = 'd2e73a7da7d274ffd5e6981ac4572b6fe152c056f8c4c040490516488fd47ec3';
    expect(diskChecksum).toBe('b5ba41a13b9acabe9eebcae6682c50bc012cec3ffda0a4f86f23828694c6ed50');
    writeFileSync(join(pubDir, '148_cross_server_collab.sql'), sql148);

    try {
      await db.exec(
        `CREATE TABLE _migrations (
           name TEXT PRIMARY KEY,
           applied_at BIGINT NOT NULL,
           checksum TEXT,
           status TEXT NOT NULL DEFAULT 'applied',
           execution_ms INTEGER,
           applied_by TEXT,
           error_message TEXT
         )`,
      );
      await db.execute(
        `INSERT INTO _migrations (name, applied_at, checksum, status)
         VALUES ('148_cross_server_collab.sql', $1, $2, 'applied')`,
        [Date.now(), oldCommitChecksum],
      );

      // 1. Read-only inspect & verify succeed without mutating _migrations.checksum
      const report = await inspectMigrations(db, { publicDir: pubDir });
      expect(report.drifted).toEqual([]);
      expect(report.applied.map((e) => e.name)).toEqual(['148_cross_server_collab.sql']);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 1 });
      const beforeRun = await db.queryOne<{ checksum: string }>('SELECT checksum FROM _migrations WHERE name = $1', ['148_cross_server_collab.sql']);
      expect(beforeRun?.checksum).toBe(oldCommitChecksum);

      // 2. runMigrationsDetailed heals _migrations.checksum to current disk checksum without re-running SQL
      const detailed = await runMigrationsDetailed(db, { publicDir: pubDir, quiet: true });
      expect(detailed.applied).toEqual([]);
      expect(detailed.backfilledChecksums).toEqual(['148_cross_server_collab.sql']);
      const afterRun = await db.queryOne<{ checksum: string }>('SELECT checksum FROM _migrations WHERE name = $1', ['148_cross_server_collab.sql']);
      expect(afterRun?.checksum).toBe(diskChecksum);

      // Subsequent verification still passes
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 1 });

      // 3. Unrecognized DB checksum on 148 still fails closed with MigrationChecksumMismatchError
      await db.execute(
        'UPDATE _migrations SET checksum = $2 WHERE name = $1',
        ['148_cross_server_collab.sql', 'deadbeef'.repeat(8)],
      );
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(MigrationChecksumMismatchError);
      await expect(runMigrationsDetailed(db, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationChecksumMismatchError);

      // 4. Non-applied status (failed/running) with old checksum still fails closed with MigrationDirtyStateError
      await db.execute(
        `UPDATE _migrations SET checksum = $2, status = 'failed' WHERE name = $1`,
        ['148_cross_server_collab.sql', oldCommitChecksum],
      );
      await expect(runMigrationsDetailed(db, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationDirtyStateError);

      // 5. Mutating disk 148 SQL away from targetChecksum while DB holds old checksum still fails closed
      await db.execute(
        `UPDATE _migrations SET checksum = $2, status = 'applied' WHERE name = $1`,
        ['148_cross_server_collab.sql', oldCommitChecksum],
      );
      writeFileSync(join(pubDir, '148_cross_server_collab.sql'), `${sql148}\n-- tampered\n`);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(MigrationChecksumMismatchError);
      await expect(runMigrationsDetailed(db, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationChecksumMismatchError);
    } finally {
      await db.close();
    }
  });
});
