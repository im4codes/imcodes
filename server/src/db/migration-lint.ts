/**
 * Static zero-downtime DDL linter for PostgreSQL migration files.
 *
 * Designed with zero external dependencies and shared tokenization (`splitSqlStatements`)
 * so comments and string/dollar-quoted literals never trigger false positives.
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  HISTORICAL_DUPLICATE_MIGRATION_ALLOWLIST,
  isEnterpriseMigrationFile,
  isMigrationFile,
  parseEnterpriseMigrationNumber,
  parseMigrationDirectives,
  parsePublicMigrationNumber,
  sortMigrations,
} from './migrate.js';
import { splitSqlStatements } from './sql-lexer.js';

export type MigrationLintRule =
  | 'require-concurrent-index'
  | 'concurrent-requires-no-tx'
  | 'no-tx-control-in-tx'
  | 'require-default-for-not-null'
  | 'forbid-destructive-ddl'
  | 'unique-numeric-prefix'
  | 'valid-filename-and-directives';

export interface MigrationLintViolation {
  file: string;
  rule: MigrationLintRule;
  message: string;
  statement?: string;
}

export interface MigrationLintExempted {
  file: string;
  rule: MigrationLintRule;
  reason: string;
}

export interface MigrationLintTarget {
  dir: string;
  kind: 'public' | 'enterprise';
  /** Files with numeric prefix strictly greater than this are subject to full zero-downtime DDL rules. */
  enforcedAfterNumber?: number;
}

export interface MigrationLintResult {
  violations: MigrationLintViolation[];
  exempted: MigrationLintExempted[];
  checkedFiles: number;
  enforcedFiles: number;
}

export const PUBLIC_HISTORICAL_FREEZE_NUMBER = 123;
export const ENTERPRISE_HISTORICAL_FREEZE_NUMBER = 1;

