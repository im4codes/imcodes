/**
 * Real PostgreSQL 18 fault-injection, concurrency, timeout, and CLI integration tests
 * for the hardened migration engine.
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
  PUBLIC_MIGRATIONS_DIR,
  computeMigrationChecksum,
  inspectMigrations,
  isMigrationFile,
  markMigrationResolved,
  runMigrations,
  runMigrationsDetailed,
  sortMigrations,
  verifyMigrationsUpToDate,
} from '../src/db/migrate.js';
import { runMigrateCli } from '../src/db/migrate-cli.js';
import { checkEnterpriseSchemaAtStartup } from '../src/enterprise-host.js';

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
  it('upgrades legacy 2-column _migrations, backfills checksums cleanly with CRLF parity, and detects drift', async () => {
    const { db } = await createIsolatedDatabase('legacy');
    const pubDir = makeTempDir('imcodes-mig-legacy-');
    const sql001 = 'CREATE TABLE legacy_items (id TEXT PRIMARY KEY, tag TEXT NOT NULL);\n';
    const sql002Lf = 'ALTER TABLE legacy_items ADD COLUMN note TEXT;\n';
    writeFileSync(join(pubDir, '001_init.sql'), sql001);
    writeFileSync(join(pubDir, '002_note.sql'), sql002Lf);

    try {
      // Simulate pre-hardening 2-column _migrations table and executed 001 + 002
      await db.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
      await db.exec(sql001);
      await db.exec(sql002Lf);
      const t0 = Date.now();
      await db.execute('INSERT INTO _migrations (name, applied_at) VALUES ($1, $2)', ['001_init.sql', t0]);
      await db.execute('INSERT INTO _migrations (name, applied_at) VALUES ($1, $2)', ['002_note.sql', t0]);

      // Run new engine: upgrades columns and backfills checksums without re-executing SQL
      const res = await runMigrationsDetailed(db, { publicDir: pubDir, appliedBy: 'test-runner' });
      expect(res.applied).toEqual([]);
      expect(res.backfilledChecksums).toEqual(['001_init.sql', '002_note.sql']);

      const rows = await db.query<{ name: string; checksum: string; status: string }>(
        'SELECT name, checksum, status FROM _migrations ORDER BY name',
      );
      expect(rows).toEqual([
        { name: '001_init.sql', checksum: computeMigrationChecksum(sql001), status: 'applied' },
        { name: '002_note.sql', checksum: computeMigrationChecksum(sql002Lf), status: 'applied' },
      ]);

      // Converting LF -> CRLF on disk must NOT trigger checksum drift
      writeFileSync(join(pubDir, '002_note.sql'), sql002Lf.replace(/\n/g, '\r\n'));
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 2 });

      // Tampering with an applied file MUST fail closed on both runMigrations and verify
      writeFileSync(join(pubDir, '002_note.sql'), 'ALTER TABLE legacy_items ADD COLUMN note TEXT; -- tampered\n');
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationChecksumMismatchError,
      );
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationChecksumMismatchError,
      );
    } finally {
      await db.close();
    }
  });

  it('executes -- imcodes:no-transaction CREATE INDEX CONCURRENTLY (multi-statement) and restores connection timeouts', async () => {
    const { db } = await createIsolatedDatabase('conc');
    const pubDir = makeTempDir('imcodes-mig-conc-');
    writeFileSync(
      join(pubDir, '001_base.sql'),
      'CREATE TABLE conc_items (id TEXT PRIMARY KEY, email TEXT, org TEXT);',
    );
    writeFileSync(
      join(pubDir, '002_concurrent_idx.sql'),
      [
        '-- imcodes:no-transaction',
        '-- imcodes:statement-timeout=45s',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conc_items_email ON conc_items (email);',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conc_items_org ON conc_items (org);',
      ].join('\n'),
    );

    try {
      await runMigrations(db, { publicDir: pubDir });

      // Verify both indexes exist and are valid in PG
      const idxs = await db.query<{ indexrelid: string; indisvalid: boolean }>(
        `SELECT indexrelid::regclass::text AS indexrelid, indisvalid
         FROM pg_index
         JOIN pg_class c ON c.oid = indexrelid
         WHERE c.relname IN ('idx_conc_items_email', 'idx_conc_items_org')
         ORDER BY 1`,
      );
      expect(idxs).toEqual([
        { indexrelid: 'idx_conc_items_email', indisvalid: true },
        { indexrelid: 'idx_conc_items_org', indisvalid: true },
      ]);

      // Verify connection pool statement_timeout returned cleanly to pool default (15s)
      const gucs = await db.withConnection((conn) =>
        conn.queryOne<{ lock_timeout: string; statement_timeout: string }>(
          "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout",
        ),
      );
      expect(gucs?.lock_timeout).toBe('0');
      expect(gucs?.statement_timeout).toBe('15s');
    } finally {
      await db.close();
    }
  });

  it('records dirty state on non-tx failure, blocks further runs fail-closed, and recovers via markMigrationResolved; rolls back tx failures cleanly', async () => {
    const { db } = await createIsolatedDatabase('dirty');
    const pubDir = makeTempDir('imcodes-mig-dirty-');
    writeFileSync(join(pubDir, '001_ok.sql'), 'CREATE TABLE dirty_demo (id TEXT PRIMARY KEY);');
    writeFileSync(
      join(pubDir, '002_bad_tx.sql'),
      'ALTER TABLE dirty_demo ADD COLUMN a TEXT; SELECT * FROM nonexistent_table_xyz;',
    );

    try {
      // Transactional failure rolls back cleanly without marking failed row
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrow(/nonexistent_table_xyz/);
      const inspectAfterTxFail = await inspectMigrations(db, { publicDir: pubDir });
      expect(inspectAfterTxFail.dirty).toEqual([]);
      expect(inspectAfterTxFail.applied.map((e) => e.name)).toEqual(['001_ok.sql']);

      // Fixing 002_bad_tx.sql retries cleanly
      writeFileSync(join(pubDir, '002_bad_tx.sql'), 'ALTER TABLE dirty_demo ADD COLUMN a TEXT;');
      await runMigrations(db, { publicDir: pubDir });

      // Non-transactional failure leaves dirty state (`failed`) and blocks future runs including 004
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

      // Fail-closed on restart / verify
      await expect(runMigrations(db, { publicDir: pubDir })).rejects.toThrowError(MigrationDirtyStateError);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).rejects.toThrowError(
        MigrationDirtyStateError,
      );

      const dirtyRow = await db.queryOne<{ status: string; error_message: string }>(
        "SELECT status, error_message FROM _migrations WHERE name = '003_bad_nontx.sql'",
      );
      expect(dirtyRow?.status).toBe('failed');
      expect(dirtyRow?.error_message).toBeTruthy();

      // Recover manually and mark resolved -> 004_after applies automatically on next run
      writeFileSync(
        join(pubDir, '003_bad_nontx.sql'),
        '-- imcodes:no-transaction\nALTER TABLE dirty_demo ADD COLUMN IF NOT EXISTS b TEXT;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dirty_b ON dirty_demo (b);',
      );
      await db.exec('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dirty_b ON dirty_demo (b);');
      await markMigrationResolved(db, '003_bad_nontx.sql', { publicDir: pubDir, appliedBy: 'ops@imcodes' });

      const finalRes = await runMigrationsDetailed(db, { publicDir: pubDir });
      expect(finalRes.applied).toEqual(['004_after.sql']);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 4 });
    } finally {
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

      // Subsequent migration run and pool queries recover immediately
      await runMigrations(db, { publicDir: pubDir });
      expect(await db.queryOne<{ ok: number }>('SELECT 1 AS ok')).toEqual({ ok: 1 });
    } finally {
      await holderDb.close();
      await db.close();
    }
  });

  it('destroys poisoned PoolClient when session unlock fails inside withConnection so advisory lock never leaks', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('destroy');
    const probeDb = createDatabase(dbUrl);

    try {
      let backendPid = -1;
      await expect(
        db.withConnection(async (conn) => {
          const pidRow = await conn.queryOne<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          backendPid = pidRow?.pid ?? -1;
          await conn.queryOne("SELECT pg_advisory_lock(hashtextextended('imcodes:leak_test', 0))");
          throw new Error('simulated_session_failure');
        }, { destroyOnError: true }),
      ).rejects.toThrow('simulated_session_failure');

      expect(backendPid).toBeGreaterThan(0);

      // Because destroyOnError=true evicted the PoolClient, the old backend died and lock is immediately free
      const acquired = await probeDb.queryOne<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('imcodes:leak_test', 0)) AS acquired",
      );
      expect(acquired?.acquired).toBe(true);
      await probeDb.queryOne("SELECT pg_advisory_unlock(hashtextextended('imcodes:leak_test', 0))");
    } finally {
      await probeDb.close();
      await db.close();
    }
  });

  it('serializes concurrent non-tx slow migration with second migrator and enterprise shared guard without deadlock', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('conc_lock');
    const connB = createDatabase(dbUrl);
    const connGuard = createDatabase(dbUrl);
    const pubDir = makeTempDir('imcodes-mig-se-');
    writeFileSync(
      join(pubDir, '001_slow.sql'),
      '-- imcodes:no-transaction\nCREATE TABLE slow_tbl (id INT PRIMARY KEY);\nSELECT pg_sleep(0.35);',
    );
    writeFileSync(
      join(pubDir, 'ee_seed.sql'),
      'SELECT 1;',
    );

    try {
      await Promise.all([
        runMigrations(db, { publicDir: pubDir }),
        new Promise((r) => setTimeout(r, 60)).then(() => runMigrations(connB, { publicDir: pubDir })),
        new Promise((r) => setTimeout(r, 90)).then(() => checkEnterpriseSchemaAtStartup(connGuard, null)),
      ]);
      await expect(verifyMigrationsUpToDate(db, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 1 });
    } finally {
      await connB.close();
      await connGuard.close();
      await db.close();
    }
  });

  it('supports IMCODES_AUTO_MIGRATE=false verify gate and standalone CLI status/plan/up/verify with dual public + ee dirs', async () => {
    const { db, dbUrl } = await createIsolatedDatabase('cli');
    const eeDir = makeTempDir('imcodes-mig-cli-ee-');
    writeFileSync(join(eeDir, 'ee_001_ent_core.sql'), 'CREATE TABLE ent_core (id TEXT PRIMARY KEY);');
    writeFileSync(
      join(eeDir, 'ee_002_ent_idx.sql'),
      '-- imcodes:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ent_core_id ON ent_core (id);',
    );

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: dbUrl,
      IMCODES_ENTERPRISE_MIGRATIONS_DIR: eeDir,
    };

    try {
      // IMCODES_AUTO_MIGRATE=false preflight fails closed before CLI up
      await expect(
        verifyMigrationsUpToDate(db, { extraDirs: [eeDir], requireEnterpriseMigrations: true }),
      ).rejects.toThrowError(MigrationPendingError);

      expect(await runMigrateCli(['status', '--json', '--require-enterprise'], cliEnv)).toBe(0);
      expect(await runMigrateCli(['plan', '--json', '--require-enterprise'], cliEnv)).toBe(0);
      expect(await runMigrateCli(['verify', '--json', '--require-enterprise'], cliEnv)).toBe(1);

      // Apply all public (001..123) + enterprise (ee_001, ee_002) via CLI `up`
      expect(await runMigrateCli(['up', '--json', '--require-enterprise', '--applied-by=ci-cli'], cliEnv)).toBe(0);

      // Verify succeeds cleanly
      expect(await runMigrateCli(['verify', '--json', '--require-enterprise'], cliEnv)).toBe(0);
      await expect(
        verifyMigrationsUpToDate(db, { extraDirs: [eeDir], requireEnterpriseMigrations: true }),
      ).resolves.toBeTruthy();

      const eeRows = await db.query<{ name: string; status: string; applied_by: string | null }>(
        "SELECT name, status, applied_by FROM _migrations WHERE name LIKE 'ee\\_%' ORDER BY name",
      );
      expect(eeRows).toEqual([
        { name: 'ee_001_ent_core.sql', status: 'applied', applied_by: 'ci-cli' },
        { name: 'ee_002_ent_idx.sql', status: 'applied', applied_by: 'ci-cli' },
      ]);
    } finally {
      await db.close();
    }
  });

  it('upgrades a snapshot of all shipped historical public migrations from legacy 2-column _migrations', async () => {
    const { db } = await createIsolatedDatabase('all_public');
    try {
      await db.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
      const files = sortMigrations((await readdir(PUBLIC_MIGRATIONS_DIR)).filter(isMigrationFile));
      // Apply first 50 migrations manually in legacy style, let runMigrations finish 051..123 and backfill 001..050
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
});
