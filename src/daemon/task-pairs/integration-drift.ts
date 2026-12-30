/**
 * Integration drift: make it visible to Brain, automatically, when
 *  (1) a finished (DONE) pair's final head never reached the integration branch (the owner's rule is that Brain merges every
 *      PASSed pair; tsk_cd_upgrade_auto_resume sat unmerged for 2 h 40 min and drifted 131 commits behind dev), and
 *  (2) a head handed to audit / PASSed builds on a base that is far behind the integration branch ("rebase before the final round").
 *
 * Both are advisory: nothing is blocked, nothing is merged.
 *
 * Cost model (heartbeat every 6 min, ~200 closed and ~30 open pairs): the pass starts from a bounded SQL listing of pairs that
 * finished in the last 48 hours, and every gate that needs no git runs first (dismissed, not a git worktree, outside the window,
 * already found integrated, grace not over, next reminder not due). Git runs only for a pair whose reminder is due, so a pair costs
 * at most one check per 10-15 minutes, an integrated pair is never checked again, and results are cached per head + integration
 * tip. The integration ref is fetched at most once per repository per 5 minutes (single flight, bounded, a failure backs off and is
 * logged once). All git goes through the off-main exec helper; the patch-equivalence logic is the worktree GC's own
 * (`listTaskPairCommitsNotInIntegration`), so a cherry-pick into dev (a different SHA, the same patch) counts as integrated.
 *
 * "Merged" means present on ANY branch of the repository, not only on one fixed integration branch (the owner's rule: once it is in the
 * repository, stop reminding; it need not be main or dev). Cost per check, however many branches exist: one branch listing (cached per
 * repository), one `for-each-ref --contains` (every branch at once), one `git worktree list`, then the patch-equivalence tests
 * (cherry-picks) on at most TASK_PAIR_INTEGRATION_MAX_EXTRA_BRANCHES further branches (each about three git calls, all bounded by the
 * same timeouts and buffers). The pair's own branch and the branches of other pair worktrees never count as "merged".
 *
 * Skipped by design: non-git and `dir` workspaces and daemon-made local repos (no integration ref exists), a project without any
 * integration ref, a fetch or git failure (no reminder is claimed when git cannot tell).
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  TASK_PAIR_CHERRY_PICK_FROM_RE,
  TASK_PAIR_EVIDENCE_COMMIT_PREFIX,
  TASK_PAIR_INTEGRATION_MAX_BRANCH_REFS,
  TASK_PAIR_INTEGRATION_MAX_EXTRA_BRANCHES,
  TASK_PAIR_INTEGRATION_REF_ENV,
  TASK_PAIR_OVERLAP_IGNORED_BASENAMES,
  TASK_PAIR_OVERLAP_MAX_LISTED_FILES,
  TASK_PAIR_OVERLAP_MAX_SUBJECTS_PER_FILE,
  TASK_PAIR_OVERLAP_MAX_TRACKED_FILES,
  TASK_PAIR_WORKTREE_PREFIX,
  resolveTaskPairBrainReminderInterval,
  TASK_PAIR_INTEGRATION_REMINDER_GRACE_MS,
  TASK_PAIR_INTEGRATION_REMINDER_MAX_PAIRS,
  TASK_PAIR_INTEGRATION_REMINDER_WINDOW_MS,
  TASK_PAIR_STALE_BASE_MAX_AGE_MS,
  TASK_PAIR_STALE_BASE_MAX_COMMITS,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import { execFileOffMain } from '../../util/exec-helper.js';
import { imcodesStateDir } from '../../util/imcodes-state-dir.js';
import logger from '../../util/logger.js';
import {
  defaultWorktreesRoot,
  listTaskPairBranchRefs,
  listTaskPairBranchesContaining,
  listTaskPairCommitsNotInIntegration,
  shortTaskPairBranchName,
  type TaskPairBranchRef,
} from '../supervision-worktree-gc.js';
import { sendTaskPairMessage, type TaskPairDeliveryResult } from './delivery.js';
import { isPairsEngineProject } from './engine.js';
import { getInitializedTaskPairStore, getTaskPairStore, type StoredTaskPair, type TaskPairLiveness } from './store.js';
import { isTaskPairWorkspaceCleanupActive, trackTaskPairWorktreeProbe } from './worktree-probe-tracker.js';
import { buildIntegrationDriftDigest, buildStaleBaseBrainLine, buildStaleBaseExecutorNotice, type StaleBaseOverlapFile, type StaleBaseReport } from './messages.js';

const GIT_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_MIN_INTERVAL_MS = 5 * 60_000;
const FETCH_FAILURE_BACKOFF_MS = 30 * 60_000;
/** A fetch this recent makes the private ref the measuring ref; older (fetch failing), the user's own origin/<branch> is the better local knowledge. */
const PRIVATE_REF_FRESH_MS = 30 * 60_000;
/** ssh must not wait for a password or host-key answer either; only added when the user has no ssh command of their own (see fetchEnvFor). */
const BATCH_MODE_SSH_COMMAND = 'ssh -o BatchMode=yes';
/**
 * A fetch ends with `git maintenance run --auto` / `gc --auto`, which can start a DETACHED repack in the user's repository: a heavy
 * background process the daemon neither asked for nor can wait for or stop (it also keeps writing into .git/objects after the call
 * returned). The daemon's fetch turns that off for this one invocation; the user's own git keeps its settings.
 */
const NO_BACKGROUND_MAINTENANCE = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'gc.autoDetach=false'] as const;
const MAX_RANGE_COMMITS = 3_000;
const RANGE_MAX_BUFFER = 8 * 1024 * 1024;
const REF_CACHE_MS = 10 * 60_000;
const UNKNOWN_CACHE_MS = 30 * 60_000;
const MAX_CACHE_ENTRIES = 500;
const MAX_SUBJECT_LOOKUP = 100;
const INTEGRATION_CANDIDATE_REFS = ['origin/dev', 'origin/main', 'origin/master', 'dev', 'main', 'master'] as const;
/** Digest and notice id of the aggregate integration reminder (`__` ids are not pair-bound instructions). */
export const TASK_PAIR_INTEGRATION_DIGEST_ID = '__integration__' as const;
export const TASK_PAIR_INTEGRATION_DIGEST_REASON = 'integration-drift' as const;

export type PairIntegrationState = 'integrated' | 'unintegrated' | 'unknown';

export interface PairIntegration {
  state: PairIntegrationState;
  ref?: string;
  /** integrated: why (`ancestor`, `patch_equivalent`, `evidence_only`); unknown: why git could not tell. */
  reason?: string;
  /** unintegrated: commits still missing (evidence commits excluded), in the branch that is closest to having them. */
  missing?: number;
  /** unintegrated: the branches the commits were looked for in (short names, the integration ref first), and how many branches the repository has. */
  checked?: string[];
  branchCount?: number;
}

export interface StaleBase extends StaleBaseReport {
  /** The integration ref's tip the answer belongs to (one notice per head + tip). */
  tip: string;
}

interface GitOutcome { ok: boolean; stdout: string; exitCode?: number }
interface GitOptions { env?: Record<string, string>; maxBuffer?: number }

export interface IntegrationDriftDeps {
  now?: () => number;
  git?: (cwd: string, args: readonly string[], timeoutMs: number, options?: GitOptions) => Promise<GitOutcome>;
  send?: (
    target: string,
    taskId: string,
    reason: string,
    text: string,
    dedupeScope?: string,
    wakeBindings?: undefined,
    authorityBindings?: readonly { project: string; taskId: string }[],
  ) => Promise<TaskPairDeliveryResult>;
}

let testDeps: IntegrationDriftDeps = {};

export function setIntegrationDriftDepsForTests(deps: IntegrationDriftDeps | undefined): void {
  testDeps = deps ?? {};
  resetIntegrationDriftCachesForTests();
}

const now = (): number => (testDeps.now ?? Date.now)();

async function defaultGit(cwd: string, args: readonly string[], timeoutMs: number, options: GitOptions = {}): Promise<GitOutcome> {
  try {
    const result = await execFileOffMain('git', ['-C', cwd, ...args], {
      timeout: timeoutMs, maxBuffer: options.maxBuffer ?? 1024 * 1024, windowsHide: true,
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    });
    return { ok: true, stdout: String(result.stdout ?? '') };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { ok: false, stdout: '', ...(typeof code === 'number' ? { exitCode: code } : {}) };
  }
}

