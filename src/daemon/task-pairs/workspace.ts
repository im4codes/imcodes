/**
 * The workspace a pair's executor works in.
 *
 * A code task in a git project gets a git worktree, created under the same root
 * and layout as legacy assignment worktrees (`~/.imcodes/worktrees/<namespace>/
 * <executor session>/pair_<taskId>/repo`, with a `metadata.json` beside it that
 * registers it with the worktree GC). Anything else -- a project that is not a
 * git repo, or a task Brain dispatched with `workspace=dir` -- gets a plain task
 * directory, `~/.imcodes/works/<project>/<taskId>/`. The daemon hands the path
 * to the executor at dispatch and to the auditor at READY_FOR_AUDIT. Never the
 * main checkout, never /tmp, and a non-git project is never turned into one.
 *
 * Lifecycle, by markers only: when the pair ends (DONE, CANCEL, Brain's DONE
 * force=true) the workspace is marked ended, a deliverable named on DONE
 * (`output=`) is copied into the project directory, and seven days later the
 * pair sweep removes the workspace -- except a worktree that still holds work
 * existing nowhere else (uncommitted or untracked files, or commits no local
 * or remote branch has), which is kept and reported to Brain. The worktree GC
 * is the backstop.
 *
 * Disk hygiene (workspace-hygiene.ts): at once when the pair ends, and again for
 * any ended pair the hourly sweep finds unstripped, the rebuildable git-ignored
 * weight (node_modules, build outputs) is removed while commits, tracked files
 * and uncommitted work stay. A low-space volume strips the oldest ended pairs
 * first. A pair reopened afterwards keeps its worktree but not that weight: its
 * executor reinstalls what it needs.
 */
import { execFileOffMainCallback as execFile } from '../../util/exec-helper.js';
import { cp, lstat, mkdir, readFile, readdir, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findProcessesInsidePaths } from '../worktrees-migration.js';
import { getSession, listSessions } from '../../store/session-store.js';
import {
  TASK_PAIR_WORKS_DIR,
  TASK_PAIR_WORKS_ROOT_ENV,
  TASK_PAIR_WORKTREE_PREFIX,
  sameTaskPairCommit,
  taskPairCanSkipUnpushedOnCleanup,
  taskPairWorkspaceIsUnapplied,
  type TaskPairNonGitInfo,
  type TaskPairState,
  type TaskPairWorkspaceKind,
} from '../../../shared/task-pair.js';
import {
  hasOnlyStrippableHeavySymlinks,
  removeEmptySessionParentDir,
  removeTree,
  stripHeavyIgnoredDirs,
} from './workspace-hygiene.js';
import { isSessionBusy } from './pool.js';
import { resolveSupervisionAssignmentWorktree, resolveSupervisionWorktreesRoot } from '../supervision-worktree-inspector.js';
import { initProjectRepo, isImcodesInitRepo, nonGitRootRefusal } from './git-init.js';
import { createCowClone, probeCopyOnWrite, readCowManifest, type CloneEngine, type CloneFile } from './non-git.js';
import { ensureSupervisionAssignmentWorktree, GIT_PROBE_TIMEOUT_MS } from '../supervision-worktree-provision.js';
import {
  countTaskPairCommitsNotInAnyBranch,
  inspectSupervisionGitWorktree,
  readGitHeadSha,
  removeRegisteredGitWorktree,
  verifyWorktreeCleanAtHead,
  type SupervisionWorktreeGitInspection,
  type SupervisionWorktreeMetadata,
  type TaskPairBranchPatchCache,
} from '../supervision-worktree-gc.js';
import { imcodesStateDir } from '../../util/imcodes-state-dir.js';
import {
  isGitAncestor,
  isGitWorkTreeAt as isGitWorkTree,
  probeGitWorkTree,
  resolveDependencyBase,
  resolveGitCommit as resolveCommit,
  type DependencyBaseGitDeps,
  type DependencyPairLike,
} from './dependency-base.js';
import type { TaskPairDependencySource } from '../../../shared/task-pair-suspension.js';
import { getTaskPairStore } from './store.js';
import { linkSharedWorktreeDependencies, type WorktreeDepsLinkResult } from './worktree-deps.js';

export interface TaskPairDependencyUpdate {
  base?: string;
  sources: TaskPairDependencySource[];
}

export function gitBranch(repoPath: string): Promise<string | undefined> {
  return new Promise((resolve) => execFile('git', ['-C', repoPath, 'symbolic-ref', '--short', '-q', 'HEAD'], { timeout: GIT_PROBE_TIMEOUT_MS }, (error, stdout) => {
    const value = String(stdout ?? '').trim();
    resolve(!error && value ? value : undefined);
  }));
}

/** Best-effort: attach a freshly-created detached worktree to an existing local branch. */
function checkoutExistingBranch(worktreePath: string, branch: string): Promise<void> {
  return new Promise((resolvePromise) => {
    execFile('git', ['-C', worktreePath, 'checkout', '--ignore-other-worktrees', branch], { timeout: GIT_PROBE_TIMEOUT_MS }, () => resolvePromise());
  });
}

/**
 * Best-effort: drop a stale `git worktree` registration for a path whose
 * directory is already gone. The generic assignment provisioner refuses to
 * recreate a registered worktree at a revision other than its last known
 * HEAD (a legacy-assignment safety rule: an assignment worktree never moves
 * off its original base) -- but a pair's self-heal rebuild legitimately
 * targets a DIFFERENT, more current revision (lastHead/material.head) than
 * whatever the worktree last had. Only ever called against a path already
 * confirmed missing on disk, so there is no live data this could discard.
 */
function pruneStaleWorktreeRegistration(projectRoot: string, worktreePath: string): Promise<void> {
  return new Promise((resolvePromise) => {
    execFile('git', ['-C', projectRoot, 'worktree', 'remove', '--force', '--', worktreePath], { timeout: GIT_PROBE_TIMEOUT_MS }, () => resolvePromise());
  });
}

export type TaskPairWorkspaceRevisionSource = 'branch' | 'lastHead' | 'materialHead' | 'base' | 'requestedBase' | 'dependencyBase' | 'default' | 'directory' | 'clone';

type WorkspaceRevisionLookup =
  | {
    ok: true;
    revision: string;
    /** Incremental diff/GC base when rebuilding an existing worktree at a newer head. */
    incrementalBase?: string;
    source: TaskPairWorkspaceRevisionSource;
    branch?: string;
    /** Freshly re-verified dependency base/sources from live upstream state. */
    dependencyUpdate?: TaskPairDependencyUpdate;
  }
  | {
    ok: false;
    reason: 'empty_repo' | 'base_missing' | 'dependency_conflict';
    detail: string;
  };

