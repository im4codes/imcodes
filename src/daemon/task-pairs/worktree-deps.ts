/**
 * Fast, safe dependency reuse for task-pair git worktrees.
 *
 * When a newly provisioned worktree matches the main checkout's lockfiles
 * (or `package.json` when no lockfile exists in that package directory),
 * symlink its git-ignored `node_modules` directory from the main checkout
 * instead of forcing every pair executor to re-run `npm ci`.
 *
 * Safety invariants:
 * - Only real `node_modules` directories (never symlinks) inside `projectRoot`
 *   are used as link sources, up to depth 2 (root, depth-1, depth-2).
 * - Only real directories inside `worktreePath` (verified segment by segment
 *   with `lstat`) receive a symlink, and any existing `node_modules` entry is
 *   left untouched.
 * - A link is created only when `<rel>/node_modules/` is git-ignored in the
 *   worktree AND has zero tracked files under `<rel>/node_modules`.
 * - Most JS/TS repos write `node_modules/` (trailing slash) in `.gitignore`,
 *   which matches directories only and does not match symlinks. When the
 *   symlink path itself is not already ignored, an anchored `/<rel>/node_modules`
 *   line is atomically and idempotently added inside a bounded marked block in
 *   `<git-common-dir>/info/exclude` (never editing tracked `.gitignore` and
 *   never enabling `extensions.worktreeConfig`).
 * - Failures are always fail-open: recorded in `skipped` and never allowed to
 *   break worktree provisioning.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat, mkdir, open, readFile, readdir, realpath, rename, stat, symlink, unlink, writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileOffMainCallback as execFile } from '../../util/exec-helper.js';
import { escapeGitignorePattern } from './git-init.js';
import { trackedUnder } from './workspace-hygiene.js';

export const SHARED_WORKTREE_LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
] as const;

export const SHARED_WORKTREE_EXCLUDE_BLOCK_START = '# BEGIN IMCODES WORKTREE SHARED DEPS';
export const SHARED_WORKTREE_EXCLUDE_BLOCK_END = '# END IMCODES WORKTREE SHARED DEPS';

const DEFAULT_MAX_DEPTH = 2;
const GIT_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 50;
const LOCK_RETRY_DELAY_MS = 20;

export type WorktreeDepsSkipReason =
  | 'same_root'
  | 'already_exists'
  | 'source_not_dir'
  | 'worktree_dir_missing'
  | 'worktree_symlink_escape'
  | 'not_ignored'
  | 'tracked_files'
  | 'lockfile_mismatch'
  | 'no_manifest'
  | 'exclude_failed'
  | 'link_error';

export interface WorktreeDepsSkippedEntry {
  rel: string;
  reason: WorktreeDepsSkipReason;
  detail?: string;
}

export interface WorktreeDepsLinkResult {
  linked: string[];
  skipped: WorktreeDepsSkippedEntry[];
}

export interface WorktreeDepsLinkDeps {
  platform?: NodeJS.Platform;
  maxDepth?: number;
  symlink?: (target: string, path: string, type: 'dir' | 'junction') => Promise<void>;
  checkIgnored?: (worktreePath: string, relPath: string) => Promise<boolean | undefined>;
  tracked?: typeof trackedUnder;
  resolveCommonGitDir?: (worktreePath: string) => Promise<string | undefined>;
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

function runGitCode(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolvePromise) => {
    // Note: `git check-ignore` rejects `--literal-pathspecs` with exit 128.
    execFile('git', ['--no-optional-locks', '-C', cwd, ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }, (error, stdout) => {
      const rawCode = (error as { code?: unknown } | null)?.code;
      const code = typeof rawCode === 'number' ? rawCode : (error ? -1 : 0);
      resolvePromise({ code, stdout: String(stdout ?? '') });
    });
  });
}

async function defaultCheckIgnored(worktreePath: string, relPath: string): Promise<boolean | undefined> {
  const { code } = await runGitCode(worktreePath, ['check-ignore', '-q', '--', relPath]);
  if (code === 0) return true;
  if (code === 1) return false;
  return undefined;
}

async function defaultResolveCommonGitDir(worktreePath: string): Promise<string | undefined> {
  const abs = await runGitCode(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const absPath = abs.code === 0 ? abs.stdout.trim() : '';
  if (absPath && isAbsolute(absPath)) return absPath;
  const fallback = await runGitCode(worktreePath, ['rev-parse', '--git-common-dir']);
  const raw = fallback.code === 0 ? fallback.stdout.trim() : '';
  return raw ? resolve(worktreePath, raw) : undefined;
}

async function sha256RegularFile(filePath: string): Promise<string | undefined> {
  const content = await readFile(filePath).catch(() => undefined);
  if (!content) return undefined;
  return createHash('sha256').update(content).digest('hex');
}

async function regularFilesMatch(srcFile: string, wtFile: string): Promise<'match' | 'missing_both' | 'mismatch'> {
  const [srcInfo, wtInfo] = await Promise.all([
    lstat(srcFile).catch(() => undefined),
    lstat(wtFile).catch(() => undefined),
  ]);
  if (!srcInfo && !wtInfo) return 'missing_both';
  if (!srcInfo || !wtInfo) return 'mismatch';
  if (srcInfo.isSymbolicLink() || wtInfo.isSymbolicLink()) return 'mismatch';
  if (!srcInfo.isFile() || !wtInfo.isFile()) return 'mismatch';
  if (srcInfo.size !== wtInfo.size) return 'mismatch';
  const [srcHash, wtHash] = await Promise.all([
    sha256RegularFile(srcFile),
    sha256RegularFile(wtFile),
  ]);
  if (!srcHash || !wtHash) return 'mismatch';
  return srcHash === wtHash ? 'match' : 'mismatch';
}

async function verifyManifestParity(
  srcPkgDir: string,
  wtPkgDir: string,
): Promise<{ ok: true } | { ok: false; reason: 'lockfile_mismatch' | 'no_manifest'; detail: string }> {
  let foundAnyLockfile = false;
  for (const lockfile of SHARED_WORKTREE_LOCKFILES) {
    const status = await regularFilesMatch(join(srcPkgDir, lockfile), join(wtPkgDir, lockfile));
    if (status === 'missing_both') continue;
    foundAnyLockfile = true;
    if (status === 'mismatch') {
      return { ok: false, reason: 'lockfile_mismatch', detail: lockfile };
    }
  }
  if (foundAnyLockfile) return { ok: true };
  const pkgStatus = await regularFilesMatch(join(srcPkgDir, 'package.json'), join(wtPkgDir, 'package.json'));
  if (pkgStatus === 'match') return { ok: true };
  if (pkgStatus === 'missing_both') {
    return { ok: false, reason: 'no_manifest', detail: 'no lockfile or package.json' };
  }
  return { ok: false, reason: 'lockfile_mismatch', detail: 'package.json' };
}

/**
 * Walk `projectReal` up to `maxDepth` collecting POSIX-relative directory paths
 * (`.` for root). Skips `.git`, `node_modules`, hidden dirs, and symlinks.
 */