const git = (cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS, options?: GitOptions): Promise<GitOutcome> => (testDeps.git ?? defaultGit)(cwd, args, timeoutMs, options);

// ---- per-repository state ---------------------------------------------------------------------------------------------------

interface RepoState {
  ref?: { name: string | undefined; at: number };
  fetchedAt: number;
  /** The private integration ref was fetched successfully at this time (see refreshIntegrationRef). */
  privateAt?: number;
  /** Whether the user's git config names an ssh command (core.sshCommand), read once per repository. */
  hasSshCommandConfig?: boolean;
  fetchFailedAt?: number;
  fetching?: Promise<void>;
  loggedFailure: boolean;
}

const repos = new Map<string, RepoState>();
const commonDirs = new Map<string, string>();
const tips = new Map<string, { sha: string | undefined; at: number }>();
const TIP_CACHE_MS = 30_000;
const results = new Map<string, { value: PairIntegration; at: number }>();
const targetResults = new Map<string, { value: PairTargetIntegration; at: number }>();
const staleResults = new Map<string, { value: StaleBase | undefined; at: number }>();

export function resetIntegrationDriftCachesForTests(): void {
  repos.clear();
  commonDirs.clear();
  tips.clear();
  results.clear();
  targetResults.clear();
  ranges.clear();
  staleResults.clear();
  snapshots.clear();
}

/**
 * The repository a worktree belongs to (its git common dir), cached per worktree path: every pair worktree of one project shares
 * one integration ref, one fetch and one tip, instead of each paying for its own.
 */
async function repoKeyOf(repoPath: string): Promise<string> {
  const known = commonDirs.get(repoPath);
  if (known) return known;
  const out = await git(repoPath, ['rev-parse', '--git-common-dir']);
  const key = out.ok && out.stdout.trim() ? resolve(repoPath, out.stdout.trim()) : repoPath;
  remember(commonDirs, repoPath, key);
  return key;
}

async function repoState(repoPath: string): Promise<{ key: string; state: RepoState }> {
  const key = await repoKeyOf(repoPath);
  let state = repos.get(key);
  if (!state) {
    state = { fetchedAt: 0, loggedFailure: false };
    repos.set(key, state);
  }
  return { key, state };
}

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
}