/**
 * Where a rebuilt (or freshly provisioned) workspace's worktree starts from,
 * first that resolves: the pair's own existing branch (re-attached, not
 * detached, so further commits continue its history), then the most
 * recently observed head, then the material relay's head, then the
 * recorded/dispatched base, then an explicit `pair_create.baseCommit`, then
 * live re-verification of resolved dependency sources (or `resolvedDependencyBase`),
 * then the project's default branch (its own current HEAD).
 *
 * When rebuilding from `branch`, `lastHead`, or `materialHead`, `incrementalBase`
 * preserves the original base so `workspace.base` and GC `metadata.baseRevision`
 * never collapse to the downstream head. Missing explicit/dependency bases fail
 * closed instead of silently falling back to `HEAD`.
 */
async function resolveWorkspaceRebuildRevision(
  project: string,
  projectRoot: string,
  pair: TaskPairState,
  gitDeps?: DependencyBaseGitDeps,
): Promise<WorkspaceRevisionLookup> {
  const existingBaseRef = pair.workspace?.base
    ?? pair.material?.base
    ?? pair.requestedBaseCommit
    ?? pair.scheduling?.resolvedDependencyBase;
  const resolveExistingBase = async (): Promise<string | undefined> => {
    if (!existingBaseRef) return undefined;
    return (await resolveCommit(projectRoot, existingBaseRef)) ?? existingBaseRef;
  };

  const branch = pair.workspace?.branch;
  if (branch) {
    const revision = await resolveCommit(projectRoot, `refs/heads/${branch}`);
    if (revision) {
      return { ok: true, revision, incrementalBase: await resolveExistingBase(), source: 'branch', branch };
    }
  }
  const lastHead = pair.workspace?.lastHead;
  if (lastHead) {
    const revision = await resolveCommit(projectRoot, lastHead);
    if (revision) {
      return { ok: true, revision, incrementalBase: await resolveExistingBase(), source: 'lastHead' };
    }
  }
  const materialHead = pair.material?.head;
  if (materialHead) {
    const revision = await resolveCommit(projectRoot, materialHead);
    if (revision) {
      return { ok: true, revision, incrementalBase: await resolveExistingBase(), source: 'materialHead' };
    }
  }
  const base = pair.workspace?.base ?? pair.material?.base;
  if (base) {
    const revision = await resolveCommit(projectRoot, base);
    if (revision) return { ok: true, revision, source: 'base' };
  }
  if (pair.requestedBaseCommit) {
    const revision = await resolveCommit(projectRoot, pair.requestedBaseCommit);
    if (!revision) {
      return {
        ok: false,
        reason: 'base_missing',
        detail: `requested baseCommit "${pair.requestedBaseCommit}" is missing or invalid in ${projectRoot}; refusing to fall back silently to HEAD`,
      };
    }
    return { ok: true, revision, source: 'requestedBase' };
  }
  const recordedSources = pair.scheduling?.resolvedDependencySources ?? [];
  const recordedDepBase = pair.scheduling?.resolvedDependencyBase;
  if (recordedSources.length > 0) {
    const store = getTaskPairStore();
    const liveDeps: DependencyPairLike[] = recordedSources.map((src) => {
      const live = store.getPair(project, src.taskId);
      if (live) return live;
      return {
        state: {
          taskId: src.taskId,
          ...(src.title ? { title: src.title } : {}),
          workspace: src.worktree
            ? { kind: 'worktree', path: src.worktree, ...(src.head ? { lastHead: src.head } : {}), createdAt: 0, status: 'ended' }
            : undefined,
          material: src.head ? { head: src.head, at: 0 } : undefined,
          integrationDismissedAt: src.dismissed ? 1 : undefined,
        },
      };
    });
    const rechecked = await resolveDependencyBase({
      projectRoot,
      deps: liveDeps,
      requireSingleBase: true,
      gitDeps,
    });
    if (!rechecked.ok) {
      return {
        ok: false,
        reason: 'dependency_conflict',
        detail: rechecked.detail,
      };
    }
    const dependencyUpdate: TaskPairDependencyUpdate = {
      ...(rechecked.base ? { base: rechecked.base } : {}),
      sources: rechecked.sources,
    };
    if (rechecked.base) {
      return { ok: true, revision: rechecked.base, source: 'dependencyBase', dependencyUpdate };
    }
    const revision = await resolveCommit(projectRoot, 'HEAD');
    return revision
      ? { ok: true, revision, source: 'default', dependencyUpdate }
      : { ok: false, reason: 'empty_repo', detail: 'repository has no commits' };
  }
  if (recordedDepBase) {
    const revision = await resolveCommit(projectRoot, recordedDepBase);
    if (!revision) {
      return {
        ok: false,
        reason: 'base_missing',
        detail: `resolved dependency base "${recordedDepBase}" is missing from ${projectRoot}; refusing to fall back silently to HEAD`,
      };
    }
    const integrated = await isGitAncestor(projectRoot, revision, 'HEAD');
    if (integrated === undefined) {
      return {
        ok: false,
        reason: 'dependency_conflict',
        detail: `could not verify whether resolved dependency base "${recordedDepBase}" is an ancestor of HEAD in ${projectRoot}`,
      };
    }
    if (integrated) {
      const headRevision = await resolveCommit(projectRoot, 'HEAD');
      return headRevision
        ? { ok: true, revision: headRevision, source: 'default', dependencyUpdate: { sources: [] } }
        : { ok: false, reason: 'empty_repo', detail: 'repository has no commits' };
    }
    return { ok: true, revision, source: 'dependencyBase', dependencyUpdate: { base: revision, sources: [] } };
  }
  const revision = await resolveCommit(projectRoot, 'HEAD');
  return revision
    ? { ok: true, revision, source: 'default' }
    : { ok: false, reason: 'empty_repo', detail: 'repository has no commits' };
}


/** Path-safe directory name for a pair's worktree (task ids may be Brain-named). */
export function taskPairWorktreeName(taskId: string): string {
  return `${TASK_PAIR_WORKTREE_PREFIX}${taskId.toLowerCase().replace(/[^0-9a-z_-]/g, '-')}`;
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^0-9A-Za-z_.-]/g, '-').replace(/^\.+/, '-');
  return cleaned || '-';
}

/** `~/.imcodes/works` (or the override): the root of every pair task directory. */
export function resolveTaskPairWorksRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env[TASK_PAIR_WORKS_ROOT_ENV]?.trim() || join(imcodesStateDir(env), TASK_PAIR_WORKS_DIR));
}

/** `~/.imcodes/works/<project>/<taskId>/` */
export function resolveTaskPairTaskDir(project: string, taskId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveTaskPairWorksRoot(env), safeSegment(project), safeSegment(taskId));
}

