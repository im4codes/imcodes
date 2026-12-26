/**
 * Disk hygiene for pair worktrees.
 *
 * A finished pair's worktree keeps its commits and any unsaved work for as long
 * as the workspace sweep decides (up to seven days, indefinitely when it holds
 * unintegrated commits), but its rebuildable weight -- node_modules above all,
 * 1-2.4 GB per pair -- has no reason to outlive the pair. This module removes
 * exactly that weight and nothing else:
 *
 *  - only paths git itself reports as ignored (`ls-files --others --ignored`),
 *    never tracked files and never untracked source;
 *  - only directories whose name is in TASK_PAIR_HEAVY_DIR_NAMES;
 *  - a path holding any tracked file (a force-added file under an ignored
 *    directory) is left alone;
 *  - a symlink is unlinked, never followed (the shared-testdeps pattern);
 *  - deletion runs out of process (`rm -rf`) or on libuv's thread pool, one
 *    directory at a time, so the daemon's main thread never walks the tree.
 *
 * It also reads free space on the worktree volume and classifies it, so the
 * scheduler can reclaim closed pairs oldest-first before the volume fills.
 */
import { execFileOffMainCallback as execFile } from '../../util/exec-helper.js';
import { chmod, lstat, readdir, realpath, rm, rmdir, statfs, unlink } from 'node:fs/promises';
import path, { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import {
  TASK_PAIR_DISK_CRITICAL_FREE_BYTES,
  TASK_PAIR_DISK_CRITICAL_FREE_FRACTION,
  TASK_PAIR_DISK_LEVELS,
  TASK_PAIR_DISK_LOW_FREE_BYTES,
  TASK_PAIR_DISK_LOW_FREE_FRACTION,
  TASK_PAIR_DISK_RECOVERY_FACTOR,
  TASK_PAIR_HEAVY_DIR_NAMES,
  type TaskPairDiskLevel,
} from '../../../shared/task-pair.js';

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const PATHSPEC_BATCH = 100;
/** A 2 GB node_modules tree removes in seconds; this only bounds a wedged filesystem. */
const REMOVE_TIMEOUT_MS = 10 * 60_000;
const HEAVY = new Set<string>(TASK_PAIR_HEAVY_DIR_NAMES);

function git(repoPath: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile('git', ['--no-optional-locks', '--literal-pathspecs', '-C', repoPath, ...args], {
      timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true,
    }, (error, stdout) => resolvePromise(error ? undefined : String(stdout ?? '')));
  });
}

/** Ignored, untracked entries git lists for the worktree (fully ignored directories collapsed to `dir/`). */
export async function listIgnoredEntries(repoPath: string): Promise<string[] | undefined> {
  const out = await git(repoPath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  return out === undefined ? undefined : out.split('\0').filter(Boolean);
}

/** Untracked, non-ignored entries git lists for the worktree (directories collapsed to `dir/`). */
export async function listUntrackedEntries(repoPath: string): Promise<string[] | undefined> {
  const out = await git(repoPath, ['ls-files', '-z', '--others', '--exclude-standard', '--directory']);
  return out === undefined ? undefined : out.split('\0').filter(Boolean);
}

/** Untracked entries reported by `git status --porcelain=v2 -z --untracked-files=normal` (trailing slashes stripped). */
export async function listStatusUntrackedPaths(repoPath: string): Promise<string[] | undefined> {
  const out = await git(repoPath, ['status', '--porcelain=v2', '-z', '--untracked-files=normal']);
  if (out === undefined) return undefined;
  const entries = out.split('\0').filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.startsWith('? ')) {
      const normalized = entry.slice(2).replace(/\/+$/, '');
      if (normalized) paths.push(normalized);
    } else if (entry.startsWith('2 ')) {
      // Rename/copy v2 records emit the original path as the next NUL token.
      i += 1;
    }
  }
  return paths;
}

function isHeavyCandidatePath(entry: string): string | undefined {
  const normalized = entry.replace(/\/+$/, '');
  if (!normalized || isAbsolute(normalized) || normalized.split('/').includes('..')) return undefined;
  return HEAVY.has(normalized.split('/').at(-1)!) ? normalized : undefined;
}

