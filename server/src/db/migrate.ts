/**
 * Hardened PostgreSQL migration runner.
 * Tracks applied migrations in `_migrations` with SHA-256 checksums,
 * per-file isolated transactions, opt-out non-transactional execution
 * (`-- imcodes:no-transaction` for CONCURRENTLY DDL), timeout GUCs,
 * dirty-state fail-closed blocking, and explicit recovery.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from './client.js';
import { splitSqlStatements } from './sql-lexer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PUBLIC_MIGRATIONS_DIR = existsSync(join(__dirname, 'migrations'))
  ? join(__dirname, 'migrations')
  : resolve(__dirname, '../../../../src/db/migrations');

const ADVISORY_LOCK_KEY_EXPR = "hashtextextended('imcodes:_migrations', 0)";
export const MIGRATIONS_ADVISORY_LOCK_SQL =
  `SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY_EXPR})`;
export const MIGRATIONS_ADVISORY_SHARED_LOCK_SQL =
  `SELECT pg_advisory_xact_lock_shared(${ADVISORY_LOCK_KEY_EXPR})`;
export const MIGRATIONS_SESSION_ADVISORY_LOCK_SQL =
  `SELECT pg_advisory_lock(${ADVISORY_LOCK_KEY_EXPR})`;
export const MIGRATIONS_SESSION_ADVISORY_UNLOCK_SQL =
  `SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY_EXPR})`;
export const MIGRATIONS_SESSION_ADVISORY_SHARED_LOCK_SQL =
  `SELECT pg_advisory_lock_shared(${ADVISORY_LOCK_KEY_EXPR})`;
export const MIGRATIONS_SESSION_ADVISORY_SHARED_UNLOCK_SQL =
  `SELECT pg_advisory_unlock_shared(${ADVISORY_LOCK_KEY_EXPR})`;

export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 5_000;
export const MIN_MIGRATION_LOCK_TIMEOUT_MS = 100;
export const MAX_MIGRATION_LOCK_TIMEOUT_MS = 600_000;

export const DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS = 300_000;
export const MIN_MIGRATION_STATEMENT_TIMEOUT_MS = 1_000;
export const MAX_MIGRATION_STATEMENT_TIMEOUT_MS = 3_600_000;

/**
 * Historical already-shipped migrations that share numeric prefix `100`.
 * Any new duplicate numeric prefix in public or enterprise migrations is forbidden.
 */
export const HISTORICAL_DUPLICATE_MIGRATION_ALLOWLIST = new Set<string>([
  '100_machine_execute_grant_and_audit.sql',
  '100_user_sessions_valid_after.sql',
]);

export type MigrationStatus = 'running' | 'applied' | 'failed';

export interface RunMigrationsOptions {
  extraDirs?: string[];
  requireEnterpriseMigrations?: boolean;
  /** Override public migrations dir (for isolated tests). */
  publicDir?: string;
  /** Recorded in `_migrations.applied_by` when executing migrations. */
  appliedBy?: string;
  /** Suppress `[migrate] ...` console progress logs (useful for `--json` CLI output). */
  quiet?: boolean;
}

export interface MigrationDirectives {
  noTransaction: boolean;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  allowUnsafeDdl: Array<{ rule: string; reason: string }>;
}

export interface MigrationRecordRow {
  name: string;
  applied_at: number;
  checksum?: string | null;
  status?: MigrationStatus;
  execution_ms?: number | null;
  applied_by?: string | null;
  error_message?: string | null;
}

export interface MigrationEntryStatus {
  name: string;
  source: 'public' | 'enterprise';
  dir: string;
  checksum: string;
  directives: MigrationDirectives;
  status: 'pending' | MigrationStatus;
  appliedAt: number | null;
  executionMs: number | null;
  appliedBy: string | null;
  errorMessage: string | null;
  dbChecksum: string | null;
  drifted: boolean;
}

export interface MigrationInspectionResult {
  tableExists: boolean;
  entries: MigrationEntryStatus[];
  applied: MigrationEntryStatus[];
  pending: MigrationEntryStatus[];
  dirty: MigrationEntryStatus[];
  drifted: MigrationEntryStatus[];
}