export type TaskPairWorkspaceProvision =
  | {
    ok: true; kind: TaskPairWorkspaceKind; path: string; base?: string; branch?: string; source: TaskPairWorkspaceRevisionSource;
    /** A non-git project's mode: git_init (kind worktree), cow or in_place (kind dir). */
    nonGit?: TaskPairNonGitInfo;
    /** In-place mode: the directory the pair works in (the project); the task directory is scratch. */
    workingDir?: string;
    /** For Brain, once: the project was turned into a local repository. */
    brainNotice?: string;
    /** Freshly re-verified dependency base/sources to persist alongside the new workspace. */
    dependencyUpdate?: TaskPairDependencyUpdate;
  }
  | { ok: false; detail: string; dependencyBlocked?: boolean };

export type TaskPairWorkspaceRelease =
  | { action: 'removed' }
  | { action: 'absent' }
  /** The pair changed while release was in flight; nothing was removed. */
  | { action: 'skipped' }
  | { action: 'kept'; reason: 'dirty' | 'untracked' | 'unpushed' | 'locked' | 'unreadable' | 'unapplied' | 'active_process' };

export type TaskPairOutputCopy =
  | { ok: true; dest: string }
  | { ok: false; reason: 'no_workspace' | 'no_project' | 'missing' | 'outside_workspace' | 'outside_project' | 'exists' | 'copy_failed' };

export interface TaskPairWorkspaceDeps {
  env?: NodeJS.ProcessEnv;
  projectRootOf?: (pair: TaskPairState) => string | undefined;
  inspectGit?: (repoPath: string) => Promise<SupervisionWorktreeGitInspection>;
  /** Re-check ownership/liveness immediately before deleting the workspace. */
  beforeRemove?: () => boolean | Promise<boolean>;
  /** Count pair commits not integrated into any local or remote branch. */
  countCommitsNotInAnyBranch?: (
    repoPath: string,
    baseRevision: string,
    options?: { cache?: TaskPairBranchPatchCache },
  ) => Promise<number | undefined>;
  /** @deprecated Use countCommitsNotInAnyBranch. */
  countCommitsNotInDev?: (repoPath: string, baseRevision: string) => Promise<number | undefined>;
  /** Optional sweep-scoped patch-id cache shared across multiple worktree inspections. */
  branchPatchCache?: TaskPairBranchPatchCache;
  /** Non-git projects: the copy-on-write primitive (tests simulate a filesystem without it). */
  cloneEngine?: CloneEngine | CloneFile;
  /** Non-git projects: the home directory to refuse as a project root (default os.homedir()). */
  homeDir?: string;
  /** Non-git projects: project directories of the OTHER registered sessions (default: the session store). */
  otherProjectDirs?: readonly string[];
  /** Rehome: is this session mid-turn (or has queued work)? */
  isBusy?: (sessionName: string) => boolean;
  /** Rehome: does any live process have its working directory inside `path`? */
  hasProcessInside?: (path: string) => Promise<boolean>;
  /** Optional override for the 3-state git worktree probe (used by tests). */
  probeGitWorkTree?: (repoRoot: string) => Promise<'git' | 'not_git' | 'error'>;
  /** Release: override current time (tests checking cancelled grace window). */
  now?: number;
  /** Release: decide exactly as a real release would (same checks, same answer) but remove nothing; `removed` then means "would be removed". */
  dryRun?: boolean;
  /** Optional override for sharing ignored `node_modules` symlinks into freshly provisioned worktrees. */
  linkSharedDeps?: (projectRoot: string, worktreePath: string) => Promise<WorktreeDepsLinkResult>;
}

function allowWorkspaceRemoval(deps: TaskPairWorkspaceDeps): boolean | Promise<boolean> {
  if (!deps.beforeRemove) return true;
  // Keep synchronous checks synchronous: the service's ownership check reads
  // the same in-process store, and yielding between it and rmSync() would
  // re-open a window where a marker can win the race after the final check.
  const result = deps.beforeRemove();
  if (typeof result === 'boolean') return result;
  return result;
}

async function removalAllowed(deps: TaskPairWorkspaceDeps): Promise<boolean> {
  const result = allowWorkspaceRemoval(deps);
  return typeof result === 'boolean' ? result : await result;
}

let testDeps: TaskPairWorkspaceDeps | undefined;

export function setTaskPairWorkspaceDepsForTests(deps: TaskPairWorkspaceDeps | undefined): void {
  testDeps = deps;
}

function defaultProjectRoot(pair: TaskPairState): string | undefined {
  return (pair.executor ? getSession(pair.executor)?.projectDir : undefined) || getSession(pair.brain)?.projectDir;
}

/** The project directory of a pair: where kept deliverables go. */
/**
 * True when a queued, not-yet-dispatched worktree still needs live dependency/base
 * re-verification (either marked `pendingDispatchReverify`, or its recorded base
 * no longer matches the pair's `requestedBaseCommit` / `resolvedDependencyBase`).
 */
export function queuedWorktreeNeedsBaseReverify(pair: TaskPairState): boolean {
  if (pair.status !== 'queued' || pair.workspace?.kind !== 'worktree' || pair.workspace.status !== 'active') return false;
  if (pair.workspace.pendingDispatchReverify === true) return true;
  if (pair.requestedBaseCommit && (!pair.workspace.base || !sameTaskPairCommit(pair.workspace.base, pair.requestedBaseCommit))) return true;
  const depBase = pair.scheduling?.resolvedDependencyBase;
  if (depBase && (!pair.workspace.base || !sameTaskPairCommit(pair.workspace.base, depBase))) return true;
  return false;
}

export function taskPairProjectRoot(pair: TaskPairState, deps: TaskPairWorkspaceDeps = testDeps ?? {}): string | undefined {
  return (deps.projectRootOf ?? defaultProjectRoot)(pair);
}

async function provisionTaskDir(project: string, pair: TaskPairState, env?: NodeJS.ProcessEnv): Promise<TaskPairWorkspaceProvision> {
  const path = resolveTaskPairTaskDir(project, pair.taskId, env);
  await mkdir(path, { recursive: true });
  return { ok: true, kind: 'dir', path, source: 'directory' };
}

/**
 * The project directory is a container (see nonGitRootRefusal): the old behaviour, an empty task directory for results, with the
 * reason recorded on the pair and told to Brain once per directory.
 */
const containerNoticed = new Set<string>();
async function provisionPlainDir(project: string, pair: TaskPairState, projectRoot: string, deps: TaskPairWorkspaceDeps, reason: string): Promise<TaskPairWorkspaceProvision> {
  const dir = await provisionTaskDir(project, pair, deps.env);
  if (!dir.ok) return dir;
  const key = `${projectRoot}\u0000${reason}`;
  const first = !containerNoticed.has(key);
  containerNoticed.add(key);
  return {
    ...dir,
    nonGit: { mode: 'plain_dir', projectRoot, fallbackReason: reason, createdAt: Date.now() },
    ...(first ? { brainNotice: `${projectRoot} is not a git repository and is not a project IM.codes will touch (${reason}): no repository was created there, nothing was cloned and nothing is edited in place. The pair gets an empty task directory; results come back through DONE output=.` } : {}),
  };
}

