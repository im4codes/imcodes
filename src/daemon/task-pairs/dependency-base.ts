/**
 * Dependency baseline resolution and commit validation for stacked git worktrees.
 *
 * Pure git read-only helpers reused by scheduler dependency unlocking,
 * workspace provisioning, and pair_create `baseCommit` validation. Never runs
 * a shell, never mutates the repository, and fails closed when an unintegrated
 * upstream commit is missing or multiple unintegrated upstreams diverge.
 */
import { execFileOffMainCallback as execFile } from '../../util/exec-helper.js';
import {
  TASK_PAIR_WORKSPACE_NONE,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import {
  TASK_PAIR_BASE_COMMIT_RE,
  type TaskPairDependencySource,
} from '../../../shared/task-pair-suspension.js';
import { GIT_PROBE_TIMEOUT_MS } from '../supervision-worktree-provision.js';

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export interface DependencyBaseGitDeps {
  isGitWorkTree?: (repoRoot: string) => Promise<boolean>;
  probeGitWorkTree?: (repoRoot: string) => Promise<'git' | 'not_git' | 'error'>;
  resolveCommit?: (repoRoot: string, ref: string) => Promise<string | undefined>;
  isAncestor?: (repoRoot: string, ancestor: string, descendant: string) => Promise<boolean | undefined>;
}

export interface DependencyPairLike {
  state: Pick<
    TaskPairState,
    'taskId' | 'title' | 'workspaceKind' | 'workspace' | 'material' | 'integrationDismissedAt'
  > & { passRound?: number };
}

export type DependencyBaseResolution =
  | { ok: true; base?: string; sources: TaskPairDependencySource[] }
  | {
    ok: false;
    reason: 'diverged' | 'missing_commit' | 'ancestry_error';
    detail: string;
    sources: TaskPairDependencySource[];
  };

export function probeGitWorkTree(root: string): Promise<'git' | 'not_git' | 'error'> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['-C', root, 'rev-parse', '--is-inside-work-tree'],
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise(String(stdout ?? '').trim() === 'true' ? 'git' : 'not_git');
          return;
        }
        const errText = `${String(stderr ?? '')} ${error.message ?? ''}`;
        if (/not a git repository/i.test(errText)) {
          resolvePromise('not_git');
          return;
        }
        resolvePromise('error');
      },
    );
  });
}

export function isGitWorkTreeAt(root: string): Promise<boolean> {
  return probeGitWorkTree(root).then((state) => state === 'git');
}

/**
 * Resolve `ref` to a full 40-char commit SHA inside `repoRoot`, or `undefined`
 * if invalid/missing. Always passes `--end-of-options` and rejects leading `-`
 * to prevent git option injection.
 */
export function resolveGitCommit(repoRoot: string, ref: string): Promise<string | undefined> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-')) return Promise.resolve(undefined);
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['-C', repoRoot, 'rev-parse', '--verify', '--end-of-options', `${trimmed}^{commit}`],
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        const value = String(stdout ?? '').trim().toLowerCase();
        resolvePromise(!error && FULL_COMMIT_SHA_RE.test(value) ? value : undefined);
      },
    );
  });
}

/**
 * Returns `true` if `ancestor` is reachable from `descendant`, `false` if git
 * exits 1 (definitely not an ancestor), or `undefined` if git cannot determine
 * (unknown commit, timeout, non-git directory).
 */
export function isGitAncestor(
  repoRoot: string,
  ancestor: string,
  descendant: string,
): Promise<boolean | undefined> {
  const a = ancestor.trim();
  const d = descendant.trim();
  if (!a || !d || a.startsWith('-') || d.startsWith('-')) return Promise.resolve(undefined);
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['-C', repoRoot, 'merge-base', '--is-ancestor', '--end-of-options', a, d],
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true },
      (error) => {
        if (!error) return resolvePromise(true);
        const code = (error as unknown as { code?: number | string }).code;
        resolvePromise(code === 1 ? false : undefined);
      },
    );
  });
}