export interface RunMigrationsResult {
  applied: string[];
  backfilledChecksums: string[];
  totalDiscovered: number;
}

export class DuplicateMigrationPrefixError extends Error {
  readonly code = 'DUPLICATE_MIGRATION_PREFIX';
  constructor(
    public readonly scope: 'public' | 'enterprise',
    public readonly prefixNumber: number,
    public readonly files: string[],
  ) {
    super(
      `[migrate] Duplicate ${scope} migration numeric prefix ${prefixNumber}: ${files.join(', ')}`,
    );
    this.name = 'DuplicateMigrationPrefixError';
  }
}

export class MigrationDirectiveError extends Error {
  readonly code = 'INVALID_MIGRATION_DIRECTIVE';
  constructor(message: string) {
    super(message);
    this.name = 'MigrationDirectiveError';
  }
}

export class MigrationDirtyStateError extends Error {
  readonly code = 'MIGRATION_DIRTY_STATE';
  constructor(public readonly dirtyMigrations: Array<{ name: string; status: string; errorMessage: string | null }>) {
    const details = dirtyMigrations
      .map((m) => `${m.name} (status=${m.status}${m.errorMessage ? `: ${m.errorMessage}` : ''})`)
      .join('; ');
    const fixHint = dirtyMigrations[0]
      ? `Inspect database state and recover explicitly with \`npm --prefix server run migrate -- mark-resolved ${dirtyMigrations[0].name}\` (only after verifying DDL state).`
      : '';
    super(`[migrate] Refusing to proceed while _migrations contains dirty entries: ${details}. ${fixHint}`);
    this.name = 'MigrationDirtyStateError';
  }
}

export class MigrationChecksumMismatchError extends Error {
  readonly code = 'MIGRATION_CHECKSUM_MISMATCH';
  constructor(
    public readonly mismatches: Array<{ name: string; expectedChecksum: string; actualChecksum: string }>,
  ) {
    const details = mismatches
      .map((m) => `${m.name} (db=${m.expectedChecksum.slice(0, 12)}..., disk=${m.actualChecksum.slice(0, 12)}...)`)
      .join('; ');
    super(`[migrate] Refusing to proceed due to migration checksum drift: ${details}`);
    this.name = 'MigrationChecksumMismatchError';
  }
}

export class MigrationPendingError extends Error {
  readonly code = 'MIGRATIONS_PENDING';
  constructor(public readonly pendingMigrations: string[]) {
    super(
      `[migrate] Database schema is out of date (${pendingMigrations.length} pending migration(s)): ${pendingMigrations.join(', ')}`,
    );
    this.name = 'MigrationPendingError';
  }
}

/** Normalize CRLF line endings before hashing so Windows/macOS/Linux produce identical checksums. */
export function computeMigrationChecksum(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/**
 * Sort migration filenames by their numeric prefix, breaking ties deterministically.
 */
export function sortMigrations(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const numA = parseInt(a, 10);
    const numB = parseInt(b, 10);
    if (!isNaN(numA) && !isNaN(numB) && numA !== numB) return numA - numB;
    return a.localeCompare(b);
  });
}

/** Only canonical migration names may execute; ignore archive metadata/dotfiles. */
export function isMigrationFile(file: string): boolean {
  return /^\d{3}_[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/.test(file);
}

/** Canonical enterprise migration filename: `ee_001_name.sql`. */
export function isEnterpriseMigrationFile(file: string): boolean {
  return /^ee_\d{3}_[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/.test(file);
}

export function parsePublicMigrationNumber(file: string): number | null {
  const match = /^(\d{3,})_[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/.exec(file);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) && num >= 1 ? num : null;
}

export function parseEnterpriseMigrationNumber(file: string): number | null {
  const match = /^ee_(\d{3,})_[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/.exec(file);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) && num >= 1 ? num : null;
}

function sortEnterpriseMigrations<T extends { file: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const numA = parseEnterpriseMigrationNumber(a.file);
    const numB = parseEnterpriseMigrationNumber(b.file);
    if (numA !== null && numB !== null && numA !== numB) return numA - numB;
    return a.file.localeCompare(b.file);
  });
}

