/**
 * Pure-Node `.tar.gz` backup exporter for Mini-Apps (POSIX ustar + node:zlib).
 * Zero external tar/zip binaries required. Creates consistent snapshots for
 * SQLite files under `data/` using `node:sqlite` (`backup()` / `VACUUM INTO`).
 * Strictly validates output destinations so backups can never traverse symlinks
 * into app state or overwrite app files, manifests, registries, or existing files.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

interface TarEntry {
  relPath: string;
  mode: number;
  mtimeSec: number;
  data: Buffer;
}

function isInsideOrEqual(baseReal: string, candidate: string): boolean {
  const rel = relative(baseReal, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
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
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.data.length);
  writeOctal(header, 136, 12, entry.mtimeSec);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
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
  blocks.push(Buffer.alloc(1024, 0));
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

function resolveSafeBackupOutputPath(
  appsRootReal: string,
  defaultBackupsDir: string,
  appId: string,
  now: number,
  rawOutputPath?: string,
): string {
  if (rawOutputPath === undefined) {
    return assertNoSymlinkEscape(
      appsRootReal,
      join(defaultBackupsDir, `${appId}-${now}-${randomBytes(3).toString('hex')}.tar.gz`),
    );
  }
  if (typeof rawOutputPath !== 'string' || !rawOutputPath.trim() || CONTROL_CHAR_RE.test(rawOutputPath)) {
    throw new MiniAppError('invalid_path', 'Backup outputPath must be a non-empty valid path');
  }
  const resolvedOutput = resolve(rawOutputPath);

  // Refuse overwriting any existing file, directory, or symlink (including dangling symlinks).
  try {
    lstatSync(resolvedOutput);
    throw new MiniAppError('backup_failed', `Refusing to overwrite existing path at backup destination: ${rawOutputPath}`);
  } catch (err) {
    if (err instanceof MiniAppError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  // If the destination is inside appsRootReal, it MUST be strictly inside `.backups/` with no symlink escapes.
  if (isInsideOrEqual(appsRootReal, resolvedOutput)) {
    if (!isInsideOrEqual(defaultBackupsDir, resolvedOutput) || resolvedOutput === defaultBackupsDir) {
      throw new MiniAppError('invalid_path', 'Backup destination inside apps root must be under .backups/');
    }
    return assertNoSymlinkEscape(appsRootReal, resolvedOutput);
  }

  // External destination: reject symlinked leaf parent and verify realpath of nearest existing
  // ancestor does not resolve into appsRootReal outside `.backups/`.
  const parentDir = dirname(resolvedOutput);
  if (existsSync(parentDir)) {
    const parentStat = lstatSync(parentDir);
    if (parentStat.isSymbolicLink()) {
      throw new MiniAppError('symlink_escape', 'Backup destination parent directory must not be a symlink');
    }
    if (!parentStat.isDirectory()) {
      throw new MiniAppError('invalid_path', 'Backup destination parent is not a directory');
    }
  }

  let ancestor = parentDir;
  while (true) {
    if (existsSync(ancestor)) {
      const ancestorReal = realpathSync(ancestor);
      if (isInsideOrEqual(appsRootReal, ancestorReal) && !isInsideOrEqual(defaultBackupsDir, ancestorReal)) {
        throw new MiniAppError('symlink_escape', 'Backup destination resolves into protected mini-apps directory');
      }
      break;
    }
    const next = dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }

  return resolvedOutput;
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
  const archivePath = resolveSafeBackupOutputPath(rootReal, defaultBackupsDir, appId, now, options.outputPath);
  const archiveParent = dirname(archivePath);

  const stagingDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-bak-'));
  try {
    if (process.platform !== 'win32') {
      try { chmodSync(stagingDir, 0o700); } catch { /* best effort */ }
    }
    const entries: TarEntry[] = [];
    const sqliteSnapshots: string[] = [];
    let skippedSymlinks = 0;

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

    if (isInsideOrEqual(rootReal, archivePath)) {
      // Check against rootReal before mkdirSync so a symlinked .backups dir is never traversed.
      assertNoSymlinkEscape(rootReal, archivePath);
    }
    mkdirSync(archiveParent, { recursive: true });
    if (isInsideOrEqual(rootReal, archivePath)) {
      assertNoSymlinkEscape(rootReal, archivePath);
    } else if (lstatSync(archiveParent).isSymbolicLink()) {
      throw new MiniAppError('symlink_escape', 'Backup destination parent directory must not be a symlink');
    }

    // Write full archive to a unique temp file in the same validated directory, then
    // publish without overwriting via hard link (`linkSync`). If hard links are
    // unsupported on the target volume, fall back to exclusive fd write and clean up
    // only the newly created target on failure.
    const tmpArchive = join(archiveParent, `.tmp-bak-${process.pid}-${randomBytes(6).toString('hex')}.tar.gz`);
    let tmpCreated = false;
    let targetCreatedByFallback = false;
    try {
      const tmpFd = openSync(tmpArchive, 'wx', 0o600);
      tmpCreated = true;
      try {
        let written = 0;
        while (written < archiveBuf.length) {
          written += writeSync(tmpFd, archiveBuf, written, archiveBuf.length - written);
        }
      } finally {
        closeSync(tmpFd);
      }

      try {
        linkSync(tmpArchive, archivePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          throw new MiniAppError('backup_failed', `Refusing to overwrite existing path at backup destination: ${archivePath}`);
        }
        const noHardLinks = code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'ENOSYS';
        if (!noHardLinks) throw err;

        const targetFd = openSync(archivePath, 'wx', 0o600);
        targetCreatedByFallback = true;
        try {
          let written = 0;
          while (written < archiveBuf.length) {
            written += writeSync(targetFd, archiveBuf, written, archiveBuf.length - written);
          }
        } catch (writeErr) {
          try { closeSync(targetFd); } catch { /* ignore */ }
          if (targetCreatedByFallback) {
            try { unlinkSync(archivePath); } catch { /* ignore */ }
            targetCreatedByFallback = false;
          }
          throw writeErr;
        }
        closeSync(targetFd);
      }
    } catch (err) {
      if (targetCreatedByFallback) {
        try { unlinkSync(archivePath); } catch { /* ignore */ }
      }
      throw err;
    } finally {
      if (tmpCreated) {
        try { unlinkSync(tmpArchive); } catch { /* ignore */ }
      }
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
