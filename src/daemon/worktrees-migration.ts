import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { expandUserStatePath, setDaemonWorktreesRoot } from '../config.js';
import { execFileOffMain, execFileOffMainCallback } from '../util/exec-helper.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { daemonProcessAppearsRunning, readInstanceLockMetadata } from './instance-lock.js';
import { acquireWorktreeRunLock, releaseWorktreeRunLock } from './supervision-worktree-gc.js';
import { resolveSupervisionWorktreesRoot } from './supervision-worktree-inspector.js';
import { resolveTaskPairsDbPath } from './task-pairs/store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const PROCESS_PROBE_TIMEOUT_MS = 20_000;
const GIT_TIMEOUT_MS = 30_000;
const MAX_DISCOVERY_DEPTH = 5;
const MIGRATION_JOURNAL_FILENAME = 'worktrees-migration-journal.json';
const MIGRATION_LOCK_FILENAME = 'worktrees-migration.lock';
const GC_LOCK_FILENAME = '.supervision-worktree-gc.lock';
const GC_JOURNAL_FILENAME = '.supervision-worktree-gc-journal.json';

export interface ActiveProcessMatch {
  pid: number;
  cwd: string;
  target: string;
}

export type ProcessProbeResult =
  | { ok: true; matches: ActiveProcessMatch[] }
  | { ok: false; reason: string };

export interface DiscoveredWorktreeRepo {
  srcRepo: string;
  dstRepo: string;
  srcMetadataPath?: string;
  dstMetadataPath?: string;
}

export type WorktreeMigrationBlockerKind =
  | 'gc_lock'
  | 'gc_journal_pending'
  | 'migration_lock'
  | 'daemon_running'
  | 'process_inside'
  | 'process_probe_unavailable'
  | 'destination_exists';

export interface WorktreeMigrationBlocker {
  kind: WorktreeMigrationBlockerKind;
  path: string;
  pid?: number;
  message: string;
}

export interface MigratedWorktreeRecord {
  srcRepo: string;
  dstRepo: string;
  method: 'git_worktree_move' | 'copy_repair' | 'rename' | 'copy' | 'recovered';
  metadataUpdated: boolean;
}

export interface FailedWorktreeRecord {
  srcRepo: string;
  dstRepo: string;
  error: string;
}

export interface WorktreesMigrationResult {
  ok: boolean;
  dryRun: boolean;
  blocked: boolean;
  sourceRoot: string;
  targetRoot: string;
  discovered: number;
  migrated: MigratedWorktreeRecord[];
  failed: FailedWorktreeRecord[];
  blockers: WorktreeMigrationBlocker[];
  dbUpdatedPairs: number;
  configUpdated: boolean;
}

