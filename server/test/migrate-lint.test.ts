/**
 * Static zero-downtime DDL linter tests and migration engine guard tests (unit + CI gate).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database, createDatabase } from '../src/db/client.js';
import {
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
  DuplicateMigrationPrefixError,
  MigrationDirectiveError,
  MigrationDirtyStateError,
  MigrationTransactionControlError,
  PUBLIC_MIGRATIONS_DIR,
  computeMigrationChecksum,
  dedupeMigrationDirs,
  discoverMigrations,
  isMigrationFile,
  markMigrationResolved,
  parseMigrationDirectives,
  parsePublicMigrationNumber,
  runMigrations,
  runMigrationsDetailed,
  sortMigrations,
  verifyMigrationsUpToDate,
} from '../src/db/migrate.js';
import { buildCliMigrationOptions, parseMigrateCliArgs, runMigrateCli } from '../src/db/migrate-cli.js';
import { isControlledNodeTargetGroupRedeemReady, setControlledNodeTargetGroupRolloutState } from '../src/db/queries.js';
import {
  PUBLIC_HISTORICAL_FREEZE_NUMBER,
  lintMigrationFiles,
  lintMigrationSql,
} from '../src/db/migration-lint.js';
import { findTopLevelTransactionControlStatements, splitSqlStatements } from '../src/db/sql-lexer.js';
import { isAutoMigrateEnabled, loadEnv } from '../src/env.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { applyOrVerifyStartupMigrations, buildStartupMigrationOptions } from '../src/index.js';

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

  it('passes zero-downtime lint across all shipped public migrations and computes enforced count dynamically', async () => {
    const diskFiles = readdirSync(PUBLIC_MIGRATIONS_DIR).filter(isMigrationFile);
    const expectedEnforced = diskFiles.filter(
      (f) => (parsePublicMigrationNumber(f) ?? 0) > PUBLIC_HISTORICAL_FREEZE_NUMBER,
    ).length;

    const res = await lintMigrationFiles([{ dir: PUBLIC_MIGRATIONS_DIR, kind: 'public' }]);
    expect(res.violations).toEqual([]);
    expect(res.checkedFiles).toBe(diskFiles.length);
    expect(res.enforcedFiles).toBe(expectedEnforced);

    // Enforces new > PUBLIC_HISTORICAL_FREEZE_NUMBER files when added alongside historical files
    const mixedDir = makeTempDir('imcodes-pub-freeze-');
    writeFileSync(join(mixedDir, `${String(PUBLIC_HISTORICAL_FREEZE_NUMBER).padStart(3, '0')}_legacy.sql`), 'CREATE INDEX idx_old ON users(id);');
    writeFileSync(join(mixedDir, `${String(PUBLIC_HISTORICAL_FREEZE_NUMBER + 1).padStart(3, '0')}_new_bad.sql`), 'CREATE INDEX idx_new ON users(id);');
    const mixedLint = await lintMigrationFiles([{ dir: mixedDir, kind: 'public' }]);
    expect(mixedLint.enforcedFiles).toBe(1);
    expect(mixedLint.violations.map((v) => v.rule)).toEqual(['require-concurrent-index']);
  });

  it('sorts migrations deterministically even when prefixes collide', () => {
    expect(sortMigrations(['100_z.sql', '100_a.sql', '099_x.sql'])).toEqual([
      '099_x.sql',
      '100_a.sql',
      '100_z.sql',
    ]);
  });

  it('rejects 000_* and any newly added duplicate numeric prefixes (including cross-dir enterprise) identically across runner and lint', async () => {
    // 000_* must fail consistently in both runner and linter
    const zeroPubDir = makeTempDir('imcodes-pub-zero-');
    writeFileSync(join(zeroPubDir, '000_a.sql'), 'SELECT 1;');
    await expect(discoverMigrations({ publicDir: zeroPubDir })).rejects.toThrow(/000_\*/);
    const zeroLint = await lintMigrationFiles([{ dir: zeroPubDir, kind: 'public' }]);
    expect(zeroLint.violations.some((v) => v.rule === 'valid-filename-and-directives' && v.file === '000_a.sql')).toBe(true);

    // Public duplicate prefix > 100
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

    // Duplicate across two different enterprise directories MUST fail in both runner AND lintMigrationFiles
    const cleanPub = makeTempDir('imcodes-pub-clean-');
    writeFileSync(join(cleanPub, '001_init.sql'), 'SELECT 1;');
    const eeDirA = makeTempDir('imcodes-ee-dup-a-');
    const eeDirB = makeTempDir('imcodes-ee-dup-b-');
    writeFileSync(join(eeDirA, 'ee_002_first.sql'), 'SELECT 1;');
    writeFileSync(join(eeDirB, 'ee_002_second.sql'), 'SELECT 2;');

    await expect(
      discoverMigrations({ publicDir: cleanPub, extraDirs: [eeDirA, eeDirB] }),
    ).rejects.toThrowError(DuplicateMigrationPrefixError);
    const eeCrossLint = await lintMigrationFiles([
      { dir: eeDirA, kind: 'enterprise' },
      { dir: eeDirB, kind: 'enterprise' },
    ]);
    expect(eeCrossLint.violations.some((v) => v.rule === 'unique-numeric-prefix')).toBe(true);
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

  it('enforces all zero-downtime DDL rules including PG grammar variants and IF NOT EXISTS tables', () => {
    // 1. require-concurrent-index on existing table AND CREATE TABLE IF NOT EXISTS must NOT waive existing table
    const idxBad = lintMigrationSql('124_idx.sql', 'CREATE INDEX idx_users_foo ON users(status);');
    expect(idxBad.violations.map((v) => v.rule)).toEqual(['require-concurrent-index']);

    const ifNotExistsBad = lintMigrationSql(
      '124_ifne.sql',
      'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY);\nCREATE INDEX idx_users_existing ON users(id);',
    );
    expect(ifNotExistsBad.violations.map((v) => v.rule)).toEqual(['require-concurrent-index']);

    // Unqualified CREATE TABLE (definitely new) allows non-CONCURRENTLY CREATE INDEX cleanly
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

    // 3. no-tx-control-in-tx (rejected for BOTH tx and no-tx files, without breaking PL/pgSQL $$ bodies)
    const txControl = lintMigrationSql(
      '124_tx.sql',
      'BEGIN;\nCREATE TABLE a(id INT);\nCOMMIT;',
    );
    expect(txControl.violations.map((v) => v.rule)).toEqual(['no-tx-control-in-tx', 'no-tx-control-in-tx']);

    const noTxControl = lintMigrationSql(
      '124_notx_begin.sql',
      '-- imcodes:no-transaction\nBEGIN;\nCREATE TABLE a(id INT);',
    );
    expect(noTxControl.violations.map((v) => v.rule)).toEqual(['no-tx-control-in-tx']);

    // 4. require-default-for-not-null (including without COLUMN keyword; ignores CHECK constraints containing NOT NULL)
    const notNullNoDefault = lintMigrationSql(
      '124_notnull.sql',
      'ALTER TABLE users ADD role TEXT NOT NULL;',
    );
    expect(notNullNoDefault.violations.map((v) => v.rule)).toEqual(['require-default-for-not-null']);

    const safeCheckAndDefault = lintMigrationSql(
      '124_notnull_ok.sql',
      `ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
       ALTER TABLE users ADD CONSTRAINT chk_email CHECK (email IS NOT NULL);`,
    );
    expect(safeCheckAndDefault.violations).toEqual([]);

    // 5. forbid-destructive-ddl including RENAME old TO new, ALTER TABLE tbl * DROP, and DROP without COLUMN
    const destructive = lintMigrationSql(
      '124_drop.sql',
      `DROP TABLE legacy_tmp;
       ALTER TABLE users DROP COLUMN old_col, RENAME old_col TO new_col;
       ALTER TABLE users * DROP COLUMN inh_col;
       ALTER TABLE users DROP short_col;
       ALTER TABLE users ALTER COLUMN status TYPE INT;`,
    );
    expect(destructive.violations.map((v) => v.rule)).toEqual([
      'forbid-destructive-ddl',
      'forbid-destructive-ddl',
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

  it('handles dollar identifiers, DO/function bodies, SQL comments, and string literals without false positives or missed DDL', async () => {
    // Identifier containing `$tag$` must NOT be tokenized as a dollar-quoted string
    const idWithDollar = 'SELECT a$tag$b FROM tbl; DROP TABLE bad_tbl;';
    const split = splitSqlStatements(idWithDollar);
    expect(split).toHaveLength(2);
    expect(lintMigrationSql('124_dollar_ident.sql', idWithDollar).violations.map((v) => v.rule)).toEqual([
      'forbid-destructive-ddl',
    ]);

    // Comments, strings, DO blocks, BEGIN ATOMIC, and SAVEPOINT stay allowed cleanly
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
      DO $$ BEGIN
        PERFORM 1;
      END $$;
      CREATE FUNCTION fn_sql_atomic(v INT) RETURNS INT LANGUAGE SQL BEGIN ATOMIC
        SELECT CASE WHEN v > 0 THEN v ELSE 0 END;
      END;
      SAVEPOINT sp_a;
      ROLLBACK TO SAVEPOINT sp_a;
      ROLLBACK WORK TO SAVEPOINT sp_a;
      RELEASE SAVEPOINT sp_a;
      ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_old;
    `;
    expect(findTopLevelTransactionControlStatements(trickySafeSql)).toEqual([]);
    expect(lintMigrationSql('124_safe_literals.sql', trickySafeSql).violations).toEqual([]);

    // PostgreSQL END/ABORT/COMMIT/ROLLBACK synonym forms with WORK/TRANSACTION + AND [NO] CHAIN
    const txSynonyms = findTopLevelTransactionControlStatements(`
      CREATE TABLE a(id INT);
      END AND CHAIN;
      END WORK AND NO CHAIN;
      ABORT;
      ABORT WORK AND CHAIN;
      COMMIT TRANSACTION AND CHAIN;
      ROLLBACK TRANSACTION AND NO CHAIN;
      PREPARE TRANSACTION 'tx1';
      ROLLBACK WORK TO SAVEPOINT keep_me;
    `);
    expect(txSynonyms).toEqual([
      'END AND CHAIN',
      'END WORK AND NO CHAIN',
      'ABORT',
      'ABORT WORK AND CHAIN',
      'COMMIT TRANSACTION AND CHAIN',
      'ROLLBACK TRANSACTION AND NO CHAIN',
      "PREPARE TRANSACTION ''",
    ]);

    // Quoted vs unquoted identifier case-folding and ADD COLUMN constraint positioning
    expect(
      lintMigrationSql(
        '124_quoted_tbl_mismatch.sql',
        'CREATE TABLE "Users" (id INT);\nCREATE INDEX idx_lower_users ON users(id);',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-concurrent-index']);

    expect(
      lintMigrationSql(
        '124_quoted_tbl_match.sql',
        'CREATE TABLE "Users" (id INT);\nCREATE INDEX idx_quoted_users ON "Users"(id);',
      ).violations,
    ).toEqual([]);

    expect(
      lintMigrationSql(
        '124_unquoted_case_fold.sql',
        'CREATE TABLE MixedCaseTbl (id INT);\nCREATE INDEX idx_folded ON mixedcasetbl(id);',
      ).violations,
    ).toEqual([]);

    expect(
      lintMigrationSql(
        '124_schema_quote_mismatch.sql',
        'CREATE TABLE "AppSchema"."Tbl" (id INT);\nCREATE INDEX idx_schema ON appschema."Tbl"(id);',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-concurrent-index']);

    expect(
      lintMigrationSql(
        '124_schema_unquoted_match.sql',
        'CREATE TABLE AppSchema."Tbl" (id INT);\nCREATE INDEX idx_schema ON appschema."Tbl"(id);',
      ).violations,
    ).toEqual([]);

    expect(
      lintMigrationSql(
        '124_col_named_default.sql',
        'ALTER TABLE users ADD COLUMN "default" text NOT NULL;',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-default-for-not-null']);

    expect(
      lintMigrationSql(
        '124_col_ref_default.sql',
        'ALTER TABLE users ADD COLUMN ref_id INT NOT NULL REFERENCES "default"(id);',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-default-for-not-null']);

    expect(
      lintMigrationSql(
        '124_col_real_default.sql',
        `ALTER TABLE users ADD COLUMN "default" text NOT NULL DEFAULT 'ok';`,
      ).violations,
    ).toEqual([]);

    // Round 3 counterexamples: REFERENCES ... ON DELETE SET DEFAULT, non-ASCII identifiers, and `AS begin` in BEGIN ATOMIC
    expect(
      lintMigrationSql(
        '124_ref_on_delete_set_default.sql',
        'ALTER TABLE users ADD COLUMN manager_id int NOT NULL REFERENCES managers(id) ON DELETE SET DEFAULT;',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-default-for-not-null']);

    expect(
      lintMigrationSql(
        '124_ref_before_not_null.sql',
        'ALTER TABLE users ADD COLUMN manager_id int REFERENCES managers(id) ON UPDATE SET DEFAULT NOT NULL;',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-default-for-not-null']);

    expect(
      lintMigrationSql(
        '124_ref_set_default_plus_real_default.sql',
        'ALTER TABLE users ADD COLUMN manager_id int NOT NULL REFERENCES managers(id) ON DELETE SET DEFAULT DEFAULT 1;',
      ).violations,
    ).toEqual([]);

    expect(
      lintMigrationSql(
        '124_non_ascii_drop.sql',
        'ALTER TABLE 项目 DROP COLUMN old_col;',
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_non_ascii_idx.sql',
        'CREATE INDEX audit_proj_id ON 项目(id);',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-concurrent-index']);

    expect(
      lintMigrationSql(
        '124_non_ascii_new_tbl_ok.sql',
        'CREATE TABLE 项目 (id INT PRIMARY KEY);\nCREATE INDEX audit_proj_id ON 项目(id);',
      ).violations,
    ).toEqual([]);

    expect(
      lintMigrationSql(
        '124_non_ascii_dollar_ident.sql',
        'SELECT 项目$tag$b FROM tbl; DROP TABLE bad_tbl;',
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      findTopLevelTransactionControlStatements(
        'CREATE TABLE audit_partial(id int); CREATE FUNCTION audit_f() RETURNS int LANGUAGE SQL BEGIN ATOMIC SELECT 1 AS begin; END; END AND CHAIN; SELECT * FROM audit_missing;',
      ),
    ).toEqual(['END AND CHAIN']);

    expect(
      lintMigrationSql(
        '124_atomic_alias_safe.sql',
        `CREATE TABLE audit_ok_tbl(id INT PRIMARY KEY);
         CREATE OR REPLACE FUNCTION audit_ok(v INT) RETURNS INT LANGUAGE SQL BEGIN ATOMIC
           SELECT CASE WHEN v > 0 THEN v ELSE 1 END AS begin;
         END;
         CREATE INDEX idx_audit_ok ON audit_ok_tbl(id);`,
      ).violations,
    ).toEqual([]);

    // Round 4 counterexamples: GENERATED NOT NULL without DEFAULT & Unicode-escaped identifiers (U&"..." [UESCAPE '...'])
    expect(
      lintMigrationSql(
        '124_generated_stored_not_null.sql',
        'ALTER TABLE audit_live ADD COLUMN stored_value int GENERATED ALWAYS AS (id + 1) STORED NOT NULL;',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-default-for-not-null']);

    expect(
      lintMigrationSql(
        '124_generated_identity_not_null.sql',
        'ALTER TABLE audit_live ADD COLUMN id_col int GENERATED BY DEFAULT AS IDENTITY NOT NULL;',
      ).violations.map((v) => v.rule),
    ).toEqual(['require-default-for-not-null']);

    expect(
      lintMigrationSql(
        '124_generated_on_new_table_ok.sql',
        'CREATE TABLE audit_new (id INT PRIMARY KEY);\nALTER TABLE audit_new ADD COLUMN stored_value int GENERATED ALWAYS AS (id + 1) STORED NOT NULL;',
      ).violations,
    ).toEqual([]);

    const generatedExempt = lintMigrationSql(
      '124_generated_exempt.sql',
      '-- imcodes:allow-unsafe-ddl=require-default-for-not-null:small table backfill\nALTER TABLE audit_live ADD COLUMN stored_value int GENERATED ALWAYS AS (id + 1) STORED NOT NULL;',
    );
    expect(generatedExempt.violations).toEqual([]);
    expect(generatedExempt.exempted).toHaveLength(1);

    expect(
      lintMigrationSql(
        '124_unicode_ident_drop.sql',
        'ALTER TABLE U&"audit_live" DROP COLUMN old_value;',
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_uescape_drop.sql',
        `ALTER TABLE U&"!0061udit_live" UESCAPE '!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_uescape_comment_before.sql',
        `ALTER TABLE U&"!0061udit_live" /* /* nested comment */ */ UESCAPE '!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_uescape_comment_after.sql',
        `ALTER TABLE U&"!0061udit_live" -- line comment\n UESCAPE /* block */ '!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_uescape_comment_safe.sql',
        `ALTER TABLE U&"!0061udit_live" /* c1 */ UESCAPE /* c2 */ '!' ADD COLUMN role text NOT NULL DEFAULT 'member';
         CREATE TABLE U&"!0061udit_new" /* c1 */ UESCAPE /* c2 */ '!' (id INT PRIMARY KEY);
         CREATE INDEX idx_u_new_comment ON audit_new (id);`,
      ).violations,
    ).toEqual([]);

    // Round 6 counterexamples: UESCAPE E'!', CR-only `--` comments before UESCAPE / END AND CHAIN, and fail-closed lexical fallback
    expect(
      lintMigrationSql(
        '124_unicode_uescape_e_string.sql',
        `ALTER TABLE U&"!0061udit_live" UESCAPE E'!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_uescape_escaped_char.sql',
        `ALTER TABLE U&"!0061udit_live" UESCAPE E'\\!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_cr_comment.sql',
        `ALTER TABLE U&"!0061udit_live" -- cr line comment\r UESCAPE '!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      lintMigrationSql(
        '124_unicode_crlf_and_e_string.sql',
        `ALTER TABLE U&"!0061udit_live" -- crlf line comment\r\n UESCAPE E'!' DROP COLUMN old_value;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['forbid-destructive-ddl']);

    expect(
      findTopLevelTransactionControlStatements(
        'CREATE TABLE audit_partial(id INT); -- cr line comment\rEND AND CHAIN;',
      ),
    ).toEqual(['END AND CHAIN']);

    expect(
      lintMigrationSql(
        '124_unicode_cr_safe.sql',
        `ALTER TABLE U&"!0061udit_live" -- cr line comment\r UESCAPE E'!' ADD COLUMN role text NOT NULL DEFAULT 'member';
         CREATE TABLE U&"!0061udit_new" /* /* nested */ */ UESCAPE E'!' (id INT PRIMARY KEY);
         CREATE INDEX idx_u_new_e ON audit_new (id);`,
      ).violations,
    ).toEqual([]);

    expect(
      lintMigrationSql(
        '124_unclosed_comment_fail_closed.sql',
        'SELECT 1; /* unclosed comment',
      ).violations.map((v) => v.rule),
    ).toEqual(['valid-filename-and-directives']);

    expect(
      lintMigrationSql(
        '124_invalid_uescape_fail_closed.sql',
        `ALTER TABLE U&"audit_live" UESCAPE 'ab' ADD COLUMN safe_col text;`,
      ).violations.map((v) => v.rule),
    ).toEqual(['valid-filename-and-directives']);

    const indetViolations = lintMigrationSql(
      '124_unicode_indeterminate_no_exemption.sql',
      'CREATE TABLE U&"bad\\z" (id INT PRIMARY KEY);\nCREATE INDEX idx_indet ON U&"bad\\z" (id);',
    ).violations.map((v) => v.rule);
    expect(indetViolations).toContain('require-concurrent-index');
    expect(indetViolations).toContain('valid-filename-and-directives');

    expect(
      lintMigrationSql(
        '124_unicode_ident_safe.sql',
        `ALTER TABLE U&"audit_live" ADD COLUMN role text NOT NULL DEFAULT 'member';
         CREATE TABLE U&"audit_new" (id INT PRIMARY KEY);
         CREATE INDEX idx_u_new ON U&"\\0061udit_new" (id);
         INSERT INTO notes (body) VALUES (U&'DROP TABLE fake' UESCAPE '!');`,
      ).violations,
    ).toEqual([]);

    // Mock runtime runner blocks outer BEGIN/COMMIT before executing anything
    const badPubDir = makeTempDir('imcodes-runtime-txctl-');
    writeFileSync(join(badPubDir, '001_bad.sql'), 'CREATE TABLE x(id INT); COMMIT;');
    let executed = false;
    const mockDb = {
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        return fn({
          async queryOne() { return null; },
          async query() { return []; },
          async exec(sql: string) {
            if (!sql.includes('_migrations')) executed = true;
          },
          async execute() { return { changes: 0 }; },
        } as unknown as Database);
      },
    } as unknown as Database;
    await expect(runMigrations(mockDb, { publicDir: badPubDir })).rejects.toThrowError(
      MigrationTransactionControlError,
    );
    expect(executed).toBe(false);
  });

  it('supports unpooled Database.withConnection fallback, IMCODES_AUTO_MIGRATE toggle, and CLI arg parsing', async () => {
    const db = new Database({
      async query() {
        return { rows: [{ ok: 1 }], rowCount: 1 } as never;
      },
    });
    expect(db.hasPool()).toBe(false);
    expect(db.isDedicatedConnection()).toBe(false);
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

    expect(
      parseMigrateCliArgs([
        'target-group-rollout',
        'disable',
        '--revoke-grouped-tickets',
        '--json',
      ]),
    ).toEqual({
      command: 'target-group-rollout',
      positional: ['disable'],
      json: true,
      publicDir: undefined,
      extraDirs: [],
      requireEnterpriseMigrations: undefined,
      appliedBy: undefined,
      revokeGroupedTickets: true,
    });
  });

  it('deduplicates equivalent enterprise migration dirs while still failing closed on distinct collisions and invalid dirs', async () => {
    const pubDir = makeTempDir('imcodes-pub-dedup-');
    writeFileSync(join(pubDir, '001_init.sql'), 'CREATE TABLE dummy_pub(id INT);');

    const eeDir = makeTempDir('imcodes-ee-dedup-');
    writeFileSync(join(eeDir, 'ee_001_enterprise_core.sql'), 'CREATE TABLE dummy_ee(id INT);');

    const symlinkParent = makeTempDir('imcodes-ee-link-');
    const eeSymlink = join(symlinkParent, 'migrations-link');
    symlinkSync(eeDir, eeSymlink);

    const relEeDir = relative(process.cwd(), eeDir);

    // 1. Exact duplicate, trailing slash, relative alias, and symlink alias all deduplicate cleanly
    for (const extraDirs of [
      [eeDir, eeDir],
      [eeDir, `${eeDir}/`],
      [relEeDir, eeDir],
      [eeDir, eeSymlink],
      ['  ', eeDir, `${eeDir}/`, eeSymlink, ''],
    ]) {
      const discovered = await discoverMigrations({
        publicDir: pubDir,
        extraDirs,
        requireEnterpriseMigrations: true,
      });
      expect(discovered.map((m) => m.file)).toEqual(['001_init.sql', 'ee_001_enterprise_core.sql']);
    }

    // 2. Helper deduplicates exact trimmed strings only (leaving non-exact aliases to stat+realpath in discoverMigrations)
    expect(dedupeMigrationDirs(['', '  ', eeDir, ` ${eeDir} `, `${eeDir}/`, relEeDir])).toEqual([
      eeDir,
      `${eeDir}/`,
      relEeDir,
    ]);

    // 3. Two genuinely distinct directories containing the same filename still fail closed
    const otherEeDir = makeTempDir('imcodes-ee-distinct-');
    writeFileSync(join(otherEeDir, 'ee_001_enterprise_core.sql'), 'CREATE TABLE dummy_ee2(id INT);');
    await expect(
      discoverMigrations({
        publicDir: pubDir,
        extraDirs: [eeDir, otherEeDir],
        requireEnterpriseMigrations: true,
      }),
    ).rejects.toThrow(/Duplicate migration filename "ee_001_enterprise_core\.sql"/);

    // 4. Lexical `..` bypass counterexamples through startup & CLI option assembly:
    //    (a) `<root>/missing/../migrations` must fail with unavailable dir (never silently collapse to `<root>/migrations`).
    //    (b) `<root>/link/../migrations` where `link -> <root>/second/child` and `<root>/second/migrations`
    //        holds duplicate `ee_001_enterprise_core.sql` must fail with Duplicate migration filename.
    const layoutRoot = makeTempDir('imcodes-ee-dotdot-');
    const primaryEeDir = join(layoutRoot, 'migrations');
    const secondRoot = join(layoutRoot, 'second');
    const secondChild = join(secondRoot, 'child');
    const secondEeDir = join(secondRoot, 'migrations');
    mkdirSync(primaryEeDir, { recursive: true });
    mkdirSync(secondChild, { recursive: true });
    mkdirSync(secondEeDir, { recursive: true });
    writeFileSync(join(primaryEeDir, 'ee_001_enterprise_core.sql'), 'SELECT 2;');
    const secondSql = 'SELECT 3;';
    writeFileSync(join(secondEeDir, 'ee_001_enterprise_core.sql'), secondSql);
    symlinkSync(secondChild, join(layoutRoot, 'link'));

    const missingDotDot = `${layoutRoot}/missing/../migrations`;
    const symlinkDotDot = `${layoutRoot}/link/../migrations`;

    const primaryPlugin: EnterpriseServerPlugin = {
      name: 'test-enterprise-plugin',
      migrationsDir: primaryEeDir,
      schemaCompat: [1, 1],
      registerRoutes() {},
    };

    // (c) Same physical directory (`secondEeDir`) configured via two aliases (`symlinkDotDot` vs `secondEeDir`)
    //     in BOTH orders must deduplicate to 1 migration and read SQL/checksum from canonical `secondEeDir` (SELECT 3;),
    //     NEVER lexically folding `link/..` to outer `primaryEeDir` (SELECT 2;).
    for (const samePhysicalPair of [
      [symlinkDotDot, secondEeDir],
      [secondEeDir, symlinkDotDot],
    ]) {
      const startupSameOpts = buildStartupMigrationOptions(
        { IMCODES_ENTERPRISE_MIGRATIONS_DIR: samePhysicalPair[0] },
        { ...primaryPlugin, migrationsDir: samePhysicalPair[1] },
      );
      const discovered = await discoverMigrations({ ...startupSameOpts, publicDir: pubDir });
      expect(discovered.map((m) => m.file)).toEqual(['001_init.sql', 'ee_001_enterprise_core.sql']);
      const eeEntry = discovered.find((m) => m.file === 'ee_001_enterprise_core.sql')!;
      expect(eeEntry.sql).toBe(secondSql);
      expect(eeEntry.checksum).toBe(computeMigrationChecksum(secondSql));
    }

    // (d) Standalone public core mode (no extraDirs) preserves exact legacy publicDir behavior (no realpath rewrite).
    const standalonePubOuter = join(layoutRoot, 'public-migrations');
    const standalonePubInner = join(secondRoot, 'public-migrations');
    mkdirSync(standalonePubOuter, { recursive: true });
    mkdirSync(standalonePubInner, { recursive: true });
    const legacyPubSql = 'SELECT 2;';
    writeFileSync(join(standalonePubOuter, '001_core.sql'), legacyPubSql);
    writeFileSync(join(standalonePubInner, '001_core.sql'), 'SELECT 3;');
    const pubStandalone = await discoverMigrations({
      publicDir: `${layoutRoot}/link/../public-migrations`,
    });
    expect(pubStandalone.map((m) => m.file)).toEqual(['001_core.sql']);
    expect(pubStandalone[0].sql).toBe(legacyPubSql);
    expect(pubStandalone[0].checksum).toBe(computeMigrationChecksum(legacyPubSql));

    const noopDb = {
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        return fn({
          async queryOne() { return { acquired: true }; },
          async query() { return []; },
          async exec() {},
          async execute() { return { changes: 0 }; },
        } as unknown as Database);
      },
    } as unknown as Database;

    // Through startup option builder -> applyOrVerifyStartupMigrations:
    const missingStartupOpts = buildStartupMigrationOptions(
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: missingDotDot },
      primaryPlugin,
    );
    expect(missingStartupOpts.extraDirs).toEqual([missingDotDot, primaryEeDir]);
    await expect(
      applyOrVerifyStartupMigrations(
        noopDb,
        { IMCODES_AUTO_MIGRATE: 'true' },
        { ...missingStartupOpts, publicDir: pubDir },
        primaryPlugin,
      ),
    ).rejects.toThrow(/Enterprise migrations directory unavailable/);

    const symlinkCollisionStartupOpts = buildStartupMigrationOptions(
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: symlinkDotDot },
      primaryPlugin,
    );
    expect(symlinkCollisionStartupOpts.extraDirs).toEqual([symlinkDotDot, primaryEeDir]);
    await expect(
      applyOrVerifyStartupMigrations(
        noopDb,
        { IMCODES_AUTO_MIGRATE: 'true' },
        { ...symlinkCollisionStartupOpts, publicDir: pubDir },
        primaryPlugin,
      ),
    ).rejects.toThrow(/Duplicate migration filename "ee_001_enterprise_core\.sql"/);

    // Through CLI option builder -> discoverMigrations:
    const missingCliOpts = buildCliMigrationOptions(
      parseMigrateCliArgs(['up']),
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: missingDotDot },
      primaryPlugin,
    );
    await expect(discoverMigrations({ ...missingCliOpts, publicDir: pubDir })).rejects.toThrow(
      /Enterprise migrations directory unavailable/,
    );
    const symlinkCliOpts = buildCliMigrationOptions(
      parseMigrateCliArgs(['up']),
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: symlinkDotDot },
      primaryPlugin,
    );
    await expect(discoverMigrations({ ...symlinkCliOpts, publicDir: pubDir })).rejects.toThrow(
      /Duplicate migration filename "ee_001_enterprise_core\.sql"/,
    );

    // Startup & CLI trailing-slash / exact duplicates still succeed cleanly:
    const trailingSlashStartupOpts = buildStartupMigrationOptions(
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: `${eeDir}/` },
      { ...primaryPlugin, migrationsDir: eeDir },
    );
    expect(trailingSlashStartupOpts.extraDirs).toEqual([`${eeDir}/`, eeDir]);
    const exactDupStartupOpts = buildStartupMigrationOptions(
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: eeDir },
      { ...primaryPlugin, migrationsDir: eeDir },
    );
    expect(exactDupStartupOpts.extraDirs).toEqual([eeDir]);

    // 4. Missing, repeated missing, non-directory, empty valid dir, and empty-list errors still fail closed
    const missingDir = join(symlinkParent, 'missing-migrations');
    await expect(
      discoverMigrations({ publicDir: pubDir, extraDirs: [missingDir, missingDir] }),
    ).rejects.toThrow(/Enterprise migrations directory unavailable/);
    await expect(
      discoverMigrations({ publicDir: pubDir, extraDirs: [eeDir, missingDir] }),
    ).rejects.toThrow(/Enterprise migrations directory unavailable/);

    const fileNotDir = join(symlinkParent, 'not-a-dir.txt');
    writeFileSync(fileNotDir, 'nope');
    await expect(
      discoverMigrations({ publicDir: pubDir, extraDirs: [fileNotDir] }),
    ).rejects.toThrow(/not a directory/);

    const emptyEeDir = makeTempDir('imcodes-ee-empty-');
    await expect(
      discoverMigrations({ publicDir: pubDir, extraDirs: [emptyEeDir], requireEnterpriseMigrations: true }),
    ).rejects.toThrow(/No ee_NNN_\*\.sql migrations found/);
    await expect(
      discoverMigrations({ publicDir: pubDir, extraDirs: ['', '   '], requireEnterpriseMigrations: true }),
    ).rejects.toThrow(/No ee_NNN_\*\.sql migrations directories configured/);

    // 5. buildStartupMigrationOptions + applyOrVerifyStartupMigrations deduplicate env + plugin paths
    const fakePlugin: EnterpriseServerPlugin = {
      name: 'test-enterprise-plugin',
      migrationsDir: eeDir,
      schemaCompat: [1, 1],
      registerRoutes() {},
    };
    const startupOpts = buildStartupMigrationOptions(
      { IMCODES_ENTERPRISE_MIGRATIONS_DIR: `${eeDir}/` },
      fakePlugin,
    );
    expect(startupOpts).toEqual({
      extraDirs: [`${eeDir}/`, eeDir],
      requireEnterpriseMigrations: true,
    });

    const appliedRows: string[] = [];
    const txConn = {
      async queryOne(sql: string) {
        if (sql.includes('pg_try_advisory')) return { acquired: true };
        if (sql.includes('information_schema.columns')) return { column_name: 'status' };
        if (sql.includes('AS max_ee')) {
          const eeNums = appliedRows
            .filter((name) => /^ee_\d{3}_/.test(name))
            .map((name) => Number(name.slice(3, 6)));
          return {
            ee_count: eeNums.length,
            dirty_ee_count: 0,
            min_ee: eeNums.length > 0 ? Math.min(...eeNums) : null,
            max_ee: eeNums.length > 0 ? Math.max(...eeNums) : 0,
          };
        }
        return null;
      },
      async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
        if (sql.includes('FROM _migrations')) {
          return appliedRows.map((name) => ({ name, applied_at: 1, checksum: null, status: 'applied' })) as T[];
        }
        if (sql.includes("to_regclass('public._migrations')")) {
          return [{ tbl: '_migrations' }] as T[];
        }
        return [] as T[];
      },
      async exec() {},
      async execute(sql: string, params?: unknown[]) {
        if (sql.includes('INSERT INTO _migrations') && typeof params?.[0] === 'string') {
          appliedRows.push(params[0]);
        }
        return { changes: 1, lastInsertRowid: 0 };
      },
    };
    const fakeDb = {
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        return fn(txConn as unknown as Database);
      },
    } as unknown as Database;

    const maxEe = await applyOrVerifyStartupMigrations(
      fakeDb,
      { IMCODES_AUTO_MIGRATE: 'true', IMCODES_ENTERPRISE_MIGRATIONS_DIR: `${eeDir}/` },
      { ...startupOpts, publicDir: pubDir },
      fakePlugin,
    );
    expect(maxEe).toBe(1);
    expect(appliedRows).toEqual(['001_init.sql', 'ee_001_enterprise_core.sql']);
  });

  it('parses target-group-rollout --if-uninitialized and preserves explicit rollback (updated_at > 0)', async () => {
    expect(parseMigrateCliArgs(['target-group-rollout', 'enable', '--if-uninitialized', '--json'])).toMatchObject({
      command: 'target-group-rollout',
      positional: ['enable'],
      ifUninitialized: true,
      json: true,
    });

    const disableExit = await runMigrateCli(['target-group-rollout', 'disable', '--if-uninitialized'], {
      ...process.env,
      DATABASE_URL: 'postgres://localhost/unused',
    });
    expect(disableExit).toBe(1);

    let rolloutRow: { target_group_redeem_ready: boolean; updated_at: number } | null = {
      target_group_redeem_ready: false,
      updated_at: 0,
    };
    const rolloutTx = {
      async queryOne<T = unknown>(sql: string): Promise<T | null> {
        if (sql.includes('FROM controlled_node_rollout_state')) return (rolloutRow ? { ...rolloutRow } : null) as T | null;
        if (sql.includes('COUNT(*)::int AS count')) return { count: 0 } as T;
        return null;
      },
      async execute(sql: string, params: unknown[] = []) {
        if (sql.includes('INSERT INTO controlled_node_rollout_state')) {
          const ready = Boolean(params[0]);
          const updatedAt = Number(params[1] ?? 1);
          const guarded = sql.includes('WHERE controlled_node_rollout_state.updated_at = 0');
          if (!rolloutRow || !guarded || rolloutRow.updated_at === 0) {
            rolloutRow = { target_group_redeem_ready: ready, updated_at: updatedAt };
          }
        }
        return { changes: 1, lastInsertRowid: 0 };
      },
    };
    const rolloutDb = {
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        return fn(rolloutTx as unknown as Database);
      },
    } as unknown as Database;

    // 1. Untouched migration row (updated_at = 0) gets unlocked cleanly by --if-uninitialized
    const initialEnable = await setControlledNodeTargetGroupRolloutState(rolloutDb, {
      ready: true,
      ifUninitialized: true,
      now: 100,
    });
    expect(initialEnable.targetGroupRedeemReady).toBe(true);
    expect(initialEnable.effectiveReady).toBe(true);
    expect(rolloutRow?.updated_at).toBe(100);

    // 2. Explicit operator disable sets updated_at > 0 and target_group_redeem_ready = false
    const rolledBack = await setControlledNodeTargetGroupRolloutState(rolloutDb, {
      ready: false,
      now: 200,
    });
    expect(rolledBack.targetGroupRedeemReady).toBe(false);
    expect(rolloutRow?.updated_at).toBe(200);

    // 3. Subsequent --if-uninitialized enable does NOT clobber explicit rollback
    const guardedEnable = await setControlledNodeTargetGroupRolloutState(rolloutDb, {
      ready: true,
      ifUninitialized: true,
      now: 300,
    });
    expect(guardedEnable.targetGroupRedeemReady).toBe(false);
    expect(guardedEnable.effectiveReady).toBe(false);
    expect(rolloutRow?.updated_at).toBe(200);

    // 4. Missing row also initializes safely under --if-uninitialized
    rolloutRow = null;
    const missingRowEnable = await setControlledNodeTargetGroupRolloutState(rolloutDb, {
      ready: true,
      ifUninitialized: true,
      now: 400,
    });
    expect(missingRowEnable.targetGroupRedeemReady).toBe(true);
    expect(rolloutRow?.updated_at).toBe(400);
  });

  it('defaults CONTROLLED_NODE_TARGET_GROUP_ENABLED to true while honoring false/0 overrides and DB rollbacks', async () => {
    const prevFlag = process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED;
    const prevDbUrl = process.env.DATABASE_URL;
    const prevJwtKey = process.env.JWT_SIGNING_KEY;
    try {
      process.env.DATABASE_URL = 'postgres://localhost/unused';
      process.env.JWT_SIGNING_KEY = 'unused-test-key';
      delete process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED;
      expect(loadEnv().CONTROLLED_NODE_TARGET_GROUP_ENABLED).toBe('true');

      process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED = '   ';
      expect(loadEnv().CONTROLLED_NODE_TARGET_GROUP_ENABLED).toBe('true');

      process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED = 'false';
      expect(loadEnv().CONTROLLED_NODE_TARGET_GROUP_ENABLED).toBe('false');

      process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED = '0';
      expect(loadEnv().CONTROLLED_NODE_TARGET_GROUP_ENABLED).toBe('0');
    } finally {
      if (prevFlag === undefined) delete process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED;
      else process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED = prevFlag;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevJwtKey === undefined) delete process.env.JWT_SIGNING_KEY;
      else process.env.JWT_SIGNING_KEY = prevJwtKey;
    }

    let currentRow: { target_group_redeem_ready: boolean; updated_at: number } | null = {
      target_group_redeem_ready: false,
      updated_at: 0,
    };
    const mockDb = {
      async queryOne<T = unknown>(): Promise<T | null> {
        return (currentRow ? { ...currentRow } : null) as T | null;
      },
    } as unknown as Database;

    // Untouched migration 135 row (updated_at = 0) defaults to true when env is omitted or empty
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb)).toBe(true);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, {})).toBe(true);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: '' })).toBe(true);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: 'true' })).toBe(true);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: '1' })).toBe(true);
    // Kill-switch values ('false' / '0') still disable cleanly
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: 'false' })).toBe(false);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: ' FALSE ' })).toBe(false);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: '0' })).toBe(false);

    // Missing row also defaults to true unless explicitly disabled
    currentRow = null;
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb)).toBe(true);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: '0' })).toBe(false);

    // Explicit DB rollback (updated_at > 0, target_group_redeem_ready = false) stays false even when env is unset or 'true'
    currentRow = { target_group_redeem_ready: false, updated_at: 12345 };
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb)).toBe(false);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, {})).toBe(false);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: 'true' })).toBe(false);

    // Explicitly enabled DB row (target_group_redeem_ready = true) honors false/0 kill-switch and otherwise returns true
    currentRow = { target_group_redeem_ready: true, updated_at: 12346 };
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb)).toBe(true);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: 'false' })).toBe(false);
    expect(await isControlledNodeTargetGroupRedeemReady(mockDb, { CONTROLLED_NODE_TARGET_GROUP_ENABLED: '0' })).toBe(false);
  });

  const pgBinDir = [
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/15/bin',
    '/opt/homebrew/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/usr/local/bin',
  ].find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')) && existsSync(join(d, 'psql')));

  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'recovers invalid CONCURRENTLY indexes on 148_cross_server_collab.sql psql rerun & dirty recovery while preserving valid indexes',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = makeTempDir('imcodes-pg16-148-');
      const pgDataDir = join(pgRoot, 'pgdata');
      const pgSockDir = join(pgRoot, 'pgsock');
      const pgLog = join(pgRoot, 'pg.log');
      const pubDir = join(pgRoot, 'migrations');
      mkdirSync(pgSockDir, { recursive: true });
      mkdirSync(pubDir, { recursive: true });
      const sql148Path = join(PUBLIC_MIGRATIONS_DIR, '148_cross_server_collab.sql');
      writeFileSync(join(pubDir, '148_cross_server_collab.sql'), readFileSync(sql148Path, 'utf8'));

      const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
      execFileSync(join(binDir, 'initdb'), ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
        stdio: 'pipe',
        env: pgEnv,
      });
      execFileSync(
        join(binDir, 'pg_ctl'),
        ['-D', pgDataDir, '-l', pgLog, '-w', '-o', `-k ${pgSockDir} -h ''`, 'start'],
        { stdio: 'pipe', env: pgEnv },
      );

      const psqlExec = (dbName: string, args: string[]) =>
        execFileSync(join(binDir, 'psql'), ['-h', pgSockDir, '-U', 'postgres', '-d', dbName, '-XqAt', '-v', 'ON_ERROR_STOP=1', ...args], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: pgEnv,
        });

      const dbUrlFor = (dbName: string) => `postgres://postgres@localhost/${dbName}?host=${encodeURIComponent(pgSockDir)}`;

      try {
        // Case A: Direct psql -f 148_cross_server_collab.sql failure on duplicate idempotency_key -> deduplicate -> rerun
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_psql_148;']);
        psqlExec('test_psql_148', [
          '-c',
          "CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE servers (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1'); INSERT INTO servers VALUES ('s1'), ('s2');",
        ]);
        const stmts = splitSqlStatements(readFileSync(sql148Path, 'utf8'));
        // Pre-create table + valid pending index + duplicate idempotency rows
        psqlExec('test_psql_148', ['-c', stmts[0]!.raw]);
        psqlExec('test_psql_148', ['-c', stmts[1]!.raw]);
        psqlExec('test_psql_148', [
          '-c',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_to_pending ON cross_server_collab_messages (to_server_id, status, created_at, id);',
        ]);
        const validPendingOidBefore = psqlExec('test_psql_148', [
          '-c',
          "SELECT i.indexrelid::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_collab_messages_to_pending' AND i.indisvalid;",
        ]).trim();
        expect(Number(validPendingOidBefore)).toBeGreaterThan(0);

        const seedDupSql = `INSERT INTO cross_server_collab_messages (
            id, user_id, from_server_id, from_server_name, from_session, from_project,
            to_server_id, to_session, to_project, correlation_id, idempotency_key,
            body, status, created_at, expires_at
          ) VALUES`;
        psqlExec('test_psql_148', [
          '-c',
          `${seedDupSql} ('m1','u1','s1','src','a','p','s2','b','p','c1','dup-k','hi','pending',1,999999), ('m2','u1','s1','src','a','p','s2','b','p','c2','dup-k','hi','pending',1,999999);`,
        ]);

        let psqlExit = 0;
        try {
          psqlExec('test_psql_148', ['-f', sql148Path]);
        } catch (err) {
          psqlExit = (err as { status?: number }).status ?? 1;
        }
        expect(psqlExit).toBe(3);

        expect(
          psqlExec('test_psql_148', [
            '-c',
            "SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_collab_messages_idempotency';",
          ]).trim(),
        ).toBe('f');

        // Fix duplicate and re-run exact 148 SQL via psql
        psqlExec('test_psql_148', ['-c', "DELETE FROM cross_server_collab_messages WHERE id = 'm2';"]);
        psqlExec('test_psql_148', ['-f', sql148Path]);

        expect(
          psqlExec('test_psql_148', [
            '-c',
            "SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_collab_messages_idempotency';",
          ]).trim(),
        ).toBe('t');
        expect(
          psqlExec('test_psql_148', [
            '-c',
            "SELECT i.indexrelid::int || ':' || i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_collab_messages_to_pending';",
          ]).trim(),
        ).toBe(`${validPendingOidBefore}:true`);

        // ON CONFLICT works against recovered unique partial index
        psqlExec('test_psql_148', [
          '-c',
          `${seedDupSql} ('m3','u1','s1','src','a','p','s2','b','p','c3','dup-k','hi','pending',1,999999) ON CONFLICT (from_server_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;`,
        ]);
        expect(psqlExec('test_psql_148', ['-c', 'SELECT count(*) FROM cross_server_collab_messages;']).trim()).toBe('1');

        // Case B: runMigrationsDetailed failure -> MigrationDirtyStateError -> SQL rerun -> markMigrationResolved -> verifyMigrationsUpToDate
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_migrate_148;']);
        psqlExec('test_migrate_148', [
          '-c',
          "CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE servers (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1'); INSERT INTO servers VALUES ('s1'), ('s2');",
        ]);
        psqlExec('test_migrate_148', ['-c', stmts[0]!.raw]);
        psqlExec('test_migrate_148', [
          '-c',
          `${seedDupSql} ('m1','u1','s1','src','a','p','s2','b','p','c1','dup-k','hi','pending',1,999999), ('m2','u1','s1','src','a','p','s2','b','p','c2','dup-k','hi','pending',1,999999);`,
        ]);

        const mdb = createDatabase(dbUrlFor('test_migrate_148'), { max: 4 });
        try {
          await expect(runMigrationsDetailed(mdb, { publicDir: pubDir, quiet: true })).rejects.toThrow();
          await expect(runMigrationsDetailed(mdb, { publicDir: pubDir, quiet: true })).rejects.toThrowError(MigrationDirtyStateError);

          await mdb.execute("DELETE FROM cross_server_collab_messages WHERE id = 'm2'");
          psqlExec('test_migrate_148', ['-f', sql148Path]);
          await markMigrationResolved(mdb, '148_cross_server_collab.sql', { publicDir: pubDir, appliedBy: 'ops@imcodes' });
          await expect(verifyMigrationsUpToDate(mdb, { publicDir: pubDir })).resolves.toEqual({ appliedCount: 1 });

          const idxStates = await mdb.query<{ relname: string; indisvalid: boolean }>(
            `SELECT c.relname, i.indisvalid
               FROM pg_index i
               JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = current_schema()
                AND c.relname IN ('idx_collab_messages_idempotency', 'idx_collab_messages_to_pending')
              ORDER BY c.relname`,
          );
          expect(idxStates).toEqual([
            { relname: 'idx_collab_messages_idempotency', indisvalid: true },
            { relname: 'idx_collab_messages_to_pending', indisvalid: true },
          ]);
        } finally {
          await mdb.close();
        }
      } finally {
        try {
          execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
            stdio: 'pipe',
            env: pgEnv,
          });
        } catch { /* ignore */ }
      }
    },
    30_000,
  );
});
