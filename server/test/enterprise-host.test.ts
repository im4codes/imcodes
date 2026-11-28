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
  EnterpriseSchemaGuardError,
  __setLoadedEnterpriseServerPluginForTests,
  assertEnterpriseSchemaCompat,
  assertEnterpriseSchemaGuardInTx,
  checkEnterpriseSchemaAtStartup,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseDrainRequested,
  loadEnterpriseServerPlugin,
  markEnterpriseDrainRequested,
  readMaxAppliedEeMigration,
  resetEnterpriseDrainForTests,
} from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';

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
    expect(callOrder[1]).toContain('FROM _migrations');

    const startupDb = {
      async transaction<T>(fn: (dbTx: Database) => Promise<T>): Promise<T> {
        return fn(tx);
      },
    } as unknown as Database;
    expect(await checkEnterpriseSchemaAtStartup(startupDb, plugin)).toBe(2);
  });

  it('tracks readiness drain state explicitly', () => {
    expect(isEnterpriseDrainRequested()).toBe(false);
    markEnterpriseDrainRequested();
    expect(isEnterpriseDrainRequested()).toBe(true);
    resetEnterpriseDrainForTests();
    expect(isEnterpriseDrainRequested()).toBe(false);
  });
});