async function refExists(repoPath: string, ref: string): Promise<boolean> {
  return (await git(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok;
}

/**
 * The ref finished work is measured against: `IMCODES_PAIR_INTEGRATION_REF` when set (used as is, so a renamed integration
 * branch needs no code change), else the first of origin/dev, origin/main, origin/master, dev, main, master that exists.
 * Cached per repository for ten minutes.
 */
export async function resolveIntegrationRef(repoPath: string): Promise<string | undefined> {
  const { state } = await repoState(repoPath);
  if (state.ref && now() - state.ref.at < REF_CACHE_MS) return state.ref.name;
  const override = process.env[TASK_PAIR_INTEGRATION_REF_ENV]?.trim();
  const candidates = override ? [override] : INTEGRATION_CANDIDATE_REFS;
  let found: string | undefined;
  for (const candidate of candidates) {
    if (await refExists(repoPath, candidate)) { found = candidate; break; }
  }
  state.ref = { name: found, at: now() };
  return found;
}

/** `origin/dev` -> `dev`; a local ref has no remote to fetch. */
function remoteBranchOf(ref: string): string | undefined {
  return ref.startsWith('origin/') ? ref.slice('origin/'.length) : undefined;
}

/**
 * The daemon's own copy of the remote branch. Fetching into it (not into the user's refs/remotes/origin/<branch>) never contends for
 * a ref lock with Brain's own push/fetch in the main checkout, and never moves what the owner sees as origin/<branch> (`--refmap=`
 * switches off git's opportunistic update of the configured remote-tracking refs).
 */
function privateRefOf(branch: string): string {
  return `refs/imcodes/integration/${branch}`;
}

/**
 * The environment of the fetch. A detached daemon must never wait for a prompt: `GIT_TERMINAL_PROMPT=0` always (an HTTPS remote
 * without cached credentials fails at once). For ssh, `-o BatchMode=yes` is added through GIT_SSH_COMMAND ONLY when the user has no
 * ssh command of their own: `GIT_SSH_COMMAND` in the environment wins over `core.sshCommand` in the config, so setting it would throw
 * away a configured `ssh -i ~/.ssh/key` and the fetch would fail. Their command (from the environment or from `core.sshCommand`,
 * repository, global or system config, read once per repository through `git config`) is left untouched; a detached process has no
 * terminal for ssh to prompt on anyway.
 */
async function fetchEnvFor(repoPath: string, state: RepoState): Promise<Record<string, string>> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  if (process.env.GIT_SSH_COMMAND?.trim()) return env;
  if (state.hasSshCommandConfig === undefined) {
    const configured = await git(repoPath, ['config', '--get', 'core.sshCommand']);
    state.hasSshCommandConfig = configured.ok && configured.stdout.trim().length > 0;
  }
  if (!state.hasSshCommandConfig) env.GIT_SSH_COMMAND = BATCH_MODE_SSH_COMMAND;
  return env;
}

/**
 * Bring the integration ref up to date: at most one fetch per repository per five minutes, one in flight at a time, bounded.
 * A failure (no remote, offline, a lock held by another daemon on the same repository) is logged once and not retried for
 * thirty minutes; the checks then use the ref as it is.
 */
async function refreshIntegrationRef(repoPath: string, ref: string): Promise<void> {
  const branch = remoteBranchOf(ref);
  if (!branch) return;
  const { key, state } = await repoState(repoPath);
  const current = now();
  if (state.fetching) return state.fetching;
  if (current - state.fetchedAt < FETCH_MIN_INTERVAL_MS) return;
  if (state.fetchFailedAt !== undefined && current - state.fetchFailedAt < FETCH_FAILURE_BACKOFF_MS) return;
  state.fetching = (async () => {
    const outcome = await git(repoPath, [...NO_BACKGROUND_MAINTENANCE, 'fetch', '--quiet', '--no-tags', '--refmap=', 'origin', `+refs/heads/${branch}:${privateRefOf(branch)}`], FETCH_TIMEOUT_MS, { env: await fetchEnvFor(repoPath, state) });
    if (outcome.ok) {
      tips.delete(`${key}\u0000${privateRefOf(branch)}`);
      tips.delete(`${key}\u0000${ref}`);
      state.fetchedAt = now();
      state.privateAt = now();
      state.fetchFailedAt = undefined;
      state.loggedFailure = false;
    } else {
      state.fetchFailedAt = now();
      if (!state.loggedFailure) {
        state.loggedFailure = true;
        logger.warn({ repoPath, ref }, 'task-pair: could not fetch the integration ref; integration checks use the ref as it is');
      }
    }
  })().finally(() => { state.fetching = undefined; });
  return state.fetching;
}

/** The ref the checks measure against: the private (freshly fetched) copy while the fetches work, else the candidate itself. */
async function measuringRef(repoPath: string, ref: string): Promise<string> {
  const branch = remoteBranchOf(ref);
  if (!branch) return ref;
  const { state } = await repoState(repoPath);
  return state.privateAt !== undefined && now() - state.privateAt < PRIVATE_REF_FRESH_MS ? privateRefOf(branch) : ref;
}

/** The integration ref's tip, cached for 30 s per repository (and dropped when a fetch moved it): one rev-parse per pass, not per pair. */
async function tipOf(repoPath: string, ref: string): Promise<string | undefined> {
  const cacheKey = `${await repoKeyOf(repoPath)}\u0000${ref}`;
  const cached = tips.get(cacheKey);
  if (cached && now() - cached.at < TIP_CACHE_MS) return cached.sha;
  const out = await git(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = out.stdout.trim();
  const value = out.ok && /^[0-9a-f]{40}$/u.test(sha) ? sha : undefined;
  remember(tips, cacheKey, { sha: value, at: now() });
  return value;
}

/** Subjects of the given commits, bounded. */
async function subjectsOf(repoPath: string, hashes: readonly string[]): Promise<Map<string, string> | undefined> {
  const out = await git(repoPath, ['show', '-s', '--format=%H%x09%s', ...hashes.slice(0, MAX_SUBJECT_LOOKUP)]);
  if (!out.ok) return undefined;
  const map = new Map<string, string>();
  for (const line of out.stdout.split(/\r?\n/u)) {
    const [hash, ...subject] = line.split('\t');
    if (hash) map.set(hash, subject.join('\t'));
  }
  return map;
}

// ---- (1) is a finished head integrated? ---------------------------------------------------------------------------------------

/**
 * Is `head` (a pair's final commit) in the repository? Integrated when it is an ancestor of the integration ref or of ANY other local or
 * remote branch (the pair's own branch excluded), or every commit of the pair (after `base`) is patch-equivalent to one in the
 * integration ref or in one of a few other branches (Brain cherry-picks), ignoring `evidence:` commits, which are never integrated.
 * Cached per head, integration tip and branch set: an integrated head is never re-checked, an unintegrated one only after a branch
 * moved, and an unknown answer is remembered for thirty minutes so a broken repository costs no git per heartbeat.
 */
export async function inspectPairIntegration(repoPath: string, head: string, base: string | undefined, options: { taskId?: string; fresh?: boolean } = {}): Promise<PairIntegration> {
  const ref = await resolveIntegrationRef(repoPath);
  // A configured ref that does not exist is a configuration error: nothing is claimed.
  if (!ref && process.env[TASK_PAIR_INTEGRATION_REF_ENV]?.trim()) return { state: 'unknown', reason: 'no_integration_ref' };
  const repoKey = await repoKeyOf(repoPath);
  const permanentKey = `${repoKey}\u0000${head}\u0000integrated`;
  const permanent = results.get(permanentKey);
  if (permanent) return permanent.value;
  let measure: string | undefined;
  let tip: string | undefined;
  if (ref) {
    await refreshIntegrationRef(repoPath, ref);
    measure = await measuringRef(repoPath, ref);
    tip = options.fresh ? (await git(repoPath, ['rev-parse', '--verify', '--quiet', `${measure}^{commit}`])).stdout.trim() || undefined : await tipOf(repoPath, measure);
    if (!tip) return { state: 'unknown', ref, reason: 'no_integration_tip' };
  }
  const snapshot = options.fresh ? await computeBranchSnapshot(repoPath) : await branchSnapshotOf(repoPath);
  if (!snapshot) {
    // Git cannot list the branches, so "on no branch" cannot be told: nothing is claimed, and the answer is remembered like any unknown.
    const unlisted = `${repoKey}\u0000${head}\u0000unlisted`;
    const known = results.get(unlisted);
    if (!options.fresh && known && now() - known.at < UNKNOWN_CACHE_MS) return known.value;
    const value: PairIntegration = { state: 'unknown', ...(ref ? { ref } : {}), reason: 'branch_listing_failed' };
    remember(results, unlisted, { value, at: now() });
    return value;
  }
  if (!ref && snapshot.refs.length === 0) return { state: 'unknown', reason: 'no_integration_ref' };
  const key = `${repoKey}\u0000${head}\u0000${tip ?? '-'}\u0000${snapshot.digest}`;
  const cached = options.fresh ? undefined : results.get(key);
  if (cached && (cached.value.state !== 'unknown' || now() - cached.at < UNKNOWN_CACHE_MS)) return cached.value;
  const value = await computeIntegration(repoPath, head, base, { ref, measure, tip, snapshot, taskId: options.taskId });
  remember(results, value.state === 'integrated' ? permanentKey : key, { value, at: now() });
  return value;
}

export interface PairTargetIntegration {
  integrated: boolean;
  ref?: string;
  reason: string;
}

/** Subjects of the given commits across bounded batches so >100 commit checks do not silently drop entries. */
async function subjectsOfAll(repoPath: string, hashes: readonly string[]): Promise<Map<string, string> | undefined> {
  const combined = new Map<string, string>();
  for (let i = 0; i < hashes.length; i += MAX_SUBJECT_LOOKUP) {
    const batch = await subjectsOf(repoPath, hashes.slice(i, i + MAX_SUBJECT_LOOKUP));
    if (!batch) return undefined;
    for (const [hash, subject] of batch) combined.set(hash, subject);
  }
  return combined;
}

function hashNormalizedPatch(rawPatch: string): string | undefined {
  const lines = rawPatch.split('\n');
  const start = lines.findIndex((line) => line.startsWith('diff --git '));
  if (start < 0) return undefined;
  let end = lines.length;
  while (end > start && lines[end - 1] === '') end -= 1;
  const normalized: string[] = [];
  for (let i = start; i < end; i += 1) {
    const line = lines[i]!;
    if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?$/u.test(line)) continue;
    if (line.startsWith('@@ ')) {
      normalized.push('@@');
      continue;
    }
    normalized.push(line);
  }
  if (normalized.length === 0) return undefined;
  return createHash('sha256').update(normalized.join('\n')).digest('hex');
}

async function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return { aborted: false, value: await promise };
  if (signal.aborted) {
    promise.catch(() => {});
    return { aborted: true };
  }
  return new Promise<{ aborted: true } | { aborted: false; value: T }>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function isCleanTwoParentMerge(
  repoPath: string,
  hash: string,
  tree: string,
  parents: readonly string[],
  signal?: AbortSignal,
): Promise<'clean' | 'not_clean' | 'git_failed' | 'aborted'> {
  if (parents.length !== 2) return 'not_clean';
  if (signal?.aborted) return 'aborted';
  const mergeTreeOut = await git(
    repoPath,
    ['merge-tree', '--write-tree', parents[0]!, parents[1]!],
    GIT_TIMEOUT_MS,
    { maxBuffer: RANGE_MAX_BUFFER },
  );
  if (signal?.aborted) return 'aborted';
  if (mergeTreeOut.ok) {
    const autoTree = mergeTreeOut.stdout.split(/\r?\n/u)[0]?.trim();
    return autoTree && autoTree === tree ? 'clean' : 'not_clean';
  }
  if (mergeTreeOut.exitCode === 1) {
    // Merge had conflicts, so any conflict resolution inside `hash` must have explicit target integration proof.
    return 'not_clean';
  }
  // Fallback for older Git (< 2.38) where `merge-tree --write-tree` is unsupported.
  const remergeOut = await git(
    repoPath,
    ['show', '--remerge-diff', '--no-color', '--no-ext-diff', '--format=', hash],
    GIT_TIMEOUT_MS,
    { maxBuffer: RANGE_MAX_BUFFER },
  );
  if (signal?.aborted) return 'aborted';
  if (!remergeOut.ok) return 'git_failed';
  return remergeOut.stdout.trim() === '' ? 'clean' : 'not_clean';
}

async function verifyUnreachableMergePatches(
  repoPath: string,
  mergeHashes: readonly string[],
  branchPoint: string,
  measure: string,
  signal?: AbortSignal,
): Promise<'verified' | 'unintegrated' | 'git_failed' | 'aborted'> {
  if (!branchPoint) return 'unintegrated';

  const pendingPatchChecks: Array<{ hash: string; tree: string; parents: string[] }> = [];
  for (const hash of mergeHashes) {
    if (signal?.aborted) return 'aborted';
    const metaOut = await git(repoPath, ['show', '-s', '--format=%T %P', hash]);
    if (signal?.aborted) return 'aborted';
    if (!metaOut.ok) return 'git_failed';
    const tokens = metaOut.stdout.trim().split(/\s+/u).filter(Boolean);
    const [tree, ...parents] = tokens;
    if (!tree || parents.length < 2) return 'git_failed';
    const parentTreesOut = await git(repoPath, ['show', '-s', '--format=%T', ...parents]);
    if (signal?.aborted) return 'aborted';
    if (!parentTreesOut.ok) return 'git_failed';
    const parentTrees = parentTreesOut.stdout.trim().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    if (parentTrees.length !== parents.length) return 'git_failed';
    if (parentTrees.every((parentTree) => parentTree === tree)) continue;

    // A clean 2-parent merge adds zero merge-unique edits beyond its parents, whose
    // own commits (`from..head`) have already passed target-branch checks.
    const clean = await isCleanTwoParentMerge(repoPath, hash, tree, parents, signal);
    if (clean === 'aborted' || clean === 'git_failed') return clean;
    if (clean === 'clean') continue;

    pendingPatchChecks.push({ hash, tree, parents });
  }

  if (pendingPatchChecks.length === 0) return 'verified';

  if (signal?.aborted) return 'aborted';
  const rangeOut = await git(
    repoPath,
    ['log', '--no-merges', '--no-ext-diff', '--no-color', '--no-renames', '--binary', `--max-count=${MAX_RANGE_COMMITS}`, '--format=%x1e%H%x1f', '-p', `${branchPoint}..${measure}`],
    GIT_TIMEOUT_MS,
    { maxBuffer: RANGE_MAX_BUFFER },
  );
  if (signal?.aborted) return 'aborted';
  if (!rangeOut.ok) return 'git_failed';

  const measurePatchDigests = new Set<string>();
  for (const chunk of rangeOut.stdout.split(/\x1e[0-9a-f]{40}\x1f\r?\n?/gu)) {
    const digest = hashNormalizedPatch(chunk);
    if (digest) measurePatchDigests.add(digest);
  }
  if (measurePatchDigests.size === 0) return 'unintegrated';

  for (const entry of pendingPatchChecks) {
    let matched = false;
    for (const parent of entry.parents) {
      if (signal?.aborted) return 'aborted';
      const diffOut = await git(
        repoPath,
        ['diff', '--no-ext-diff', '--no-color', '--no-renames', '--binary', parent, entry.hash],
        GIT_TIMEOUT_MS,
        { maxBuffer: RANGE_MAX_BUFFER },
      );
      if (signal?.aborted) return 'aborted';
      if (!diffOut.ok) return 'git_failed';
      const digest = hashNormalizedPatch(diffOut.stdout);
      if (digest && measurePatchDigests.has(digest)) {
        matched = true;
        break;
      }
    }
    if (!matched) return 'unintegrated';
  }
  return 'verified';
}

export interface PairTargetIntegrationOptions {
  signal?: AbortSignal;
}

/**
 * Strict target-branch integration verifier used by P2P multi-round audit
 * handoff: resolves the project's canonical target integration ref (never
 * arbitrary side branches) and proves `head` entered that target ref by direct
 * ancestry, patch/cherry-pick-trailer equivalence, and explicit merge-commit
 * integration proof for any unreachable merge commits in `base..head`.
 */
export async function verifyPairTargetBranchIntegration(
  repoPath: string,
  head: string,
  base: string | undefined,
  options: PairTargetIntegrationOptions = {},
): Promise<PairTargetIntegration> {
  const { signal } = options;
  if (signal?.aborted) return { integrated: false, reason: 'aborted' };

  const ref = await resolveIntegrationRef(repoPath);
  if (signal?.aborted) return { integrated: false, ...(ref ? { ref } : {}), reason: 'aborted' };
  if (!ref) return { integrated: false, reason: 'no_integration_ref' };

  const refreshed = await waitWithAbort(refreshIntegrationRef(repoPath, ref), signal);
  if (refreshed.aborted || signal?.aborted) return { integrated: false, ref, reason: 'aborted' };

  let measure = await measuringRef(repoPath, ref);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  if (measure !== ref) {
    // If Brain ran `git push origin <branch>` locally after our cached private fetch, `ref` is already ahead of `measure`.
    const ahead = await git(repoPath, ['merge-base', '--is-ancestor', measure, ref]);
    if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
    if (ahead.ok) measure = ref;
  }
  const tipOut = await git(repoPath, ['rev-parse', '--verify', '--quiet', `${measure}^{commit}`]);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  const tip = tipOut.ok ? tipOut.stdout.trim() : '';
  if (!tip) return { integrated: false, ref, reason: 'no_integration_tip' };

  const repoKey = await repoKeyOf(repoPath);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  const cacheKey = `${repoKey}\u0000target\u0000${head}\u0000${ref}\u0000${tip}`;
  const cached = targetResults.get(cacheKey);
  if (cached?.value.integrated) return cached.value;

  const ancestor = await git(repoPath, ['merge-base', '--is-ancestor', head, measure]);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  if (ancestor.ok) {
    const value: PairTargetIntegration = { integrated: true, ref, reason: 'ancestor' };
    remember(targetResults, cacheKey, { value, at: now() });
    return value;
  }
  if (ancestor.exitCode !== 1) return { integrated: false, ref, reason: 'git_failed' };

  const [headTreeOut, measureTreeOut] = await Promise.all([
    git(repoPath, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]),
    git(repoPath, ['rev-parse', '--verify', '--quiet', `${measure}^{tree}`]),
  ]);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  const headTree = headTreeOut.ok ? headTreeOut.stdout.trim() : '';
  const measureTree = measureTreeOut.ok ? measureTreeOut.stdout.trim() : '';
  if (headTree && headTree === measureTree) {
    const value: PairTargetIntegration = { integrated: true, ref, reason: 'tree_equivalent' };
    remember(targetResults, cacheKey, { value, at: now() });
    return value;
  }

  const branchPointOut = await git(repoPath, ['merge-base', head, measure]);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  if (!branchPointOut.ok && branchPointOut.exitCode !== 1) {
    return { integrated: false, ref, reason: 'git_failed' };
  }
  const branchPoint = branchPointOut.stdout.trim();
  const from = base ?? (branchPoint || undefined);
  if (!from) return { integrated: false, ref, reason: 'no_base' };

  const missing = await listTaskPairCommitsNotInIntegration(repoPath, from, {
    integrationRef: measure,
    head,
    run: gitRunner,
  });
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  if (missing === undefined) return { integrated: false, ref, reason: 'git_failed' };

  // `git cherry` ignores merge commits completely, so also enumerate every merge
  // commit inside `from..head` that has not yet reached `measure`.
  const mergeOut = await git(repoPath, ['rev-list', '--merges', '--reverse', head, '--not', from, measure], GIT_TIMEOUT_MS, { maxBuffer: RANGE_MAX_BUFFER });
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  if (!mergeOut.ok) return { integrated: false, ref, reason: 'git_failed' };
  const unreachableMerges = mergeOut.stdout.trim().split(/\s+/u).filter(Boolean);

  if (missing.length === 0 && unreachableMerges.length === 0) {
    const value: PairTargetIntegration = { integrated: true, ref, reason: 'patch_equivalent' };
    remember(targetResults, cacheKey, { value, at: now() });
    return value;
  }

  const subjects = await subjectsOfAll(repoPath, [...missing, ...unreachableMerges]);
  if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
  if (!subjects) return { integrated: false, ref, reason: 'git_failed' };
  let realNonMerge = missing.filter((hash) => !(subjects.get(hash) ?? '').toLowerCase().startsWith(TASK_PAIR_EVIDENCE_COMMIT_PREFIX));
  let realMerges = unreachableMerges.filter((hash) => !(subjects.get(hash) ?? '').toLowerCase().startsWith(TASK_PAIR_EVIDENCE_COMMIT_PREFIX));
  if (realNonMerge.length === 0 && realMerges.length === 0) {
    const value: PairTargetIntegration = { integrated: true, ref, reason: 'evidence_only' };
    remember(targetResults, cacheKey, { value, at: now() });
    return value;
  }

  if (branchPoint) {
    const index = await rangeIndex(repoPath, branchPoint, measure, tip);
    if (signal?.aborted) return { integrated: false, ref, reason: 'aborted' };
    if (!index) return { integrated: false, ref, reason: 'git_failed' };
    realNonMerge = realNonMerge.filter((hash) => !index.pickedFrom.some((source) => hash.startsWith(source) || source.startsWith(hash)));
    realMerges = realMerges.filter((hash) => !index.pickedFrom.some((source) => hash.startsWith(source) || source.startsWith(hash)));
    if (realNonMerge.length === 0 && realMerges.length === 0) {
      const value: PairTargetIntegration = { integrated: true, ref, reason: 'cherry_pick_trailer' };
      remember(targetResults, cacheKey, { value, at: now() });
      return value;
    }
  }

  if (realNonMerge.length > 0) {
    return { integrated: false, ref, reason: 'unintegrated' };
  }

  const mergesVerified = await verifyUnreachableMergePatches(repoPath, realMerges, branchPoint, measure, signal);
  if (mergesVerified === 'aborted') return { integrated: false, ref, reason: 'aborted' };
  if (mergesVerified === 'git_failed') return { integrated: false, ref, reason: 'git_failed' };
  if (mergesVerified !== 'verified') return { integrated: false, ref, reason: 'unintegrated' };
  const value: PairTargetIntegration = { integrated: true, ref, reason: 'merge_patch' };
  remember(targetResults, cacheKey, { value, at: now() });
  return value;
}