async function filterExistingSymlinks(repoPath: string, candidates: readonly string[]): Promise<string[]> {
  const links: string[] = [];
  for (const rel of candidates) {
    const absolute = toAbsoluteCandidate(repoPath, rel);
    if (!absolute) continue;
    const info = await lstat(absolute).catch(() => undefined);
    if (info?.isSymbolicLink()) links.push(rel);
  }
  return links;
}

/** Repo-relative paths of untracked symlinks whose basename is in TASK_PAIR_HEAVY_DIR_NAMES and hold no tracked files. */
export async function listUntrackedHeavySymlinkPaths(
  repoPath: string,
  deps: { listUntracked?: typeof listUntrackedEntries; tracked?: typeof trackedUnder } = {},
): Promise<string[] | undefined> {
  const untracked = await (deps.listUntracked ?? listUntrackedEntries)(repoPath);
  if (!untracked) return undefined;
  const raw = [...new Set(untracked.map(isHeavyCandidatePath).filter((v): v is string => v !== undefined))];
  if (raw.length === 0) return [];
  const symlinks = await filterExistingSymlinks(repoPath, raw);
  if (symlinks.length === 0) return [];
  const holders = await (deps.tracked ?? trackedUnder)(repoPath, symlinks);
  if (!holders) return undefined;
  return symlinks.filter((entry) => !holders.has(entry));
}

/**
 * True when every untracked status entry in `repoPath` is a strippable heavy symlink
 * (not overlapping `keepPaths`). Pure read-only check suitable for `dryRun`.
 */
export async function hasOnlyStrippableHeavySymlinks(
  repoPath: string,
  options: { keepPaths?: readonly string[] } = {},
): Promise<{ allStrippable: boolean; paths: string[] } | undefined> {
  const [statusUntracked, heavySymlinks] = await Promise.all([
    listStatusUntrackedPaths(repoPath),
    listUntrackedHeavySymlinkPaths(repoPath),
  ]);
  if (!statusUntracked || !heavySymlinks) return undefined;
  if (statusUntracked.length === 0) return { allStrippable: true, paths: [] };
  const root = await realpath(repoPath).catch(() => undefined);
  if (!root) return undefined;
  const allowed = new Set(heavySymlinks);
  const keepPaths = options.keepPaths ?? [];
  for (const rel of statusUntracked) {
    if (!allowed.has(rel)) return { allStrippable: false, paths: [] };
    const absolute = toAbsoluteCandidate(repoPath, rel);
    if (!absolute) return { allStrippable: false, paths: [] };
    if (keepPaths.some((keep) => overlaps(absolute, keep))) return { allStrippable: false, paths: [] };
    const parent = await realpath(dirname(absolute)).catch(() => undefined);
    if (!parent || (parent !== root && !parent.startsWith(`${root}${sep}`))) return { allStrippable: false, paths: [] };
  }
  return { allStrippable: true, paths: statusUntracked };
}

/** Which of the given repo-relative paths contain a tracked file. */
export async function trackedUnder(repoPath: string, paths: readonly string[]): Promise<Set<string> | undefined> {
  const holders = new Set<string>();
  for (let i = 0; i < paths.length; i += PATHSPEC_BATCH) {
    const batch = paths.slice(i, i + PATHSPEC_BATCH);
    const out = await git(repoPath, ['ls-files', '-z', '--', ...batch]);
    if (out === undefined) return undefined;
    for (const file of out.split('\0').filter(Boolean)) {
      for (const candidate of batch) if (file === candidate || file.startsWith(`${candidate}/`)) holders.add(candidate);
    }
  }
  return holders;
}

export type StrippableCandidateSource = 'ignored' | 'untracked_symlink';

export interface StrippableCandidate {
  path: string;
  source: StrippableCandidateSource;
  dev?: number;
  ino?: number;
  isSymbolicLink?: boolean;
  isDirectory?: boolean;
}