/**
 * The fallbacks for a non-git project when a local repo cannot be made (no git, over the size cap, init failed, disabled): if the
 * project can be cloned copy-on-write into the task directory (probe: one file, same volume) the pair works on the clone;
 * otherwise it edits the project directory itself and the task directory is scratch. Never a real full copy.
 */
async function provisionNonGit(project: string, pair: TaskPairState, projectRoot: string, deps: TaskPairWorkspaceDeps, gitReason: string): Promise<TaskPairWorkspaceProvision> {
  const path = resolveTaskPairTaskDir(project, pair.taskId, deps.env);
  const existing = await readdir(path).catch(() => undefined);
  // A clone made just before a restart that had not been recorded yet: adopt it.
  const adoptable = existing && existing.length > 0 ? await readCowManifest(path) : undefined;
  if (adoptable) {
    return { ok: true, kind: 'dir', path, source: 'clone', nonGit: { mode: 'cow', projectRoot: adoptable.projectRoot, fallbackReason: gitReason, createdAt: adoptable.createdAt } };
  }
  // A plain task directory that already holds results: never clone over it.
  if (existing && existing.length > 0) return provisionTaskDir(project, pair, deps.env);
  await mkdir(path, { recursive: true });
  const probe = await probeCopyOnWrite(projectRoot, path, deps.cloneEngine).catch(() => ({ supported: false, reason: 'probe_failed' }));
  let fallbackReason = probe.supported ? gitReason : `${gitReason}; ${probe.reason}`;
  if (probe.supported) {
    const cloned = await createCowClone(projectRoot, path, { engine: deps.cloneEngine });
    if (cloned.ok) {
      return {
        ok: true, kind: 'dir', path, source: 'clone',
        nonGit: {
          mode: 'cow', projectRoot, fallbackReason: gitReason,
          clone: { files: cloned.files, logicalBytes: cloned.logicalBytes, ms: cloned.ms, ...(cloned.extraDiskBytes !== undefined ? { extraDiskBytes: cloned.extraDiskBytes } : {}) },
          createdAt: Date.now(),
        },
      };
    }
    fallbackReason = `${gitReason}; ${cloned.reason}: ${cloned.detail}`;
    await mkdir(path, { recursive: true });
  }
  return {
    ok: true, kind: 'dir', path, source: 'directory', workingDir: projectRoot,
    nonGit: { mode: 'in_place', projectRoot, fallbackReason, createdAt: Date.now() },
  };
}

/**
 * Create (or reuse) the pair's workspace: a worktree from the project
 * checkout's HEAD for code in a git project, a task directory otherwise.
 */
