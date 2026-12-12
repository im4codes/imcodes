#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');

export const DEFAULT_LOCK_PATH = resolve(repoRoot, 'native/macos-remote-desktop/llvm-host-toolchain-x64.lock.json');
export const DEFAULT_DEST_DIR = resolve(repoRoot, 'dist-node-exe/chromium-llvm-host/darwin-x86_64');
export const REQUIRED_BINARIES = ['bin/clang', 'bin/lld', 'bin/ld64.lld', 'bin/llvm-ar'];
export const STAMP_FILENAME = '.llvm-host-toolchain.json';

export function validateLockMetadata(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('LLVM host toolchain lock must be a JSON object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported LLVM host toolchain lock schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (raw.hostOs !== 'darwin') {
    throw new Error(`Unsupported hostOs in LLVM host toolchain lock: ${String(raw.hostOs)}`);
  }
  if (typeof raw.hostArch !== 'string' || !raw.hostArch.trim()) {
    throw new Error('LLVM host toolchain lock is missing hostArch');
  }
  if (typeof raw.clangRevision !== 'string' || !raw.clangRevision.trim()) {
    throw new Error('LLVM host toolchain lock is missing clangRevision');
  }
  if (typeof raw.url !== 'string' || !raw.url.startsWith('https://')) {
    throw new Error(`LLVM host toolchain lock url must be https: ${String(raw.url)}`);
  }
  if (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.sha256)) {
    throw new Error(`LLVM host toolchain lock sha256 must be 64 lowercase hex chars: ${String(raw.sha256)}`);
  }
  if (typeof raw.size !== 'number' || !Number.isInteger(raw.size) || raw.size <= 0) {
    throw new Error(`LLVM host toolchain lock size must be a positive integer: ${String(raw.size)}`);
  }
  return raw;
}

export async function verifyArchiveDigest(archivePath, lock) {
  const st = statSync(archivePath);
  if (st.size !== lock.size) {
    throw new Error(`LLVM host toolchain archive size mismatch: expected ${lock.size}, got ${st.size}`);
  }
  const hash = createHash('sha256');
  await pipeline(createReadStream(archivePath), hash);
  const actualSha = hash.digest('hex');
  if (actualSha !== lock.sha256) {
    throw new Error(`LLVM host toolchain archive sha256 mismatch: expected ${lock.sha256}, got ${actualSha}`);
  }
  return { size: st.size, sha256: actualSha };
}

export function validateTarEntries(entries) {
  const seenFiles = new Set();
  const normalizedSet = new Set();
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.startsWith('/') || entry.includes('\\')) {
      throw new Error(`Unsafe tar entry path: ${entry}`);
    }
    const stripped = entry.replace(/^\.\//u, '');
    const isDir = stripped.endsWith('/');
    const withoutTrailingSlash = stripped.replace(/\/+$/u, '');
    if (!withoutTrailingSlash || withoutTrailingSlash === '.') continue;
    const segments = withoutTrailingSlash.split('/');
    if (segments.some((seg) => seg === '..' || seg === '')) {
      throw new Error(`Unsafe tar entry traversal: ${entry}`);
    }
    const normalized = posix.normalize(withoutTrailingSlash);
    if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized)) {
      throw new Error(`Unsafe normalized tar entry: ${entry}`);
    }
    normalizedSet.add(normalized);
    if (!isDir) {
      if (seenFiles.has(normalized)) {
        throw new Error(`Duplicate tar entry in LLVM host toolchain archive: ${normalized}`);
      }
      seenFiles.add(normalized);
    }
  }
  for (const req of [...REQUIRED_BINARIES, 'cr_build_revision']) {
    if (!normalizedSet.has(req)) {
      throw new Error(`LLVM host toolchain archive is missing required entry: ${req}`);
    }
  }
}

export function parseCrBuildRevision(contents) {
  const trimmed = contents.trim();
  if (!trimmed) {
    throw new Error('cr_build_revision is empty');
  }
  return trimmed.split(/[\s,]+/u)[0];
}