async function discoverPackageDirs(projectReal: string, maxDepth: number): Promise<string[]> {
  const dirs: string[] = ['.'];
  const queue: Array<{ rel: string; abs: string; depth: number }> = [
    { rel: '.', abs: projectReal, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    const entries = await readdir(current.abs, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const rel = current.rel === '.' ? entry.name : `${current.rel}/${entry.name}`;
      dirs.push(rel);
      queue.push({ rel, abs: join(current.abs, entry.name), depth: current.depth + 1 });
    }
  }
  return dirs.sort();
}

/** Validate each path segment inside `worktreeReal` with `lstat` (never traversing symlinks). */
async function resolveRealWorktreePkgDir(
  worktreeReal: string,
  rel: string,
): Promise<{ ok: true; path: string } | { ok: false; reason: 'worktree_dir_missing' | 'worktree_symlink_escape' }> {
  if (rel === '.') return { ok: true, path: worktreeReal };
  let current = worktreeReal;
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..') return { ok: false, reason: 'worktree_symlink_escape' };
    current = join(current, seg);
    const info = await lstat(current).catch(() => undefined);
    if (!info) return { ok: false, reason: 'worktree_dir_missing' };
    if (info.isSymbolicLink() || !info.isDirectory()) return { ok: false, reason: 'worktree_symlink_escape' };
  }
  const resolved = await realpath(current).catch(() => undefined);
  if (!resolved || !isWithin(worktreeReal, resolved)) {
    return { ok: false, reason: 'worktree_symlink_escape' };
  }
  return { ok: true, path: resolved };
}