// ---- the branches of a repository ----------------------------------------------------------------------------------------------

interface BranchSnapshot { refs: TaskPairBranchRef[]; digest: string }
const snapshots = new Map<string, { value: BranchSnapshot | undefined; at: number }>();

const gitRunner = (cwd: string, args: readonly string[]): Promise<GitOutcome> => git(cwd, args, GIT_TIMEOUT_MS, { maxBuffer: RANGE_MAX_BUFFER });

async function computeBranchSnapshot(repoPath: string): Promise<BranchSnapshot | undefined> {
  const key = await repoKeyOf(repoPath);
  const refs = await listTaskPairBranchRefs(repoPath, { limit: TASK_PAIR_INTEGRATION_MAX_BRANCH_REFS, run: gitRunner });
  const value = refs ? { refs, digest: createHash('sha1').update(refs.map((entry) => `${entry.ref}\u0000${entry.tip}`).sort().join('\n')).digest('hex') } : undefined;
  remember(snapshots, key, { value, at: now() });
  return value;
}

/** Every local and remote branch with its tip (the GC's own listing), cached 30 s per repository; the digest changes when any branch moves. */
async function branchSnapshotOf(repoPath: string): Promise<BranchSnapshot | undefined> {
  const key = await repoKeyOf(repoPath);
  const cached = snapshots.get(key);
  if (cached && now() - cached.at < TIP_CACHE_MS) return cached.value;
  return computeBranchSnapshot(repoPath);
}