export function verifyExtractedToolchain(rootDir, lock, opts = {}) {
  const revPath = resolve(rootDir, 'cr_build_revision');
  if (!existsSync(revPath)) {
    throw new Error(`Missing cr_build_revision in ${rootDir}`);
  }
  const actualRevision = parseCrBuildRevision(readFileSync(revPath, 'utf8'));
  if (actualRevision !== lock.clangRevision) {
    throw new Error(`LLVM host toolchain revision mismatch: expected ${lock.clangRevision}, got ${actualRevision}`);
  }

  const checkDarwinMachO = opts.checkDarwinMachO ?? (process.platform === 'darwin');
  const runLipo = opts.runLipo ?? ((binPath) => execFileSync('lipo', ['-info', binPath], { encoding: 'utf8' }));

  for (const rel of REQUIRED_BINARIES) {
    const abs = resolve(rootDir, rel);
    if (!existsSync(abs)) {
      throw new Error(`Missing required LLVM host toolchain binary: ${abs}`);
    }
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      // Follow symlink to verify target exists and is inside rootDir
      const targetReal = realpathSync(abs);
      const rootReal = realpathSync(rootDir);
      if (!targetReal.startsWith(`${rootReal}/`)) {
        throw new Error(`Toolchain symlink escapes rootDir: ${abs} -> ${targetReal}`);
      }
    }
    const st = statSync(abs);
    if (!st.isFile() || (st.mode & 0o111) === 0) {
      throw new Error(`Toolchain binary is not executable file: ${abs}`);
    }
    if (checkDarwinMachO && !lst.isSymbolicLink()) {
      const lipoOut = runLipo(abs).trim();
      const expectedMachOArch = lock.hostArch === 'x64' ? 'x86_64' : lock.hostArch;
      if (!lipoOut.includes(expectedMachOArch)) {
        throw new Error(`Toolchain binary ${rel} does not support ${expectedMachOArch}: ${lipoOut}`);
      }
    }
  }
  return { revision: actualRevision };
}

function isInstalledAndMatching(destDir, lock) {
  const stampPath = resolve(destDir, STAMP_FILENAME);
  if (!existsSync(stampPath)) return false;
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (
      stamp.sha256 !== lock.sha256
      || stamp.clangRevision !== lock.clangRevision
      || stamp.hostArch !== lock.hostArch
    ) {
      return false;
    }
    verifyExtractedToolchain(destDir, lock);
    return true;
  } catch {
    return false;
  }
}

async function downloadFile(url, destFile) {
  mkdirSync(dirname(destFile), { recursive: true });
  const tmpFile = `${destFile}.download-${process.pid}`;
  try {
    const res = await fetch(url);
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`);
    }
    await pipeline(res.body, createWriteStream(tmpFile));
    renameSync(tmpFile, destFile);
  } catch (err) {
    rmSync(tmpFile, { force: true });
    throw err;
  }
}

export async function installToolchain({ lockPath = DEFAULT_LOCK_PATH, destDir = DEFAULT_DEST_DIR, cacheDir } = {}) {
  const resolvedLockPath = resolve(lockPath);
  const resolvedDestDir = resolve(destDir);
  const lock = validateLockMetadata(JSON.parse(readFileSync(resolvedLockPath, 'utf8')));

  if (isInstalledAndMatching(resolvedDestDir, lock)) {
    return { installed: false, destDir: resolvedDestDir, revision: lock.clangRevision, sha256: lock.sha256 };
  }

  const resolvedCacheDir = cacheDir ? resolve(cacheDir) : resolve(dirname(resolvedDestDir), '.cache');
  const archiveName = `clang-${lock.clangRevision}-${lock.hostOs}-${lock.hostArch}.tar.xz`;
  const archivePath = resolve(resolvedCacheDir, archiveName);

  let needDownload = true;
  if (existsSync(archivePath)) {
    try {
      await verifyArchiveDigest(archivePath, lock);
      needDownload = false;
    } catch {
      rmSync(archivePath, { force: true });
    }
  }
  if (needDownload) {
    await downloadFile(lock.url, archivePath);
    try {
      await verifyArchiveDigest(archivePath, lock);
    } catch (err) {
      rmSync(archivePath, { force: true });
      throw err;
    }
  }

  const tarList = execFileSync('tar', ['-tJf', archivePath], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  validateTarEntries(tarList.split(/\r?\n/u));

  const stagingDir = `${resolvedDestDir}.tmp-${process.pid}`;
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  try {
    execFileSync('tar', ['-xJpf', archivePath, '-C', stagingDir], { stdio: 'inherit' });
    verifyExtractedToolchain(stagingDir, lock);
    writeFileSync(
      resolve(stagingDir, STAMP_FILENAME),
      `${JSON.stringify({
        schemaVersion: 1,
        hostOs: lock.hostOs,
        hostArch: lock.hostArch,
        clangRevision: lock.clangRevision,
        sha256: lock.sha256,
        size: lock.size,
      }, null, 2)}\n`,
      'utf8',
    );
    mkdirSync(dirname(resolvedDestDir), { recursive: true });
    rmSync(resolvedDestDir, { recursive: true, force: true });
    renameSync(stagingDir, resolvedDestDir);
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  return { installed: true, destDir: resolvedDestDir, revision: lock.clangRevision, sha256: lock.sha256 };
}

function parseCliArgs(argv) {
  const opts = {
    lockPath: DEFAULT_LOCK_PATH,
    destDir: DEFAULT_DEST_DIR,
    cacheDir: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--lock') {
      opts.lockPath = argv[++i];
    } else if (arg === '--dest') {
      opts.destDir = argv[++i];
    } else if (arg === '--cache-dir') {
      opts.cacheDir = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: install-chromium-llvm-host-toolchain.mjs [--lock <path>] [--dest <dir>] [--cache-dir <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = await installToolchain(opts);
  console.log(JSON.stringify(result));
}
