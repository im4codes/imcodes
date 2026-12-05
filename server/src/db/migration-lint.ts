/**
 * Static zero-downtime DDL linter for PostgreSQL migration files.
 *
 * Uses shared SQL tokenization (`splitSqlStatements`, `findTopLevelTransactionControlStatements`)
 * and shared prefix validation (`findDuplicateMigrationPrefixes`) so runtime runner
 * and CI lint enforce identical numbering, identifier case-folding, and safety semantics.
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  findDuplicateMigrationPrefixes,
  isEnterpriseMigrationFile,
  isMigrationFile,
  parseEnterpriseMigrationNumber,
  parseMigrationDirectives,
  parsePublicMigrationNumber,
  sortMigrations,
} from './migrate.js';
import {
  findTopLevelTransactionControlStatements,
  foldAsciiLower,
  lexSqlStatements,
  type SqlToken,
} from './sql-lexer.js';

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

function wordAt(tokens: SqlToken[], idx: number): string | null {
  const tok = tokens[idx];
  return tok?.kind === 'word' ? tok.upper : null;
}

function isIdentToken(tok: SqlToken | undefined): tok is Extract<SqlToken, { kind: 'word' | 'quoted' }> {
  return tok !== undefined && (tok.kind === 'word' || tok.kind === 'quoted');
}

function isPunct(tok: SqlToken | undefined, ch: string): boolean {
  return tok?.kind === 'punct' && tok.raw === ch;
}

/**
 * PostgreSQL folds ONLY ASCII unquoted identifiers (`A-Z` -> `a-z`) and preserves exact case
 * and non-ASCII characters inside double-quoted identifiers (`"Users"` !== `users`, while `Users` === `users`).
 * Returns `null` for quoted Unicode-escaped identifiers whose name could not be resolved reliably.
 */
function normalizeIdentToken(tok: Extract<SqlToken, { kind: 'word' | 'quoted' }>): string | null {
  return tok.kind === 'quoted' ? tok.value : foldAsciiLower(tok.raw);
}

interface ParsedTableIdentity {
  /** Collision-free canonical `[schema, table]` identity key, or `null` when indeterminate. */
  key: string | null;
  display: string;
  nextIdx: number;
}

function parseTableIdentity(tokens: SqlToken[], idx: number): ParsedTableIdentity | null {
  const first = tokens[idx];
  if (!isIdentToken(first)) return null;
  if (isPunct(tokens[idx + 1], '.') && isIdentToken(tokens[idx + 2])) {
    const second = tokens[idx + 2] as Extract<SqlToken, { kind: 'word' | 'quoted' }>;
    const schemaNorm = normalizeIdentToken(first);
    const tableNorm = normalizeIdentToken(second);
    return {
      key: schemaNorm !== null && tableNorm !== null ? JSON.stringify([schemaNorm, tableNorm]) : null,
      display: `${first.raw}.${second.raw}`,
      nextIdx: idx + 3,
    };
  }
  const tableNorm = normalizeIdentToken(first);
  return {
    key: tableNorm !== null ? JSON.stringify([null, tableNorm]) : null,
    display: first.raw,
    nextIdx: idx + 1,
  };
}

/**
 * Only unqualified `CREATE [UNLOGGED | TEMP | TEMPORARY] TABLE <name>` (WITHOUT `IF NOT EXISTS`)
 * guarantees the table is brand new inside this migration.
 */
function extractNewlyCreatedTableKey(tokens: SqlToken[]): string | null {
  if (wordAt(tokens, 0) !== 'CREATE') return null;
  let pos = 1;
  const mod = wordAt(tokens, pos);
  if (mod === 'UNLOGGED' || mod === 'TEMP' || mod === 'TEMPORARY') {
    pos += 1;
  }
  if (wordAt(tokens, pos) !== 'TABLE') return null;
  pos += 1;
  if (wordAt(tokens, pos) === 'IF' && wordAt(tokens, pos + 1) === 'NOT' && wordAt(tokens, pos + 2) === 'EXISTS') {
    return null;
  }
  return parseTableIdentity(tokens, pos)?.key ?? null;
}