/** Repo-relative candidates preserving source and initial identity/type metadata. */
export async function listStrippableCandidates(
  repoPath: string,
  deps: { listIgnored?: typeof listIgnoredEntries; listUntracked?: typeof listUntrackedEntries; tracked?: typeof trackedUnder } = {},
): Promise<StrippableCandidate[] | undefined> {
  const ignored = await (deps.listIgnored ?? listIgnoredEntries)(repoPath);
  if (!ignored) return undefined;
  const ignoredCandidates = ignored
    .map(isHeavyCandidatePath)
    .filter((entry): entry is string => entry !== undefined);
  // Only scan untracked entries when explicitly supplied or using the real git default,
  // so unit tests injecting only `listIgnored` never invoke git unexpectedly.
  const untracked = deps.listUntracked
    ? await deps.listUntracked(repoPath)
    : (deps.listIgnored ? [] : await listUntrackedEntries(repoPath));
  if (!untracked) return undefined;
  const untrackedRaw = untracked
    .map(isHeavyCandidatePath)
    .filter((entry): entry is string => entry !== undefined);
  const untrackedSymlinks = untrackedRaw.length > 0 ? await filterExistingSymlinks(repoPath, untrackedRaw) : [];
  const byPath = new Map<string, StrippableCandidateSource>();
  for (const rel of ignoredCandidates) byPath.set(rel, 'ignored');
  for (const rel of untrackedSymlinks) {
    if (!byPath.has(rel)) byPath.set(rel, 'untracked_symlink');
  }
  if (byPath.size === 0) return [];
  const allPaths = [...byPath.keys()];
  const holders = await (deps.tracked ?? trackedUnder)(repoPath, allPaths);
  // Fail closed: if git cannot say whether a candidate holds tracked files, remove nothing.
  if (!holders) return undefined;
  const result: StrippableCandidate[] = [];
  for (const entry of allPaths) {
    if (holders.has(entry)) continue;
    const absolute = toAbsoluteCandidate(repoPath, entry);
    const st = absolute ? await lstat(absolute).catch(() => undefined) : undefined;
    result.push({
      path: entry,
      source: byPath.get(entry)!,
      ...(st ? { dev: st.dev, ino: st.ino, isSymbolicLink: st.isSymbolicLink(), isDirectory: st.isDirectory() } : {}),
    });
  }
  return result;
}

/** Repo-relative, slash-separated paths of the heavy ignored directories (or untracked heavy symlinks) in a worktree. */
export async function listStrippablePaths(
  repoPath: string,
  deps: { listIgnored?: typeof listIgnoredEntries; listUntracked?: typeof listUntrackedEntries; tracked?: typeof trackedUnder } = {},
): Promise<string[] | undefined> {
  const candidates = await listStrippableCandidates(repoPath, deps);
  return candidates?.map((entry) => entry.path);
}

function execRemove(targetPath: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile('rm', ['-rf', '--', targetPath], { timeout: REMOVE_TIMEOUT_MS }, (error) => resolvePromise(!error));
  });
}

/** Relax read-only bits inside a directory tree without ever following symlinks. */
async function relaxTreePermissions(absolutePath: string): Promise<void> {
  const stack: string[] = [absolutePath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const info = await lstat(current).catch(() => undefined);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      if ((info.mode & 0o700) !== 0o700) {
        await chmod(current, (info.mode & 0o777) | 0o700).catch(() => {});
      }
      const entries = await readdir(current).catch(() => []);
      for (const name of entries) stack.push(path.join(current, name));
    } else if (info.isFile() && (info.mode & 0o200) === 0) {
      await chmod(current, (info.mode & 0o777) | 0o600).catch(() => {});
    }
  }
}

/**
 * Remove one directory tree without touching the main thread: `rm -rf` in a
 * child process where it exists, libuv's thread pool otherwise (Windows).
 * Never follows a symlink; a symlink is only unlinked. On EACCES/EPERM,
 * relaxes read-only permissions (never following symlinks) and retries once.
 */