interface WorktreeEntry { path: string; branch?: string }

/** `git worktree list --porcelain`: the main checkout first, then every linked worktree, with the branch each has checked out. */
async function listWorktrees(repoPath: string): Promise<WorktreeEntry[] | undefined> {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain']);
  if (!out.ok) return undefined;
  const entries: WorktreeEntry[] = [];
  for (const block of out.stdout.split(/\r?\n\r?\n/u)) {
    let path: string | undefined;
    let branch: string | undefined;
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim();
    }
    if (path) entries.push({ path, ...(branch ? { branch } : {}) });
  }
  return entries;
}

function realPathOrResolve(target: string): string {
  try { return realpathSync(target); } catch { return resolve(target); }
}

function samePath(a: string, b: string): boolean {
  return realPathOrResolve(a) === realPathOrResolve(b);
}

function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(realPathOrResolve(parent), realPathOrResolve(child));
  if (rel === '' || isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== '..';
}

const DAEMON_WORKTREE_ASSIGNMENT_RE = new RegExp(
  `^(?:supervision_assignment_[0-9a-z-]+|asg_[0-9a-z]+|${TASK_PAIR_WORKTREE_PREFIX}[0-9a-z_-]+)$`,
  'i',
);

function isVerifiedDaemonWorktreeMetadata(entryPath: string): boolean {
  const metaPath = join(dirname(entryPath), 'metadata.json');
  try {
    const st = lstatSync(metaPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 16 * 1024) return false;
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      repoPath?: unknown;
      taskId?: unknown;
      assignmentId?: unknown;
    };
    return (
      typeof parsed?.repoPath === 'string'
      && samePath(parsed.repoPath, entryPath)
      && typeof parsed.taskId === 'string'
      && parsed.taskId.trim().length > 0
      && typeof parsed.assignmentId === 'string'
      && DAEMON_WORKTREE_ASSIGNMENT_RE.test(parsed.assignmentId)
    );
  } catch {
    return false;
  }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * Which branches are the pair's own work and so say nothing about "merged": the branch checked out in the pair's worktree, the branches of
 * every other pair worktree the daemon made, any branch named after the task id, and the remote copies of those. (Every pair branch
 * contains its own head; counting it would call every pair merged.)
 */
function ownedBranchMatcher(worktrees: readonly WorktreeEntry[] | undefined, repoPath: string, taskId: string | undefined): (ref: string) => boolean {
  const owned = new Set<string>();
  const currentRoot = defaultWorktreesRoot();
  const stateDefaultRoot = resolve(join(imcodesStateDir(), 'worktrees'));
  const recordedWorkspacePaths = new Set<string>();
  const store = getInitializedTaskPairStore();
  if (store) {
    for (const pair of store.listActivePairsShared()) {
      if (pair.state.workspace?.kind === 'worktree' && pair.state.workspace.path) {
        recordedWorkspacePaths.add(realPathOrResolve(pair.state.workspace.path));
      }
    }
    for (const pair of store.listEndedWorkspacePairs()) {
      if (pair.state.workspace?.kind === 'worktree' && pair.state.workspace.path) {
        recordedWorkspacePaths.add(realPathOrResolve(pair.state.workspace.path));
      }
    }
  }
  for (const entry of worktrees ?? []) {
    if (!entry.branch) continue;
    const canonicalEntry = realPathOrResolve(entry.path);
    if (
      samePath(entry.path, repoPath)
      || isInsidePath(currentRoot, entry.path)
      || isInsidePath(stateDefaultRoot, entry.path)
      || recordedWorkspacePaths.has(canonicalEntry)
      || isVerifiedDaemonWorktreeMetadata(entry.path)
    ) {
      owned.add(shortTaskPairBranchName(entry.branch));
    }
  }
  const named = taskId ? new RegExp(`(^|[^a-z0-9])${escapeRegExp(taskId.toLowerCase())}($|[^a-z0-9])`, 'u') : undefined;
  return (ref) => {
    const short = shortTaskPairBranchName(ref);
    if (owned.has(short)) return true;
    // refs/remotes/<remote>/<branch>: the same name without the remote
    if (ref.startsWith('refs/remotes/') && owned.has(short.slice(short.indexOf('/') + 1))) return true;
    return named?.test(ref.toLowerCase()) === true;
  };
}

interface IntegrationInputs {
  ref: string | undefined;
  measure: string | undefined;
  tip: string | undefined;
  snapshot: BranchSnapshot;
  taskId: string | undefined;
}

async function computeIntegration(repoPath: string, head: string, base: string | undefined, inputs: IntegrationInputs): Promise<PairIntegration> {
  const { ref, measure, tip, snapshot } = inputs;
  // 1. an ancestor of the integration ref: the common case, one git call
  if (ref && measure) {
    const ancestor = await git(repoPath, ['merge-base', '--is-ancestor', head, measure]);
    if (ancestor.ok) return { state: 'integrated', ref, reason: 'ancestor' };
    if (ancestor.exitCode !== 1) return { state: 'unknown', ref, reason: 'git_failed' };
  }
  // 2. an ancestor of ANY other branch, local or remote (one git call for all of them), the pair's own branches left out
  const worktrees = await listWorktrees(repoPath);
  const isOwned = ownedBranchMatcher(worktrees, repoPath, inputs.taskId);
  const containing = await listTaskPairBranchesContaining(repoPath, head, { run: gitRunner });
  if (containing === undefined) return { state: 'unknown', ...(ref ? { ref } : {}), reason: 'git_failed' };
  const found = containing.find((name) => !isOwned(name));
  if (found) return { state: 'integrated', ref: shortTaskPairBranchName(found), reason: 'ancestor_any_branch' };
  // 3. patch-equivalent (a cherry-pick) in the integration ref, then in a few other branches
  const checked: string[] = [];
  let missing: number | undefined;
  let unknownReason: string | undefined;
  const tests: Array<{ name: string; ref: string; tip: string }> = [];
  if (ref && measure && tip) tests.push({ name: ref, ref: measure, tip });
  // Which further branches get the (costlier) patch-equivalence test: the main checkout's own branch, the usual integration names, then the newest.
  const seen = new Set(tests.map((entry) => entry.tip));
  const byName = new Map(snapshot.refs.map((entry) => [shortTaskPairBranchName(entry.ref), entry] as const));
  const preferred: Array<TaskPairBranchRef | undefined> = [];
  const mainBranch = worktrees?.[0]?.branch;
  if (mainBranch) preferred.push(snapshot.refs.find((entry) => entry.ref === mainBranch));
  for (const name of INTEGRATION_CANDIDATE_REFS) preferred.push(byName.get(name));
  for (const entry of [...preferred, ...snapshot.refs]) {
    if (!entry || tests.length >= TASK_PAIR_INTEGRATION_MAX_EXTRA_BRANCHES + (ref ? 1 : 0) || seen.has(entry.tip) || isOwned(entry.ref)) continue;
    seen.add(entry.tip);
    tests.push({ name: shortTaskPairBranchName(entry.ref), ref: entry.ref, tip: entry.tip });
  }
  for (const test of tests) {
    const outcome = await equivalentIn(repoPath, head, base, test.name, test.ref, test.tip);
    if (outcome.state === 'integrated') return outcome;
    checked.push(test.name);
    if (outcome.state === 'unknown') unknownReason ??= outcome.reason;
    else if (outcome.missing !== undefined) missing = missing === undefined ? outcome.missing : Math.min(missing, outcome.missing);
  }
  // A branch git could not read: claim nothing (a missing reminder beats a false one).
  if (unknownReason !== undefined) return { state: 'unknown', ...(ref ? { ref } : {}), reason: unknownReason };
  if (missing === undefined) return { state: 'unknown', ...(ref ? { ref } : {}), reason: 'no_branch_to_compare' };
  return { state: 'unintegrated', ref: ref ?? checked[0], missing, checked, branchCount: snapshot.refs.length };
}