function isConcurrentIndexOperation(tokens: SqlToken[]): boolean {
  if (wordAt(tokens, 0) === 'CREATE') {
    let pos = 1;
    if (wordAt(tokens, pos) === 'UNIQUE') pos += 1;
    return wordAt(tokens, pos) === 'INDEX' && wordAt(tokens, pos + 1) === 'CONCURRENTLY';
  }
  if (wordAt(tokens, 0) === 'DROP') {
    return wordAt(tokens, 1) === 'INDEX' && wordAt(tokens, 2) === 'CONCURRENTLY';
  }
  return false;
}

function extractNonConcurrentIndexTarget(tokens: SqlToken[]): ParsedTableIdentity | null {
  if (wordAt(tokens, 0) !== 'CREATE') return null;
  let pos = 1;
  if (wordAt(tokens, pos) === 'UNIQUE') pos += 1;
  if (wordAt(tokens, pos) !== 'INDEX') return null;
  pos += 1;
  if (wordAt(tokens, pos) === 'CONCURRENTLY') return null;
  if (wordAt(tokens, pos) === 'IF' && wordAt(tokens, pos + 1) === 'NOT' && wordAt(tokens, pos + 2) === 'EXISTS') {
    pos += 3;
  }
  // Index name is optional before `ON`; an unquoted `ON` begins the table target.
  if (wordAt(tokens, pos) !== 'ON') {
    if (!isIdentToken(tokens[pos])) return null;
    pos += 1;
  }
  if (wordAt(tokens, pos) !== 'ON') return null;
  pos += 1;
  if (wordAt(tokens, pos) === 'ONLY') pos += 1;
  return parseTableIdentity(tokens, pos);
}

/** Split ALTER TABLE action token lists at top-level commas (outside parentheses). */
function splitActionTokenGroups(tokens: SqlToken[]): SqlToken[][] {
  const groups: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.kind === 'punct') {
      if (tok.raw === '(') depth += 1;
      else if (tok.raw === ')' && depth > 0) depth -= 1;
      else if (tok.raw === ',' && depth === 0) {
        if (current.length > 0) groups.push(current);
        current = [];
        continue;
      }
    }
    current.push(tok);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function isDestructiveAlterAction(action: SqlToken[]): boolean {
  const first = wordAt(action, 0);
  if (first === 'DROP') {
    // DROP CONSTRAINT is safe under expand/contract; dropping a column (even named `"constraint"`) is not.
    return wordAt(action, 1) !== 'CONSTRAINT';
  }
  if (first === 'RENAME') {
    if (wordAt(action, 1) === 'TO') return true;
    if (wordAt(action, 1) === 'CONSTRAINT') return false;
    let pos = 1;
    if (wordAt(action, pos) === 'COLUMN') pos += 1;
    return isIdentToken(action[pos]) && wordAt(action, pos + 1) === 'TO' && isIdentToken(action[pos + 2]);
  }
  if (first === 'ALTER') {
    let pos = 1;
    if (wordAt(action, pos) === 'COLUMN') pos += 1;
    if (!isIdentToken(action[pos])) return false;
    pos += 1;
    return (
      wordAt(action, pos) === 'TYPE'
      || (wordAt(action, pos) === 'SET' && wordAt(action, pos + 1) === 'DATA' && wordAt(action, pos + 2) === 'TYPE')
    );
  }
  return false;
}

function skipBalancedParens(tokens: SqlToken[], idx: number): number {
  if (!isPunct(tokens[idx], '(')) return idx;
  let depth = 1;
  let pos = idx + 1;
  while (pos < tokens.length && depth > 0) {
    if (isPunct(tokens[pos], '(')) depth += 1;
    else if (isPunct(tokens[pos], ')')) depth -= 1;
    pos += 1;
  }
  return pos;
}

/**
 * Skip a complete PostgreSQL `REFERENCES reftable [ ( refcol [, ...] ) ]
 * [ MATCH FULL|PARTIAL|SIMPLE ] [ ON DELETE|UPDATE action [ ( col [, ...] ) ] ]...`
 * clause so `ON DELETE SET DEFAULT` / `ON UPDATE SET DEFAULT` is never mistaken for a column `DEFAULT`.
 */
