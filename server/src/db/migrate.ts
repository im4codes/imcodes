/**
 * Auto-apply SQL migrations on startup.
 * Tracks applied migrations in a `_migrations` table.
 * Idempotent — safe to run on every startup.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from './client.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, 'migrations');

export const MIGRATIONS_ADVISORY_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('imcodes:_migrations', 0))";
export const MIGRATIONS_ADVISORY_SHARED_LOCK_SQL =
  "SELECT pg_advisory_xact_lock_shared(hashtextextended('imcodes:_migrations', 0))";

export interface RunMigrationsOptions {
  extraDirs?: string[];
  requireEnterpriseMigrations?: boolean;
}

/**
 * Sort migration filenames by their numeric prefix (not string comparison).
 * Handles any width: 001, 035, 100, 1000, etc. — avoids string sort pitfalls
 * where "99_foo" > "100_bar".
 */
function sortMigrations(files: string[]): string[] {
  return files.sort((a, b) => {
    const numA = parseInt(a, 10);
    const numB = parseInt(b, 10);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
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

export function parseEnterpriseMigrationNumber(file: string): number | null {
  const match = /^ee_(\d{3})_[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/.exec(file);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) && num >= 1 ? num : null;
}

function sortEnterpriseMigrations(entries: Array<{ file: string; dir: string }>): Array<{ file: string; dir: string }> {
  return entries.sort((a, b) => {
    const numA = parseEnterpriseMigrationNumber(a.file);
    const numB = parseEnterpriseMigrationNumber(b.file);
    if (numA !== null && numB !== null && numA !== numB) return numA - numB;
    return a.file.localeCompare(b.file);
  });
}

export async function runMigrations(db: Database, options?: RunMigrationsOptions): Promise<void> {
  const extraDirs = (options?.extraDirs ?? []).map((dir) => dir.trim()).filter(Boolean);
  const seenFiles = new Map<string, string>();

  const publicFiles = sortMigrations(
    (await readdir(MIGRATIONS_DIR)).filter(isMigrationFile),
  );
  for (const file of publicFiles) {
    seenFiles.set(file, MIGRATIONS_DIR);
  }

  const enterpriseEntries: Array<{ file: string; dir: string }> = [];
  for (const dir of extraDirs) {
    let dirStat;
    try {
      dirStat = await stat(dir);
    } catch (err) {
      throw new Error(`[migrate] Enterprise migrations directory unavailable "${dir}": ${err instanceof Error ? err.message : String(err)}`);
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
    enterpriseEntries.push(...dirEntries);
  }

  if (options?.requireEnterpriseMigrations && extraDirs.length === 0) {
    throw new Error(
      '[migrate] No ee_NNN_*.sql migrations directories configured when requireEnterpriseMigrations=true',
    );
  }

  const orderedMigrations: Array<{ file: string; dir: string }> = [
    ...publicFiles.map((file) => ({ file, dir: MIGRATIONS_DIR })),
    ...sortEnterpriseMigrations(enterpriseEntries),
  ];

  await db.transaction(async (tx) => {
    // Serialize concurrent startup migrations across replicas on a single connection
    // before touching or reading `_migrations`, then re-read inside the lock.
    await tx.queryOne(MIGRATIONS_ADVISORY_LOCK_SQL);

    await tx.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name       TEXT PRIMARY KEY,
        applied_at BIGINT NOT NULL
      )
    `);

    const results = await tx.query<{ name: string }>('SELECT name FROM _migrations ORDER BY name');
    const applied = new Set(results.map((r) => r.name));

    for (const { file, dir } of orderedMigrations) {
      if (applied.has(file)) continue;

      console.log(`[migrate] Applying ${file}...`);
      const sql = await readFile(join(dir, file), 'utf-8');
      await tx.exec(sql);
      await tx.execute(
        'INSERT INTO _migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
        [file, Date.now()],
      );
      console.log(`[migrate] Applied ${file}`);
    }
  });

  console.log('[migrate] All migrations up to date');
}