/**
 * What the integration ref gained since the pair branched: the trimmed subject of every commit and the source of every
 * `(cherry picked from commit <sha>)` line. Cached per repository, branch point and tip; bounded (3000 commits, 8 MB).
 */
interface RangeIndex { subjects: Set<string>; pickedFrom: string[] }
const ranges = new Map<string, { value: RangeIndex | undefined; at: number }>();

async function rangeIndex(repoPath: string, from: string, measure: string, tip: string): Promise<RangeIndex | undefined> {
  const key = `${await repoKeyOf(repoPath)}\u0000${from}\u0000${tip}`;
  const cached = ranges.get(key);
  if (cached && (cached.value !== undefined || now() - cached.at < UNKNOWN_CACHE_MS)) return cached.value;
  const out = await git(repoPath, ['log', `--max-count=${MAX_RANGE_COMMITS}`, '--format=%s%x1f%b%x1e', `${from}..${measure}`], GIT_TIMEOUT_MS, { maxBuffer: RANGE_MAX_BUFFER });
  let value: RangeIndex | undefined;
  if (out.ok) {
    value = { subjects: new Set(), pickedFrom: [] };
    for (const record of out.stdout.split('\x1e')) {
      const [subject = '', body = ''] = record.split('\x1f');
      const trimmed = subject.trim();
      if (trimmed) value.subjects.add(trimmed);
      for (const match of body.matchAll(TASK_PAIR_CHERRY_PICK_FROM_RE)) value.pickedFrom.push(match[1]!.toLowerCase());
    }
  }
  remember(ranges, key, { value, at: now() });
  return value;
}

/** Is every non-evidence commit of the pair (after `base`) in `measure` (a branch whose tip is `tip`), as the same patch, a cherry-pick -x, or the same subject? */
async function equivalentIn(repoPath: string, head: string, base: string | undefined, ref: string, measure: string, tip: string): Promise<PairIntegration> {
  const branchPoint = (await git(repoPath, ['merge-base', head, measure])).stdout.trim();
  const from = base ?? (branchPoint || undefined);
  if (!from) return { state: 'unknown', ref, reason: 'no_base' };
  const missing = await listTaskPairCommitsNotInIntegration(repoPath, from, { integrationRef: measure, head });
  if (missing === undefined) return { state: 'unknown', ref, reason: 'git_failed' };
  if (missing.length === 0) return { state: 'integrated', ref, reason: 'patch_equivalent' };
  const subjects = await subjectsOf(repoPath, missing);
  if (!subjects) return { state: 'unknown', ref, reason: 'git_failed' };
  let real = missing.filter((hash) => !(subjects.get(hash) ?? '').toLowerCase().startsWith(TASK_PAIR_EVIDENCE_COMMIT_PREFIX));
  if (real.length === 0) return { state: 'integrated', ref, reason: 'evidence_only' };
  // Brain's cherry-picks onto a dev that has moved change the hunk context, so the patch-id differs (git cherry says "not merged")
  // although the commit is in dev: recognise it by the `(cherry picked from commit <sha>)` line of `-x`, or by the identical subject
  // among the commits the ref gained since the pair branched. (Subject equivalence can hide a genuinely unmerged commit that reuses
  // another commit's subject; the pair subjects are descriptive and a stream of false reminders is the worse failure.)
  if (branchPoint) {
    const index = await rangeIndex(repoPath, branchPoint, measure, tip);
    if (!index) return { state: 'unknown', ref, reason: 'git_failed' };
    real = real.filter((hash) => !index.subjects.has((subjects.get(hash) ?? '').trim()) && !index.pickedFrom.some((source) => hash.startsWith(source) || source.startsWith(hash)));
    if (real.length === 0) return { state: 'integrated', ref, reason: 'subject_equivalent' };
  }
  return { state: 'unintegrated', ref, missing: real.length };
}

// ---- (2) is a head's base far behind the integration ref? ---------------------------------------------------------------------

/**
 * How far behind the integration ref the base of `head` is (merge-base .. ref commits, and the age between the two). Cached per
 * head and integration tip. `undefined` when git cannot tell.
 */
export async function inspectStaleBase(repoPath: string, head: string): Promise<StaleBase | undefined> {
  const ref = await resolveIntegrationRef(repoPath);
  if (!ref) return undefined;
  await refreshIntegrationRef(repoPath, ref);
  const measure = await measuringRef(repoPath, ref);
  const tip = await tipOf(repoPath, measure);
  if (!tip) return undefined;
  const key = `${await repoKeyOf(repoPath)}\u0000${head}\u0000${tip}`;
  const cached = staleResults.get(key);
  if (cached && (cached.value !== undefined || now() - cached.at < UNKNOWN_CACHE_MS)) return cached.value;
  const value = await computeStaleBase(repoPath, head, ref, measure, tip);
  remember(staleResults, key, { value, at: now() });
  return value;
}

async function computeStaleBase(repoPath: string, head: string, ref: string, measure: string, tip: string): Promise<StaleBase | undefined> {
  const mergeBase = (await git(repoPath, ['merge-base', head, measure])).stdout.trim();
  if (!/^[0-9a-f]{40}$/u.test(mergeBase)) return undefined;
  const behindOut = await git(repoPath, ['rev-list', '--count', `${mergeBase}..${measure}`]);
  const behind = Number.parseInt(behindOut.stdout.trim(), 10);
  if (!behindOut.ok || !Number.isFinite(behind)) return undefined;
  const times = await git(repoPath, ['show', '-s', '--format=%ct', mergeBase, `${measure}^{commit}`]);
  const [baseTime, tipTime] = times.stdout.split(/\s+/u).filter(Boolean).map((value) => Number.parseInt(value, 10));
  const ageMs = times.ok && Number.isFinite(baseTime) && Number.isFinite(tipTime) ? Math.max(0, (tipTime! - baseTime!) * 1000) : 0;
  const overlap = behind > 0 ? await computeOverlap(repoPath, mergeBase, head, measure) : undefined;
  return { ref, tip, behind, ageMs, stale: behind > TASK_PAIR_STALE_BASE_MAX_COMMITS || ageMs > TASK_PAIR_STALE_BASE_MAX_AGE_MS, ...(overlap ? { overlap } : {}) };
}

// ---- files both the pair and the integration ref changed since the pair's base ---------------------------------------------------

const QUIET_PATHS = ['-c', 'core.quotePath=false'] as const;
const OVERLAP_MAX_BUFFER = 8 * 1024 * 1024;

function isIgnoredOverlapPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return (TASK_PAIR_OVERLAP_IGNORED_BASENAMES as readonly string[]).includes(name);
}

/** The pair's own non-evidence commits after the merge base: what it changed, and how its commits are named (for telling them apart from dev's). */
interface PairWork { files: Set<string>; subjects: Set<string>; hashes: string[] }

/**
 * The files the pair changed after the merge base, from its own commits: `evidence:` commits are left out (never integrated, they
 * cannot conflict), lockfiles too. Renames are read as a delete plus an add (`--no-renames`), so both paths count.
 */