export async function provisionTaskPairWorkspace(
  project: string,
  pair: TaskPairState,
  deps: TaskPairWorkspaceDeps = testDeps ?? {},
): Promise<TaskPairWorkspaceProvision> {
  if (!pair.executor) return { ok: false, detail: 'no executor yet' };
  const projectRoot = taskPairProjectRoot(pair, deps);
  if (!projectRoot) return { ok: false, detail: 'no project directory for the pair' };
  if (!(await stat(projectRoot).catch(() => undefined))?.isDirectory()) return { ok: false, detail: 'the project directory does not exist' };
  if (pair.workspaceKind === 'dir') return provisionTaskDir(project, pair, deps.env);
  // A non-git project: turn it into a local git repo (git is installed) and run the normal worktree flow; COW clone, then
  // in-place editing, are only the fallbacks. The mode chosen at pair start is kept for the pair's life.
  let nonGit: TaskPairNonGitInfo | undefined = pair.workspace?.nonGit?.mode === 'git_init' ? pair.workspace.nonGit : undefined;
  let brainNotice: string | undefined;
  if (pair.workspace?.nonGit && pair.workspace.nonGit.mode !== 'git_init') {
    if (pair.workspace.nonGit.mode === 'cow') return { ok: false, detail: 'the COW workspace is gone; its changes cannot be rebuilt from the project' };
    const scratch = await provisionTaskDir(project, pair, deps.env);
    if (!scratch.ok) return scratch;
    return pair.workspace.nonGit.mode === 'in_place'
      ? { ...scratch, nonGit: pair.workspace.nonGit, workingDir: pair.workspace.nonGit.projectRoot }
      : { ...scratch, nonGit: pair.workspace.nonGit };
  }
  const isPendingReverify = queuedWorktreeNeedsBaseReverify(pair);
  const requiresGitBase = Boolean(
    isPendingReverify
    || pair.requestedBaseCommit
    || pair.scheduling?.resolvedDependencyBase
    || pair.scheduling?.resolvedDependencySources?.some((src) => !src.dismissed && (src.worktree || src.head)),
  );
  const gitProbe = await (deps.probeGitWorkTree ?? probeGitWorkTree)(projectRoot);
  if (gitProbe === 'error' && requiresGitBase) {
    return {
      ok: false,
      detail: `could not probe git repository state in ${projectRoot}; refusing to fall back to a non-git workspace or bypass baseCommit/dependency verification`,
      dependencyBlocked: true,
    };
  }
  if (gitProbe === 'not_git' && pair.requestedBaseCommit) {
    return {
      ok: false,
      detail: `project directory is not a git repository: ${projectRoot}; cannot satisfy requested baseCommit "${pair.requestedBaseCommit}"`,
      dependencyBlocked: true,
    };
  }
  const alreadyGit = gitProbe === 'git';
  if (!alreadyGit) {
    // A container (home directory, volume root, a directory holding other projects) is never made a repo, cloned or edited in place.
    const others = deps.otherProjectDirs ?? listSessions().map((record) => record.projectDir).filter((dir): dir is string => Boolean(dir));
    const refusal = await nonGitRootRefusal(projectRoot, { ...(deps.homeDir ? { home: deps.homeDir } : {}), otherProjectDirs: others });
    if (refusal) return provisionPlainDir(project, pair, projectRoot, deps, `${refusal.reason}: ${refusal.detail}`);
  }
  // A project IM.codes turned into a repo for an earlier pair is still a "git_init" project: its pairs merge into it at DONE.
  if (!alreadyGit || (!nonGit && await isImcodesInitRepo(projectRoot))) {
    const init = await initProjectRepo(projectRoot, { taskId: pair.taskId, ...(deps.env ? { env: deps.env } : {}) });
    if (!init.ok) {
      // A directory holding nested repositories is a container too: nothing safe can be done to it for one pair.
      if (init.reason === 'nested_repo') return provisionPlainDir(project, pair, projectRoot, deps, `container_root: ${init.detail}`);
      return provisionNonGit(project, pair, projectRoot, deps, `git_init_${init.reason}: ${init.detail}`);
    }
    nonGit = {
      mode: 'git_init', projectRoot, createdAt: Date.now(),
      gitInit: { created: init.created, trackedFiles: init.trackedFiles, trackedBytes: init.trackedBytes, ignoredLargeFiles: init.ignoredLargeFiles, ignoredHeavyDirs: init.ignoredHeavyDirs, ms: init.ms },
    };
    if (init.snapshot?.committed) {
      brainNotice = `The project ${projectRoot} had ${init.snapshot.files} uncommitted change(s) (you do not use git there), so IM.codes committed them as "imcodes: snapshot before pair ${pair.taskId}" and this pair's worktree starts from the files as they are on disk.`;
    } else if (init.snapshot?.skipped) {
      brainNotice = `The project ${projectRoot} has ${init.snapshot.files} uncommitted change(s) that IM.codes did not commit before this pair (${init.snapshot.skipped === 'not_ours' ? 'the repository has commits of your own, so the history is yours' : init.snapshot.skipped === 'over_cap' ? 'they are over the size cap' : 'the snapshot commit failed'}): this pair's worktree starts from the last commit, so it may work on older content; commit them if it matters.`;
    }
    if (init.created) {
      brainNotice = `The project ${projectRoot} was not a git repository. IM.codes created a LOCAL repo in it (repo-local identity, no remote, never pushed) with the baseline commit "imcodes: baseline before pair ${pair.taskId}": `
        + `${init.trackedFiles} files / ${Math.round(init.trackedBytes / 1024 / 1024)} MiB tracked, ${init.ignoredLargeFiles} large file(s) and the heavy directories (${init.ignoredHeavyDirs.slice(0, 6).join(', ')}, ...) ignored via a marked block in .gitignore. `
        + 'Pairs on this project now use the normal git worktree flow; at DONE the daemon merges the pair branch into the project, refusing any file you have uncommitted edits in.';
    }
  }
  const assignmentId = taskPairWorktreeName(pair.taskId);
  const revisionPair: TaskPairState = isPendingReverify
    ? { ...pair, workspace: undefined, material: undefined }
    : pair;
  const resolved = await resolveWorkspaceRebuildRevision(
    project,
    projectRoot,
    revisionPair,
    deps.probeGitWorkTree ? { probeGitWorkTree: deps.probeGitWorkTree } : undefined,
  );
  if (!resolved.ok) {
    // Only a git repo with zero commits falls back to a task directory; missing
    // explicit/dependency bases and dependency conflicts MUST fail closed.
    if (resolved.reason === 'empty_repo') return provisionTaskDir(project, pair, deps.env);
    return { ok: false, detail: resolved.detail, dependencyBlocked: true };
  }
  const repoPath = resolveSupervisionAssignmentWorktree({ sessionName: pair.executor, assignmentId, env: deps.env });
  // For an undelivered worktree created before a pause or dependency change,
  // either reuse it in place (clean and already at the newly verified base) or
  // safely remove and recreate it (clean, unlocked, zero extra commits). Never
  // discard local edits, untracked files, or commits.
  if (isPendingReverify && pair.workspace) {
    const existingWt = pair.workspace.path;
    const existingPresent = await lstat(existingWt).catch(() => undefined);
    if (existingPresent) {
      const inspection = deps.inspectGit
        ? await deps.inspectGit(existingWt)
        : await inspectSupervisionGitWorktree(existingWt, {
          cache: deps.branchPatchCache,
          skipRemoteCheck: true,
        });
      if (!inspection.ok || inspection.locked || inspection.dirty || inspection.untracked) {
        return {
          ok: false,
          detail: `pending worktree ${existingWt} has local changes, is locked, or is unreadable; refusing to replace it for updated base ${resolved.revision}`,
          dependencyBlocked: true,
        };
      }
      const existingHead = await resolveCommit(existingWt, 'HEAD');
      const existingBase = pair.workspace.base ? await resolveCommit(projectRoot, pair.workspace.base) : undefined;
      // If the daemon crashed or SQLite lagged behind a completed replacement on
      // disk, trust an ownership-matched metadata.baseRevision written by the
      // daemon itself without weakening protection against real local commits.
      let metadataBase: string | undefined;
      if (existingHead && (!existingBase || existingHead !== existingBase)) {
        const rawMeta = await readFile(join(dirname(existingWt), 'metadata.json'), 'utf8').catch(() => undefined);
        if (rawMeta) {
          try {
            const parsed = JSON.parse(rawMeta) as Partial<SupervisionWorktreeMetadata>;
            if (
              parsed.taskId === pair.taskId
              && parsed.assignmentId === assignmentId
              && parsed.repoPath === existingWt
              && typeof parsed.baseRevision === 'string'
              && parsed.baseRevision.trim()
            ) {
              metadataBase = await resolveCommit(projectRoot, parsed.baseRevision);
            }
          } catch {
            metadataBase = undefined;
          }
        }
      }
      const matchesRecordedBase = Boolean(
        existingHead && ((existingBase && existingHead === existingBase) || (metadataBase && existingHead === metadataBase)),
      );
      if (existingWt === repoPath && existingHead === resolved.revision && matchesRecordedBase) {
        const branch = await gitBranch(existingWt);
        return {
          ok: true,
          kind: 'worktree',
          path: existingWt,
          base: resolved.revision,
          source: resolved.source,
          ...(branch ? { branch } : {}),
          ...(nonGit ? { nonGit } : {}),
          ...(brainNotice ? { brainNotice } : {}),
          ...(resolved.dependencyUpdate ? { dependencyUpdate: resolved.dependencyUpdate } : {}),
        };
      }
      if (!matchesRecordedBase) {
        return {
          ok: false,
          detail: `pending worktree ${existingWt} has commits beyond its original base; refusing to replace it for updated base ${resolved.revision}`,
          dependencyBlocked: true,
        };
      }
      if (!(await removeRegisteredGitWorktree(inspection, existingWt))) {
        return {
          ok: false,
          detail: `could not safely remove stale pending worktree ${existingWt} before re-provisioning at ${resolved.revision}`,
          dependencyBlocked: true,
        };
      }
      await rm(dirname(existingWt), { recursive: true, force: true }).catch(() => undefined);
    } else {
      await pruneStaleWorktreeRegistration(projectRoot, existingWt);
    }
  }
  if (!(await lstat(repoPath).catch(() => undefined))) await pruneStaleWorktreeRegistration(projectRoot, repoPath);
  const result = await ensureSupervisionAssignmentWorktree({
    projectRoot, sessionName: pair.executor, assignmentId, baseRevision: resolved.revision, worktreePath: repoPath, env: deps.env,
  });
  if (!result.ok) return { ok: false, detail: `${result.reason}: ${result.detail}` };
  // Preserve the original incremental base when rebuilding an existing worktree
  // from its own branch or latest head so diffs and GC never collapse to HEAD..HEAD.
  const baseRevision = resolved.incrementalBase ?? result.baseRevision;
  // Registration with the worktree GC: the same metadata legacy worktrees carry.
  const metadata: SupervisionWorktreeMetadata = {
    taskId: pair.taskId,
    assignmentId,
    sessionName: pair.executor,
    baseRevision,
    repoPath: result.worktreePath,
    createdAt: new Date().toISOString(),
  };
  await mkdir(dirname(result.worktreePath), { recursive: true });
  await writeFile(join(dirname(result.worktreePath), 'metadata.json'), JSON.stringify(metadata));
  // The generic provisioner always creates a detached worktree. When we
  // resolved via the pair's own existing branch, re-attach to it (best
  // effort) so commits the executor makes continue that branch's history
  // instead of drifting into a detached HEAD no one is tracking.
  if (resolved.source === 'branch' && resolved.branch) await checkoutExistingBranch(result.worktreePath, resolved.branch);
  await (deps.linkSharedDeps ?? linkSharedWorktreeDependencies)(projectRoot, result.worktreePath).catch(() => undefined);
  const branch = await gitBranch(result.worktreePath);
  return {
    ok: true, kind: 'worktree', path: result.worktreePath, base: baseRevision, source: resolved.source, ...(branch ? { branch } : {}),
    ...(nonGit ? { nonGit } : {}), ...(brainNotice ? { brainNotice } : {}),
    ...(resolved.dependencyUpdate ? { dependencyUpdate: resolved.dependencyUpdate } : {}),
  };
}