function parseTimeoutDurationMs(
  raw: string,
  minMs: number,
  maxMs: number,
  directiveName: string,
  file: string,
): number {
  const match = /^(\d+)(ms|s|m)?$/i.exec(raw.trim());
  if (!match) {
    throw new MigrationDirectiveError(
      `[migrate] Invalid ${directiveName}="${raw}" in "${file}" (expected integer ms, s, or m)`,
    );
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = (match[2] ?? 'ms').toLowerCase();
  const multiplier = unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1;
  const ms = amount * multiplier;
  if (!Number.isFinite(ms) || ms < minMs || ms > maxMs) {
    throw new MigrationDirectiveError(
      `[migrate] Out-of-bounds ${directiveName}=${ms}ms in "${file}" (allowed ${minMs}..${maxMs}ms)`,
    );
  }
  return ms;
}

/**
 * Scan only leading header comments before the first SQL token to extract
 * `-- imcodes:*` execution and lint-exemption directives.
 */
export function parseMigrationDirectives(sql: string, file = '<unknown>'): MigrationDirectives {
  const directives: MigrationDirectives = {
    noTransaction: false,
    lockTimeoutMs: DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
    statementTimeoutMs: DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
    allowUnsafeDdl: [],
  };

  const lines = sql.split(/\r?\n/);
  let inBlockComment = false;

  const inspectDirectiveText = (commentBody: string) => {
    const trimmed = commentBody.trim();
    if (!trimmed.startsWith('imcodes:')) return;
    const spec = trimmed.slice('imcodes:'.length).trim();
    if (spec === 'no-transaction') {
      directives.noTransaction = true;
      return;
    }
    if (spec.startsWith('lock-timeout=')) {
      directives.lockTimeoutMs = parseTimeoutDurationMs(
        spec.slice('lock-timeout='.length),
        MIN_MIGRATION_LOCK_TIMEOUT_MS,
        MAX_MIGRATION_LOCK_TIMEOUT_MS,
        'lock-timeout',
        file,
      );
      return;
    }
    if (spec.startsWith('statement-timeout=')) {
      directives.statementTimeoutMs = parseTimeoutDurationMs(
        spec.slice('statement-timeout='.length),
        MIN_MIGRATION_STATEMENT_TIMEOUT_MS,
        MAX_MIGRATION_STATEMENT_TIMEOUT_MS,
        'statement-timeout',
        file,
      );
      return;
    }
    if (spec.startsWith('allow-unsafe-ddl=')) {
      const rest = spec.slice('allow-unsafe-ddl='.length).trim();
      const colonIdx = rest.indexOf(':');
      if (colonIdx <= 0 || rest.slice(colonIdx + 1).trim().length === 0) {
        throw new MigrationDirectiveError(
          `[migrate] Malformed allow-unsafe-ddl directive in "${file}": expected "-- imcodes:allow-unsafe-ddl=<rule>:<reason>"`,
        );
      }
      directives.allowUnsafeDdl.push({
        rule: rest.slice(0, colonIdx).trim(),
        reason: rest.slice(colonIdx + 1).trim(),
      });
    }
  };

  for (const line of lines) {
    let cursor = 0;
    let stopHeaderScan = false;
    while (cursor < line.length) {
      if (inBlockComment) {
        const closeIdx = line.indexOf('*/', cursor);
        if (closeIdx < 0) {
          inspectDirectiveText(line.slice(cursor));
          cursor = line.length;
        } else {
          inspectDirectiveText(line.slice(cursor, closeIdx));
          inBlockComment = false;
          cursor = closeIdx + 2;
        }
        continue;
      }
      while (cursor < line.length && /\s/.test(line[cursor])) cursor += 1;
      if (cursor >= line.length) break;
      if (line.startsWith('--', cursor)) {
        inspectDirectiveText(line.slice(cursor + 2));
        break;
      }
      if (line.startsWith('/*', cursor)) {
        inBlockComment = true;
        cursor += 2;
        continue;
      }
      stopHeaderScan = true;
      break;
    }
    if (stopHeaderScan) break;
  }

  return directives;
}

export interface DiscoveredMigration {
  file: string;
  dir: string;
  source: 'public' | 'enterprise';
  sql: string;
  checksum: string;
  directives: MigrationDirectives;
}

function assertNoDuplicatePublicPrefixes(files: string[]): void {
  const byNum = new Map<number, string[]>();
  for (const file of files) {
    const num = parsePublicMigrationNumber(file);
    if (num === null) continue;
    const list = byNum.get(num) ?? [];
    list.push(file);
    byNum.set(num, list);
  }
  for (const [num, group] of byNum.entries()) {
    if (group.length <= 1) continue;
    if (num === 100 && group.every((f) => HISTORICAL_DUPLICATE_MIGRATION_ALLOWLIST.has(f))) {
      continue;
    }
    throw new DuplicateMigrationPrefixError('public', num, sortMigrations(group));
  }
}

function assertNoDuplicateEnterprisePrefixes(files: string[]): void {
  const byNum = new Map<number, string[]>();
  for (const file of files) {
    const num = parseEnterpriseMigrationNumber(file);
    if (num === null) continue;
    const list = byNum.get(num) ?? [];
    list.push(file);
    byNum.set(num, list);
  }
  for (const [num, group] of byNum.entries()) {
    if (group.length > 1) {
      throw new DuplicateMigrationPrefixError('enterprise', num, group.sort((a, b) => a.localeCompare(b)));
    }
  }
}

export async function discoverMigrations(options?: RunMigrationsOptions): Promise<DiscoveredMigration[]> {
  const publicDir = options?.publicDir ?? PUBLIC_MIGRATIONS_DIR;
  const extraDirs = (options?.extraDirs ?? []).map((dir) => dir.trim()).filter(Boolean);
  const seenFiles = new Map<string, string>();

  const publicFiles = sortMigrations((await readdir(publicDir)).filter(isMigrationFile));
  assertNoDuplicatePublicPrefixes(publicFiles);
  for (const file of publicFiles) {
    seenFiles.set(file, publicDir);
  }

  const enterpriseMeta: Array<{ file: string; dir: string }> = [];
  for (const dir of extraDirs) {
    let dirStat;
    try {
      dirStat = await stat(dir);
    } catch (err) {
      throw new Error(
        `[migrate] Enterprise migrations directory unavailable "${dir}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`[migrate] Enterprise migrations path is not a directory: "${dir}"`);
    }

    const entries = await readdir(dir);
    const dirEntries: Array<{ file: string; dir: string }> = [];
    for (const file of entries) {
      if (!isEnterpriseMigrationFile(file)) continue;
      if (parseEnterpriseMigrationNumber(file) === null) {
        throw new Error(
          `[migrate] Invalid enterprise migration number "${file}" in "${dir}": ee_000_* is reserved; enterprise migrations must start at ee_001`,
        );
      }
      if (seenFiles.has(file)) {
        throw new Error(
          `[migrate] Duplicate migration filename "${file}" found in "${dir}" and "${seenFiles.get(file)}"`,
        );
      }
      seenFiles.set(file, dir);
      dirEntries.push({ file, dir });
    }
    if (options?.requireEnterpriseMigrations && dirEntries.length === 0) {
      throw new Error(
        `[migrate] No ee_NNN_*.sql migrations found in configured enterprise migrations dir: "${dir}"`,
      );
    }
    enterpriseMeta.push(...dirEntries);
  }

  if (options?.requireEnterpriseMigrations && extraDirs.length === 0) {
    throw new Error(
      '[migrate] No ee_NNN_*.sql migrations directories configured when requireEnterpriseMigrations=true',
    );
  }

  const sortedEnterprise = sortEnterpriseMigrations(enterpriseMeta);
  assertNoDuplicateEnterprisePrefixes(sortedEnterprise.map((e) => e.file));

  const orderedMeta: Array<{ file: string; dir: string; source: 'public' | 'enterprise' }> = [
    ...publicFiles.map((file) => ({ file, dir: publicDir, source: 'public' as const })),
    ...sortedEnterprise.map((e) => ({ ...e, source: 'enterprise' as const })),
  ];

  const discovered: DiscoveredMigration[] = [];
  for (const item of orderedMeta) {
    const sql = await readFile(join(item.dir, item.file), 'utf-8');
    discovered.push({
      file: item.file,
      dir: item.dir,
      source: item.source,
      sql,
      checksum: computeMigrationChecksum(sql),
      directives: parseMigrationDirectives(sql, item.file),
    });
  }
  return discovered;
}

const ENSURE_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _migrations (
    name          TEXT PRIMARY KEY,
    applied_at    BIGINT NOT NULL,
    checksum      TEXT,
    status        TEXT NOT NULL DEFAULT 'applied',
    execution_ms  INTEGER,
    applied_by    TEXT,
    error_message TEXT
  );
  ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS checksum TEXT;
  ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'applied';
  ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS execution_ms INTEGER;
  ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS applied_by TEXT;
  ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS error_message TEXT;
`;

function supportsPooledConnection(db: Database): boolean {
  return typeof (db as Partial<Database>).withConnection === 'function'
    && typeof (db as Partial<Database>).hasPool === 'function'
    && db.hasPool();
}

async function withMigrationsSessionLock<T>(
  db: Database,
  mode: 'exclusive' | 'shared',
  fn: (conn: Database) => Promise<T>,
): Promise<T> {
  if (!supportsPooledConnection(db)) {
    return db.transaction(async (tx) => {
      await tx.queryOne(mode === 'exclusive' ? MIGRATIONS_ADVISORY_LOCK_SQL : MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
      return fn(tx);
    });
  }
  const lockSql = mode === 'exclusive'
    ? MIGRATIONS_SESSION_ADVISORY_LOCK_SQL
    : MIGRATIONS_SESSION_ADVISORY_SHARED_LOCK_SQL;
  const unlockSql = mode === 'exclusive'
    ? MIGRATIONS_SESSION_ADVISORY_UNLOCK_SQL
    : MIGRATIONS_SESSION_ADVISORY_SHARED_UNLOCK_SQL;
  return db.withConnection(async (conn) => {
    await conn.queryOne(lockSql);
    try {
      return await fn(conn);
    } finally {
      await conn.queryOne(unlockSql);
    }
  }, { destroyOnError: true });
}

async function readMigrationRowsReadOnly(conn: Database): Promise<{
  tableExists: boolean;
  hasChecksumCol: boolean;
  rows: MigrationRecordRow[];
}> {
  if (typeof conn.queryOne === 'function') {
    const reg = await conn.queryOne<{ rel: string | null }>("SELECT to_regclass('_migrations') AS rel");
    if (reg && 'rel' in reg && reg.rel === null) {
      return { tableExists: false, hasChecksumCol: false, rows: [] };
    }
  }

  // Detect columns on real PG so read-only inspection works cleanly on legacy 2-column tables too.
  let selectCols = 'name, applied_at, checksum, status, execution_ms, applied_by, error_message';
  let hasChecksumCol = true;
  const colRows = await conn.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '_migrations'`,
  );
  if (colRows.length > 0) {
    const available = new Set(colRows.map((c) => c.column_name));
    hasChecksumCol = available.has('checksum');
    const wanted = ['name', 'applied_at', 'checksum', 'status', 'execution_ms', 'applied_by', 'error_message'];
    selectCols = wanted.filter((col) => available.has(col)).join(', ');
  }

  const rows = await conn.query<MigrationRecordRow>(`SELECT ${selectCols} FROM _migrations ORDER BY name`);
  return { tableExists: true, hasChecksumCol, rows };
}

function buildInspectionReport(
  discovered: DiscoveredMigration[],
  tableExists: boolean,
  rows: MigrationRecordRow[],
): MigrationInspectionResult {
  const byName = new Map<string, MigrationRecordRow>();
  for (const row of rows) {
    byName.set(row.name, row);
  }

  const entries: MigrationEntryStatus[] = [];
  const seenNames = new Set<string>();

  for (const mig of discovered) {
    seenNames.add(mig.file);
    const row = byName.get(mig.file);
    const status: MigrationEntryStatus['status'] = row ? (row.status ?? 'applied') : 'pending';
    const dbChecksum = row?.checksum ?? null;
    const drifted = Boolean(row && status === 'applied' && dbChecksum && dbChecksum !== mig.checksum);
    entries.push({
      name: mig.file,
      source: mig.source,
      dir: mig.dir,
      checksum: mig.checksum,
      directives: mig.directives,
      status,
      appliedAt: row?.applied_at ?? null,
      executionMs: row?.execution_ms ?? null,
      appliedBy: row?.applied_by ?? null,
      errorMessage: row?.error_message ?? null,
      dbChecksum,
      drifted,
    });
  }

  // Preserve orphan DB rows in dirty checks if they have a non-applied status.
  for (const row of rows) {
    if (seenNames.has(row.name)) continue;
    const status: MigrationEntryStatus['status'] = row.status ?? 'applied';
    if (status !== 'applied') {
      entries.push({
        name: row.name,
        source: isEnterpriseMigrationFile(row.name) ? 'enterprise' : 'public',
        dir: '',
        checksum: row.checksum ?? '',
        directives: parseMigrationDirectives('', row.name),
        status,
        appliedAt: row.applied_at ?? null,
        executionMs: row.execution_ms ?? null,
        appliedBy: row.applied_by ?? null,
        errorMessage: row.error_message ?? null,
        dbChecksum: row.checksum ?? null,
        drifted: false,
      });
    }
  }

  return {
    tableExists,
    entries,
    applied: entries.filter((e) => e.status === 'applied'),
    pending: entries.filter((e) => e.status === 'pending'),
    dirty: entries.filter((e) => e.status === 'running' || e.status === 'failed'),
    drifted: entries.filter((e) => e.drifted),
  };
}

function assertCleanInspection(report: MigrationInspectionResult): void {
  if (report.dirty.length > 0) {
    throw new MigrationDirtyStateError(
      report.dirty.map((d) => ({
        name: d.name,
        status: d.status,
        errorMessage: d.errorMessage,
      })),
    );
  }
  if (report.drifted.length > 0) {
    throw new MigrationChecksumMismatchError(
      report.drifted.map((d) => ({
        name: d.name,
        expectedChecksum: d.dbChecksum!,
        actualChecksum: d.checksum,
      })),
    );
  }
}

/**
 * Inspect migrations (applied, pending, dirty, drifted) read-only without mutating schema or data.
 */
export async function inspectMigrations(
  db: Database,
  options?: RunMigrationsOptions,
): Promise<MigrationInspectionResult> {
  const discovered = await discoverMigrations(options);
  return withMigrationsSessionLock(db, 'shared', async (conn) => {
    const { tableExists, rows } = await readMigrationRowsReadOnly(conn);
    return buildInspectionReport(discovered, tableExists, rows);
  });
}

/**
 * Fail-closed read-only check verifying zero dirty entries, zero checksum drift,
 * and zero pending migrations (used when `IMCODES_AUTO_MIGRATE=false` and `migrate verify`).
 */
export async function verifyMigrationsUpToDate(
  db: Database,
  options?: RunMigrationsOptions,
): Promise<{ appliedCount: number }> {
  const report = await inspectMigrations(db, options);
  assertCleanInspection(report);
  if (report.pending.length > 0) {
    throw new MigrationPendingError(report.pending.map((p) => p.name));
  }
  return { appliedCount: report.applied.length };
}

/**
 * Explicitly recover a dirty (`failed` or `running`) non-transactional migration entry after an
 * operator verifies/repairs database DDL state, storing the current file's SHA-256 checksum.
 */
export async function markMigrationResolved(
  db: Database,
  name: string,
  options?: RunMigrationsOptions,
): Promise<{ name: string; checksum: string }> {
  const discovered = await discoverMigrations(options);
  const target = discovered.find((d) => d.file === name);
  if (!target) {
    throw new Error(`[migrate] Unknown migration "${name}": not found in configured migration directories`);
  }
  const actor = options?.appliedBy ?? process.env.IMCODES_MIGRATION_ACTOR ?? 'manual:mark-resolved';

  return withMigrationsSessionLock(db, 'exclusive', async (conn) => {
    await conn.exec(ENSURE_MIGRATIONS_TABLE_SQL);
    const existing = await conn.queryOne<MigrationRecordRow>(
      'SELECT name, applied_at, checksum, status FROM _migrations WHERE name = $1',
      [name],
    );
    if (!existing) {
      throw new Error(`[migrate] Cannot mark "${name}" resolved: no row exists in _migrations`);
    }
    const status = existing.status ?? 'applied';
    if (status === 'applied') {
      throw new Error(`[migrate] Migration "${name}" is already marked applied`);
    }
    await conn.execute(
      `UPDATE _migrations
       SET status = 'applied',
           checksum = $2,
           applied_at = $3,
           applied_by = $4,
           error_message = NULL
       WHERE name = $1`,
      [name, target.checksum, Date.now(), actor],
    );
    return { name, checksum: target.checksum };
  });
}

async function applyMigrationTransactional(
  conn: Database,
  mig: DiscoveredMigration,
  actor: string | null,
  useLocalTimeoutConfig: boolean,
): Promise<number> {
  const startMs = Date.now();
  await conn.transaction(async (tx) => {
    if (useLocalTimeoutConfig) {
      await tx.queryOne(
        "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
        [`${mig.directives.lockTimeoutMs}ms`, `${mig.directives.statementTimeoutMs}ms`],
      );
    }
    await tx.exec(mig.sql);
    const executionMs = Math.max(0, Date.now() - startMs);
    await tx.execute(
      `INSERT INTO _migrations (name, applied_at, checksum, status, execution_ms, applied_by, error_message)
       VALUES ($1, $2, $3, 'applied', $4, $5, NULL)
       ON CONFLICT (name) DO UPDATE SET
         applied_at = EXCLUDED.applied_at,
         checksum = EXCLUDED.checksum,
         status = 'applied',
         execution_ms = EXCLUDED.execution_ms,
         applied_by = EXCLUDED.applied_by,
         error_message = NULL`,
      [mig.file, Date.now(), mig.checksum, executionMs, actor],
    );
  });
  return Math.max(0, Date.now() - startMs);
}

async function applyMigrationNonTransactional(
  conn: Database,
  mig: DiscoveredMigration,
  actor: string | null,
): Promise<number> {
  const startMs = Date.now();
  await conn.execute(
    `INSERT INTO _migrations (name, applied_at, checksum, status, execution_ms, applied_by, error_message)
     VALUES ($1, $2, $3, 'running', NULL, $4, NULL)
     ON CONFLICT (name) DO UPDATE SET
       applied_at = EXCLUDED.applied_at,
       checksum = EXCLUDED.checksum,
       status = 'running',
       execution_ms = NULL,
       applied_by = EXCLUDED.applied_by,
       error_message = NULL`,
    [mig.file, startMs, mig.checksum, actor],
  );

  const prev = await conn.queryOne<{ lock_timeout: string; statement_timeout: string }>(
    "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout",
  );

  try {
    await conn.queryOne(
      "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)",
      [`${mig.directives.lockTimeoutMs}ms`, `${mig.directives.statementTimeoutMs}ms`],
    );
    // Execute each top-level statement individually because PostgreSQL Simple Query wraps
    // multi-statement strings (`a; b;`) in an implicit transaction block, breaking CONCURRENTLY.
    const statements = splitSqlStatements(mig.sql);
    for (const stmt of statements) {
      await conn.exec(stmt.raw);
    }
    const executionMs = Math.max(0, Date.now() - startMs);
    await conn.execute(
      `UPDATE _migrations
       SET status = 'applied',
           applied_at = $2,
           checksum = $3,
           execution_ms = $4,
           applied_by = $5,
           error_message = NULL
       WHERE name = $1`,
      [mig.file, Date.now(), mig.checksum, executionMs, actor],
    );
    return executionMs;
  } catch (err) {
    const executionMs = Math.max(0, Date.now() - startMs);
    const errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
    try {
      await conn.execute(
        `UPDATE _migrations
         SET status = 'failed',
             execution_ms = $2,
             error_message = $3
         WHERE name = $1`,
        [mig.file, executionMs, errorMessage],
      );
    } catch {
      // Preserve original DDL/timeout error if connection was terminated.
    }
    throw err;
  } finally {
    if (prev) {
      try {
        await conn.queryOne(
          "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)",
          [prev.lock_timeout, prev.statement_timeout],
        );
      } catch {
        // withConnection({ destroyOnError: true }) will evict broken clients if cleanup fails.
      }
    }
  }
}

/**
 * Apply all pending public and enterprise migrations under a PostgreSQL advisory lock,
 * returning structured execution metadata.
 */
export async function runMigrationsDetailed(
  db: Database,
  options?: RunMigrationsOptions,
): Promise<RunMigrationsResult> {
  const discovered = await discoverMigrations(options);
  const pooled = supportsPooledConnection(db);
  const actor = options?.appliedBy ?? process.env.IMCODES_MIGRATION_ACTOR ?? null;

  const result = await withMigrationsSessionLock(db, 'exclusive', async (conn) => {
    await conn.exec(ENSURE_MIGRATIONS_TABLE_SQL);

    const rows = await conn.query<MigrationRecordRow>(
      'SELECT name, applied_at, checksum, status, execution_ms, applied_by, error_message FROM _migrations ORDER BY name',
    );
    const report = buildInspectionReport(discovered, true, rows);
    assertCleanInspection(report);

    const discoveredByName = new Map(discovered.map((m) => [m.file, m]));
    const backfilledChecksums: string[] = [];

    for (const row of rows) {
      if ((row.status ?? 'applied') !== 'applied') continue;
      if (row.checksum) continue;
      const mig = discoveredByName.get(row.name);
      if (!mig) continue;
      await conn.execute(
        'UPDATE _migrations SET checksum = $2 WHERE name = $1 AND checksum IS NULL',
        [row.name, mig.checksum],
      );
      backfilledChecksums.push(row.name);
    }

    const log = (msg: string) => {
      if (!options?.quiet) console.log(msg);
    };

    const appliedNames: string[] = [];
    for (const pendingEntry of report.pending) {
      const mig = discoveredByName.get(pendingEntry.name);
      if (!mig) continue;
      log(`[migrate] Applying ${mig.file}...`);
      if (pooled && mig.directives.noTransaction) {
        await applyMigrationNonTransactional(conn, mig, actor);
      } else if (pooled) {
        await applyMigrationTransactional(conn, mig, actor, true);
      } else {
        // Legacy mock DB fallback: inside single `db.transaction` without GUC/sub-tx calls.
        await conn.exec(mig.sql);
        await conn.execute(
          'INSERT INTO _migrations (name, applied_at, checksum, status, execution_ms, applied_by, error_message) VALUES ($1, $2, $3, $4, $5, $6, NULL) ON CONFLICT (name) DO NOTHING',
          [mig.file, Date.now(), mig.checksum, 'applied', 0, actor],
        );
      }
      appliedNames.push(mig.file);
      log(`[migrate] Applied ${mig.file}`);
    }

    return {
      applied: appliedNames,
      backfilledChecksums,
      totalDiscovered: discovered.length,
    };
  });

  if (!options?.quiet) console.log('[migrate] All migrations up to date');
  return result;
}

/** Backwards-compatible startup entry point. */
export async function runMigrations(db: Database, options?: RunMigrationsOptions): Promise<void> {
  await runMigrationsDetailed(db, options);
}