async function pairWorkOf(repoPath: string, mergeBase: string, head: string): Promise<PairWork | undefined> {
  const out = await git(repoPath, [...QUIET_PATHS, 'log', '--no-merges', '--no-renames', '--format=%x1e%H%x1f%s', '--name-only', `--max-count=${MAX_RANGE_COMMITS}`, `${mergeBase}..${head}`], GIT_TIMEOUT_MS, { maxBuffer: OVERLAP_MAX_BUFFER });
  if (!out.ok) return undefined;
  const work: PairWork = { files: new Set(), subjects: new Set(), hashes: [] };
  for (const record of out.stdout.split('\x1e')) {
    const [first = '', ...lines] = record.split('\n');
    const [hash = '', subject = ''] = first.split('\x1f');
    if (subject.trim().toLowerCase().startsWith(TASK_PAIR_EVIDENCE_COMMIT_PREFIX)) continue;
    if (hash.trim()) work.hashes.push(hash.trim().toLowerCase());
    if (subject.trim()) work.subjects.add(subject.trim());
    for (const line of lines) {
      const path = line.trim();
      if (path && !isIgnoredOverlapPath(path) && work.files.size < TASK_PAIR_OVERLAP_MAX_TRACKED_FILES) work.files.add(path);
    }
  }
  return work;
}

/** What the integration ref did to each file since the merge base (one name-status diff; capped). */
async function integrationChangedFiles(repoPath: string, mergeBase: string, measure: string): Promise<Map<string, StaleBaseOverlapFile['kind']> | undefined> {
  const out = await git(repoPath, [...QUIET_PATHS, 'diff', '--name-status', '--no-renames', `${mergeBase}..${measure}`], GIT_TIMEOUT_MS, { maxBuffer: OVERLAP_MAX_BUFFER });
  if (!out.ok) return undefined;
  const files = new Map<string, StaleBaseOverlapFile['kind']>();
  for (const line of out.stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const path = line.slice(tab + 1).trim();
    if (!path || isIgnoredOverlapPath(path) || files.size >= TASK_PAIR_OVERLAP_MAX_TRACKED_FILES) continue;
    const status = line.slice(0, tab);
    files.set(path, status.startsWith('D') ? 'deleted' : status.startsWith('A') ? 'added' : 'modified');
  }
  return files;
}

/** At most this many of the shared files are attributed to integration commits in the one path-limited log; the rest stay counted, unattributed. */
const OVERLAP_PATHSPEC_LIMIT = 200;

/**
 * The integration commits that are the pair's OWN work: Brain cherry-picked an earlier round into the ref and the pair continued on the
 * same branch (NEXT_ROUND) without rebasing, so those commits touch "your files" only because they ARE your files. A commit is the pair's
 * when it is patch-equivalent to a pair commit (`git cherry <head> <ref>` marks such ref commits `-`), or has the same subject as one, or
 * names one in a `(cherry picked from commit <sha>)` line. `undefined` when git cannot tell (the caller then keeps every commit).
 */
async function ownPatchEquivalents(repoPath: string, head: string, measure: string): Promise<Set<string> | undefined> {
  const out = await git(repoPath, ['cherry', head, measure], GIT_TIMEOUT_MS, { maxBuffer: OVERLAP_MAX_BUFFER });
  if (!out.ok) return undefined;
  const own = new Set<string>();
  for (const line of out.stdout.split(/\r?\n/u)) {
    const match = /^-\s+([0-9a-f]{40})$/u.exec(line.trim());
    if (match) own.add(match[1]!);
  }
  return own;
}

/**
 * The files changed on BOTH sides since the pair's base: a merge of the pair into the integration branch would not be clean there, however
 * few commits behind the base is. Commits of the integration ref that are the pair's own (see ownPatchEquivalents) are not "someone else
 * changed it": only files touched by a FOREIGN integration commit count. Listed (at most 10) with those commits' subjects. Two name lists
 * and, only when they intersect, one `git cherry` and one path-limited log; any git failure (or an output beyond the buffer) answers
 * "no overlap claimed" (and a failing `git cherry` keeps every commit, never hides a real overlap).
 */
async function computeOverlap(repoPath: string, mergeBase: string, head: string, measure: string): Promise<StaleBaseReport['overlap'] | undefined> {
  const mine = await pairWorkOf(repoPath, mergeBase, head);
  if (!mine || mine.files.size === 0) return undefined;
  const theirs = await integrationChangedFiles(repoPath, mergeBase, measure);
  if (!theirs) return undefined;
  const shared = [...mine.files].filter((path) => theirs.has(path)).sort();
  if (shared.length === 0) return undefined;
  const ownByPatch = await ownPatchEquivalents(repoPath, head, measure);
  const checked = shared.slice(0, OVERLAP_PATHSPEC_LIMIT);
  const log = await git(repoPath, [...QUIET_PATHS, 'log', '--no-merges', '--no-renames', '--format=%x1e%H%x1f%s%x1f%b%x1f', '--name-only', '--max-count=300', `${mergeBase}..${measure}`, '--', ...checked], GIT_TIMEOUT_MS, { maxBuffer: OVERLAP_MAX_BUFFER });
  // Without the log nothing can be attributed: claim nothing (the same answer as any other git failure).
  if (!log.ok) return undefined;
  const foreign = new Map<string, string[]>();
  for (const record of log.stdout.split('\x1e')) {
    const [hashPart = '', subjectPart = '', body = '', filesPart = ''] = record.split('\x1f');
    const hash = hashPart.trim().toLowerCase();
    const subject = subjectPart.trim();
    if (!hash) continue;
    const pickedFrom = [...body.matchAll(TASK_PAIR_CHERRY_PICK_FROM_RE)].map((match) => match[1]!.toLowerCase());
    const own = ownByPatch?.has(hash) === true
      || mine.subjects.has(subject)
      || pickedFrom.some((source) => mine.hashes.some((mineHash) => mineHash.startsWith(source) || source.startsWith(mineHash)));
    if (own) continue;
    for (const line of filesPart.split('\n')) {
      const path = line.trim();
      if (!path || !checked.includes(path)) continue;
      const known = foreign.get(path) ?? [];
      if (subject && known.length < TASK_PAIR_OVERLAP_MAX_SUBJECTS_PER_FILE && !known.includes(subject)) known.push(subject);
      foreign.set(path, known);
    }
  }
  // Files beyond the path limit were not attributed: they stay counted (a noisy notice beats a hidden conflict).
  const unattributed = shared.slice(OVERLAP_PATHSPEC_LIMIT);
  const real = [...checked.filter((path) => foreign.has(path)), ...unattributed];
  if (real.length === 0) return undefined;
  const listed = real.slice(0, TASK_PAIR_OVERLAP_MAX_LISTED_FILES);
  return { total: real.length, files: listed.map((path) => ({ path, kind: theirs.get(path) ?? 'modified', subjects: foreign.get(path) ?? [] })) };
}

/** The worktree and head a pair's audit material names, when it is a git worktree of a repository with an integration ref. */
function gitMaterialOf(pair: TaskPairState): { repoPath: string; head: string } | undefined {
  const workspace = pair.workspace;
  if (!workspace || workspace.kind !== 'worktree' || workspace.nonGit) return undefined;
  const repoPath = pair.material?.worktree ?? workspace.path;
  const head = pair.material?.head ?? workspace.lastHead;
  if (!repoPath || !head || !isAbsolute(repoPath) || !existsSync(repoPath)) return undefined;
  return { repoPath, head };
}

/**
 * At READY_FOR_AUDIT and at PASS: when the head's base is far behind the integration ref, tell the executor and Brain once per
 * stage and head ("rebase before the final round"). A warning, never a gate; fire-and-forget from the marker path.
 */