function mergeExcludeBlock(existing: string, anchoredEntry: string): { changed: boolean; next: string } {
  const lineEnd = existing.includes('\r\n') ? '\r\n' : '\n';
  const startIdx = existing.indexOf(SHARED_WORKTREE_EXCLUDE_BLOCK_START);
  const endIdx = startIdx >= 0 ? existing.indexOf(SHARED_WORKTREE_EXCLUDE_BLOCK_END, startIdx) : -1;
  if (startIdx >= 0 && endIdx >= 0) {
    const bodyStart = startIdx + SHARED_WORKTREE_EXCLUDE_BLOCK_START.length;
    const rawBody = existing.slice(bodyStart, endIdx);
    const entries = new Set<string>(
      rawBody
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#')),
    );
    if (entries.has(anchoredEntry)) return { changed: false, next: existing };
    entries.add(anchoredEntry);
    const block = [
      SHARED_WORKTREE_EXCLUDE_BLOCK_START,
      ...[...entries].sort(),
      SHARED_WORKTREE_EXCLUDE_BLOCK_END,
    ].join(lineEnd);
    return {
      changed: true,
      next: `${existing.slice(0, startIdx)}${block}${existing.slice(endIdx + SHARED_WORKTREE_EXCLUDE_BLOCK_END.length)}`,
    };
  }
  const block = [
    SHARED_WORKTREE_EXCLUDE_BLOCK_START,
    anchoredEntry,
    SHARED_WORKTREE_EXCLUDE_BLOCK_END,
  ].join(lineEnd);
  if (existing.length === 0) return { changed: true, next: `${block}${lineEnd}` };
  const sepPrefix = existing.endsWith('\n') ? '' : lineEnd;
  return { changed: true, next: `${existing}${sepPrefix}${block}${lineEnd}` };
}

async function acquireExcludeLock(lockPath: string): Promise<FileHandle | undefined> {
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() })).catch(() => undefined);
      return handle;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return undefined;
      const info = await stat(lockPath).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      await sleep(LOCK_RETRY_DELAY_MS);
    }
  }
  return undefined;
}

