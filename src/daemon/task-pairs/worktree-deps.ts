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
  lstat, mkdir, open, readFile, readdir, realpath, rename, symlink, unlink, writeFile,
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
const LOCK_MAX_ATTEMPTS = 100;
const LOCK_RETRY_DELAY_MS = 20;

export type WorktreeDepsSkipReason =
  | 'same_root'
  | 'already_exists'
  | 'source_not_dir'
  | 'worktree_dir_missing'
  | 'worktree_symlink_escape'
  | 'invalid_path'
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

function canEncodeGitignorePath(relPath: string): boolean {
  // Reject control characters (including \n, \r, \0) and trailing whitespace
  // so a single directory name can never split into multiple gitignore rules
  // or have trailing spaces silently stripped by git.
  return !/[\u0000-\u001f\u007f]/.test(relPath) && !/[ \t]$/.test(relPath);
}

/** Validate each path segment inside `worktreeReal` with `lstat` (never traversing symlinks). */
async function resolveRealWorktreePkgDir(
  worktreeReal: string,
  rel: string,
): Promise<{ ok: true; path: string; dev: number | bigint; ino: number | bigint } | { ok: false; reason: 'worktree_dir_missing' | 'worktree_symlink_escape' }> {
  if (rel === '.') {
    const info = await lstat(worktreeReal).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      return { ok: false, reason: 'worktree_symlink_escape' };
    }
    return { ok: true, path: worktreeReal, dev: info.dev, ino: info.ino };
  }
  let current = worktreeReal;
  let lastInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..') return { ok: false, reason: 'worktree_symlink_escape' };
    current = join(current, seg);
    const info = await lstat(current).catch(() => undefined);
    if (!info) return { ok: false, reason: 'worktree_dir_missing' };
    if (info.isSymbolicLink() || !info.isDirectory()) return { ok: false, reason: 'worktree_symlink_escape' };
    lastInfo = info;
  }
  const resolved = await realpath(current).catch(() => undefined);
  if (!resolved || !lastInfo || !isWithin(worktreeReal, resolved)) {
    return { ok: false, reason: 'worktree_symlink_escape' };
  }
  return { ok: true, path: resolved, dev: lastInfo.dev, ino: lastInfo.ino };
}

type MergeExcludeResult =
  | { ok: true; changed: boolean; next: string }
  | { ok: false };

function mergeExcludeBlock(existing: string, anchoredEntry: string): MergeExcludeResult {
  const lineEnd = existing.includes('\r\n') ? '\r\n' : '\n';
  if (existing.length === 0) {
    return {
      ok: true,
      changed: true,
      next: [
        SHARED_WORKTREE_EXCLUDE_BLOCK_START,
        anchoredEntry,
        SHARED_WORKTREE_EXCLUDE_BLOCK_END,
      ].join(lineEnd) + lineEnd,
    };
  }
  const hasTrailingNewline = existing.endsWith('\n');
  const rawLines = existing.split('\n');
  if (hasTrailingNewline) rawLines.pop();

  const startLines: number[] = [];
  const endLines: number[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const clean = rawLines[i]!.endsWith('\r') ? rawLines[i]!.slice(0, -1) : rawLines[i]!;
    if (clean === SHARED_WORKTREE_EXCLUDE_BLOCK_START) startLines.push(i);
    else if (clean === SHARED_WORKTREE_EXCLUDE_BLOCK_END) endLines.push(i);
  }

  // Only edit when there is either no managed block at all, or exactly one
  // standalone, properly paired block. Never match substrings inside comments
  // or rewrite malformed/duplicate blocks.
  if (startLines.length === 0 && endLines.length === 0) {
    const blockLines = [
      SHARED_WORKTREE_EXCLUDE_BLOCK_START,
      anchoredEntry,
      SHARED_WORKTREE_EXCLUDE_BLOCK_END,
    ];
    const sepPrefix = hasTrailingNewline ? '' : lineEnd;
    return {
      ok: true,
      changed: true,
      next: `${existing}${sepPrefix}${blockLines.join(lineEnd)}${lineEnd}`,
    };
  }
  if (startLines.length !== 1 || endLines.length !== 1 || startLines[0]! >= endLines[0]!) {
    return { ok: false };
  }
  const startIdx = startLines[0]!;
  const endIdx = endLines[0]!;
  const entries = new Set<string>();
  for (let i = startIdx + 1; i < endIdx; i += 1) {
    const clean = (rawLines[i]!.endsWith('\r') ? rawLines[i]!.slice(0, -1) : rawLines[i]!);
    if (clean.length > 0 && !clean.startsWith('#')) {
      entries.add(clean);
    }
  }
  if (entries.has(anchoredEntry)) return { ok: true, changed: false, next: existing };
  entries.add(anchoredEntry);
  const blockLines = [
    SHARED_WORKTREE_EXCLUDE_BLOCK_START,
    ...[...entries].sort(),
    SHARED_WORKTREE_EXCLUDE_BLOCK_END,
  ];
  const updatedLines = [
    ...rawLines.slice(0, startIdx),
    ...blockLines,
    ...rawLines.slice(endIdx + 1),
  ];
  return {
    ok: true,
    changed: true,
    next: updatedLines.join('\n') + (hasTrailingNewline ? '\n' : ''),
  };
}