/** Read-only facts about a kept worktree, for the notice Brain judges it by. Every field is best effort. */
export async function describeKeptTaskPairWorkspace(
  pair: TaskPairState,
  deps: TaskPairWorkspaceDeps = testDeps ?? {},
): Promise<{ unintegratedCommits?: number; lastCommit?: string }> {
  const workspace = pair.workspace;
  if (!workspace || workspace.kind !== 'worktree') return {};
  const [unintegratedCommits, lastCommit] = await Promise.all([
    workspace.base
      ? Promise.resolve(
        deps.countCommitsNotInAnyBranch
          ? (deps.branchPatchCache
            ? deps.countCommitsNotInAnyBranch(workspace.path, workspace.base, { cache: deps.branchPatchCache })
            : deps.countCommitsNotInAnyBranch(workspace.path, workspace.base))
          : deps.countCommitsNotInDev
            ? deps.countCommitsNotInDev(workspace.path, workspace.base)
            : countTaskPairCommitsNotInAnyBranch(workspace.path, workspace.base, deps.branchPatchCache ? { cache: deps.branchPatchCache } : undefined),
      ).catch(() => undefined)
      : Promise.resolve(undefined),
    new Promise<string | undefined>((resolvePromise) => execFile(
      'git', ['-C', workspace.path, 'log', '-1', '--format=%h %s'], { timeout: GIT_PROBE_TIMEOUT_MS },
      (error, stdout) => resolvePromise(error ? undefined : stdout.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) || undefined),
    )),
  ]);
  return { ...(unintegratedCommits !== undefined ? { unintegratedCommits } : {}), ...(lastCommit ? { lastCommit } : {}) };
}

/**
 * Unified final mutable-state gate: checks active processes FIRST (async), then re-checks
 * current ownership / `beforeRemove` so a reopen occurring during the process scan always wins.
 */
async function checkFinalMutableGate(
  targetPath: string,
  deps: TaskPairWorkspaceDeps,
): Promise<'ok' | 'skipped' | 'active_process'> {
  if (await (deps.hasProcessInside ?? testDeps?.hasProcessInside ?? defaultHasProcessInside)(targetPath)) return 'active_process';
  if (!(await removalAllowed(deps))) return 'skipped';
  return 'ok';
}

/**
 * Remove the pair's workspace (its retention elapsed). A task directory always
 * goes; a worktree is kept while that would lose work.
 */
