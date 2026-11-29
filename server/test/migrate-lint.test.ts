/**
 * Static zero-downtime DDL linter tests and migration engine guard tests (unit + CI gate).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from '../src/db/client.js';
import {
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
  DuplicateMigrationPrefixError,
  MigrationDirectiveError,
  PUBLIC_MIGRATIONS_DIR,
  computeMigrationChecksum,
  discoverMigrations,
  parseMigrationDirectives,
  sortMigrations,
} from '../src/db/migrate.js';
import { parseMigrateCliArgs } from '../src/db/migrate-cli.js';
import { lintMigrationFiles, lintMigrationSql } from '../src/db/migration-lint.js';
import { isAutoMigrateEnabled } from '../src/env.js';

describe('migration zero-downtime lint & engine unit guards', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('passes zero-downtime lint across all shipped public migrations (preserving historical 100_ allowlist)', async () => {
    const res = await lintMigrationFiles([{ dir: PUBLIC_MIGRATIONS_DIR, kind: 'public' }]);
    expect(res.violations).toEqual([]);
    expect(res.checkedFiles).toBeGreaterThanOrEqual(123);
    expect(res.enforcedFiles).toBe(0);
  });

  it('sorts migrations deterministically even when prefixes collide', () => {
    expect(sortMigrations(['100_z.sql', '100_a.sql', '099_x.sql'])).toEqual([
      '099_x.sql',
      '100_a.sql',
      '100_z.sql',
    ]);
  });

  it('rejects any newly added duplicate numeric prefixes in public and enterprise migrations', async () => {
    const pubDupDir = makeTempDir('imcodes-pub-dup-');
    writeFileSync(join(pubDupDir, '124_first.sql'), 'SELECT 1;');
    writeFileSync(join(pubDupDir, '124_second.sql'), 'SELECT 2;');

    await expect(discoverMigrations({ publicDir: pubDupDir })).rejects.toThrowError(
      DuplicateMigrationPrefixError,
    );
    const pubLint = await lintMigrationFiles([{ dir: pubDupDir, kind: 'public' }]);
    expect(pubLint.violations.some((v) => v.rule === 'unique-numeric-prefix')).toBe(true);

    // Historical 100_ allowlist continues to pass
    const allowDir = makeTempDir('imcodes-pub-100-');
    writeFileSync(join(allowDir, '100_machine_execute_grant_and_audit.sql'), 'SELECT 1;');
    writeFileSync(join(allowDir, '100_user_sessions_valid_after.sql'), 'SELECT 2;');
    await expect(discoverMigrations({ publicDir: allowDir })).resolves.toHaveLength(2);

    // Non-allowlisted 100_ collision must fail
    writeFileSync(join(allowDir, '100_rogue_extra.sql'), 'SELECT 3;');
    await expect(discoverMigrations({ publicDir: allowDir })).rejects.toThrowError(
      DuplicateMigrationPrefixError,
    );

    // Enterprise ee_NNN collisions fail even across separate filenames
    const cleanPub = makeTempDir('imcodes-pub-clean-');
    writeFileSync(join(cleanPub, '001_init.sql'), 'SELECT 1;');
    const eeDupDir = makeTempDir('imcodes-ee-dup-');
    writeFileSync(join(eeDupDir, 'ee_002_first.sql'), 'SELECT 1;');
    writeFileSync(join(eeDupDir, 'ee_002_second.sql'), 'SELECT 2;');

    await expect(
      discoverMigrations({ publicDir: cleanPub, extraDirs: [eeDupDir] }),
    ).rejects.toThrowError(DuplicateMigrationPrefixError);
    const eeLint = await lintMigrationFiles([{ dir: eeDupDir, kind: 'enterprise' }]);
    expect(eeLint.violations.some((v) => v.rule === 'unique-numeric-prefix')).toBe(true);
  });

  it('parses metadata directives and normalizes CRLF/LF checksums identically', () => {
    const lfSql = [
      '-- imcodes:no-transaction',
      '-- imcodes:lock-timeout=750ms',
      '-- imcodes:statement-timeout=2m',
      '-- imcodes:allow-unsafe-ddl=forbid-destructive-ddl:backfill completed in ee_002',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_test ON users(id);',
    ].join('\n');
    const crlfSql = lfSql.replace(/\n/g, '\r\n');

    expect(computeMigrationChecksum(lfSql)).toBe(computeMigrationChecksum(crlfSql));

    const parsed = parseMigrationDirectives(crlfSql, '124_test.sql');
    expect(parsed).toEqual({
      noTransaction: true,
      lockTimeoutMs: 750,
      statementTimeoutMs: 120_000,
      allowUnsafeDdl: [
        { rule: 'forbid-destructive-ddl', reason: 'backfill completed in ee_002' },
      ],
    });

    const defaults = parseMigrationDirectives('SELECT 1;\n-- imcodes:no-transaction', '124_default.sql');
    expect(defaults.noTransaction).toBe(false);
    expect(defaults.lockTimeoutMs).toBe(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS);
    expect(defaults.statementTimeoutMs).toBe(DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS);

    expect(() =>
      parseMigrationDirectives('-- imcodes:lock-timeout=50ms\nSELECT 1;', '124_bad.sql'),
    ).toThrowError(MigrationDirectiveError);
    expect(() =>
      parseMigrationDirectives('-- imcodes:statement-timeout=invalid\nSELECT 1;', '124_bad.sql'),
    ).toThrowError(MigrationDirectiveError);
  });

  it('enforces all zero-downtime DDL rules on new migrations and supports audited exemptions', () => {
    // 1. require-concurrent-index on existing table
    const idxBad = lintMigrationSql('124_idx.sql', 'CREATE INDEX idx_users_foo ON users(status);');
    expect(idxBad.violations.map((v) => v.rule)).toEqual(['require-concurrent-index']);

    // Same-file CREATE TABLE allows non-CONCURRENTLY CREATE INDEX cleanly
    const newTblOk = lintMigrationSql(
      '124_new_tbl.sql',
      `CREATE TABLE widget_items (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL);
       CREATE INDEX idx_widget_items_owner ON widget_items(owner_id);
       ALTER TABLE widget_items ADD COLUMN note TEXT NOT NULL;`,
    );
    expect(newTblOk.violations).toEqual([]);

    // 2. concurrent-requires-no-tx
    const missingNoTx = lintMigrationSql(
      '124_conc.sql',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_status ON users(status);',
    );
    expect(missingNoTx.violations.map((v) => v.rule)).toEqual(['concurrent-requires-no-tx']);

    const validConc = lintMigrationSql(
      '124_conc_ok.sql',
      '-- imcodes:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_status ON users(status);',
    );
    expect(validConc.violations).toEqual([]);

    // 3. no-tx-control-in-tx
    const txControl = lintMigrationSql('124_tx.sql', 'BEGIN;\nCREATE TABLE a(id INT);\nCOMMIT;');
    expect(txControl.violations.map((v) => v.rule)).toEqual(['no-tx-control-in-tx', 'no-tx-control-in-tx']);

    // 4. require-default-for-not-null
    const notNullNoDefault = lintMigrationSql(
      '124_notnull.sql',
      'ALTER TABLE users ADD COLUMN role TEXT NOT NULL;',
    );
    expect(notNullNoDefault.violations.map((v) => v.rule)).toEqual(['require-default-for-not-null']);

    const notNullWithDefault = lintMigrationSql(
      '124_notnull_ok.sql',
      "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member';",
    );
    expect(notNullWithDefault.violations).toEqual([]);

    // 5. forbid-destructive-ddl
    const destructive = lintMigrationSql(
      '124_drop.sql',
      `DROP TABLE legacy_tmp;
       ALTER TABLE users DROP COLUMN old_col, RENAME COLUMN a TO b;
       ALTER TABLE users ALTER COLUMN status TYPE INT;`,
    );
    expect(destructive.violations.map((v) => v.rule)).toEqual([
      'forbid-destructive-ddl',
      'forbid-destructive-ddl',
      'forbid-destructive-ddl',
      'forbid-destructive-ddl',
    ]);

    // Exempted via -- imcodes:allow-unsafe-ddl=<rule>:<reason>
    const exempted = lintMigrationSql(
      '124_drop_exempt.sql',
      `-- imcodes:allow-unsafe-ddl=forbid-destructive-ddl:table deprecated since v1.0
       DROP TABLE legacy_tmp;`,
    );
    expect(exempted.violations).toEqual([]);
    expect(exempted.exempted).toEqual([
      {
        file: '124_drop_exempt.sql',
        rule: 'forbid-destructive-ddl',
        reason: 'table deprecated since v1.0',
      },
    ]);
  });

  it('ignores SQL comments and single-quoted/dollar-quoted string literals cleanly', () => {
    const trickySafeSql = `
      -- DROP TABLE users; CREATE INDEX idx ON users(id);
      /*
         ALTER TABLE users DROP COLUMN password_hash;
         /* nested block comment: BEGIN; COMMIT; */
      */
      INSERT INTO settings (k, v) VALUES (
        'DROP TABLE fake',
        $msg$ALTER TABLE users ADD COLUMN bogus TEXT NOT NULL; CREATE INDEX idx_fake ON users(id);$msg$
      );
      ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_old;
    `;
    const res = lintMigrationSql('124_safe_literals.sql', trickySafeSql);
    expect(res.violations).toEqual([]);
  });

  it('supports unpooled Database.withConnection fallback, IMCODES_AUTO_MIGRATE toggle, and CLI arg parsing', async () => {
    const db = new Database({
      async query() {
        return { rows: [{ ok: 1 }], rowCount: 1 } as never;
      },
    });
    expect(db.hasPool()).toBe(false);
    const out = await db.withConnection((conn) => conn.queryOne('SELECT 1'));
    expect(out).toEqual({ ok: 1 });

    expect(isAutoMigrateEnabled({})).toBe(true);
    expect(isAutoMigrateEnabled({ IMCODES_AUTO_MIGRATE: 'true' })).toBe(true);
    expect(isAutoMigrateEnabled({ IMCODES_AUTO_MIGRATE: 'false' })).toBe(false);
    expect(isAutoMigrateEnabled({ IMCODES_AUTO_MIGRATE: '0' })).toBe(false);

    expect(
      parseMigrateCliArgs([
        'mark-resolved',
        '125_conc.sql',
        '--json',
        '--enterprise-dir=/tmp/ee',
        '--applied-by=ops@deploy',
      ]),
    ).toEqual({
      command: 'mark-resolved',
      positional: ['125_conc.sql'],
      json: true,
      publicDir: undefined,
      extraDirs: ['/tmp/ee'],
      requireEnterpriseMigrations: undefined,
      appliedBy: 'ops@deploy',
    });
  });
});