async function acquireExcludeLock(lockPath: string): Promise<{ handle: FileHandle; token: string } | undefined> {
  const token = randomUUID();
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() })).catch(() => undefined);
      return { handle, token };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return undefined;
      // Never steal/unlink another writer's lock by age; wait boundedly and fail open.
      await sleep(LOCK_RETRY_DELAY_MS);
    }
  }
  return undefined;
}

async function releaseExcludeLock(lockPath: string, lock: { handle: FileHandle; token: string }): Promise<void> {
  await lock.handle.close().catch(() => undefined);
  const raw = await readFile(lockPath, 'utf8').catch(() => undefined);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed.token === lock.token) {
      await unlink(lockPath).catch(() => undefined);
    }
  } catch {
    // Unknown or corrupted lock content: leave untouched rather than deleting another holder's lock.
  }
}

async function writeFileAtomically(dir: string, targetPath: string, content: string): Promise<void> {
  const tmpPath = join(dir, `exclude.imcodes.tmp.${process.pid}.${randomUUID()}`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function withExcludeLock<T>(
  worktreePath: string,
  resolveCommonGitDir: (wtPath: string) => Promise<string | undefined>,
  fn: (ctx: { infoDir: string; excludePath: string }) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; reason: 'exclude_failed' }> {
  const commonDir = await resolveCommonGitDir(worktreePath);
  if (!commonDir) return { ok: false, reason: 'exclude_failed' };
  const infoDir = join(commonDir, 'info');
  try {
    await mkdir(infoDir, { recursive: true });
  } catch {
    return { ok: false, reason: 'exclude_failed' };
  }
  const infoDirStat = await lstat(infoDir).catch(() => undefined);
  if (!infoDirStat || infoDirStat.isSymbolicLink() || !infoDirStat.isDirectory()) {
    return { ok: false, reason: 'exclude_failed' };
  }
  const excludePath = join(infoDir, 'exclude');
  const lockPath = join(infoDir, 'exclude.imcodes.lock');
  const lock = await acquireExcludeLock(lockPath);
  if (!lock) return { ok: false, reason: 'exclude_failed' };
  try {
    const value = await fn({ infoDir, excludePath });
    return { ok: true, value };
  } finally {
    await releaseExcludeLock(lockPath, lock);
  }
}

async function ensureInfoExcludeEntryLocked(
  infoDir: string,
  excludePath: string,
  worktreePath: string,
  relNodeModules: string,
  checkIgnored: (worktreePath: string, relPath: string) => Promise<boolean | undefined>,
): Promise<{ ok: true } | { ok: false; reason: 'exclude_failed' | 'not_ignored'; detail?: string }> {
  try {
    const existingStat = await lstat(excludePath).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return null;
      return undefined;
    });
    if (existingStat === undefined) return { ok: false, reason: 'exclude_failed' };
    if (existingStat !== null && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      return { ok: false, reason: 'exclude_failed' };
    }
    const existing = existingStat ? await readFile(excludePath, 'utf8') : '';
    const anchoredEntry = `/${escapeGitignorePattern(relNodeModules)}`;
    const merged = mergeExcludeBlock(existing, anchoredEntry);
    if (!merged.ok) {
      return { ok: false, reason: 'exclude_failed', detail: 'malformed_exclude_block' };
    }
    if (merged.changed) {
      await writeFileAtomically(infoDir, excludePath, merged.next);
    }
    // Re-verify that git actually ignores the slash-less symlink path now;
    // higher-priority negation rules (e.g. `!/node_modules` in `.gitignore`)
    // override `info/exclude`, in which case roll back our edit and skip linking.
    const effective = await checkIgnored(worktreePath, relNodeModules);
    if (effective !== true) {
      if (merged.changed) {
        if (existingStat) {
          await writeFileAtomically(infoDir, excludePath, existing).catch(() => undefined);
        } else {
          await unlink(excludePath).catch(() => undefined);
        }
      }
      return {
        ok: false,
        reason: 'not_ignored',
        detail: effective === false ? 'negated_by_ignore_rule' : 'check_ignore_failed',
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'exclude_failed' };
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
    const relNodeModules = rel === '.' ? 'node_modules' : `${rel}/node_modules`;
    if (rel !== '.' && !canEncodeGitignorePath(relNodeModules)) {
      result.skipped.push({ rel, reason: 'invalid_path' });
      continue;
    }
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

    const holders = await checkTracked(worktreeReal, [relNodeModules]);
    if (!holders || holders.has(relNodeModules)) {
      result.skipped.push({ rel, reason: 'tracked_files' });
      continue;
    }
    // Hold the per-repo exclude lock across ignore verification, speculative
    // `info/exclude` update/rollback, TOCTOU identity re-check, and symlink
    // creation so no concurrent worktree can observe a rule that is later rolled back.
    const locked = await withExcludeLock(worktreeReal, resolveCommonGitDir, async ({ infoDir, excludePath }) => {
      const dirIgnored = await checkIgnored(worktreeReal, `${relNodeModules}/`);
      if (dirIgnored !== true) {
        return { linked: false as const, reason: 'not_ignored' as const };
      }

      const linkIgnored = await checkIgnored(worktreeReal, relNodeModules);
      if (linkIgnored === undefined) {
        return { linked: false as const, reason: 'not_ignored' as const, detail: 'check_ignore_failed' };
      }
      if (!linkIgnored) {
        const excluded = await ensureInfoExcludeEntryLocked(
          infoDir,
          excludePath,
          worktreeReal,
          relNodeModules,
          checkIgnored,
        );
        if (!excluded.ok) {
          return {
            linked: false as const,
            reason: excluded.reason,
            ...(excluded.detail ? { detail: excluded.detail } : {}),
          };
        }
      }

      // Re-verify both source and target parent realpaths & directory identities
      // immediately before creating the symlink to close TOCTOU swaps during async checks.
      const [srcNmStatNow, srcNmRealNow, wtPkgNow] = await Promise.all([
        lstat(srcNodeModules).catch(() => undefined),
        realpath(srcNodeModules).catch(() => undefined),
        resolveRealWorktreePkgDir(worktreeReal, rel),
      ]);
      if (
        !srcNmStatNow
        || srcNmStatNow.isSymbolicLink()
        || !srcNmStatNow.isDirectory()
        || !srcNmRealNow
        || srcNmRealNow !== srcNmReal
        || !isWithin(projectReal, srcNmRealNow)
        || srcNmStatNow.dev !== srcNmStat.dev
        || srcNmStatNow.ino !== srcNmStat.ino
      ) {
        return { linked: false as const, reason: 'source_not_dir' as const };
      }
      if (
        !wtPkgNow.ok
        || wtPkgNow.path !== wtPkg.path
        || wtPkgNow.dev !== wtPkg.dev
        || wtPkgNow.ino !== wtPkg.ino
      ) {
        return {
          linked: false as const,
          reason: wtPkgNow.ok ? 'worktree_symlink_escape' as const : wtPkgNow.reason,
        };
      }
      const wtNodeModulesNow = join(wtPkgNow.path, 'node_modules');
      const existingWtNmNow = await lstat(wtNodeModulesNow).catch((error: unknown) => {
        if (errorCode(error) === 'ENOENT') return null;
        return error;
      });
      if (existingWtNmNow !== null) {
        const reason = existingWtNmNow instanceof Error || (typeof existingWtNmNow === 'object' && 'code' in existingWtNmNow)
          ? 'link_error' as const
          : 'already_exists' as const;
        return { linked: false as const, reason };
      }

      try {
        await linkFn(srcNmRealNow, wtNodeModulesNow, linkType);
        return { linked: true as const };
      } catch (error) {
        return { linked: false as const, reason: 'link_error' as const, detail: errorCode(error) ?? String(error) };
      }
    });

    if (!locked.ok) {
      result.skipped.push({ rel, reason: locked.reason });
    } else if (locked.value.linked) {
      result.linked.push(rel);
    } else {
      result.skipped.push({
        rel,
        reason: locked.value.reason,
        ...(locked.value.detail ? { detail: locked.value.detail } : {}),
      });
    }
  }

  return result;
}