export async function releaseTaskPairWorkspace(
  pair: TaskPairState,
  deps: TaskPairWorkspaceDeps = testDeps ?? {},
): Promise<TaskPairWorkspaceRelease> {
  const workspace = pair.workspace;
  if (!workspace) return { action: 'absent' };
  // A finished non-git pair whose work never reached the project (merge refused, copy-back conflicted or failed, not run yet)
  // is kept: this workspace is the only place the work is.
  if (taskPairWorkspaceIsUnapplied(pair)) return { action: 'kept', reason: 'unapplied' };
  if (workspace.kind === 'dir') {
    const gate = await checkFinalMutableGate(workspace.path, deps);
    if (gate === 'active_process') return { action: 'kept', reason: 'active_process' };
    if (gate === 'skipped') return { action: 'skipped' };
    if (deps.dryRun) return { action: 'removed' };
    await removeTree(workspace.path);
    return { action: 'removed' };
  }
  const repoPath = workspace.path;
  const assignmentRoot = dirname(repoPath);
  let repoStat: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    repoStat = await lstat(repoPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  if (!repoStat) {
    const gate = await checkFinalMutableGate(assignmentRoot, deps);
    if (gate === 'active_process') return { action: 'kept', reason: 'active_process' };
    if (gate === 'skipped') return { action: 'skipped' };
    if (!deps.dryRun) {
      await removeTree(assignmentRoot);
      await removeEmptySessionParentDir(assignmentRoot);
    }
    return { action: 'removed' };
  }
  const inspectOnce = () => deps.inspectGit
    ? deps.inspectGit(repoPath)
    : inspectSupervisionGitWorktree(repoPath, {
      cache: deps.branchPatchCache,
      skipRemoteCheck: true,
    });
  let inspection = await inspectOnce();
  if (!inspection.ok) return { action: 'kept', reason: 'unreadable' };
  if (inspection.locked) return { action: 'kept', reason: 'locked' };
  if (inspection.dirty) return { action: 'kept', reason: 'dirty' };
  let hasOnlySymlinks = false;
  let keepPaths: string[] = [];
  if (inspection.untracked) {
    const output = pair.output?.path;
    keepPaths = output ? [isAbsolute(output) ? output : resolve(repoPath, output)] : [];
    const symlinkCheck = await hasOnlyStrippableHeavySymlinks(repoPath, { keepPaths });
    if (!symlinkCheck?.allStrippable || symlinkCheck.paths.length === 0) {
      return { action: 'kept', reason: 'untracked' };
    }
    hasOnlySymlinks = true;
  }
  // Commits the executor made that Brain has not integrated into any branch
  // would be lost. A cherry-picked equivalent in any branch is safe to remove.
  // A repo IM.codes made has no dev/origin: the pair's commits stay reachable on their branch after the worktree goes, and a
  // finished pair was merged into the project (or kept above), so only uncommitted work (checked before) is at risk.
  const verifiedHead = await readGitHeadSha(repoPath);
  const notInAnyBranch = workspace.nonGit?.mode === 'git_init'
    ? 0
    : workspace.base
      ? await (
        deps.countCommitsNotInAnyBranch
          ? (deps.branchPatchCache
            ? deps.countCommitsNotInAnyBranch(repoPath, workspace.base, { cache: deps.branchPatchCache })
            : deps.countCommitsNotInAnyBranch(repoPath, workspace.base))
          : deps.countCommitsNotInDev
            ? deps.countCommitsNotInDev(repoPath, workspace.base)
            : countTaskPairCommitsNotInAnyBranch(repoPath, workspace.base, deps.branchPatchCache ? { cache: deps.branchPatchCache } : undefined)
      )
      : undefined;
  if (notInAnyBranch === undefined || notInAnyBranch > 0) {
    const skipUnpushed = taskPairCanSkipUnpushedOnCleanup(pair, deps.now ?? Date.now());
    if (!skipUnpushed) return { action: 'kept', reason: 'unpushed' };
  }
  const initialGate = await checkFinalMutableGate(repoPath, deps);
  if (initialGate === 'active_process') return { action: 'kept', reason: 'active_process' };
  if (initialGate === 'skipped') return { action: 'skipped' };
  if (deps.dryRun) return { action: 'removed' };
  if (hasOnlySymlinks) {
    const lastGate: { value: 'ok' | 'skipped' | 'active_process' } = { value: 'ok' };
    const stripResult = await stripHeavyIgnoredDirs(repoPath, {
      keepPaths,
      stillEligible: async () => {
        lastGate.value = await checkFinalMutableGate(repoPath, deps);
        return lastGate.value === 'ok';
      },
    });
    if (stripResult.aborted) {
      return lastGate.value === 'active_process' ? { action: 'kept', reason: 'active_process' } : { action: 'skipped' };
    }
    if (!stripResult.ok || stripResult.skipped.some((entry) => entry.reason === 'error' || entry.reason === 'type_changed' || entry.reason === 'tracked' || entry.reason === 'not_ignored')) {
      return { action: 'kept', reason: 'untracked' };
    }
  }
  // Shared pre-delete Git cleanliness + HEAD check immediately before non-force worktree removal.
  const gitCheck = await verifyWorktreeCleanAtHead(repoPath, verifiedHead, inspectOnce, { allowUnregistered: inspection.registered === false });
  if (!gitCheck.ok) {
    if (gitCheck.reason === 'dirty') return { action: 'kept', reason: 'dirty' };
    if (gitCheck.reason === 'untracked') return { action: 'kept', reason: 'untracked' };
    if (gitCheck.reason === 'locked') return { action: 'kept', reason: 'locked' };
    if (gitCheck.reason === 'head_changed') return { action: 'kept', reason: 'unpushed' };
    return { action: 'kept', reason: 'unreadable' };
  }
  inspection = gitCheck.inspection;
  const finalGate = await checkFinalMutableGate(repoPath, deps);
  if (finalGate === 'active_process') return { action: 'kept', reason: 'active_process' };
  if (finalGate === 'skipped') return { action: 'skipped' };
  if (!(await removeRegisteredGitWorktree(inspection, repoPath, { force: false }))) return { action: 'kept', reason: 'unreadable' };
  await removeTree(assignmentRoot);
  await removeEmptySessionParentDir(assignmentRoot);
  return { action: 'removed' };
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

async function freeDestination(dest: string, taskId: string): Promise<string | undefined> {
  const exists = async (path: string) => Boolean(await lstat(path).catch(() => undefined));
  if (!(await exists(dest))) return dest;
  const extension = extname(dest);
  const stem = extension ? dest.slice(0, -extension.length) : dest;
  const suffix = safeSegment(taskId);
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const candidate = `${stem}.${suffix}${attempt > 1 ? `-${attempt}` : ''}${extension}`;
    if (!(await exists(candidate))) return candidate;
  }
  return undefined;
}

/**
 * Copy the deliverable named on DONE (`output=`, optional `dest=`) from the
 * workspace into the project directory. Both paths must stay inside their
 * directory; an existing destination is never overwritten (the copy takes a
 * task-suffixed name beside it).
 */
export async function copyTaskPairOutput(
  pair: TaskPairState,
  deps: TaskPairWorkspaceDeps = testDeps ?? {},
): Promise<TaskPairOutputCopy> {
  const workspace = pair.workspace;
  if (!workspace || workspace.status === 'removed' || !pair.output) return { ok: false, reason: 'no_workspace' };
  const projectRoot = taskPairProjectRoot(pair, deps);
  if (!projectRoot) return { ok: false, reason: 'no_project' };
  const workspaceRoot = await realpath(workspace.path).catch(() => undefined);
  const projectReal = await realpath(projectRoot).catch(() => undefined);
  if (!workspaceRoot) return { ok: false, reason: 'no_workspace' };
  if (!projectReal) return { ok: false, reason: 'no_project' };
  const sourceResolved = resolve(workspaceRoot, pair.output.path);
  const source = await realpath(sourceResolved).catch(() => undefined);
  if (!source) return { ok: false, reason: isInside(workspaceRoot, sourceResolved) ? 'missing' : 'outside_workspace' };
  if (!isInside(workspaceRoot, source)) return { ok: false, reason: 'outside_workspace' };
  const destRelative = pair.output.dest ?? relative(workspaceRoot, source);
  const wanted = resolve(projectReal, destRelative);
  if (!isInside(projectReal, wanted)) return { ok: false, reason: 'outside_project' };
  // Lexical containment is insufficient when an existing destination parent is
  // a symlink. Resolve the nearest existing parent and rebuild below its real
  // path before creating anything.
  let existingParent = dirname(wanted);
  while (!(await lstat(existingParent).catch(() => undefined))) {
    const parent = dirname(existingParent);
    if (parent === existingParent) return { ok: false, reason: 'outside_project' };
    existingParent = parent;
  }
  const existingParentReal = await realpath(existingParent).catch(() => undefined);
  if (!existingParentReal || (existingParentReal !== projectReal && !isInside(projectReal, existingParentReal))) return { ok: false, reason: 'outside_project' };
  const wantedParentRelative = relative(existingParent, dirname(wanted));
  const safeWanted = resolve(existingParentReal, wantedParentRelative, basename(wanted));
  if (!isInside(projectReal, safeWanted)) return { ok: false, reason: 'outside_project' };
  const dest = await freeDestination(safeWanted, pair.taskId);
  if (!dest) return { ok: false, reason: 'exists' };
  try {
    await mkdir(dirname(dest), { recursive: true });
    await cp(source, dest, { recursive: true, errorOnExist: true, force: false });
    return { ok: true, dest };
  } catch {
    return { ok: false, reason: 'copy_failed' };
  }
}


// ---- executor change: keep exactly one authoritative workspace -------------

export type TaskPairWorkspaceRehome =
  | { action: 'unchanged' }
  | { action: 'moved'; from: string; to: string; branch?: string }
  /** The recorded path is gone and the new executor's worktree already exists there: it becomes the workspace. */
  | { action: 'adopted'; from: string; to: string }
  /** Both exist: the recorded worktree stays authoritative and the other one is only registered. */
  | { action: 'duplicate'; kept: string; duplicate: string }
  | { action: 'deferred'; reason: 'session_busy' | 'process_inside'; detail: string }
  | { action: 'failed'; detail: string };

/** Who owns a daemon-layout worktree path: `<root>/<namespace>/<session>/<assignmentId>/repo`. */
function worktreeOwnerSession(repoPath: string, assignmentId: string): string | undefined {
  if (basename(repoPath) !== 'repo') return undefined;
  const assignmentRoot = dirname(repoPath);
  if (basename(assignmentRoot) !== assignmentId) return undefined;
  return basename(dirname(assignmentRoot)) || undefined;
}

/** Live processes whose working directory is inside `path` (a shell or test run the move would break). */
async function defaultHasProcessInside(path: string): Promise<boolean> {
  return (await findProcessesInsidePaths([path])).length > 0;
}

function gitCommonDirOf(repoPath: string): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile('git', ['-C', repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      const value = String(stdout ?? '').trim();
      resolvePromise(!error && value ? value : undefined);
    });
  });
}