async function ensureInfoExcludeEntry(
  worktreePath: string,
  relNodeModules: string,
  resolveCommonGitDir: (wtPath: string) => Promise<string | undefined>,
): Promise<boolean> {
  const commonDir = await resolveCommonGitDir(worktreePath);
  if (!commonDir) return false;
  const infoDir = join(commonDir, 'info');
  try {
    await mkdir(infoDir, { recursive: true });
  } catch {
    return false;
  }
  const infoDirStat = await lstat(infoDir).catch(() => undefined);
  if (!infoDirStat || infoDirStat.isSymbolicLink() || !infoDirStat.isDirectory()) return false;

  const excludePath = join(infoDir, 'exclude');
  const lockPath = join(infoDir, 'exclude.imcodes.lock');
  const handle = await acquireExcludeLock(lockPath);
  if (!handle) return false;
  let tmpPath: string | undefined;
  try {
    const existingStat = await lstat(excludePath).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return null;
      return undefined;
    });
    if (existingStat === undefined) return false;
    if (existingStat !== null && (existingStat.isSymbolicLink() || !existingStat.isFile())) return false;
    const existing = existingStat ? await readFile(excludePath, 'utf8') : '';
    const anchoredEntry = `/${escapeGitignorePattern(relNodeModules)}`;
    const merged = mergeExcludeBlock(existing, anchoredEntry);
    if (!merged.changed) return true;
    tmpPath = join(infoDir, `exclude.imcodes.tmp.${process.pid}.${randomUUID()}`);
    await writeFile(tmpPath, merged.next, 'utf8');
    await rename(tmpPath, excludePath);
    tmpPath = undefined;
    return true;
  } catch {
    return false;
  } finally {
    if (tmpPath) await unlink(tmpPath).catch(() => undefined);
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

/**
 * Symlink matching git-ignored `node_modules` directories from `projectRoot`
 * into `worktreePath`. Fail-open: errors are captured in `skipped` and never
 * thrown to callers.
 */
export async function linkSharedWorktreeDependencies(
  projectRoot: string,
  worktreePath: string,
  deps: WorktreeDepsLinkDeps = {},
): Promise<WorktreeDepsLinkResult> {
  const result: WorktreeDepsLinkResult = { linked: [], skipped: [] };
  const [projectReal, worktreeReal] = await Promise.all([
    realpath(projectRoot).catch(() => undefined),
    realpath(worktreePath).catch(() => undefined),
  ]);
  if (!projectReal || !worktreeReal) return result;
  if (projectReal === worktreeReal) {
    result.skipped.push({ rel: '.', reason: 'same_root' });
    return result;
  }

  const maxDepth = deps.maxDepth ?? DEFAULT_MAX_DEPTH;
  const checkIgnored = deps.checkIgnored ?? defaultCheckIgnored;
  const checkTracked = deps.tracked ?? trackedUnder;
  const resolveCommonGitDir = deps.resolveCommonGitDir ?? defaultResolveCommonGitDir;
  const linkFn = deps.symlink ?? ((target, path, type) => symlink(target, path, type));
  const linkType: 'dir' | 'junction' = (deps.platform ?? process.platform) === 'win32' ? 'junction' : 'dir';

  const packageDirs = await discoverPackageDirs(projectReal, maxDepth);
  for (const rel of packageDirs) {
    const srcPkgDir = rel === '.' ? projectReal : join(projectReal, ...rel.split('/'));
    const srcNodeModules = join(srcPkgDir, 'node_modules');
    const srcNmStat = await lstat(srcNodeModules).catch(() => undefined);
    if (!srcNmStat) continue;
    if (srcNmStat.isSymbolicLink() || !srcNmStat.isDirectory()) {
      result.skipped.push({ rel, reason: 'source_not_dir' });
      continue;
    }
    const srcNmReal = await realpath(srcNodeModules).catch(() => undefined);
    if (!srcNmReal || !isWithin(projectReal, srcNmReal)) {
      result.skipped.push({ rel, reason: 'source_not_dir' });
      continue;
    }

    const wtPkg = await resolveRealWorktreePkgDir(worktreeReal, rel);
    if (!wtPkg.ok) {
      result.skipped.push({ rel, reason: wtPkg.reason });
      continue;
    }
    const wtNodeModules = join(wtPkg.path, 'node_modules');
    const existingWtNm = await lstat(wtNodeModules).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return null;
      return error;
    });
    if (existingWtNm === null) {
      // Missing as expected; safe to evaluate for linking.
    } else if (existingWtNm instanceof Error || (typeof existingWtNm === 'object' && 'code' in existingWtNm)) {
      result.skipped.push({ rel, reason: 'link_error', detail: errorCode(existingWtNm) ?? String(existingWtNm) });
      continue;
    } else {
      result.skipped.push({ rel, reason: 'already_exists' });
      continue;
    }

    const parity = await verifyManifestParity(srcPkgDir, wtPkg.path);
    if (!parity.ok) {
      result.skipped.push({ rel, reason: parity.reason, detail: parity.detail });
      continue;
    }

    const relNodeModules = rel === '.' ? 'node_modules' : `${rel}/node_modules`;
    const holders = await checkTracked(worktreeReal, [relNodeModules]);
    if (!holders || holders.has(relNodeModules)) {
      result.skipped.push({ rel, reason: 'tracked_files' });
      continue;
    }
    const dirIgnored = await checkIgnored(worktreeReal, `${relNodeModules}/`);
    if (dirIgnored !== true) {
      result.skipped.push({ rel, reason: 'not_ignored' });
      continue;
    }

    const linkIgnored = await checkIgnored(worktreeReal, relNodeModules);
    if (linkIgnored === undefined) {
      result.skipped.push({ rel, reason: 'not_ignored', detail: 'check_ignore_failed' });
      continue;
    }
    if (!linkIgnored) {
      const excluded = await ensureInfoExcludeEntry(worktreeReal, relNodeModules, resolveCommonGitDir);
      if (!excluded) {
        result.skipped.push({ rel, reason: 'exclude_failed' });
        continue;
      }
    }

    try {
      await linkFn(srcNmReal, wtNodeModules, linkType);
      result.linked.push(rel);
    } catch (error) {
      result.skipped.push({ rel, reason: 'link_error', detail: errorCode(error) ?? String(error) });
    }
  }

  return result;
}