function normalizeIdent(raw: string): string {
  return raw
    .trim()
    .replace(/"/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** Extract table name normalized (keeping optional schema qualifier if specified) from CREATE TABLE. */
function extractCreatedTableName(strippedSql: string): string | null {
  const m = /^\s*CREATE\s+(?:UNLOGGED\s+|TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(strippedSql);
  return m ? normalizeIdent(m[1]) : null;
}

/** Split an ALTER TABLE body at top-level commas (outside parentheses). */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Lint a single migration file's SQL contents.
 * When `enforceZeroDowntime` is false (historical frozen files), only directive parsing runs.
 */
export function lintMigrationSql(
  file: string,
  sql: string,
  options?: { enforceZeroDowntime?: boolean },
): { violations: MigrationLintViolation[]; exempted: MigrationLintExempted[] } {
  const violations: MigrationLintViolation[] = [];
  const exempted: MigrationLintExempted[] = [];
  const enforceZeroDowntime = options?.enforceZeroDowntime ?? true;

  let directives;
  try {
    directives = parseMigrationDirectives(sql, file);
  } catch (err) {
    violations.push({
      file,
      rule: 'valid-filename-and-directives',
      message: err instanceof Error ? err.message : String(err),
    });
    return { violations, exempted };
  }

  if (!enforceZeroDowntime) {
    return { violations, exempted };
  }

  const exemptMap = new Map<string, string>();
  for (const ex of directives.allowUnsafeDdl) {
    exemptMap.set(ex.rule, ex.reason);
  }

  const recordViolation = (rule: MigrationLintRule, message: string, statement?: string) => {
    const reason = exemptMap.get(rule);
    if (reason) {
      exempted.push({ file, rule, reason });
      return;
    }
    violations.push({ file, rule, message, statement });
  };

  const statements = splitSqlStatements(sql);
  const createdTablesInFile = new Set<string>();

  for (const stmt of statements) {
    const s = stmt.stripped.replace(/\s+/g, ' ').trim();
    const created = extractCreatedTableName(s);
    if (created) {
      createdTablesInFile.add(created);
    }

    // Rule: no-tx-control-in-tx
    if (!directives.noTransaction && /^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK)(?:\s|$)/i.test(s)) {
      recordViolation(
        'no-tx-control-in-tx',
        'Transactional migrations must not manage explicit BEGIN/COMMIT/ROLLBACK control blocks',
        s,
      );
    }

    // Rule: concurrent-requires-no-tx
    if (/^(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\s+CONCURRENTLY\b/i.test(s)) {
      if (!directives.noTransaction) {
        recordViolation(
          'concurrent-requires-no-tx',
          'CONCURRENTLY index operations require `-- imcodes:no-transaction` at the top of the migration file',
          s,
        );
      }
      continue;
    }

    // Rule: require-concurrent-index
    const createIdxMatch = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+)?ON\s+(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(s);
    if (createIdxMatch) {
      const targetTable = normalizeIdent(createIdxMatch[1]);
      if (!createdTablesInFile.has(targetTable)) {
        recordViolation(
          'require-concurrent-index',
          `CREATE INDEX on existing table "${createIdxMatch[1]}" must use CONCURRENTLY (with \`-- imcodes:no-transaction\`)`,
          s,
        );
      }
    }

    // Rule: forbid-destructive-ddl (DROP TABLE)
    if (/^DROP\s+TABLE\b/i.test(s)) {
      recordViolation(
        'forbid-destructive-ddl',
        'Destructive DDL (DROP TABLE) is blocked under zero-downtime Expand-Contract policy without `-- imcodes:allow-unsafe-ddl=forbid-destructive-ddl:<reason>`',
        s,
      );
      continue;
    }

    // Rules for ALTER TABLE
    const alterMatch = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s+([\s\S]+)$/i.exec(s);
    if (alterMatch) {
      const targetTable = normalizeIdent(alterMatch[1]);
      const actions = splitTopLevelCommas(alterMatch[2]);
      const tableCreatedHere = createdTablesInFile.has(targetTable);

      for (const rawAction of actions) {
        const action = rawAction.trim();
        if (!action) continue;

        if (
          /^DROP\s+(?:COLUMN\s+)?(?!CONSTRAINT\b)/i.test(action)
          || /^RENAME\s+(?:COLUMN\b|TO\b)/i.test(action)
          || /^ALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(action)
        ) {
          recordViolation(
            'forbid-destructive-ddl',
            `Destructive ALTER TABLE action on "${alterMatch[1]}" requires Expand-Contract or explicit \`-- imcodes:allow-unsafe-ddl=forbid-destructive-ddl:<reason>\``,
            action,
          );
        }

        if (
          !tableCreatedHere
          && /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i.test(action)
          && !/^ADD\s+CONSTRAINT\b/i.test(action)
          && /\bNOT\s+NULL\b/i.test(action)
          && !/\bDEFAULT\b/i.test(action)
          && !/\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\b/i.test(action)
        ) {
          recordViolation(
            'require-default-for-not-null',
            `ALTER TABLE "${alterMatch[1]}" ADD COLUMN ... NOT NULL must declare a DEFAULT (or backfill nullable column first before adding NOT NULL)`,
            action,
          );
        }
      }
    }
  }

  return { violations, exempted };
}

/**
 * Lint all migration files across one or more migration directories.
 * Enforces unique numeric prefixes across every file (preserving `100_` historical allowlist)
 * and zero-downtime DDL rules on migrations newer than `enforcedAfterNumber`.
 */
export async function lintMigrationFiles(targets: MigrationLintTarget[]): Promise<MigrationLintResult> {
  const violations: MigrationLintViolation[] = [];
  const exempted: MigrationLintExempted[] = [];
  let checkedFiles = 0;
  let enforcedFiles = 0;

  for (const target of targets) {
    const entries = await readdir(target.dir);
    const enforcedAfter = target.enforcedAfterNumber
      ?? (target.kind === 'public' ? PUBLIC_HISTORICAL_FREEZE_NUMBER : ENTERPRISE_HISTORICAL_FREEZE_NUMBER);

    if (target.kind === 'public') {
      const sqlFiles = sortMigrations(entries.filter((f) => f.endsWith('.sql') && !f.startsWith('._')));
      const byNum = new Map<number, string[]>();
      for (const file of sqlFiles) {
        if (!isMigrationFile(file)) {
          violations.push({
            file,
            rule: 'valid-filename-and-directives',
            message: `Invalid public migration filename "${file}" (expected NNN_name.sql)`,
          });
          continue;
        }
        const num = parsePublicMigrationNumber(file)!;
        const group = byNum.get(num) ?? [];
        group.push(file);
        byNum.set(num, group);
      }

      for (const [num, group] of byNum.entries()) {
        if (group.length <= 1) continue;
        if (num === 100 && group.every((f) => HISTORICAL_DUPLICATE_MIGRATION_ALLOWLIST.has(f))) continue;
        violations.push({
          file: group.join(', '),
          rule: 'unique-numeric-prefix',
          message: `Duplicate public migration numeric prefix ${num}: ${group.join(', ')}`,
        });
      }

      for (const file of sqlFiles.filter(isMigrationFile)) {
        checkedFiles += 1;
        const num = parsePublicMigrationNumber(file)!;
        const enforceZeroDowntime = num > enforcedAfter;
        if (enforceZeroDowntime) enforcedFiles += 1;
        const sql = await readFile(join(target.dir, file), 'utf-8');
        const res = lintMigrationSql(file, sql, { enforceZeroDowntime });
        violations.push(...res.violations);
        exempted.push(...res.exempted);
      }
    } else {
      const eeFiles = entries.filter((f) => f.endsWith('.sql') && !f.startsWith('._'));
      const byNum = new Map<number, string[]>();
      for (const file of eeFiles) {
        if (!isEnterpriseMigrationFile(file)) {
          violations.push({
            file,
            rule: 'valid-filename-and-directives',
            message: `Invalid enterprise migration filename "${file}" (expected ee_NNN_name.sql)`,
          });
          continue;
        }
        const num = parseEnterpriseMigrationNumber(file);
        if (num === null) {
          violations.push({
            file,
            rule: 'valid-filename-and-directives',
            message: `Invalid enterprise migration number "${file}": ee_000_* is reserved`,
          });
          continue;
        }
        const group = byNum.get(num) ?? [];
        group.push(file);
        byNum.set(num, group);
      }

      for (const [num, group] of byNum.entries()) {
        if (group.length > 1) {
          violations.push({
            file: group.join(', '),
            rule: 'unique-numeric-prefix',
            message: `Duplicate enterprise migration numeric prefix ${num}: ${group.join(', ')}`,
          });
        }
      }

      for (const file of eeFiles.filter((f) => isEnterpriseMigrationFile(f) && parseEnterpriseMigrationNumber(f) !== null)) {
        checkedFiles += 1;
        const num = parseEnterpriseMigrationNumber(file)!;
        const enforceZeroDowntime = num > enforcedAfter;
        if (enforceZeroDowntime) enforcedFiles += 1;
        const sql = await readFile(join(target.dir, file), 'utf-8');
        const res = lintMigrationSql(file, sql, { enforceZeroDowntime });
        violations.push(...res.violations);
        exempted.push(...res.exempted);
      }
    }
  }

  return { violations, exempted, checkedFiles, enforcedFiles };
}