export async function removeTree(absolutePath: string): Promise<void> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink() || info.isFile()) {
    await unlink(absolutePath);
    return;
  }
  if (!info.isDirectory()) return;
  if (process.platform !== 'win32' && await execRemove(absolutePath)) return;
  try {
    await rm(absolutePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    await relaxTreePermissions(absolutePath);
    await rm(absolutePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/**
 * Best-effort cleanup of an empty `deck_*` session parent directory left behind
 * after removing a `pair_*` or `asg_*` assignment directory. Never removes the
 * worktrees root, namespace directory, or any non-`deck_*` directory.
 */
export async function removeEmptySessionParentDir(assignmentDir: string, worktreesRoot?: string): Promise<boolean> {
  const parent = dirname(assignmentDir);
  if (!basename(parent).startsWith('deck_')) return false;
  if (worktreesRoot) {
    const rel = relative(path.resolve(worktreesRoot), path.resolve(parent));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  }
  try {
    await rmdir(parent);
    return true;
  } catch {
    return false;
  }
}

export interface StripDeps {
  listIgnored?: typeof listIgnoredEntries;
  listUntracked?: typeof listUntrackedEntries;
  tracked?: typeof trackedUnder;
  remove?: (absolutePath: string) => Promise<void>;
  /** Asked before every removal: false stops the strip (the pair was reopened or changed). */
  stillEligible?: () => boolean | Promise<boolean>;
  /** Optional override checking whether a live process has cwd inside `path`. */
  hasProcessInside?: (path: string) => Promise<boolean>;
  /** Absolute paths that must survive, and everything above or below them (a deliverable not yet copied). */
  keepPaths?: readonly string[];
}

export interface StripResult {
  ok: boolean;
  /** Repo-relative paths removed. */
  removed: string[];
  /** Candidates left alone, with why. */
  skipped: Array<{ path: string; reason: 'kept_path' | 'outside_worktree' | 'symlinked_parent' | 'missing' | 'type_changed' | 'tracked' | 'not_ignored' | 'error' }>;
  /** The pair changed mid-strip; nothing further was removed. */
  aborted: boolean;
}

/**
 * Absolute path of a git-reported, slash-separated relative path inside the
 * worktree, or undefined when it would escape it. `pathApi` lets the Windows
 * spelling be tested on any host.
 */
export function toAbsoluteCandidate(repoPath: string, rel: string, pathApi: typeof path.posix = path): string | undefined {
  const segments = rel.split('/');
  if (!rel || pathApi.isAbsolute(rel) || segments.some((segment) => segment === '' || segment === '..')) return undefined;
  const absolute = pathApi.join(repoPath, ...segments);
  const inside = pathApi.relative(repoPath, absolute);
  return inside.startsWith('..') || pathApi.isAbsolute(inside) ? undefined : absolute;
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

/** Strip a worktree's rebuildable ignored directories. Commits, tracked files and uncommitted work are never touched. */
export async function stripHeavyIgnoredDirs(repoPath: string, deps: StripDeps = {}): Promise<StripResult> {
  const result: StripResult = { ok: false, removed: [], skipped: [], aborted: false };
  const candidates = await listStrippableCandidates(repoPath, { listIgnored: deps.listIgnored, listUntracked: deps.listUntracked, tracked: deps.tracked });
  if (!candidates) return result;
  result.ok = true;
  const root = await realpath(repoPath).catch(() => undefined);
  if (!root) return result;
  const hasRealGit = !deps.listIgnored;
  const checkTracked = deps.tracked ?? trackedUnder;
  for (const candidate of candidates) {
    const rel = candidate.path;
    if (deps.stillEligible && !(await deps.stillEligible())) { result.aborted = true; return result; }
    const absolute = toAbsoluteCandidate(repoPath, rel);
    if (!absolute) { result.skipped.push({ path: rel, reason: 'outside_worktree' }); continue; }
    if ((deps.keepPaths ?? []).some((keep) => overlaps(absolute, keep))) { result.skipped.push({ path: rel, reason: 'kept_path' }); continue; }
    // The parent chain must resolve inside the worktree: a symlinked parent
    // would make this delete somewhere else.
    const parent = await realpath(dirname(absolute)).catch(() => undefined);
    if (!parent || (parent !== root && !parent.startsWith(`${root}${sep}`))) { result.skipped.push({ path: rel, reason: 'symlinked_parent' }); continue; }
    const entryStat = await lstat(absolute).catch(() => undefined);
    if (!entryStat) { result.skipped.push({ path: rel, reason: 'missing' }); continue; }
    // Re-verify expected entry type after async eligibility checks: a symlink or directory
    // replaced by a regular file (or an untracked symlink replaced by a directory) MUST survive.
    if (candidate.source === 'untracked_symlink') {
      if (!entryStat.isSymbolicLink() || !HEAVY.has(basename(rel))) {
        result.skipped.push({ path: rel, reason: 'type_changed' });
        continue;
      }
    } else if (!entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
      result.skipped.push({ path: rel, reason: 'type_changed' });
      continue;
    }
    // Re-check tracked status and (for ignored entries under real git) ignore eligibility BEFORE
    // the final parent-chain and entry identity/type verification right before removal.
    const trackedNow = await checkTracked(repoPath, [rel]);
    if (!trackedNow || trackedNow.has(rel)) {
      result.skipped.push({ path: rel, reason: 'tracked' });
      continue;
    }
    if (candidate.source === 'ignored' && hasRealGit) {
      const stillIgnoredOut = await git(repoPath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', rel]);
      const stillIgnored = stillIgnoredOut !== undefined
        && stillIgnoredOut.split('\0').filter(Boolean).some((entry) => entry.replace(/\/+$/, '') === rel);
      if (!stillIgnored) {
        result.skipped.push({ path: rel, reason: 'not_ignored' });
        continue;
      }
    }
    // Final parent-chain realpath and lstat/dev/ino/type verification AFTER all async Git checks,
    // immediately before unlinking or removing the entry.
    const finalParent = await realpath(dirname(absolute)).catch(() => undefined);
    if (!finalParent || (finalParent !== root && !finalParent.startsWith(`${root}${sep}`))) {
      result.skipped.push({ path: rel, reason: 'symlinked_parent' });
      continue;
    }
    const finalStat = await lstat(absolute).catch(() => undefined);
    if (!finalStat) { result.skipped.push({ path: rel, reason: 'missing' }); continue; }
    const sameIdentity = finalStat.dev === entryStat.dev && finalStat.ino === entryStat.ino
      && (candidate.dev === undefined || finalStat.dev === candidate.dev)
      && (candidate.ino === undefined || finalStat.ino === candidate.ino);
    const expectedTypeMatches = candidate.source === 'untracked_symlink'
      ? finalStat.isSymbolicLink() && HEAVY.has(basename(rel))
      : (finalStat.isDirectory() || finalStat.isSymbolicLink())
        && (candidate.isSymbolicLink === undefined || finalStat.isSymbolicLink() === candidate.isSymbolicLink)
        && (candidate.isDirectory === undefined || finalStat.isDirectory() === candidate.isDirectory);
    if (!sameIdentity || !expectedTypeMatches) {
      result.skipped.push({ path: rel, reason: 'type_changed' });
      continue;
    }
    try {
      if (deps.remove) {
        await deps.remove(absolute);
      } else if (candidate.source === 'untracked_symlink' || finalStat.isSymbolicLink()) {
        // Dedicated symlink unlink path: never recursively deletes a directory or follows a link.
        await unlink(absolute);
      } else {
        await removeTree(absolute);
      }
      result.removed.push(rel);
    } catch {
      result.skipped.push({ path: rel, reason: 'error' });
    }
    // One directory at a time, with the loop yielded between them.
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  }
  return result;
}

/**
 * Strip a plain task directory (no git in it, so no ignore list to consult): ONLY directories whose name is in
 * TASK_PAIR_HEAVY_DIR_NAMES, at any depth, and never a file. `.git` is not entered. A `keepPaths` entry (a
 * deliverable named on DONE) and everything above or below it survives. Symlinks are never followed; a heavy-named
 * link is only unlinked.
 */
export async function stripHeavyNamedDirs(rootPath: string, deps: Pick<StripDeps, 'remove' | 'stillEligible' | 'keepPaths'> = {}): Promise<StripResult> {
  const result: StripResult = { ok: true, removed: [], skipped: [], aborted: false };
  const root = await realpath(rootPath).catch(() => undefined);
  if (!root) return { ...result, ok: false };
  const candidates: Array<{ path: string; kind: 'symlink' | 'dir' }> = [];
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const entries = await readdir(path.join(root, relDir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (HEAVY.has(entry.name) && entry.isSymbolicLink()) candidates.push({ path: rel, kind: 'symlink' });
      else if (HEAVY.has(entry.name) && entry.isDirectory()) candidates.push({ path: rel, kind: 'dir' });
      else if (entry.isDirectory() && entry.name !== '.git') stack.push(rel);
    }
  }
  for (const candidate of candidates) {
    const rel = candidate.path;
    if (deps.stillEligible && !(await deps.stillEligible())) { result.aborted = true; return result; }
    const absolute = toAbsoluteCandidate(root, rel);
    if (!absolute) { result.skipped.push({ path: rel, reason: 'outside_worktree' }); continue; }
    if ((deps.keepPaths ?? []).some((keep) => overlaps(absolute, keep))) { result.skipped.push({ path: rel, reason: 'kept_path' }); continue; }
    const entryStat = await lstat(absolute).catch(() => undefined);
    if (!entryStat) { result.skipped.push({ path: rel, reason: 'missing' }); continue; }
    if (candidate.kind === 'symlink' ? !entryStat.isSymbolicLink() : !entryStat.isDirectory()) {
      result.skipped.push({ path: rel, reason: 'type_changed' });
      continue;
    }
    try {
      if (deps.remove) await deps.remove(absolute);
      else if (candidate.kind === 'symlink') await unlink(absolute);
      else await removeTree(absolute);
      result.removed.push(rel);
    } catch {
      result.skipped.push({ path: rel, reason: 'error' });
    }
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  }
  return result;
}

// ── free space ──────────────────────────────────────────────────────────────

export interface DiskReading {
  freeBytes: number;
  totalBytes: number;
}

/** Free space on the volume holding `path` (the nearest existing ancestor when it does not exist yet). */
export async function readVolumeSpace(path: string): Promise<DiskReading | undefined> {
  let probe = path;
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const stats = await statfs(probe);
      const totalBytes = Number(stats.blocks) * Number(stats.bsize);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(totalBytes) && Number.isFinite(freeBytes) && totalBytes > 0 ? { freeBytes, totalBytes } : undefined;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return undefined;
      probe = parent;
    }
  }
  return undefined;
}

function classify(reading: DiskReading, factor: number): TaskPairDiskLevel {
  const fraction = reading.freeBytes / reading.totalBytes;
  if (reading.freeBytes < TASK_PAIR_DISK_CRITICAL_FREE_BYTES * factor
    || fraction < TASK_PAIR_DISK_CRITICAL_FREE_FRACTION * factor) return 'critical';
  if (reading.freeBytes < TASK_PAIR_DISK_LOW_FREE_BYTES * factor
    || fraction < TASK_PAIR_DISK_LOW_FREE_FRACTION * factor) return 'low';
  return 'ok';
}

export function diskLevelRank(level: TaskPairDiskLevel): number {
  return TASK_PAIR_DISK_LEVELS.indexOf(level);
}

export function isDiskLevel(value: unknown): value is TaskPairDiskLevel {
  return typeof value === 'string' && (TASK_PAIR_DISK_LEVELS as readonly string[]).includes(value);
}

/**
 * The level for a reading, given the last announced one. Getting worse is
 * immediate; getting better needs free space RECOVERY_FACTOR times above the
 * threshold, so a volume hovering at a boundary does not announce over and over.
 */
export function classifyDiskLevel(reading: DiskReading, previous: TaskPairDiskLevel = 'ok'): TaskPairDiskLevel {
  const raw = classify(reading, 1);
  if (diskLevelRank(previous) <= diskLevelRank(raw)) return raw;
  const relaxed = classify(reading, TASK_PAIR_DISK_RECOVERY_FACTOR);
  return diskLevelRank(relaxed) < diskLevelRank(previous) ? relaxed : previous;
}

// ── test seam ───────────────────────────────────────────────────────────────

export interface TaskPairHygieneDeps extends StripDeps {
  /** Free-space reader for the worktree volume. */
  readSpace?: (path: string) => Promise<DiskReading | undefined>;
  /** Overrides the worktrees root the reader is pointed at. */
  worktreesRoot?: string;
}

let testDeps: TaskPairHygieneDeps | undefined;

export function setTaskPairHygieneDepsForTests(deps: TaskPairHygieneDeps | undefined): void {
  testDeps = deps;
}

export function taskPairHygieneDeps(): TaskPairHygieneDeps {
  return testDeps ?? {};
}

/**
 * Free space for the worktree volume. Under Vitest the real machine's free
 * space is never consulted unless a test injects a reader: a nearly full dev
 * or CI disk must not make unrelated workspace tests reclaim and notify.
 */
export async function readWorktreeVolumeSpace(root: string, deps: TaskPairHygieneDeps = taskPairHygieneDeps()): Promise<DiskReading | undefined> {
  if (deps.readSpace) return deps.readSpace(root);
  if (process.env.VITEST) return undefined;
  return readVolumeSpace(root);
}