export async function checkStaleBaseNotice(project: string, taskId: string, stage: 'ready' | 'pass'): Promise<void> {
  try {
    const store = getTaskPairStore();
    const stored = store.getPair(project, taskId);
    if (!stored || !isPairsEngineProject(project)) return;
    const material = gitMaterialOf(stored.state);
    if (!material) return;
    const stale = await inspectStaleBase(material.repoPath, material.head);
    if (!stale) return;
    // Two independent reasons, each told once: "far behind" once per stage and head; "dev changed files you changed" once per head and
    // integration tip (a later dev commit on the same files is new information, a repeat READY on the same tip is not).
    const sizeKey = `stale-base:${stage}:${material.head}`;
    const overlapKey = `stale-overlap:${material.head}:${stale.tip}`;
    const latest = store.getPair(project, taskId);
    if (!latest) return;
    const told = latest.liveness.notified;
    const report: StaleBaseReport = {
      ref: stale.ref, behind: stale.behind, ageMs: stale.ageMs,
      stale: stale.stale && !told.includes(sizeKey),
      ...(stale.overlap && !told.includes(overlapKey) ? { overlap: stale.overlap } : {}),
    };
    if (!report.stale && !report.overlap) return;
    store.saveLiveness(project, taskId, { ...latest.liveness, notified: [...told, ...(report.stale ? [sizeKey] : []), ...(report.overlap ? [overlapKey] : [])] });
    const send = testDeps.send ?? sendTaskPairMessage;
    const pair = latest.state;
    if (pair.executor && pair.executor !== 'none') await send(pair.executor, taskId, 'stale-base', buildStaleBaseExecutorNotice(pair, material.head, report, stage));
    await send(pair.brain, taskId, 'brain-stale-base', buildStaleBaseBrainLine(pair, material.head, report, stage));
  } catch (error) {
    logger.warn({ err: error, taskId }, 'task-pair: stale-base check failed');
  }
}

// ---- the reminder pass ----------------------------------------------------------------------------------------------------------

interface Candidate {
  stored: StoredTaskPair;
  repoPath: string;
  head: string;
  base: string | undefined;
  endedAt: number;
  key: string;
}

function candidateOf(stored: StoredTaskPair, at: number): Candidate | undefined {
  const pair = stored.state;
  if (pair.status !== 'done' || pair.integrationDismissedAt !== undefined) return undefined;
  const workspace = pair.workspace;
  if (!workspace || workspace.kind !== 'worktree' || workspace.nonGit) return undefined;
  const endedAt = workspace.endedAt ?? pair.updatedAt;
  if (at - endedAt > TASK_PAIR_INTEGRATION_REMINDER_WINDOW_MS) return undefined;
  const head = pair.material?.head ?? workspace.lastHead;
  if (!head) return undefined;
  return { stored, repoPath: workspace.path, head, base: workspace.base, endedAt, key: `${head}@${endedAt}` };
}

/** Reminder state that still applies to this candidate (a different head, or a pair that finished again, starts over). */
function reminderStateOf(candidate: Candidate): Pick<TaskPairLiveness, 'integrationReminderCount' | 'integrationReminderLastAt' | 'integrationIntegratedAt'> {
  const live = candidate.stored.liveness;
  return live.integrationKey === candidate.key ? live : {};
}

/** When the next reminder for this candidate is due: after the grace for the first, then on the Brain-reminder pacing. */
function nextDueAt(candidate: Candidate): number {
  const state = reminderStateOf(candidate);
  const count = state.integrationReminderCount ?? 0;
  if (count <= 0) return candidate.endedAt + TASK_PAIR_INTEGRATION_REMINDER_GRACE_MS;
  return (state.integrationReminderLastAt ?? candidate.endedAt) + resolveTaskPairBrainReminderInterval(count);
}

function saveState(candidate: Candidate, patch: Partial<TaskPairLiveness>): void {
  const store = getTaskPairStore();
  const latest = store.getPair(candidate.stored.project, candidate.stored.state.taskId);
  if (!latest) return;
  const base = latest.liveness.integrationKey === candidate.key ? latest.liveness : { ...latest.liveness, integrationKey: candidate.key, integrationReminderCount: undefined, integrationReminderLastAt: undefined, integrationIntegratedAt: undefined };
  store.saveLiveness(candidate.stored.project, candidate.stored.state.taskId, { ...base, integrationKey: candidate.key, ...patch });
}

export interface IntegrationDriftPassResult { considered: number; checked: number; integrated: number; reminded: number }

/**
 * One heartbeat's pass: find finished, undismissed pairs whose reminder is due, ask git only for those, and send each Brain ONE
 * digest with one line per pair. State is persisted per pair only after the digest was accepted, so a restart neither repeats a
 * burst nor restarts the grace, and a busy Brain simply gets the digest on a later heartbeat.
 */
export function runIntegrationDriftPass(at: number = now()): Promise<IntegrationDriftPassResult> {
  // One pass at a time: a slow repository must not stack passes behind the heartbeat.
  passInFlight ??= runPass(at).finally(() => { passInFlight = undefined; });
  return passInFlight;
}

let passInFlight: Promise<IntegrationDriftPassResult> | undefined;

async function runPass(at: number): Promise<IntegrationDriftPassResult> {
  const result: IntegrationDriftPassResult = { considered: 0, checked: 0, integrated: 0, reminded: 0 };
  const store = getTaskPairStore();
  const due: Candidate[] = [];
  const listed = store.listRecentDonePairs(at - TASK_PAIR_INTEGRATION_REMINDER_WINDOW_MS, TASK_PAIR_INTEGRATION_REMINDER_MAX_PAIRS * 2);
  for (const stored of listed) {
    if (result.considered >= TASK_PAIR_INTEGRATION_REMINDER_MAX_PAIRS) break;
    const candidate = candidateOf(stored, at);
    if (!candidate) continue;
    result.considered += 1;
    if (reminderStateOf(candidate).integrationIntegratedAt !== undefined) continue;
    if (at < nextDueAt(candidate)) continue;
    if (!isPairsEngineProject(stored.project) || !existsSync(candidate.repoPath)) continue;
    due.push(candidate);
  }
  const unintegrated = new Map<string, Array<{ candidate: Candidate; integration: PairIntegration }>>();
  for (const candidate of due) {
    const currentStored = store.getPair(candidate.stored.project, candidate.stored.state.taskId);
    const currentCandidate = currentStored ? candidateOf(currentStored, at) : undefined;
    if (!currentCandidate || reminderStateOf(currentCandidate).integrationIntegratedAt !== undefined) continue;
    if (isTaskPairWorkspaceCleanupActive(currentCandidate.stored.project, currentCandidate.stored.state.taskId)) continue;
    if (!existsSync(currentCandidate.repoPath)) continue;
    result.checked += 1;
    const integration = await trackTaskPairWorktreeProbe(
      currentCandidate.stored.project,
      currentCandidate.stored.state.taskId,
      inspectPairIntegration(
        currentCandidate.repoPath,
        currentCandidate.head,
        currentCandidate.base,
        { taskId: currentCandidate.stored.state.taskId },
      ),
    );
    if (integration.state === 'integrated') {
      result.integrated += 1;
      saveState(currentCandidate, { integrationIntegratedAt: at });
    } else if (integration.state === 'unintegrated') {
      const list = unintegrated.get(currentCandidate.stored.state.brain) ?? [];
      list.push({ candidate: currentCandidate, integration });
      unintegrated.set(currentCandidate.stored.state.brain, list);
    }
  }
  const send = testDeps.send ?? sendTaskPairMessage;
  for (const [brain, entries] of unintegrated) {
    const text = buildIntegrationDriftDigest(entries.map(({ candidate, integration }) => ({
      taskId: candidate.stored.state.taskId,
      title: candidate.stored.state.title,
      head: candidate.head,
      worktree: candidate.repoPath,
      ageMs: at - candidate.endedAt,
      ref: integration.ref ?? '',
      missing: integration.missing ?? 0,
      checked: integration.checked ?? [],
      branchCount: integration.branchCount ?? 0,
    })));
    const delivered = await send(
      brain,
      TASK_PAIR_INTEGRATION_DIGEST_ID,
      TASK_PAIR_INTEGRATION_DIGEST_REASON,
      text,
      undefined,
      undefined,
      entries.map(({ candidate }) => ({ project: candidate.stored.project, taskId: candidate.stored.state.taskId })),
    );
    if (delivered !== 'sent' && delivered !== 'queued') continue;
    for (const { candidate } of entries) {
      const state = reminderStateOf(candidate);
      saveState(candidate, { integrationReminderCount: (state.integrationReminderCount ?? 0) + 1, integrationReminderLastAt: at });
      result.reminded += 1;
    }
  }
  return result;
}