function skipReferencesClause(action: SqlToken[], refIdx: number): number {
  let pos = refIdx + 1;
  if (isIdentToken(action[pos])) {
    pos += 1;
    if (isPunct(action[pos], '.') && isIdentToken(action[pos + 1])) {
      pos += 2;
    }
  }
  pos = skipBalancedParens(action, pos);

  while (pos < action.length) {
    const w = wordAt(action, pos);
    if (
      w === 'MATCH'
      && (wordAt(action, pos + 1) === 'FULL' || wordAt(action, pos + 1) === 'PARTIAL' || wordAt(action, pos + 1) === 'SIMPLE')
    ) {
      pos += 2;
      continue;
    }
    if (w === 'ON' && (wordAt(action, pos + 1) === 'DELETE' || wordAt(action, pos + 1) === 'UPDATE')) {
      pos += 2;
      const act = wordAt(action, pos);
      if (act === 'NO' && wordAt(action, pos + 1) === 'ACTION') {
        pos += 2;
      } else if (act === 'RESTRICT' || act === 'CASCADE') {
        pos += 1;
      } else if (act === 'SET' && (wordAt(action, pos + 1) === 'NULL' || wordAt(action, pos + 1) === 'DEFAULT')) {
        pos += 2;
        pos = skipBalancedParens(action, pos);
      }
      continue;
    }
    break;
  }

  return pos - 1;
}

function skipGeneratedClause(action: SqlToken[], genIdx: number): number {
  let pos = genIdx + 1;
  if (wordAt(action, pos) === 'ALWAYS') {
    pos += 1;
  } else if (wordAt(action, pos) === 'BY' && wordAt(action, pos + 1) === 'DEFAULT') {
    pos += 2;
  } else {
    return genIdx;
  }

  if (wordAt(action, pos) !== 'AS') {
    return pos - 1;
  }
  pos += 1;

  if (wordAt(action, pos) === 'IDENTITY') {
    pos += 1;
    pos = skipBalancedParens(action, pos);
  } else if (isPunct(action[pos], '(')) {
    pos = skipBalancedParens(action, pos);
    if (wordAt(action, pos) === 'STORED' || wordAt(action, pos) === 'VIRTUAL') {
      pos += 1;
    }
  }
  return pos - 1;
}

function isAddColumnNotNullWithoutDefault(action: SqlToken[]): boolean {
  if (wordAt(action, 0) !== 'ADD') return false;
  let pos = 1;
  const hasColumnKeyword = wordAt(action, pos) === 'COLUMN';
  if (hasColumnKeyword) {
    pos += 1;
  } else {
    // Table-level constraints (`ADD CONSTRAINT`, `ADD PRIMARY KEY`, `ADD CHECK`, etc.)
    // do not share ADD COLUMN's default/not-null rewrite semantics.
    const nextWord = wordAt(action, pos);
    if (
      nextWord === 'CONSTRAINT'
      || nextWord === 'UNIQUE'
      || nextWord === 'CHECK'
      || nextWord === 'EXCLUDE'
      || ((nextWord === 'PRIMARY' || nextWord === 'FOREIGN') && wordAt(action, pos + 1) === 'KEY')
    ) {
      return false;
    }
  }

  if (wordAt(action, pos) === 'IF' && wordAt(action, pos + 1) === 'NOT' && wordAt(action, pos + 2) === 'EXISTS') {
    pos += 3;
  }

  // Skip the `<column_name>` token so column names like `"default"` or `"not"`
  // are never mistaken for column-constraint keywords.
  if (!isIdentToken(action[pos])) return false;
  pos += 1;

  let depth = 0;
  let hasNotNull = false;
  let hasDefault = false;

  for (let i = pos; i < action.length; i += 1) {
    const tok = action[i];
    if (tok.kind === 'punct') {
      if (tok.raw === '(') depth += 1;
      else if (tok.raw === ')' && depth > 0) depth -= 1;
      continue;
    }
    if (depth !== 0 || tok.kind !== 'word') continue;

    if (tok.upper === 'CONSTRAINT') {
      i += 1;
      continue;
    }
    if (tok.upper === 'COLLATE') {
      i += 1;
      if (isPunct(action[i + 1], '.') && isIdentToken(action[i + 2])) {
        i += 2;
      }
      continue;
    }
    if (tok.upper === 'REFERENCES') {
      i = skipReferencesClause(action, i);
      continue;
    }
    if (tok.upper === 'GENERATED') {
      // Skip `GENERATED [ALWAYS | BY DEFAULT] AS ...` so `BY DEFAULT` is never treated as a
      // column DEFAULT and STORED/IDENTITY NOT NULL columns on existing tables remain gated.
      i = skipGeneratedClause(action, i);
      continue;
    }
    if (tok.upper === 'NOT' && wordAt(action, i + 1) === 'NULL') {
      hasNotNull = true;
      i += 1;
      continue;
    }
    if (tok.upper === 'DEFAULT') {
      hasDefault = true;
    }
  }

  return hasNotNull && !hasDefault;
}

