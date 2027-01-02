/**
 * Pure-Node `.tar.gz` backup exporter for Mini-Apps (POSIX ustar + node:zlib).
 * Zero external tar/zip binaries required. Creates consistent snapshots for
 * SQLite files under `data/` using `node:sqlite` (`backup()` / `VACUUM INTO`).
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  MINI_APPS_FILES,
  MINI_APPS_LIMITS,
  MiniAppError,
  type MiniAppBackupResult,
} from '../../../shared/mini-apps.js';
import { suppressSqliteExperimentalWarning } from '../../util/suppress-sqlite-warning.js';
import { assertNoSymlinkEscape, type MiniAppStore } from './store.js';

const require = createRequire(import.meta.url);
const SQLITE_EXT_RE = /\.(sqlite|sqlite3|db)$/i;
const SQLITE_SIDECAR_RE = /\.(sqlite|sqlite3|db)-(wal|shm|journal)$/i;

interface TarEntry {
  relPath: string;
  mode: number;
  mtimeSec: number;
  data: Buffer;
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const safe = Math.max(0, Math.trunc(value));
  const str = safe.toString(8).padStart(length - 1, '0').slice(-(length - 1));
  target.write(str, offset, length - 1, 'ascii');
  target[offset + length - 1] = 0;
}

function splitTarPath(relPath: string): { name: string; prefix: string } {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (Buffer.byteLength(clean, 'utf8') <= 100) {
    return { name: clean, prefix: '' };
  }
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx > 0) {
    const prefix = clean.slice(0, slashIdx);
    const name = clean.slice(slashIdx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  throw new MiniAppError('backup_failed', `Path too long for POSIX ustar archive: ${clean}`);
}

function encodeTarHeader(entry: TarEntry): Buffer {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitTarPath(entry.relPath);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  writeOctal(header, 100, 8, entry.mode & 0o777);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, entry.data.length);
  writeOctal(header, 136, 12, entry.mtimeSec);
  header.fill(0x20, 148, 156); // checksum placeholder
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  const checksum = sum.toString(8).padStart(6, '0');
  header.write(checksum, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

export function buildUstarTarGz(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    blocks.push(encodeTarHeader(entry));
    if (entry.data.length > 0) {
      blocks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // EOF marker
  return gzipSync(Buffer.concat(blocks));
}

async function snapshotSqliteFile(sourcePath: string, destinationPath: string): Promise<void> {
  suppressSqliteExperimentalWarning();
  const sqlite = require('node:sqlite') as typeof import('node:sqlite');
  let db: InstanceType<typeof sqlite.DatabaseSync> | null = null;
  try {
    db = new sqlite.DatabaseSync(sourcePath, { readOnly: true });
    if (typeof sqlite.backup === 'function') {
      await sqlite.backup(db, destinationPath);
    } else {
      db.exec(`VACUUM INTO '${destinationPath.replace(/'/g, "''")}'`);
    }
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export interface ExportMiniAppBackupOptions {
  store: MiniAppStore;
  appId: string;
  outputPath?: string;
}

export async function exportMiniAppBackup(
  options: ExportMiniAppBackupOptions,
): Promise<MiniAppBackupResult> {
  const { store, appId } = options;
  const appDirReal = store.resolveSafeAppDir(appId, { mustExist: true });
  const now = Date.now();
  const rootReal = store.ensureAppsRootReal();

  const defaultBackupsDir = assertNoSymlinkEscape(rootReal, join(rootReal, MINI_APPS_FILES.BACKUPS_DIR));
  const archivePath = options.outputPath
    ? options.outputPath
    : join(defaultBackupsDir, `${appId}-${now}-${randomBytes(3).toString('hex')}.tar.gz`);

  // Validate backup path never points inside logs or escapes unpredictably via symlink.
  const archiveParent = dirname(archivePath);
  mkdirSync(archiveParent, { recursive: true });

  const stagingDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-bak-'));
  try {
    if (process.platform !== 'win32') {
      try { chmodSync(stagingDir, 0o700); } catch { /* best effort */ }
    }
    const entries: TarEntry[] = [];
    const sqliteSnapshots: string[] = [];
    let skippedSymlinks = 0;

    // Track SQLite DBs found under data/ so their WAL/SHM/journal sidecars are skipped.
    const snapshottedBasePaths = new Set<string>();
    const candidateFiles: Array<{ relPath: string; absPath: string; mtimeSec: number; mode: number; size: number }> = [];

    const walk = (absDir: string, relPrefix: string) => {
      assertNoSymlinkEscape(appDirReal, absDir, { allowEqual: true });
      const items = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;
        if (relPath === MINI_APPS_FILES.LOGS_DIR || relPath.startsWith(`${MINI_APPS_FILES.LOGS_DIR}/`)) {
          continue;
        }
        const absPath = join(absDir, item.name);
        const lst = lstatSync(absPath);
        if (lst.isSymbolicLink()) {
          skippedSymlinks += 1;
          continue;
        }
        assertNoSymlinkEscape(appDirReal, absPath);
        if (lst.isDirectory()) {
          walk(absPath, relPath);
          continue;
        }
        if (!lst.isFile()) continue;
        if (candidateFiles.length >= MINI_APPS_LIMITS.BACKUP_MAX_FILES) {
          throw new MiniAppError('backup_failed', `Backup exceeds max file count (${MINI_APPS_LIMITS.BACKUP_MAX_FILES})`);
        }
        if (lst.size > MINI_APPS_LIMITS.BACKUP_MAX_SINGLE_FILE_BYTES) {
          throw new MiniAppError('backup_failed', `File exceeds backup single-file limit: ${relPath}`);
        }
        candidateFiles.push({
          relPath,
          absPath,
          mtimeSec: Math.trunc(lst.mtimeMs / 1000),
          mode: lst.mode,
          size: lst.size,
        });
        if (relPath.startsWith(`${MINI_APPS_FILES.DATA_DIR}/`) && SQLITE_EXT_RE.test(relPath)) {
          snapshottedBasePaths.add(relPath);
        }
      }
    };

    walk(appDirReal, '');

    for (const file of candidateFiles) {
      if (file.relPath.startsWith(`${MINI_APPS_FILES.DATA_DIR}/`) && SQLITE_SIDECAR_RE.test(file.relPath)) {
        const baseRel = file.relPath.replace(/-(wal|shm|journal)$/i, '');
        if (snapshottedBasePaths.has(baseRel)) continue;
      }

      if (snapshottedBasePaths.has(file.relPath)) {
        const snapAbs = join(stagingDir, `snap-${sqliteSnapshots.length}.sqlite`);
        await snapshotSqliteFile(file.absPath, snapAbs);
        entries.push({
          relPath: file.relPath,
          mode: 0o600,
          mtimeSec: Math.trunc(Date.now() / 1000),
          data: readFileSync(snapAbs),
        });
        sqliteSnapshots.push(file.relPath);
      } else {
        entries.push({
          relPath: file.relPath,
          mode: file.mode,
          mtimeSec: file.mtimeSec,
          data: readFileSync(file.absPath),
        });
      }
    }

    const archiveBuf = buildUstarTarGz(entries);
    if (archiveBuf.length > MINI_APPS_LIMITS.BACKUP_MAX_ARCHIVE_BYTES) {
      throw new MiniAppError(
        'backup_failed',
        `Backup archive exceeds max size (${MINI_APPS_LIMITS.BACKUP_MAX_ARCHIVE_BYTES} bytes)`,
      );
    }

    const tmpArchive = join(archiveParent, `.tmp-bak-${process.pid}-${randomBytes(4).toString('hex')}.tar.gz`);
    try {
      writeFileSync(tmpArchive, archiveBuf);
      if (process.platform !== 'win32') {
        try { chmodSync(tmpArchive, 0o600); } catch { /* best effort */ }
      }
      renameSync(tmpArchive, archivePath);
    } catch (err) {
      if (existsSync(tmpArchive)) {
        try { rmSync(tmpArchive, { force: true }); } catch { /* ignore */ }
      }
      throw err;
    }

    const finalSize = statSync(archivePath).size;
    return {
      appId,
      archivePath,
      sizeBytes: finalSize,
      fileCount: entries.length,
      sqliteSnapshots,
      skippedSymlinks,
      createdAt: now,
    };
  } catch (err) {
    if (err instanceof MiniAppError) throw err;
    throw new MiniAppError(
      'backup_failed',
      `Failed to export mini-app backup for ${appId}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}
