import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { expandUserStatePath, setDaemonWorktreesRoot } from '../config.js';
import { execFileOffMain, execFileOffMainCallback } from '../util/exec-helper.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { daemonProcessAppearsRunning, readInstanceLockMetadata } from './instance-lock.js';
import { resolveSupervisionWorktreesRoot } from './supervision-worktree-inspector.js';
import { resolveTaskPairsDbPath } from './task-pairs/store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const PROCESS_PROBE_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 30_000;
const MAX_DISCOVERY_DEPTH = 5;

export interface ActiveProcessMatch {
  pid: number;
  cwd: string;
  target: string;
}

export interface DiscoveredWorktreeRepo {
  srcRepo: string;
  dstRepo: string;
  srcMetadataPath?: string;
  dstMetadataPath?: string;
}

export type WorktreeMigrationBlockerKind =
  | 'gc_lock'
  | 'daemon_running'
  | 'process_inside'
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
  method: 'git_worktree_move' | 'copy_repair' | 'rename' | 'copy';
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
  isProcessAlive?: (pid: number) => boolean;
  isDaemonRunning?: (lockPath: string) => { running: boolean; pid?: number };
  forceCrossDeviceFallback?: boolean;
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

/**
 * Find live processes whose current working directory is inside any target path.
 * Shared by workspace rehome checks and CLI worktree migration pre-flight.
 */
export async function findProcessesInsidePaths(paths: readonly string[]): Promise<ActiveProcessMatch[]> {
  if (paths.length === 0 || process.platform === 'win32') return [];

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

  const matchTarget = (cwd: string): string | undefined => {
    for (const entry of normalizedTargets) {
      if (entry.matchers.some((m) => cwd === m || cwd.startsWith(m + sep))) {
        return entry.original;
      }
    }
    return undefined;
  };

  if (process.platform === 'linux') {
    const matches: ActiveProcessMatch[] = [];
    const pids = await readdir('/proc').catch(() => [] as string[]);
    for (const pidStr of pids) {
      if (!/^\d+$/.test(pidStr)) continue;
      const pid = Number(pidStr);
      if (pid === process.pid) continue;
      const cwd = await readlink(`/proc/${pidStr}/cwd`).catch(() => undefined);
      if (!cwd) continue;
      const target = matchTarget(cwd);
      if (target) matches.push({ pid, cwd, target });
    }
    return matches;
  }

  return new Promise((resolvePromise) => {
    execFileOffMainCallback(
      'lsof',
      ['-a', '-d', 'cwd', '-Fpn'],
      { timeout: PROCESS_PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error && !String(stdout ?? '')) return resolvePromise([]);
        const matches: ActiveProcessMatch[] = [];
        let currentPid: number | undefined;
        for (const line of String(stdout ?? '').split('\n')) {
          if (line.startsWith('p')) {
            const parsed = Number(line.slice(1));
            currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
          } else if (line.startsWith('n') && currentPid && currentPid !== process.pid) {
            const cwd = line.slice(1);
            const target = matchTarget(cwd);
            if (target) matches.push({ pid: currentPid, cwd, target });
          }
        }
        resolvePromise(matches);
      },
    );
  });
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