function formatTokenList(tokens: SqlToken[]): string {
  return tokens
    .map((t) => (t.kind === 'string' ? "''" : t.kind === 'dollar' ? '$$' : t.raw))
    .join(' ');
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

  // Top-level transaction control is always rejected in enforced migrations (and blocked at runtime too).
  for (const txStmt of findTopLevelTransactionControlStatements(sql)) {
    recordViolation(
      'no-tx-control-in-tx',
      'Migrations must not contain outer BEGIN/START TRANSACTION/COMMIT/END/ROLLBACK/ABORT blocks',
      txStmt,
    );
  }

  const { statements, lexicalIssues } = lexSqlStatements(sql);
  for (const issue of lexicalIssues) {
    recordViolation(
      'valid-filename-and-directives',
      `${issue}; rewrite using standard SQL syntax or document explicitly with \`-- imcodes:allow-unsafe-ddl=valid-filename-and-directives:<reason>\``,
    );
  }
  const createdTablesInFile = new Set<string>();

  for (const stmt of statements) {
    const tokens = stmt.tokens;
    const s = stmt.stripped.replace(/\s+/g, ' ').trim();

    const createdKey = extractNewlyCreatedTableKey(tokens);
    if (createdKey) {
      createdTablesInFile.add(createdKey);
    }

    // Rule: concurrent-requires-no-tx
    if (isConcurrentIndexOperation(tokens)) {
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
    const idxTarget = extractNonConcurrentIndexTarget(tokens);
    if (idxTarget) {
      if (idxTarget.key === null || !createdTablesInFile.has(idxTarget.key)) {
        recordViolation(
          'require-concurrent-index',
          `CREATE INDEX on existing table "${idxTarget.display}" must use CONCURRENTLY (with \`-- imcodes:no-transaction\`)`,
          s,
        );
      }
    }

    // Rule: forbid-destructive-ddl (DROP TABLE)
    if (wordAt(tokens, 0) === 'DROP' && wordAt(tokens, 1) === 'TABLE') {
      recordViolation(
        'forbid-destructive-ddl',
        'Destructive DDL (DROP TABLE) is blocked under zero-downtime Expand-Contract policy without `-- imcodes:allow-unsafe-ddl=forbid-destructive-ddl:<reason>`',
        s,
      );
      continue;
    }

    // Rules for ALTER TABLE (supports IF EXISTS, ONLY, qualified/quoted names, inheritance `*`)
    if (wordAt(tokens, 0) === 'ALTER' && wordAt(tokens, 1) === 'TABLE') {
      let pos = 2;
      if (wordAt(tokens, pos) === 'IF' && wordAt(tokens, pos + 1) === 'EXISTS') pos += 2;
      if (wordAt(tokens, pos) === 'ONLY') pos += 1;
      const targetTable = parseTableIdentity(tokens, pos);
      if (targetTable) {
        pos = targetTable.nextIdx;
        if (isPunct(tokens[pos], '*')) pos += 1;
        const actions = splitActionTokenGroups(tokens.slice(pos));
        const tableCreatedHere = targetTable.key !== null && createdTablesInFile.has(targetTable.key);

        for (const actionTokens of actions) {
          const actionText = formatTokenList(actionTokens);
          if (isDestructiveAlterAction(actionTokens)) {
            recordViolation(
              'forbid-destructive-ddl',
              `Destructive ALTER TABLE action on "${targetTable.display}" requires Expand-Contract or explicit \`-- imcodes:allow-unsafe-ddl=forbid-destructive-ddl:<reason>\``,
              actionText,
            );
          }
          if (!tableCreatedHere && isAddColumnNotNullWithoutDefault(actionTokens)) {
            recordViolation(
              'require-default-for-not-null',
              `ALTER TABLE "${targetTable.display}" ADD COLUMN ... NOT NULL must declare a DEFAULT (or backfill nullable column first before adding NOT NULL)`,
              actionText,
            );
          }
        }
      }
    }
  }

  return { violations, exempted };
}

/**
 * Lint all migration files across one or more migration directories.
 * Aggregates numeric prefixes across all dirs per namespace (`public` vs `enterprise`),
 * rejects `000_*` / `ee_000_*` consistently with `discoverMigrations`, and enforces
 * zero-downtime DDL rules on migrations newer than `enforcedAfterNumber`.
 */
export async function lintMigrationFiles(targets: MigrationLintTarget[]): Promise<MigrationLintResult> {
  const violations: MigrationLintViolation[] = [];
  const exempted: MigrationLintExempted[] = [];
  let checkedFiles = 0;
  let enforcedFiles = 0;

  const publicFilesAll: string[] = [];
  const enterpriseFilesAll: string[] = [];

  for (const target of targets) {
    const entries = await readdir(target.dir);
    const enforcedAfter = target.enforcedAfterNumber
      ?? (target.kind === 'public' ? PUBLIC_HISTORICAL_FREEZE_NUMBER : ENTERPRISE_HISTORICAL_FREEZE_NUMBER);

    if (target.kind === 'public') {
      const sqlFiles = sortMigrations(entries.filter((f) => f.endsWith('.sql') && !f.startsWith('._')));
      for (const file of sqlFiles) {
        if (!isMigrationFile(file)) {
          violations.push({
            file,
            rule: 'valid-filename-and-directives',
            message: `Invalid public migration filename "${file}" (expected NNN_name.sql)`,
          });
          continue;
        }
        const num = parsePublicMigrationNumber(file);
        if (num === null) {
          violations.push({
            file,
            rule: 'valid-filename-and-directives',
            message: `Invalid public migration number "${file}": 000_* is reserved; public migrations must start at 001`,
          });
          continue;
        }
        publicFilesAll.push(file);
        checkedFiles += 1;
        const enforceZeroDowntime = num > enforcedAfter;
        if (enforceZeroDowntime) enforcedFiles += 1;
        const sql = await readFile(join(target.dir, file), 'utf-8');
        const res = lintMigrationSql(file, sql, { enforceZeroDowntime });
        violations.push(...res.violations);
        exempted.push(...res.exempted);
      }
    } else {
      const eeFiles = entries.filter((f) => f.endsWith('.sql') && !f.startsWith('._'));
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
            message: `Invalid enterprise migration number "${file}": ee_000_* is reserved; enterprise migrations must start at ee_001`,
          });
          continue;
        }
        enterpriseFilesAll.push(file);
        checkedFiles += 1;
        const enforceZeroDowntime = num > enforcedAfter;
        if (enforceZeroDowntime) enforcedFiles += 1;
        const sql = await readFile(join(target.dir, file), 'utf-8');
        const res = lintMigrationSql(file, sql, { enforceZeroDowntime });
        violations.push(...res.violations);
        exempted.push(...res.exempted);
      }
    }
  }

  for (const dup of findDuplicateMigrationPrefixes('public', publicFilesAll)) {
    violations.push({
      file: dup.files.join(', '),
      rule: 'unique-numeric-prefix',
      message: `Duplicate public migration numeric prefix ${dup.prefixNumber}: ${dup.files.join(', ')}`,
    });
  }
  for (const dup of findDuplicateMigrationPrefixes('enterprise', enterpriseFilesAll)) {
    violations.push({
      file: dup.files.join(', '),
      rule: 'unique-numeric-prefix',
      message: `Duplicate enterprise migration numeric prefix ${dup.prefixNumber}: ${dup.files.join(', ')}`,
    });
  }

  return { violations, exempted, checkedFiles, enforcedFiles };
}