/** Validate an explicit `pair_create.baseCommit` hex SHA against `repoRoot`. */
export async function validateExplicitBaseCommit(
  repoRoot: string | undefined,
  rawBaseCommit: string,
  gitDeps: DependencyBaseGitDeps = {},
): Promise<{ ok: true; commit: string } | { ok: false; detail: string }> {
  const trimmed = rawBaseCommit.trim();
  if (!trimmed || trimmed.startsWith('-') || !TASK_PAIR_BASE_COMMIT_RE.test(trimmed)) {
    return {
      ok: false,
      detail: 'baseCommit must be a 7-40 character hexadecimal commit SHA (options/flags are rejected)',
    };
  }
  if (!repoRoot) {
    return { ok: false, detail: 'project directory is unknown; cannot verify baseCommit' };
  }
  const probe = gitDeps.probeGitWorkTree
    ? await gitDeps.probeGitWorkTree(repoRoot)
    : gitDeps.isGitWorkTree
      ? ((await gitDeps.isGitWorkTree(repoRoot)) ? 'git' : 'not_git')
      : await probeGitWorkTree(repoRoot);
  if (probe === 'error') {
    return { ok: false, detail: `could not probe git repository state in ${repoRoot}` };
  }
  if (probe !== 'git') {
    return { ok: false, detail: `project directory is not a git repository: ${repoRoot}` };
  }
  const resolveCommit = gitDeps.resolveCommit ?? resolveGitCommit;
  const commit = await resolveCommit(repoRoot, trimmed);
  if (!commit) {
    return { ok: false, detail: `baseCommit "${trimmed}" does not exist as a commit in ${repoRoot}` };
  }
  return { ok: true, commit };
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

function isCodeWorktreeDependency(state: DependencyPairLike['state']): boolean {
  if (state.workspaceKind === 'dir' || state.workspaceKind === TASK_PAIR_WORKSPACE_NONE) return false;
  if (state.workspace?.kind === 'dir') return false;
  return state.workspace?.kind === 'worktree' || Boolean(state.material?.head);
}

/**
 * Inspect completed `dependsOn` upstreams and determine whether a downstream
 * git worktree should stack onto a unique unintegrated linear tip, use the
 * project's default HEAD (all integrated or dismissed), or block safely
 * (diverged unintegrated upstreams / missing upstream commit object).
 *
 * When `requireSingleBase` is `false` (downstream is `workspace=dir|none`),
 * upstream `worktree`/`head` references are still collected for dispatch
 * messaging without blocking on diverged or missing commits.
 */
export async function resolveDependencyBase(input: {
  projectRoot: string | undefined;
  deps: readonly DependencyPairLike[];
  requireSingleBase: boolean;
  gitDeps?: DependencyBaseGitDeps;
}): Promise<DependencyBaseResolution> {
  const { projectRoot, deps, requireSingleBase, gitDeps = {} } = input;
  const sources: TaskPairDependencySource[] = [];
  const codeCandidates: Array<{ taskId: string; title?: string; rawHead: string; worktree?: string }> = [];
  const codeMissingHead: Array<{ taskId: string; title?: string; worktree?: string }> = [];

  for (const dep of deps) {
    const state = dep.state;
    const rawHead = state.material?.head ?? state.workspace?.lastHead;
    const worktree = state.workspace?.status !== 'removed' && state.workspace?.kind === 'worktree'
      ? state.workspace.path
      : undefined;
    const dismissed = state.integrationDismissedAt !== undefined;
    const title = state.title?.trim() || undefined;

    if (dismissed) {
      sources.push({
        taskId: state.taskId,
        ...(title ? { title } : {}),
        ...(rawHead ? { head: rawHead } : {}),
        ...(worktree ? { worktree } : {}),
        dismissed: true,
      });
      continue;
    }

    if (!isCodeWorktreeDependency(state)) {
      sources.push({
        taskId: state.taskId,
        ...(title ? { title } : {}),
        ...(rawHead ? { head: rawHead } : {}),
        ...(worktree ? { worktree } : {}),
      });
      continue;
    }

    if (!rawHead) {
      codeMissingHead.push({ taskId: state.taskId, title, worktree });
      continue;
    }

    codeCandidates.push({ taskId: state.taskId, title, rawHead, worktree });
  }

  if (!requireSingleBase) {
    for (const missing of codeMissingHead) {
      sources.push({
        taskId: missing.taskId,
        ...(missing.title ? { title: missing.title } : {}),
        ...(missing.worktree ? { worktree: missing.worktree } : {}),
      });
    }
    for (const candidate of codeCandidates) {
      sources.push({
        taskId: candidate.taskId,
        ...(candidate.title ? { title: candidate.title } : {}),
        head: candidate.rawHead,
        ...(candidate.worktree ? { worktree: candidate.worktree } : {}),
      });
    }
    return { ok: true, base: undefined, sources };
  }

  if (codeCandidates.length === 0 && codeMissingHead.length === 0) {
    return { ok: true, base: undefined, sources };
  }

  const probe = !projectRoot
    ? 'not_git'
    : gitDeps.probeGitWorkTree
      ? await gitDeps.probeGitWorkTree(projectRoot)
      : gitDeps.isGitWorkTree
        ? ((await gitDeps.isGitWorkTree(projectRoot)) ? 'git' : 'not_git')
        : await probeGitWorkTree(projectRoot);
  if (probe === 'error') {
    for (const missing of codeMissingHead) {
      sources.push({
        taskId: missing.taskId,
        ...(missing.title ? { title: missing.title } : {}),
        ...(missing.worktree ? { worktree: missing.worktree } : {}),
      });
    }
    for (const candidate of codeCandidates) {
      sources.push({
        taskId: candidate.taskId,
        ...(candidate.title ? { title: candidate.title } : {}),
        head: candidate.rawHead,
        ...(candidate.worktree ? { worktree: candidate.worktree } : {}),
      });
    }
    return {
      ok: false,
      reason: 'ancestry_error',
      detail: `could not probe git repository state in ${projectRoot}; refusing to fall back silently to an older HEAD`,
      sources,
    };
  }
  if (probe !== 'git' || !projectRoot) {
    for (const missing of codeMissingHead) {
      sources.push({
        taskId: missing.taskId,
        ...(missing.title ? { title: missing.title } : {}),
        ...(missing.worktree ? { worktree: missing.worktree } : {}),
      });
    }
    for (const candidate of codeCandidates) {
      sources.push({
        taskId: candidate.taskId,
        ...(candidate.title ? { title: candidate.title } : {}),
        head: candidate.rawHead,
        ...(candidate.worktree ? { worktree: candidate.worktree } : {}),
      });
    }
    // Non-git project: do not run git ancestry checks or block.
    return { ok: true, base: undefined, sources };
  }

  const resolveCommit = gitDeps.resolveCommit ?? resolveGitCommit;
  // For any non-dismissed code worktree upstream missing cached material.head /
  // workspace.lastHead (including auditor=none pairs accepted directly by Brain),
  // read HEAD from its live authoritative worktree instead of skipping it.
  // If no reliable commit can be resolved, fail closed with missing_commit.
  for (const missing of codeMissingHead) {
    const liveHead = missing.worktree ? await resolveCommit(missing.worktree, 'HEAD') : undefined;
    if (!liveHead) {
      sources.push({
        taskId: missing.taskId,
        ...(missing.title ? { title: missing.title } : {}),
        ...(missing.worktree ? { worktree: missing.worktree } : {}),
      });
      return {
        ok: false,
        reason: 'missing_commit',
        detail: `upstream ${missing.taskId} is a code worktree with no recorded commit head and no readable worktree HEAD; refusing to fall back silently to an older HEAD`,
        sources,
      };
    }
    codeCandidates.push({
      taskId: missing.taskId,
      title: missing.title,
      rawHead: liveHead,
      worktree: missing.worktree,
    });
  }

  const checkAncestor = gitDeps.isAncestor ?? isGitAncestor;
  const unintegrated: Array<{ taskId: string; head: string }> = [];

  for (const candidate of codeCandidates) {
    const commit = await resolveCommit(projectRoot, candidate.rawHead);
    if (!commit) {
      sources.push({
        taskId: candidate.taskId,
        ...(candidate.title ? { title: candidate.title } : {}),
        head: candidate.rawHead,
        ...(candidate.worktree ? { worktree: candidate.worktree } : {}),
      });
      if (requireSingleBase) {
        return {
          ok: false,
          reason: 'missing_commit',
          detail: `upstream ${candidate.taskId} commit ${shortSha(candidate.rawHead)} is missing from ${projectRoot}; refusing to fall back silently to an older HEAD`,
          sources,
        };
      }
      continue;
    }

    const integrated = await checkAncestor(projectRoot, commit, 'HEAD');
    if (integrated === undefined) {
      sources.push({
        taskId: candidate.taskId,
        ...(candidate.title ? { title: candidate.title } : {}),
        head: commit,
        ...(candidate.worktree ? { worktree: candidate.worktree } : {}),
      });
      if (requireSingleBase) {
        return {
          ok: false,
          reason: 'ancestry_error',
          detail: `could not verify whether upstream ${candidate.taskId} (${shortSha(commit)}) is an ancestor of HEAD in ${projectRoot}`,
          sources,
        };
      }
      continue;
    }

    sources.push({
      taskId: candidate.taskId,
      ...(candidate.title ? { title: candidate.title } : {}),
      head: commit,
      ...(candidate.worktree ? { worktree: candidate.worktree } : {}),
      integrated,
    });
    if (!integrated) {
      unintegrated.push({ taskId: candidate.taskId, head: commit });
    }
  }

  if (!requireSingleBase || unintegrated.length === 0) {
    return { ok: true, base: undefined, sources };
  }

  const byHead = new Map<string, string[]>();
  for (const entry of unintegrated) {
    const existing = byHead.get(entry.head) ?? [];
    existing.push(entry.taskId);
    byHead.set(entry.head, existing);
  }
  const uniqueHeads = [...byHead.keys()];
  if (uniqueHeads.length === 1) {
    return { ok: true, base: uniqueHeads[0], sources };
  }

  // Multiple distinct unintegrated upstream heads: accept iff one unique tip
  // contains every other unintegrated head as an ancestor (linear chain).
  for (const candidateTip of uniqueHeads) {
    let isTipForAll = true;
    for (const other of uniqueHeads) {
      if (other === candidateTip) continue;
      const anc = await checkAncestor(projectRoot, other, candidateTip);
      if (anc === undefined) {
        return {
          ok: false,
          reason: 'ancestry_error',
          detail: `could not compare unintegrated upstream commits ${shortSha(other)} and ${shortSha(candidateTip)} in ${projectRoot}`,
          sources,
        };
      }
      if (!anc) {
        isTipForAll = false;
        break;
      }
    }
    if (isTipForAll) {
      return { ok: true, base: candidateTip, sources };
    }
  }

  const list = unintegrated.map((entry) => `${entry.taskId} (${shortSha(entry.head)})`).join(', ');
  return {
    ok: false,
    reason: 'diverged',
    detail: `multiple diverged unintegrated upstreams: ${list}; integrate them or supply an explicit baseCommit instead of branching from an older HEAD`,
    sources,
  };
}