/**
 * After an executor change the pair's worktree still sits under the previous
 * executor's session directory. Move it (git worktree move: branch, HEAD,
 * uncommitted work and stashes stay) under the new executor so there is one
 * authoritative workspace under the executor that uses it.
 *
 * - Never while the old or new executor is busy, or any process has its cwd
 *   inside the worktree: a running shell would lose its directory. Deferred;
 *   the heartbeat asks again.
 * - Crash safe: a move that finished on disk but not on the pair (the old path
 *   is gone and the target exists) is adopted, never redone.
 * - Never overwrites: a worktree already at the target is registered as a
 *   duplicate and left alone.
 * Paths that are not in the daemon's `<session>/pair_<task>/repo` layout (Brain
 * named its own) are left where they are.
 */
export async function rehomeTaskPairWorkspace(
  pair: TaskPairState,
  deps: TaskPairWorkspaceDeps = testDeps ?? {},
): Promise<TaskPairWorkspaceRehome> {
  const workspace = pair.workspace;
  if (!workspace || workspace.kind !== 'worktree' || workspace.status === 'removed' || !pair.executor) return { action: 'unchanged' };
  const assignmentId = taskPairWorktreeName(pair.taskId);
  const target = resolveSupervisionAssignmentWorktree({ sessionName: pair.executor, assignmentId, env: deps.env });
  if (resolve(workspace.path) === resolve(target)) return { action: 'unchanged' };
  const owner = worktreeOwnerSession(workspace.path, assignmentId);
  if (!owner || owner === pair.executor) return { action: 'unchanged' };
  const oldPresent = Boolean(await lstat(workspace.path).catch(() => undefined));
  const newPresent = Boolean(await lstat(target).catch(() => undefined));
  if (!oldPresent) return newPresent && await isGitWorkTree(target) ? { action: 'adopted', from: workspace.path, to: target } : { action: 'unchanged' };
  if (newPresent) return { action: 'duplicate', kept: workspace.path, duplicate: target };
  const busy = deps.isBusy ?? ((name: string) => isSessionBusy(name));
  for (const name of new Set([owner, pair.executor])) {
    if (busy(name)) return { action: 'deferred', reason: 'session_busy', detail: name };
  }
  if (await (deps.hasProcessInside ?? defaultHasProcessInside)(workspace.path)) {
    return { action: 'deferred', reason: 'process_inside', detail: workspace.path };
  }
  const commonDir = await gitCommonDirOf(workspace.path);
  if (!commonDir) return { action: 'failed', detail: 'the worktree is not readable by git' };
  await mkdir(dirname(target), { recursive: true });
  const moved = await new Promise<{ ok: boolean; detail: string }>((resolvePromise) => {
    execFile('git', [`--git-dir=${commonDir}`, 'worktree', 'move', '--', workspace.path, target], { timeout: 30_000, windowsHide: true }, (error, _stdout, stderr) => {
      resolvePromise({ ok: !error, detail: String(stderr ?? error?.message ?? '').trim().slice(0, 300) });
    });
  });
  // Windows refuses to rename a directory some process still holds as its cwd (there is no cheap probe for that
  // on Windows): that is "busy", not a failure -- retry later instead of alarming Brain.
  if (!moved.ok && process.platform === 'win32' && /permission denied|used by another process|access is denied|invalid argument/i.test(moved.detail)) {
    return { action: 'deferred', reason: 'process_inside', detail: workspace.path };
  }
  if (!moved.ok) return { action: 'failed', detail: moved.detail || 'git worktree move failed' };
  // Keep the GC registration (metadata.json) beside the worktree it describes.
  const oldRoot = dirname(workspace.path);
  try {
    const previous = JSON.parse(await readFile(join(oldRoot, 'metadata.json'), 'utf8')) as SupervisionWorktreeMetadata;
    await writeFile(join(dirname(target), 'metadata.json'), JSON.stringify({ ...previous, sessionName: pair.executor, repoPath: target }));
  } catch {
    const metadata: SupervisionWorktreeMetadata = {
      taskId: pair.taskId, assignmentId, sessionName: pair.executor, baseRevision: workspace.base ?? '', repoPath: target, createdAt: new Date().toISOString(),
    };
    await writeFile(join(dirname(target), 'metadata.json'), JSON.stringify(metadata)).catch(() => undefined);
  }
  await rm(join(oldRoot, 'metadata.json'), { force: true }).catch(() => undefined);
  await rmdir(oldRoot).catch(() => undefined); // only when empty: never deletes leftovers
  const branch = await gitBranch(target);
  return { action: 'moved', from: workspace.path, to: target, ...(branch ? { branch } : {}) };
}

/**
 * Other worktrees for this task under any executor's session directory
 * (`<root>/<namespace>/<session>/pair_<task>/repo`) besides the pair's own.
 * A previous executor's rebuild or an executor's private copy shows up here;
 * the daemon names them in the brief and registers them, it never uses or
 * deletes them. Reads one directory listing, so it is called on executor
 * changes only, not per heartbeat.
 */
export async function listTaskPairSiblingWorktrees(
  pair: TaskPairState,
  deps: TaskPairWorkspaceDeps = testDeps ?? {},
): Promise<string[]> {
  const assignmentId = taskPairWorktreeName(pair.taskId);
  const env = deps.env ?? process.env;
  const namespaceDir = join(resolveSupervisionWorktreesRoot(env), env.IMCODES_PROJECT_WORKTREE_NAMESPACE?.trim() || 'imcodes');
  const own = pair.workspace?.path ? resolve(pair.workspace.path) : undefined;
  const sessions = await readdir(namespaceDir).catch(() => [] as string[]);
  const found: string[] = [];
  for (const sessionName of sessions) {
    const candidate = join(namespaceDir, sessionName, assignmentId, 'repo');
    if (own && resolve(candidate) === own) continue;
    if (await lstat(candidate).catch(() => undefined)) found.push(candidate);
  }
  return found.sort();
}