export interface WorktreesMigrationOptions {
  targetRoot: string;
  sourceRoot?: string;
  cwd?: string;
  dryRun?: boolean;
  updateConfig?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface WorktreesMigrationDeps {
  findProcessesInside?: (paths: readonly string[]) => Promise<ActiveProcessMatch[]>;
  probeProcessesInside?: (paths: readonly string[]) => Promise<ProcessProbeResult>;
  isProcessAlive?: (pid: number) => boolean;
  isDaemonRunning?: (lockPath: string) => { running: boolean; pid?: number };
  forceCrossDeviceFallback?: boolean;
  verifyMovedWorktree?: (dstRepo: string, commonDir?: string) => Promise<void>;
  acquireGcLock?: (path: string, runId: string, now: number, pid: number, isAlive: (pid: number) => boolean) => Promise<boolean>;
  releaseGcLock?: (path: string, runId: string) => Promise<void>;
}

interface MigrationJournalRecord {
  srcRepo: string;
  dstRepo: string;
  preMoveSrcReal?: string;
  stagingBackup?: string;
  srcMetadataPath?: string;
  dstMetadataPath?: string;
  metadataUpdated: boolean;
  method: 'git_worktree_move' | 'copy_repair' | 'rename' | 'copy';
}

interface MigrationJournal {
  version: 1;
  sourceRoot: string;
  targetRoot: string;
  records: MigrationJournalRecord[];
  updatedAt: number;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function defaultIsDaemonRunning(lockPath: string): { running: boolean; pid?: number } {
  const lock = readInstanceLockMetadata(lockPath);
  if (!lock) return { running: false };
  return daemonProcessAppearsRunning(lock.pid)
    ? { running: true, pid: lock.pid }
    : { running: false };
}

function isPathInsideOrEqual(parentPath: string, childPath: string): boolean {
  const rel = relative(parentPath, childPath);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== '..';
}

function buildNormalizedTargets(paths: readonly string[]): Array<{ original: string; matchers: string[] }> {
  const normalizedTargets: Array<{ original: string; matchers: string[] }> = [];
  for (const input of paths) {
    const resolved = resolve(input);
    const matchers = [resolved];
    try {
      const real = realpathSync(resolved);
      if (real !== resolved) matchers.push(real);
    } catch {
      // Target may not exist on disk yet.
    }
    normalizedTargets.push({ original: resolved, matchers });
  }
  return normalizedTargets;
}

function matchTargetPath(
  candidatePath: string,
  targets: readonly { original: string; matchers: string[] }[],
): string | undefined {
  for (const entry of targets) {
    if (entry.matchers.some((m) => isPathInsideOrEqual(m, candidatePath))) {
      return entry.original;
    }
  }
  return undefined;
}

function runLsofFpn(args: string[]): Promise<ProcessProbeResult & { rawOutput?: string }> {
  return new Promise((resolvePromise) => {
    execFileOffMainCallback(
      'lsof',
      args,
      { timeout: PROCESS_PROBE_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = String(stdout ?? '');
        const errText = String(stderr ?? '').trim();
        const code = (error as { code?: unknown } | null)?.code;
        if (error) {
          if (code === 'ENOENT' || (typeof code === 'number' && code > 1) || !text.trim()) {
            resolvePromise({ ok: false, reason: `lsof_failed:${errText || String(code ?? error.message)}` });
            return;
          }
        }
        resolvePromise({ ok: true, matches: [], rawOutput: text });
      },
    );
  });
}

function parseLsofFpn(
  rawOutput: string,
  targets: readonly { original: string; matchers: string[] }[],
): ActiveProcessMatch[] {
  const matches: ActiveProcessMatch[] = [];
  const seen = new Set<string>();
  let currentPid: number | undefined;
  for (const line of rawOutput.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith('n') && currentPid && currentPid !== process.pid) {
      const filePath = line.slice(1);
      if (!filePath.startsWith('/')) continue;
      const target = matchTargetPath(filePath, targets);
      if (target) {
        const key = `${currentPid}\0${target}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push({ pid: currentPid, cwd: filePath, target });
        }
      }
    }
  }
  return matches;
}

/**
 * Fail-closed probe for processes holding a cwd or open file inside any target path.
 * Used by migration pre-flight and lock verification.
 */
export async function probeProcessesInsidePaths(paths: readonly string[]): Promise<ProcessProbeResult> {
  if (paths.length === 0) return { ok: true, matches: [] };
  if (process.platform === 'win32') {
    return { ok: false, reason: 'process_probe_unsupported_platform:win32' };
  }

  const targets = buildNormalizedTargets(paths);

  if (process.platform === 'linux') {
    let entries: string[];
    try {
      entries = await readdir('/proc');
    } catch (err) {
      return { ok: false, reason: `proc_unavailable:${err instanceof Error ? err.message : String(err)}` };
    }
    const pidDirs = entries.filter((name) => /^\d+$/.test(name));
    if (pidDirs.length === 0) {
      return { ok: false, reason: 'proc_unavailable:empty' };
    }

    const matches: ActiveProcessMatch[] = [];
    const seen = new Set<string>();
    const recordMatch = (pid: number, candidatePath: string) => {
      const target = matchTargetPath(candidatePath, targets);
      if (!target) return;
      const key = `${pid}\0${target}`;
      if (seen.has(key)) return;
      seen.add(key);
      matches.push({ pid, cwd: candidatePath, target });
    };

    for (const pidStr of pidDirs) {
      const pid = Number(pidStr);
      if (pid === process.pid) continue;
      const cwd = await readlink(`/proc/${pidStr}/cwd`).catch(() => undefined);
      if (cwd) recordMatch(pid, cwd);
      const fdEntries = await readdir(`/proc/${pidStr}/fd`).catch(() => [] as string[]);
      for (const fd of fdEntries) {
        const fdTarget = await readlink(`/proc/${pidStr}/fd/${fd}`).catch(() => undefined);
        if (fdTarget && fdTarget.startsWith('/')) recordMatch(pid, fdTarget);
      }
    }
    return { ok: true, matches };
  }

  const lsofRes = await runLsofFpn(['-nP', '-Fpn']);
  if (!lsofRes.ok) return lsofRes;
  return { ok: true, matches: parseLsofFpn(lsofRes.rawOutput ?? '', targets) };
}

/**
 * Find live processes whose current working directory is inside any target path.
 * Shared by workspace rehome checks (`workspace.ts`).
 */
export async function findProcessesInsidePaths(paths: readonly string[]): Promise<ActiveProcessMatch[]> {
  if (paths.length === 0 || process.platform === 'win32') return [];
  const targets = buildNormalizedTargets(paths);
  if (process.platform === 'linux') {
    const pids = await readdir('/proc').catch(() => [] as string[]);
    const matches: ActiveProcessMatch[] = [];
    for (const pidStr of pids) {
      if (!/^\d+$/.test(pidStr)) continue;
      const pid = Number(pidStr);
      if (pid === process.pid) continue;
      const cwd = await readlink(`/proc/${pidStr}/cwd`).catch(() => undefined);
      if (!cwd) continue;
      const target = matchTargetPath(cwd, targets);
      if (target) matches.push({ pid, cwd, target });
    }
    return matches;
  }
  const lsofRes = await runLsofFpn(['-nP', '-a', '-d', 'cwd', '-Fpn']);
  return lsofRes.ok ? parseLsofFpn(lsofRes.rawOutput ?? '', targets) : [];
}

function resolveCanonicalForAncestry(targetPath: string): string {
  let probe = resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      const real = realpathSync(probe);
      return trailing.length === 0 ? real : join(real, ...trailing.reverse());
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return resolve(targetPath);
      trailing.push(basename(probe));
      probe = parent;
    }
  }
}

async function assertCanonicalNonSymlinkDir(dirPath: string, label: string, allowMissing: boolean): Promise<void> {
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing ${label} symbolic link: ${dirPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`${label} exists and is not a directory: ${dirPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && allowMissing) return;
    throw err;
  }
}

/**
 * Walk every segment strictly inside `targetRoot` down to `candidatePath` (for both
 * `dstRepo` and `dstMetadataPath`), refusing symlinks, non-directory intermediates,
 * and physical path escapes outside `physicalTargetRoot`.
 */
async function assertTargetPathWithinRoot(
  targetRoot: string,
  physicalTargetRoot: string,
  candidatePath: string,
  isLeafDirectory: boolean,
): Promise<void> {
  const rel = relative(resolve(targetRoot), resolve(candidatePath));
  if (!isPathInsideOrEqual(resolve(targetRoot), resolve(candidatePath)) || rel === '') {
    throw new Error(`Destination path escapes target root: ${candidatePath}`);
  }
  await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', true);
  if (existsSync(targetRoot)) {
    const realRoot = await realpath(targetRoot);
    if (!isPathInsideOrEqual(physicalTargetRoot, realRoot)) {
      throw new Error(`Target worktrees directory resolves outside physical root: ${targetRoot}`);
    }
  }

  const segments = rel.split(/[\\/]/).filter(Boolean);
  let cursor = resolve(targetRoot);
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    const isLast = i === segments.length - 1;
    let st;
    try {
      st = await lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link component inside target directory: ${cursor}`);
    }
    if (!isLast || isLeafDirectory) {
      if (!st.isDirectory()) {
        throw new Error(`Target path component exists and is not a directory: ${cursor}`);
      }
      const realSeg = await realpath(cursor);
      if (!isPathInsideOrEqual(physicalTargetRoot, realSeg)) {
        throw new Error(`Target component resolves outside physical root: ${cursor}`);
      }
    }
  }
}

async function discoverWorktreeRepos(
  sourceRoot: string,
  targetRoot: string,
): Promise<DiscoveredWorktreeRepo[]> {
  if (!existsSync(sourceRoot)) return [];
  const discovered: DiscoveredWorktreeRepo[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (
        entry.name === '.git'
        || entry.name === '.DS_Store'
        || entry.name.startsWith('.supervision-worktree-gc')
        || /\.migrating-[0-9a-f-]+$/i.test(entry.name)
      ) continue;
      const fullPath = join(dir, entry.name);
      const st = await lstat(fullPath).catch(() => undefined);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;

      const gitMarker = await lstat(join(fullPath, '.git')).catch(() => undefined);
      if (gitMarker) {
        const relRepo = relative(sourceRoot, fullPath);
        const dstRepo = join(targetRoot, relRepo);
        const parentDir = dirname(fullPath);
        let srcMetadataPath: string | undefined;
        let dstMetadataPath: string | undefined;
        if (parentDir !== sourceRoot) {
          const metaCandidate = join(parentDir, 'metadata.json');
          const metaStat = await lstat(metaCandidate).catch(() => undefined);
          if (metaStat?.isFile() && !metaStat.isSymbolicLink()) {
            srcMetadataPath = metaCandidate;
            dstMetadataPath = join(targetRoot, relative(sourceRoot, metaCandidate));
          }
        }
        discovered.push({
          srcRepo: fullPath,
          dstRepo,
          ...(srcMetadataPath ? { srcMetadataPath, dstMetadataPath } : {}),
        });
        continue;
      }

      if (depth < MAX_DISCOVERY_DEPTH) {
        await walk(fullPath, depth + 1);
      }
    }
  }

  await walk(sourceRoot, 1);
  return discovered.sort((a, b) => a.srcRepo.localeCompare(b.srcRepo));
}

async function runGitCommand(args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const res = await execFileOffMain('git', args, { timeout: GIT_TIMEOUT_MS, windowsHide: true });
    return { ok: true, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  } catch (err) {
    const e = err as { stdout?: string | Uint8Array; stderr?: string | Uint8Array; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
    };
  }
}

async function gitSingleLine(args: string[]): Promise<string | undefined> {
  const res = await runGitCommand(args);
  if (!res.ok) return undefined;
  const line = res.stdout.trim();
  return line || undefined;
}

async function isGitRepoReadable(repoPath: string): Promise<boolean> {
  const res = await runGitCommand(['-C', repoPath, 'rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

async function worktreeListContains(commonDir: string, worktreePath: string): Promise<boolean> {
  const res = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'list', '--porcelain']);
  if (!res.ok) return false;
  const expectedReal = await realpath(worktreePath).catch(() => resolve(worktreePath));
  const expectedResolved = resolve(worktreePath);
  for (const line of res.stdout.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const raw = line.slice('worktree '.length).trim();
    const listedReal = await realpath(raw).catch(() => resolve(raw));
    if (listedReal === expectedReal || resolve(raw) === expectedResolved) {
      return true;
    }
  }
  return false;
}

function isCrossDeviceGitError(stderr: string): boolean {
  return /invalid cross-device link|cross-device|exdev/i.test(stderr);
}

async function pruneEmptyParents(startDir: string, stopAtRoot: string): Promise<void> {
  let current = resolve(startDir);
  const root = resolve(stopAtRoot);
  while (current !== root && current.startsWith(root + sep)) {
    try {
      await rmdir(current);
      current = dirname(current);
    } catch {
      break;
    }
  }
}

function writeJournalAtomic(journalPath: string, journal: MigrationJournal): void {
  const tmpPath = `${journalPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(journal, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, journalPath);
}

async function prepareAndWriteMetadataExclusive(
  srcMetadataPath: string,
  dstMetadataPath: string,
  dstRepo: string,
): Promise<void> {
  const rawMeta = await readFile(srcMetadataPath, 'utf8');
  const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid metadata JSON in ${srcMetadataPath}: expected JSON object`);
  }
  const updatedMeta = { ...parsed, repoPath: dstRepo };
  await mkdir(dirname(dstMetadataPath), { recursive: true });
  await writeFile(dstMetadataPath, JSON.stringify(updatedMeta), { encoding: 'utf8', flag: 'wx' });
}

async function migrateSingleRepo(
  repo: DiscoveredWorktreeRepo,
  targetRoot: string,
  physicalTargetRoot: string,
  deps: WorktreesMigrationDeps,
): Promise<MigrationJournalRecord> {
  const { srcRepo, dstRepo, srcMetadataPath, dstMetadataPath } = repo;

  await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstRepo, true);
  if (dstMetadataPath) {
    await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstMetadataPath, false);
    if (await lstat(dstMetadataPath).catch(() => undefined)) {
      throw new Error(`Destination metadata already exists: ${dstMetadataPath}`);
    }
  }
  if (await lstat(dstRepo).catch(() => undefined)) {
    throw new Error(`Destination worktree already exists: ${dstRepo}`);
  }

  const preMoveSrcReal = await realpath(srcRepo).catch(() => undefined);
  const commonDir = await gitSingleLine(['-C', srcRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const gitDir = await gitSingleLine(['-C', srcRepo, 'rev-parse', '--path-format=absolute', '--git-dir']);
  const isLinkedWorktree = Boolean(commonDir && gitDir && resolve(commonDir) !== resolve(gitDir));
  const commonDirExists = Boolean(commonDir && existsSync(commonDir));

  // Respect git worktree locks explicitly on both same-device and cross-device paths.
  if (isLinkedWorktree && gitDir && existsSync(join(gitDir, 'locked'))) {
    throw new Error(`Worktree is locked by git: ${srcRepo}`);
  }

  // Validate metadata BEFORE mutating disk so corrupt/unreadable metadata fails early.
  let parsedMetaForWrite: string | undefined;
  if (srcMetadataPath && dstMetadataPath) {
    const rawMeta = await readFile(srcMetadataPath, 'utf8');
    const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid metadata JSON in ${srcMetadataPath}: expected JSON object`);
    }
    parsedMetaForWrite = JSON.stringify({ ...parsed, repoPath: dstRepo });
  }

  await mkdir(dirname(dstRepo), { recursive: true });
  await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstRepo, true);