function isSameOrNested(parentCanonical: string, childCanonical: string): boolean {
  const rel = relative(parentCanonical, childCanonical);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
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

async function discoverWorktreeRepos(
  sourceRoot: string,
  targetRoot: string,
): Promise<DiscoveredWorktreeRepo[]> {
  if (!existsSync(sourceRoot)) return [];
  const discovered: DiscoveredWorktreeRepo[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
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

async function migrateSingleRepo(
  repo: DiscoveredWorktreeRepo,
  deps: WorktreesMigrationDeps,
): Promise<MigratedWorktreeRecord> {
  const { srcRepo, dstRepo, srcMetadataPath, dstMetadataPath } = repo;
  await mkdir(dirname(dstRepo), { recursive: true });

  const commonDir = await gitSingleLine(['-C', srcRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const gitDir = await gitSingleLine(['-C', srcRepo, 'rev-parse', '--path-format=absolute', '--git-dir']);
  const isLinkedWorktree = Boolean(commonDir && gitDir && resolve(commonDir) !== resolve(gitDir));
  const commonDirExists = Boolean(commonDir && existsSync(commonDir));

  let method: MigratedWorktreeRecord['method'];
  if (isLinkedWorktree && commonDir && commonDirExists) {
    const movedDirect = deps.forceCrossDeviceFallback
      ? { ok: false, stderr: 'forced_exdev_fallback' }
      : await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'move', '--', srcRepo, dstRepo]);

    if (movedDirect.ok) {
      if (!(await isGitRepoReadable(dstRepo))) {
        throw new Error(`Moved worktree is not readable by git: ${dstRepo}`);
      }
      method = 'git_worktree_move';
    } else {
      // Remove any empty dir a failed move may have created before copying.
      if (!existsSync(join(dstRepo, '.git'))) {
        await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
      }
      await cp(srcRepo, dstRepo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      const stagingBackup = `${srcRepo}.migrating-${randomUUID()}`;
      await rename(srcRepo, stagingBackup);
      try {
        const repairRes = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'repair', '--', dstRepo]);
        if (!repairRes.ok) {
          throw new Error(repairRes.stderr.trim() || 'git worktree repair failed');
        }
        if (!(await isGitRepoReadable(dstRepo)) || !(await worktreeListContains(commonDir, dstRepo))) {
          throw new Error(`Repaired worktree verification failed for ${dstRepo}`);
        }
      } catch (err) {
        await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        await rename(stagingBackup, srcRepo).catch(() => undefined);
        throw err;
      }
      await rm(stagingBackup, { recursive: true, force: true });
      method = 'copy_repair';
    }
  } else {
    const hadGit = Boolean(gitDir);
    if (deps.forceCrossDeviceFallback) {
      await cp(srcRepo, dstRepo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      if (hadGit && !(await isGitRepoReadable(dstRepo))) {
        await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(`Copied repository is not readable by git: ${dstRepo}`);
      }
      await rm(srcRepo, { recursive: true, force: true });
      method = 'copy';
    } else {
      try {
        await rename(srcRepo, dstRepo);
        method = 'rename';
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
        await cp(srcRepo, dstRepo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        if (hadGit && !(await isGitRepoReadable(dstRepo))) {
          await rm(dstRepo, { recursive: true, force: true }).catch(() => undefined);
          throw new Error(`Copied repository is not readable by git: ${dstRepo}`);
        }
        await rm(srcRepo, { recursive: true, force: true });
        method = 'copy';
      }
    }
  }

  let metadataUpdated = false;
  if (srcMetadataPath && dstMetadataPath) {
    try {
      const rawMeta = await readFile(srcMetadataPath, 'utf8');
      const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const updatedMeta = { ...parsed, repoPath: dstRepo };
        await mkdir(dirname(dstMetadataPath), { recursive: true });
        await writeFile(dstMetadataPath, JSON.stringify(updatedMeta), 'utf8');
        await unlink(srcMetadataPath).catch(() => undefined);
        metadataUpdated = true;
      }
    } catch {
      // Leave unparseable metadata untouched instead of corrupting it.
    }
  }

  return { srcRepo, dstRepo, method, metadataUpdated };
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
    if (resolvedInput.startsWith(rule.src + sep)) {
      return join(rule.dst, resolvedInput.slice(rule.src.length + 1));
    }
    if (canonicalInput.startsWith(rule.src + sep)) {
      return join(rule.dst, canonicalInput.slice(rule.src.length + 1));
    }
  }
  return undefined;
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
  if (isSameOrNested(canonicalSource, canonicalTarget)) {
    throw new Error(`Target directory ${targetRoot} cannot be inside source worktrees root ${sourceRoot}`);
  }
  if (isSameOrNested(canonicalTarget, canonicalSource)) {
    throw new Error(`Source worktrees root ${sourceRoot} cannot be inside target directory ${targetRoot}`);
  }

  const repos = await discoverWorktreeRepos(sourceRoot, targetRoot);
  const blockers: WorktreeMigrationBlocker[] = [];

  // 1. Check active GC lock in source root.
  const gcLockPath = join(sourceRoot, '.supervision-worktree-gc.lock');
  if (existsSync(gcLockPath)) {
    const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
    try {
      const parsed = JSON.parse(await readFile(gcLockPath, 'utf8')) as { pid?: number };
      if (typeof parsed.pid === 'number' && isAlive(parsed.pid)) {
        blockers.push({
          kind: 'gc_lock',
          path: gcLockPath,
          pid: parsed.pid,
          message: `Worktree GC lock is held by active process ${parsed.pid}`,
        });
      }
    } catch {
      blockers.push({
        kind: 'gc_lock',
        path: gcLockPath,
        message: `Unreadable active GC lock file present: ${gcLockPath}`,
      });
    }
  }

  // 2. Check live daemon lock for this IM.codes state directory.
  const daemonLockPath = join(imcodesStateDir(env), 'daemon.lock.json');
  const daemonCheck = (deps.isDaemonRunning ?? defaultIsDaemonRunning)(daemonLockPath);
  if (daemonCheck.running) {
    blockers.push({
      kind: 'daemon_running',
      path: daemonLockPath,
      ...(daemonCheck.pid ? { pid: daemonCheck.pid } : {}),
      message: `Daemon is currently running${daemonCheck.pid ? ` (pid ${daemonCheck.pid})` : ''}; stop it first (imcodes stop) before migrating worktrees.`,
    });
  }

  // 3. Check processes holding cwd inside any discovered worktree.
  if (repos.length > 0) {
    const activeProcs = await (deps.findProcessesInside ?? findProcessesInsidePaths)(
      repos.map((r) => r.srcRepo),
    );
    for (const proc of activeProcs) {
      blockers.push({
        kind: 'process_inside',
        path: proc.target,
        pid: proc.pid,
        message: `Process ${proc.pid} has working directory inside worktree ${proc.target} (${proc.cwd})`,
      });
    }
  }

  // 4. Refuse overwriting any existing destination repository directory.
  for (const repo of repos) {
    const dstStat = await lstat(repo.dstRepo).catch(() => undefined);
    if (dstStat) {
      blockers.push({
        kind: 'destination_exists',
        path: repo.dstRepo,
        message: `Destination already exists and will not be overwritten: ${repo.dstRepo}`,
      });
    }
  }

  if (dryRun || blockers.length > 0) {
    return {
      ok: dryRun,
      dryRun,
      blocked: blockers.length > 0,
      sourceRoot,
      targetRoot,
      discovered: repos.length,
      migrated: [],
      failed: [],
      blockers,
      dbUpdatedPairs: 0,
      configUpdated: false,
    };
  }

  await mkdir(targetRoot, { recursive: true });
  await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', false);

  const migrated: MigratedWorktreeRecord[] = [];
  const failed: FailedWorktreeRecord[] = [];
  const rewriteRules: PathRewriteRule[] = [];

  for (const repo of repos) {
    const preMoveSrcReal = await realpath(repo.srcRepo).catch(() => undefined);
    try {
      const record = await migrateSingleRepo(repo, deps);
      migrated.push(record);
      rewriteRules.push({ src: resolve(repo.srcRepo), dst: resolve(repo.dstRepo) });
      if (preMoveSrcReal && preMoveSrcReal !== resolve(repo.srcRepo)) {
        rewriteRules.push({ src: preMoveSrcReal, dst: resolve(repo.dstRepo) });
      }
      await pruneEmptyParents(dirname(repo.srcRepo), sourceRoot);
    } catch (err) {
      failed.push({
        srcRepo: repo.srcRepo,
        dstRepo: repo.dstRepo,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const dbUpdatedPairs = updateTaskPairsDbPaths(rewriteRules, env);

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
    discovered: repos.length,
    migrated,
    failed,
    blockers: [],
    dbUpdatedPairs,
    configUpdated,
  };
}