  let method: MigrationJournalRecord['method'];
  let stagingBackup: string | undefined;

  if (isLinkedWorktree && commonDir && commonDirExists) {
    const srcDev = (await stat(srcRepo)).dev;
    const dstDev = (await stat(dirname(dstRepo))).dev;
    const forceCopyRepair = Boolean(deps.forceCrossDeviceFallback) || srcDev !== dstDev;

    let useCopyRepair = forceCopyRepair;
    if (!forceCopyRepair) {
      const movedDirect = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'move', '--', srcRepo, dstRepo]);
      if (movedDirect.ok) {
        try {
          if (!(await isGitRepoReadable(dstRepo)) || !(await worktreeListContains(commonDir, dstRepo))) {
            throw new Error(`Moved worktree verification failed for ${dstRepo}`);
          }
          await deps.verifyMovedWorktree?.(dstRepo, commonDir);
          method = 'git_worktree_move';
        } catch (err) {
          await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'move', '--', dstRepo, srcRepo]);
          await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
          if (!(await isGitRepoReadable(srcRepo)) || !(await worktreeListContains(commonDir, srcRepo))) {
            throw new Error(`Worktree verification failed and rollback could not restore ${srcRepo}: ${err instanceof Error ? err.message : String(err)}`);
          }
          throw err;
        }
      } else if (isCrossDeviceGitError(movedDirect.stderr)) {
        if (!existsSync(join(dstRepo, '.git'))) {
          await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        }
        useCopyRepair = true;
      } else {
        throw new Error(movedDirect.stderr.trim() || `git worktree move failed for ${srcRepo}`);
      }
    }

    if (useCopyRepair) {
      await cp(srcRepo, dstRepo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      const backupPath = `${srcRepo}.migrating-${randomUUID()}`;
      await rename(srcRepo, backupPath);
      stagingBackup = backupPath;
      try {
        const repairRes = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'repair', '--', dstRepo]);
        if (!repairRes.ok) {
          throw new Error(repairRes.stderr.trim() || 'git worktree repair failed');
        }
        if (!(await isGitRepoReadable(dstRepo)) || !(await worktreeListContains(commonDir, dstRepo))) {
          throw new Error(`Repaired worktree verification failed for ${dstRepo}`);
        }
        await deps.verifyMovedWorktree?.(dstRepo, commonDir);
      } catch (err) {
        await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        await rename(backupPath, srcRepo).catch(() => undefined);
        await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'repair', '--', srcRepo]);
        if (!(await isGitRepoReadable(srcRepo)) || !(await worktreeListContains(commonDir, srcRepo))) {
          throw new Error(`Cross-device rollback could not restore git registration for ${srcRepo}: ${err instanceof Error ? err.message : String(err)}`);
        }
        throw err;
      }
      method = 'copy_repair';
    }
  } else {
    const hadGit = Boolean(gitDir);
    const srcDev = (await stat(srcRepo)).dev;
    const dstDev = (await stat(dirname(dstRepo))).dev;
    const useCopy = Boolean(deps.forceCrossDeviceFallback) || srcDev !== dstDev;
    if (!useCopy) {
      try {
        await rename(srcRepo, dstRepo);
        method = 'rename';
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
        await cp(srcRepo, dstRepo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        const backupPath = `${srcRepo}.migrating-${randomUUID()}`;
        await rename(srcRepo, backupPath);
        stagingBackup = backupPath;
        method = 'copy';
      }
    } else {
      await cp(srcRepo, dstRepo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      const backupPath = `${srcRepo}.migrating-${randomUUID()}`;
      await rename(srcRepo, backupPath);
      stagingBackup = backupPath;
      method = 'copy';
    }

    try {
      if (hadGit && !(await isGitRepoReadable(dstRepo))) {
        throw new Error(`Moved repository is not readable by git: ${dstRepo}`);
      }
      await deps.verifyMovedWorktree?.(dstRepo, commonDir);
    } catch (err) {
      if (stagingBackup) {
        await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        await rename(stagingBackup, srcRepo).catch(() => undefined);
      } else {
        await rename(dstRepo, srcRepo).catch(() => undefined);
      }
      throw err;
    }
  }

  let metadataUpdated = false;
  if (srcMetadataPath && dstMetadataPath && parsedMetaForWrite !== undefined) {
    try {
      await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstMetadataPath, false);
      await mkdir(dirname(dstMetadataPath), { recursive: true });
      await writeFile(dstMetadataPath, parsedMetaForWrite, { encoding: 'utf8', flag: 'wx' });
      metadataUpdated = true;
    } catch (err) {
      // Roll back repo & Git backlink on metadata failure so nothing is left half-migrated.
      await rm(dstMetadataPath, { force: true }).catch(() => undefined);
      if (isLinkedWorktree && commonDir && commonDirExists) {
        if (stagingBackup) {
          await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
          await rename(stagingBackup, srcRepo).catch(() => undefined);
          await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'repair', '--', srcRepo]);
        } else {
          await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'move', '--', dstRepo, srcRepo]);
          await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        }
      } else if (stagingBackup) {
        await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        await rename(stagingBackup, srcRepo).catch(() => undefined);
      } else {
        await rename(dstRepo, srcRepo).catch(() => undefined);
      }
      throw err;
    }
  }

  return {
    srcRepo,
    dstRepo,
    ...(preMoveSrcReal ? { preMoveSrcReal } : {}),
    ...(stagingBackup ? { stagingBackup } : {}),
    ...(srcMetadataPath ? { srcMetadataPath, dstMetadataPath } : {}),
    metadataUpdated,
    method: method!,
  };
}

interface PathRewriteRule {
  src: string;
  dst: string;
}

function rewritePathByRules(input: unknown, rules: readonly PathRewriteRule[]): string | undefined {
  if (typeof input !== 'string' || !input.trim()) return undefined;
  const resolvedInput = resolve(input);
  const canonicalInput = resolveCanonicalForAncestry(resolvedInput);
  for (const rule of rules) {
    if (resolvedInput === rule.src || canonicalInput === rule.src) {
      return rule.dst;
    }
    if (isPathInsideOrEqual(rule.src, resolvedInput)) {
      const rel = relative(rule.src, resolvedInput);
      return rel ? join(rule.dst, rel) : rule.dst;
    }
    if (isPathInsideOrEqual(rule.src, canonicalInput)) {
      const rel = relative(rule.src, canonicalInput);
      return rel ? join(rule.dst, rel) : rule.dst;
    }
  }
  return undefined;
}

function preflightTaskPairsDbWritable(env: NodeJS.ProcessEnv): void {
  const dbPath = resolveTaskPairsDbPath(env);
  assertNotRealImcodesPathInTests(dbPath, 'task-pairs.sqlite');
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK;');
  } finally {
    db.close();
  }
}

function updateTaskPairsDbPaths(
  rules: readonly PathRewriteRule[],
  env: NodeJS.ProcessEnv,
): number {
  if (rules.length === 0) return 0;
  const dbPath = resolveTaskPairsDbPath(env);
  assertNotRealImcodesPathInTests(dbPath, 'task-pairs.sqlite');
  if (!existsSync(dbPath)) return 0;

  const db = new DatabaseSync(dbPath);
  let updated = 0;
  try {
    const tableCheck = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_pairs'",
    ).get() as { name?: string } | undefined;
    if (!tableCheck?.name) return 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare('SELECT project, task_id, state_json FROM task_pairs').all() as Array<{
        project: string;
        task_id: string;
        state_json: string;
      }>;
      const updateStmt = db.prepare('UPDATE task_pairs SET state_json = ? WHERE project = ? AND task_id = ?');

      for (const row of rows) {
        let state: Record<string, unknown>;
        try {
          state = JSON.parse(row.state_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!state || typeof state !== 'object') continue;
        let changed = false;

        const workspace = state.workspace as Record<string, unknown> | undefined;
        if (workspace && typeof workspace === 'object') {
          const nextWorkspacePath = rewritePathByRules(workspace.path, rules);
          if (nextWorkspacePath) {
            workspace.path = nextWorkspacePath;
            changed = true;
          }
          const nextWorkingDir = rewritePathByRules(workspace.workingDir, rules);
          if (nextWorkingDir) {
            workspace.workingDir = nextWorkingDir;
            changed = true;
          }
        }

        const material = state.material as Record<string, unknown> | undefined;
        if (material && typeof material === 'object') {
          const nextMaterialWorktree = rewritePathByRules(material.worktree, rules);
          if (nextMaterialWorktree) {
            material.worktree = nextMaterialWorktree;
            changed = true;
          }
        }

        if (changed) {
          updateStmt.run(JSON.stringify(state), row.project, row.task_id);
          updated += 1;
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
  return updated;
}

function readExistingLockBlocker(
  lockPath: string,
  kind: 'gc_lock' | 'migration_lock',
  isAlive: (pid: number) => boolean,
  label: string,
): WorktreeMigrationBlocker | undefined {
  if (!existsSync(lockPath)) return undefined;
  try {
    const info = lstatSync(lockPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { kind, path: lockPath, message: `${label} lock is not a regular file: ${lockPath}` };
    }
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown };
    const ownerPid = Number(parsed.pid);
    if (Number.isInteger(ownerPid) && ownerPid > 0 && isAlive(ownerPid)) {
      return {
        kind,
        path: lockPath,
        pid: ownerPid,
        message: `${label} lock is held by active process ${ownerPid}`,
      };
    }
  } catch {
    return { kind, path: lockPath, message: `Unreadable ${label} lock file present: ${lockPath}` };
  }
  return undefined;
}

/**
 * Safely relocate daemon git worktrees from `sourceRoot` (default: current
 * `resolveSupervisionWorktreesRoot(env)`) to `targetRoot`, repairing git links,
 * sibling `metadata.json`, `task-pairs.sqlite` paths, and `daemon.worktreesRoot`.
 */
export async function migrateDaemonWorktrees(
  options: WorktreesMigrationOptions,
  deps: WorktreesMigrationDeps = {},
): Promise<WorktreesMigrationResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const dryRun = options.dryRun === true;
  const updateConfig = options.updateConfig !== false;

  const rawTarget = options.targetRoot?.trim();
  if (!rawTarget) {
    throw new Error('Target worktrees directory path must not be empty');
  }
  const expandedTarget = expandUserStatePath(rawTarget, env);
  const targetRoot = resolve(cwd, expandedTarget);
  const sourceRoot = resolve(options.sourceRoot ?? resolveSupervisionWorktreesRoot(env));

  assertNotRealImcodesPathInTests(targetRoot, 'worktrees-migrate-target');
  assertNotRealImcodesPathInTests(sourceRoot, 'worktrees-migrate-source');

  await assertCanonicalNonSymlinkDir(sourceRoot, 'source worktrees root', true);
  await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', true);

  const canonicalSource = resolveCanonicalForAncestry(sourceRoot);
  const canonicalTarget = resolveCanonicalForAncestry(targetRoot);
  if (canonicalSource === canonicalTarget) {
    throw new Error(`Source and target worktrees directories are the same: ${targetRoot}`);
  }
  if (isPathInsideOrEqual(canonicalSource, canonicalTarget)) {
    throw new Error(`Target directory ${targetRoot} cannot be inside source worktrees root ${sourceRoot}`);
  }
  if (isPathInsideOrEqual(canonicalTarget, canonicalSource)) {
    throw new Error(`Source worktrees root ${sourceRoot} cannot be inside target directory ${targetRoot}`);
  }

  const stateDir = imcodesStateDir(env);
  const journalPath = join(stateDir, MIGRATION_JOURNAL_FILENAME);
  let pendingJournal: MigrationJournal | undefined;
  if (existsSync(journalPath)) {
    const rawJournal = await readFile(journalPath, 'utf8');
    const parsed = JSON.parse(rawJournal) as MigrationJournal;
    if (
      !parsed
      || typeof parsed !== 'object'
      || resolveCanonicalForAncestry(parsed.sourceRoot) !== canonicalSource
      || resolveCanonicalForAncestry(parsed.targetRoot) !== canonicalTarget
    ) {
      throw new Error(
        `Pending worktree migration journal (${journalPath}) targets ${parsed?.sourceRoot ?? 'unknown'} -> ${parsed?.targetRoot ?? 'unknown'}, which does not match ${sourceRoot} -> ${targetRoot}. Finish or inspect that migration first.`,
      );
    }
    pendingJournal = parsed;
  }

  const repos = await discoverWorktreeRepos(sourceRoot, targetRoot);

  // Validate target tree segments (catches intermediate symlinks like target/proj -> /outside) before any write.
  for (const repo of repos) {
    await assertTargetPathWithinRoot(targetRoot, canonicalTarget, repo.dstRepo, true);
    if (repo.dstMetadataPath) {
      await assertTargetPathWithinRoot(targetRoot, canonicalTarget, repo.dstMetadataPath, false);
    }
  }

  const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
  const migrationLockPath = join(stateDir, MIGRATION_LOCK_FILENAME);
  const gcLockPath = join(sourceRoot, GC_LOCK_FILENAME);
  const gcJournalPath = join(sourceRoot, GC_JOURNAL_FILENAME);
  const daemonLockPath = join(stateDir, 'daemon.lock.json');

  const probeProcesses = async (paths: readonly string[]): Promise<ProcessProbeResult> => {
    if (deps.probeProcessesInside) return deps.probeProcessesInside(paths);
    if (deps.findProcessesInside) {
      return { ok: true, matches: await deps.findProcessesInside(paths) };
    }
    return probeProcessesInsidePaths(paths);
  };

  const collectPreflightBlockers = async (): Promise<WorktreeMigrationBlocker[]> => {
    const found: WorktreeMigrationBlocker[] = [];
    if (existsSync(gcJournalPath)) {
      found.push({
        kind: 'gc_journal_pending',
        path: gcJournalPath,
        message: `Pending worktree GC journal requires recovery before migrating: ${gcJournalPath}`,
      });
    }
    const gcLockBlocker = readExistingLockBlocker(gcLockPath, 'gc_lock', isAlive, 'Worktree GC');
    if (gcLockBlocker) found.push(gcLockBlocker);

    const migLockBlocker = readExistingLockBlocker(migrationLockPath, 'migration_lock', isAlive, 'Worktrees migration');
    if (migLockBlocker) found.push(migLockBlocker);

    const daemonCheck = (deps.isDaemonRunning ?? defaultIsDaemonRunning)(daemonLockPath);
    if (daemonCheck.running) {
      found.push({
        kind: 'daemon_running',
        path: daemonLockPath,
        ...(daemonCheck.pid ? { pid: daemonCheck.pid } : {}),
        message: `Daemon is currently running${daemonCheck.pid ? ` (pid ${daemonCheck.pid})` : ''}; stop it first (imcodes stop) before migrating worktrees.`,
      });
    }

    // Apply mode probes processes once inside the exclusive migration/GC locks (postLockBlockers)
    // to avoid scanning all host FDs twice when fast pre-flight checks pass.
    if (dryRun && repos.length > 0) {
      const probeRes = await probeProcesses(repos.map((r) => r.srcRepo));
      if (!probeRes.ok) {
        found.push({
          kind: 'process_probe_unavailable',
          path: sourceRoot,
          message: `Cannot verify worktrees are idle (${probeRes.reason})`,
        });
      } else {
        for (const proc of probeRes.matches) {
          found.push({
            kind: 'process_inside',
            path: proc.target,
            pid: proc.pid,
            message: `Process ${proc.pid} has working directory or open file inside worktree ${proc.target} (${proc.cwd})`,
          });
        }
      }
    }

    for (const repo of repos) {
      if (await lstat(repo.dstRepo).catch(() => undefined)) {
        found.push({
          kind: 'destination_exists',
          path: repo.dstRepo,
          message: `Destination already exists and will not be overwritten: ${repo.dstRepo}`,
        });
      } else if (repo.dstMetadataPath && await lstat(repo.dstMetadataPath).catch(() => undefined)) {
        found.push({
          kind: 'destination_exists',
          path: repo.dstMetadataPath,
          message: `Destination metadata already exists and will not be overwritten: ${repo.dstMetadataPath}`,
        });
      }
    }
    return found;
  };

  const blockers = await collectPreflightBlockers();
  const discoveredCount = repos.length + (pendingJournal?.records.length ?? 0);

  if (dryRun || blockers.length > 0) {
    return {
      ok: dryRun,
      dryRun,
      blocked: blockers.length > 0,
      sourceRoot,
      targetRoot,
      discovered: discoveredCount,
      migrated: [],
      failed: [],
      blockers,
      dbUpdatedPairs: 0,
      configUpdated: false,
    };
  }

  // Acquire exclusive locks before creating directories or modifying files/DB.
  const runId = randomUUID();
  const lockNow = Date.now();
  await mkdir(stateDir, { recursive: true });
  const acquiredMigrationLock = await acquireWorktreeRunLock(
    migrationLockPath,
    runId,
    lockNow,
    process.pid,
    isAlive,
  );
  if (!acquiredMigrationLock) {
    return {
      ok: false,
      dryRun: false,
      blocked: true,
      sourceRoot,
      targetRoot,
      discovered: discoveredCount,
      migrated: [],
      failed: [],
      blockers: [{
        kind: 'migration_lock',
        path: migrationLockPath,
        message: `Another worktrees migration is currently active (${migrationLockPath})`,
      }],
      dbUpdatedPairs: 0,
      configUpdated: false,
    };
  }

  let acquiredGcLock = false;
  const sourceExistedForLock = existsSync(sourceRoot);
  try {
    if (sourceExistedForLock) {
      const acquireGc = deps.acquireGcLock ?? acquireWorktreeRunLock;
      acquiredGcLock = await acquireGc(gcLockPath, runId, lockNow, process.pid, isAlive);
      if (!acquiredGcLock) {
        return {
          ok: false,
          dryRun: false,
          blocked: true,
          sourceRoot,
          targetRoot,
          discovered: discoveredCount,
          migrated: [],
          failed: [],
          blockers: [{
            kind: 'gc_lock',
            path: gcLockPath,
            message: `Worktree GC lock is held (${gcLockPath})`,
          }],
          dbUpdatedPairs: 0,
          configUpdated: false,
        };
      }
    }

    // Re-verify daemon, GC journal, and active processes AFTER holding both locks (TOCTOU guard).
    const postLockBlockers: WorktreeMigrationBlocker[] = [];
    if (existsSync(gcJournalPath)) {
      postLockBlockers.push({
        kind: 'gc_journal_pending',
        path: gcJournalPath,
        message: `Pending worktree GC journal requires recovery before migrating: ${gcJournalPath}`,
      });
    }
    const daemonPost = (deps.isDaemonRunning ?? defaultIsDaemonRunning)(daemonLockPath);
    if (daemonPost.running) {
      postLockBlockers.push({
        kind: 'daemon_running',
        path: daemonLockPath,
        ...(daemonPost.pid ? { pid: daemonPost.pid } : {}),
        message: `Daemon is currently running${daemonPost.pid ? ` (pid ${daemonPost.pid})` : ''}; stop it first (imcodes stop) before migrating worktrees.`,
      });
    }
    if (repos.length > 0) {
      const probePost = await probeProcesses(repos.map((r) => r.srcRepo));
      if (!probePost.ok) {
        postLockBlockers.push({
          kind: 'process_probe_unavailable',
          path: sourceRoot,
          message: `Cannot verify worktrees are idle (${probePost.reason})`,
        });
      } else {
        for (const proc of probePost.matches) {
          postLockBlockers.push({
            kind: 'process_inside',
            path: proc.target,
            pid: proc.pid,
            message: `Process ${proc.pid} has working directory or open file inside worktree ${proc.target} (${proc.cwd})`,
          });
        }
      }
    }
    if (postLockBlockers.length > 0) {
      return {
        ok: false,
        dryRun: false,
        blocked: true,
        sourceRoot,
        targetRoot,
        discovered: discoveredCount,
        migrated: [],
        failed: [],
        blockers: postLockBlockers,
        dbUpdatedPairs: 0,
        configUpdated: false,
      };
    }

    // Fail before mutating disk if SQLite DB cannot accept a write transaction.
    if (repos.length > 0 || (pendingJournal?.records.length ?? 0) > 0) {
      preflightTaskPairsDbWritable(env);
    }

    await mkdir(targetRoot, { recursive: true });
    await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', false);
    const verifiedPhysicalTarget = await realpath(targetRoot);

    const journalRecords: MigrationJournalRecord[] = [...(pendingJournal?.records ?? [])];
    const migrated: MigratedWorktreeRecord[] = journalRecords.map((rec) => ({
      srcRepo: rec.srcRepo,
      dstRepo: rec.dstRepo,
      method: 'recovered',
      metadataUpdated: rec.metadataUpdated,
    }));
    const failed: FailedWorktreeRecord[] = [];

    // Ensure recovered metadata files exist/are consistent when retrying after partial write.
    for (const rec of journalRecords) {
      if (rec.srcMetadataPath && rec.dstMetadataPath && existsSync(rec.srcMetadataPath) && !existsSync(rec.dstMetadataPath)) {
        await assertTargetPathWithinRoot(targetRoot, verifiedPhysicalTarget, rec.dstMetadataPath, false);
        await prepareAndWriteMetadataExclusive(rec.srcMetadataPath, rec.dstMetadataPath, rec.dstRepo);
      }
    }

    for (const repo of repos) {
      try {
        const record = await migrateSingleRepo(repo, targetRoot, verifiedPhysicalTarget, deps);
        journalRecords.push(record);
        writeJournalAtomic(journalPath, {
          version: 1,
          sourceRoot,
          targetRoot,
          records: journalRecords,
          updatedAt: Date.now(),
        });
        migrated.push({
          srcRepo: record.srcRepo,
          dstRepo: record.dstRepo,
          method: record.method,
          metadataUpdated: record.metadataUpdated,
        });
      } catch (err) {
        failed.push({
          srcRepo: repo.srcRepo,
          dstRepo: repo.dstRepo,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Persist journal even if recovering an earlier run before running DB update.
    if (journalRecords.length > 0) {
      writeJournalAtomic(journalPath, {
        version: 1,
        sourceRoot,
        targetRoot,
        records: journalRecords,
        updatedAt: Date.now(),
      });
    }

    const rewriteRules: PathRewriteRule[] = [];
    for (const rec of journalRecords) {
      rewriteRules.push({ src: resolve(rec.srcRepo), dst: resolve(rec.dstRepo) });
      if (rec.preMoveSrcReal && rec.preMoveSrcReal !== resolve(rec.srcRepo)) {
        rewriteRules.push({ src: rec.preMoveSrcReal, dst: resolve(rec.dstRepo) });
      }
    }

    // Update SQLite before deleting staged backups or source metadata so failures remain recoverable.
    const dbUpdatedPairs = updateTaskPairsDbPaths(rewriteRules, env);

    for (const rec of journalRecords) {
      if (rec.stagingBackup) {
        await rm(rec.stagingBackup, { recursive: true, force: true });
      }
      if (rec.srcMetadataPath) {
        await unlink(rec.srcMetadataPath).catch(() => undefined);
      }
      await pruneEmptyParents(dirname(rec.srcRepo), sourceRoot);
    }

    try { unlinkSync(journalPath); } catch { /* absent when no records were journaled */ }

    let configUpdated = false;
    if (updateConfig && failed.length === 0) {
      setDaemonWorktreesRoot(targetRoot, env);
      configUpdated = true;
    }

    return {
      ok: failed.length === 0,
      dryRun: false,
      blocked: false,
      sourceRoot,
      targetRoot,
      discovered: discoveredCount,
      migrated,
      failed,
      blockers: [],
      dbUpdatedPairs,
      configUpdated,
    };
  } finally {
    if (acquiredGcLock) {
      const releaseGc = deps.releaseGcLock ?? releaseWorktreeRunLock;
      await releaseGc(gcLockPath, runId);
    }
    await releaseWorktreeRunLock(migrationLockPath, runId);
  }
}
