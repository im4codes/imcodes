import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  TASK_PAIR_CHERRY_PICK_FROM_RE,
  TASK_PAIR_EVIDENCE_COMMIT_PREFIX,
  TASK_PAIR_WORKSPACE_RETENTION_MS,
  TASK_PAIR_WORKTREE_PREFIX,
} from '../../shared/task-pair.js';
import type { SupervisionRetentionGcResult } from './supervision-retention-gc.js';
import {
  SUPERVISION_QUARANTINE_GRACE_MS,
  SUPERVISION_WORKTREE_HANDOFF_GRACE_MS,
  isTerminalSupervisionWorktreeAssignmentStatus,
  isTerminalSupervisionWorktreeTaskStatus,
} from '../../shared/supervision-retention.js';
import { execFileOffMain as execFileAsync } from '../util/exec-helper.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { resolveSupervisionWorktreesRoot } from './supervision-worktree-inspector.js';
import {
  hasOnlyStrippableHeavySymlinks,
  removeEmptySessionParentDir,
  removeTree,
  stripHeavyIgnoredDirs,
} from './task-pairs/workspace-hygiene.js';
import { findProcessesInsidePaths } from './worktrees-migration.js';


export const SUPERVISION_WORKTREE_GC_DEFAULT_LIMIT = 25 as const;
export const SUPERVISION_WORKTREE_GC_MAX_LIMIT = 100 as const;
export const SUPERVISION_WORKTREE_GC_MAX_PROJECTS = 32 as const;
export const SUPERVISION_WORKTREE_GC_MAX_SESSIONS = 128 as const;
export const SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS = 512 as const;
export const SUPERVISION_WORKTREE_GC_MAX_COMMON_DIRS = 4 as const;
export const SUPERVISION_WORKTREE_GC_LOCK_STALE_MS = 10 * 60_000;
export const SUPERVISION_WORKTREE_GC_ORPHAN_GRACE_MS = 24 * 60 * 60_000;
export const SUPERVISION_WORKTREE_GC_MAX_BACKUP_PATCH_BYTES = 16 * 1024 * 1024;

// Pair worktrees (`pair_<taskId>`, task-pairs/workspace.ts) are registered here
// too; their owner is the pair store, not the legacy registry.
const ASSIGNMENT_NAME = new RegExp(`^(?:supervision_assignment_[0-9a-z-]+|asg_[0-9a-z]+|${TASK_PAIR_WORKTREE_PREFIX}[0-9a-z_-]+)$`);
const SESSION_NAME = /^deck_[0-9a-z_-]+$/i;
const EVIDENCE_NAME = /^evidence(?:-[0-9a-z_.-]+)?$/i;
const METADATA_MAX_BYTES = 16 * 1024;
const JOURNAL_VERSION = 1 as const;
const QUARANTINED_ASSIGNMENT_NAME = new RegExp(`^((?:supervision_assignment_[0-9a-z-]+|asg_[0-9a-z]+|${TASK_PAIR_WORKTREE_PREFIX}[0-9a-z_-]+))\\.gc-[0-9a-z-]+$`);

export const SUPERVISION_WORKTREE_GC_REASONS = Object.freeze({
  ELIGIBLE: 'eligible',
  REGISTRY_UNAVAILABLE: 'registry_unavailable',
  UNKNOWN_OWNER: 'unknown_owner',
  PROJECT_MISMATCH: 'project_mismatch',
  ACTIVE_REFERENCE: 'active_reference',
  ACTIVE_LEASE: 'active_lease',
  ACTIVE_CLAIMS: 'active_claims',
  INCOMPLETE_AUTHORITY: 'incomplete_authority',
  PENDING_COMPLETION_EVIDENCE: 'pending_completion_evidence',
  MANIFEST_MISMATCH: 'manifest_mismatch',
  INVALID_LAYOUT: 'invalid_layout',
  UNIQUE_EVIDENCE: 'unique_evidence',
  UNKNOWN_CONTENT: 'unknown_content',
  GIT_UNAVAILABLE: 'git_unavailable',
  GIT_UNREGISTERED: 'git_unregistered',
  GIT_LOCKED: 'git_locked',
  DIRTY: 'dirty',
  UNTRACKED: 'untracked',
  BRANCH_ONLY: 'branch_only',
  UNPUSHED_BRANCH: 'unpushed_branch',
  PROTECTED_PATH: 'protected_path',
  CONCURRENT_RUN: 'concurrent_run',
  APPLY_FAILED: 'apply_failed',
  RECOVERY_BLOCKED: 'recovery_blocked',
  BACKUP_FAILED: 'backup_failed',
} as const);

export type SupervisionWorktreeGcReason =
  typeof SUPERVISION_WORKTREE_GC_REASONS[keyof typeof SUPERVISION_WORKTREE_GC_REASONS];
export type SupervisionWorktreeGcMode = 'dryRun' | 'apply';

export interface SupervisionWorktreeMetadata {
  taskId: string;
  assignmentId: string;
  sessionName: string;
  baseRevision: string;
  repoPath: string;
  createdAt: string;
}

export interface SupervisionWorktreeRegistryReference {
  available: boolean;
  assignment?: {
    assignmentId: string;
    taskId: string;
    status: string;
    leaseId: string;
    role?: string;
    auditAttemptId?: string;
    auditRevision?: string;
    verdict?: string;
    updatedAt?: number;
  };
  task?: {
    taskId: string;
    projectName: string;
    status: string;
    archivedAt?: number;
    commitSha?: string;
    pushRemoteRef?: string;
    finalization?: {
      revision: string;
      auditAttemptId: string;
      auditRevision: string;
      verdict: string;
      integrationManifest: ReadonlyArray<{ path: string; sha256: string }>;
      commitSha: string;
      pushResult: string;
      pushRemoteRef: string;
      ciResult?: import('../../shared/supervision-config.js').SupervisionCiSmokeStatus;
    };
    assignments: ReadonlyArray<{
      assignmentId: string;
      status: string;
      leaseId: string;
      role?: string;
      auditAttemptId?: string;
      auditRevision?: string;
      verdict?: string;
      updatedAt?: number;
    }>;
  };
  claims?: ReadonlyArray<{ assignmentId: string; path: string }>;
  auditReceipts?: ReadonlyArray<{
    assignmentId: string;
    attemptId: string;
    revision: string;
    receiptKind: string;
    verdict?: string;
  }>;
  completionEvidence?: ReadonlyArray<{
    sourceAssignmentId: string;
    status: string;
    adoptedByAssignmentId?: string;
    revision?: string;
    files?: ReadonlyArray<{ path: string; sha256?: string; deleted?: true }>;
  }>;
}

/** What the pair store knows about the pair that owns a `pair_…` worktree. */
export interface TaskPairWorktreeReference {
  available: boolean;
  found?: boolean;
  projectName?: string;
  /** DONE or CANCEL: the worktree is no longer in use. */
  terminal?: boolean;
  /** The pair ended at least the workspace retention ago. */
  retentionElapsed?: boolean;
  /** Dismissed integration or cancelled past grace period: unpushed check may be skipped (other safety guards still apply). */
  skipUnpushed?: boolean;
  /** Finished non-git (`git_init`/`cow`) workspace whose work has not yet landed back in the project. Never strip or remove. */
  unapplied?: boolean;
}

export interface SupervisionWorktreeGitInspection {
  ok: boolean;
  reason?: SupervisionWorktreeGcReason;
  commonDir?: string;
  registered?: boolean;
  locked?: boolean;
  dirty?: boolean;
  untracked?: boolean;
  branchOnly?: boolean;
  unpushed?: boolean;
  /** Test/embedding seam: caller already verified the immutable finalization. */
  finalizationVerified?: boolean;
}

export interface SupervisionWorktreeGcEntry {
  key: string;
  assignmentId: string;
  taskId?: string;
  path: string;
  repoPath: string;
  action: 'retain' | 'delete';
  reason: SupervisionWorktreeGcReason;
  detail?: string;
}

export interface SupervisionWorktreeGcResult {
  mode: SupervisionWorktreeGcMode;
  runId: string;
  root: string;
  scanned: number;
  mutations: number;
  deleted: number;
  releasedBytes: number;
  retained: number;
  hasMore: boolean;
  nextCursor?: string;
  lock: 'acquired' | 'not_required' | 'busy';
  registryAvailable: boolean;
  entries: SupervisionWorktreeGcEntry[];
  staleRegistrations: string[];
  diagnostics: Array<{ code: string; assignmentId?: string }>;
  /** Bounded scratch/bundle retention page, exposed by the housekeeping tool. */
  artifactRetention?: SupervisionRetentionGcResult;
}

export interface SupervisionWorktreeGcInput {
  projectName: string;
  mode?: SupervisionWorktreeGcMode;
  cursor?: string;
  limit?: number;
  worktreesRoot?: string;
}

interface GitRunResult { ok: boolean; stdout: string; stderr: string }

export interface SupervisionWorktreeGcDeps {
  resolveRegistryReference: (
    metadata: SupervisionWorktreeMetadata,
  ) => Promise<SupervisionWorktreeRegistryReference> | SupervisionWorktreeRegistryReference;
  resolveRegistryReferenceByAssignment?: (input: {
    assignmentId: string;
    sessionName: string;
    repoPath: string;
  }) => Promise<SupervisionWorktreeRegistryReference> | SupervisionWorktreeRegistryReference;
  countTaskPairUnpushedCommits?: (repoPath: string, baseRevision: string) => Promise<number | undefined>;
  /** Count pair commits not integrated into any local or remote branch. */
  countTaskPairCommitsNotInAnyBranch?: (repoPath: string, baseRevision: string) => Promise<number | undefined>;
  /** @deprecated Use countTaskPairCommitsNotInAnyBranch. Kept for test/extension compatibility. */
  countTaskPairCommitsNotInDev?: (repoPath: string, baseRevision: string) => Promise<number | undefined>;
  /** Owner lookup for pair worktrees; without it they are never touched. */
  resolveTaskPairWorktree?: (input: { taskId: string; repoPath: string }) => Promise<TaskPairWorktreeReference> | TaskPairWorktreeReference;
  /** Canonical git commonDirs owned by `projectName` (orphan pair reclamation refuses any other repo). */
  resolveAllowedCommonDirs?: (projectName: string) => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** Canonical git commonDirs owned by ANY OTHER registered project (rejects ambiguous shared-repo orphans). */
  resolveForeignCommonDirs?: (projectName: string) => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** True when `sessionName` is registered to a different project (protects orphan pair repos and empty shells). */
  isForeignProjectSession?: (sessionName: string, projectName: string) => Promise<boolean> | boolean;
  /** True when a live process has its working directory inside `path`. */
  hasProcessInside?: (path: string) => Promise<boolean>;
  protectedPaths?: readonly string[];
  /** Production-only opt-in: preserve local-only bytes, then reclaim terminal owners. */
  preserveTerminalChanges?: boolean;
  /** Production-only opt-in: reclaim old paths whose durable owner no longer exists. */
  reclaimOrphans?: boolean;
  backupsRoot?: string;
  orphanGraceMs?: number;
  handoffGraceMs?: number;
  quarantineGraceMs?: number;
  maxBackupPatchBytes?: number;
  listExternalOrphanWorktrees?: (projectName: string) => Promise<readonly string[]> | readonly string[];
  now?: () => number;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
  yieldControl?: () => Promise<void>;
  inspectGit?: (repoPath: string) => Promise<SupervisionWorktreeGitInspection>;
  removeRegisteredWorktree?: (inspection: SupervisionWorktreeGitInspection, repoPath: string) => Promise<boolean>;
  pruneRegistrations?: (commonDir: string, apply: boolean) => Promise<string[]>;
  removeDirectory?: (path: string) => Promise<void>;
  measureDirectoryBytes?: (path: string) => Promise<number>;
  onScanOperation?: (operation: 'project' | 'session' | 'assignment' | 'registry' | 'git') => void;
  sweepRetainedArtifacts?: (
    mode: SupervisionWorktreeGcMode,
    limit: number,
  ) => Promise<SupervisionRetentionGcResult>;
}

interface CandidatePath {
  key: string;
  assignmentId: string;
  candidatePath: string;
  repoPath: string;
  sessionName: string;
  external?: boolean;
  quarantine?: boolean;
}

interface GcJournal {
  version: typeof JOURNAL_VERSION;
  runId: string;
  state: 'planned' | 'git_removed' | 'quarantined';
  candidatePath: string;
  repoPath: string;
  assignmentId: string;
  taskId: string;
  projectName: string;
  metadataText: string;
  sessionName?: string;
  quarantinePath?: string;
  updatedAt: number;
  candidateBytes?: number;
  orphan?: boolean;
  external?: boolean;
}

/** Where the daemon puts every pair worktree (env override, `daemon.worktreesRoot`, or `~/.imcodes/worktrees`). */
export function defaultWorktreesRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolveSupervisionWorktreesRoot(env);
}

function defaultBackupsRoot(): string {
  return resolve(imcodesStateDir(), 'worktree-backups');
}

async function safeExternalIntegrationPath(path: string): Promise<boolean> {
  const candidate = await realpath(path).catch(() => resolve(path));
  const temporaryRoot = await realpath(tmpdir()).catch(() => resolve(tmpdir()));
  return relative(temporaryRoot, candidate).split(/[\\/]/)[0] !== '..'
    && /^imcodes-integration-[0-9a-z._-]+$/i.test(basename(candidate));
}

function boundedLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return SUPERVISION_WORKTREE_GC_DEFAULT_LIMIT;
  return Math.max(1, Math.min(SUPERVISION_WORKTREE_GC_MAX_LIMIT, Math.floor(value!)));
}

function safeErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'worktree_gc_failed';
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function nextTurn(): Promise<void> {
  return new Promise((resolveTurn) => setImmediate(resolveTurn));
}

export type TaskPairGitObserverEvent = {
  phase: 'start' | 'end';
  subcommand: string;
  args: readonly string[];
  stdin?: string;
};

let taskPairGitObserverForTests: ((event: TaskPairGitObserverEvent) => void) | undefined;

/** Test hook to observe real git subcommand invocations and concurrency without mocking git. */
export function setTaskPairGitObserverForTests(
  observer: ((event: TaskPairGitObserverEvent) => void) | undefined,
): void {
  taskPairGitObserverForTests = observer;
}

function observeGitStart(subcommand: string, args: readonly string[], stdin?: string): () => void {
  const observer = taskPairGitObserverForTests;
  if (!observer) return () => {};
  observer({ phase: 'start', subcommand, args, ...(stdin !== undefined ? { stdin } : {}) });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    observer({ phase: 'end', subcommand, args, ...(stdin !== undefined ? { stdin } : {}) });
  };
}

export class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await new Promise<void>((resolveWait) => {
        this.waiters.push(resolveWait);
      });
      // Released permit is handed off atomically to this waiter without dropping active below limit.
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    }
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<GitRunResult> {
  const subcommand = args.find((arg) => !arg.startsWith('-')) ?? args[0] ?? '';
  const endObserve = observeGitStart(subcommand, args);
  try {
    const result = await execFileAsync('git', [...args], {
      cwd,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const candidate = error as { stdout?: unknown; stderr?: unknown };
    return {
      ok: false,
      stdout: typeof candidate.stdout === 'string' ? candidate.stdout : '',
      stderr: typeof candidate.stderr === 'string' ? candidate.stderr : '',
    };
  } finally {
    endObserve();
  }
}

async function runGitWithIndex(
  repoPath: string,
  indexPath: string,
  args: readonly string[],
  maxBuffer = 1024 * 1024,
): Promise<{ ok: boolean; stdout: Buffer }> {
  try {
    const result = await execFileAsync('git', ['-C', repoPath, ...args], {
      timeout: 30_000,
      maxBuffer,
      encoding: 'buffer',
      env: { ...process.env, GIT_INDEX_FILE: indexPath },
    });
    return {
      ok: true,
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout),
    };
  } catch {
    return { ok: false, stdout: Buffer.alloc(0) };
  }
}

function safeBackupSegment(value: string): string {
  const sanitized = value.toLowerCase().replace(/[^0-9a-z._-]+/g, '-').replace(/^-+|-+$/g, '');
  return sanitized.slice(0, 96) || 'unknown';
}

async function preserveCandidateState(
  candidate: CandidatePath,
  inspection: SupervisionWorktreeGitInspection,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
): Promise<{ ok: boolean; detail?: string }> {
  const backupRoot = resolve(deps.backupsRoot ?? defaultBackupsRoot());
  const assignment = safeBackupSegment(candidate.assignmentId);
  const targetDir = join(backupRoot, safeBackupSegment(projectName), safeBackupSegment(candidate.sessionName));
  await mkdir(targetDir, { recursive: true, mode: 0o700 });

  const head = await runGit(candidate.repoPath, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) return { ok: false, detail: 'head_unavailable' };
  const headSha = head.stdout.trim();
  const artifacts: string[] = [];
  if (inspection.branchOnly || inspection.unpushed) {
    const ref = `refs/backup/worktrees/${assignment}-${headSha.slice(0, 12)}`;
    const saved = await runGit(candidate.repoPath, ['update-ref', ref, headSha]);
    if (!saved.ok) return { ok: false, detail: 'backup_ref_failed' };
    artifacts.push(ref);
  }

  if (inspection.dirty || inspection.untracked) {
    const maxBytes = Math.max(1024, Math.min(
      deps.maxBackupPatchBytes ?? SUPERVISION_WORKTREE_GC_MAX_BACKUP_PATCH_BYTES,
      SUPERVISION_WORKTREE_GC_MAX_BACKUP_PATCH_BYTES,
    ));
    const nonce = randomUUID();
    const indexPath = join(targetDir, `.${assignment}-${nonce}.index`);
    try {
      const readTree = await runGitWithIndex(candidate.repoPath, indexPath, ['read-tree', 'HEAD']);
      if (!readTree.ok) return { ok: false, detail: 'backup_index_failed' };
      const staged = await runGitWithIndex(candidate.repoPath, indexPath, ['add', '-A', '--', '.']);
      if (!staged.ok) return { ok: false, detail: 'backup_stage_failed' };
      const diff = await runGitWithIndex(
        candidate.repoPath,
        indexPath,
        ['diff', '--cached', '--binary', '--full-index', 'HEAD', '--'],
        maxBytes + 1,
      );
      if (!diff.ok || diff.stdout.length > maxBytes) return { ok: false, detail: 'backup_patch_too_large' };
      if (diff.stdout.length === 0) return { ok: false, detail: 'backup_patch_empty' };
      const patchPath = join(targetDir, `${assignment}-${headSha.slice(0, 12)}-${nonce}.patch`);
      await writeFile(patchPath, diff.stdout, { mode: 0o600 });
      artifacts.push(patchPath);
    } finally {
      await unlink(indexPath).catch(() => {});
      await unlink(`${indexPath}.lock`).catch(() => {});
    }
  }
  return { ok: true, detail: artifacts.join(',') || 'no_local_only_bytes' };
}

async function directoryBytes(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return info.size;
  if (!info.isDirectory()) return info.size;
  let total = info.size;
  const handle = await opendir(path);
  try {
    for await (const entry of handle) total += await directoryBytes(join(path, entry.name));
  } finally {
    await handle.close().catch(() => {});
  }
  return total;
}

function terminalAssignmentReason(
  reference: SupervisionWorktreeRegistryReference,
  assignmentId: string,
  now: number,
  handoffGraceMs: number,
): SupervisionWorktreeGcReason | undefined {
  const assignment = reference.assignment;
  const task = reference.task;
  if (!assignment || !task || assignment.assignmentId !== assignmentId) {
    return SUPERVISION_WORKTREE_GC_REASONS.INCOMPLETE_AUTHORITY;
  }
  if (assignment.leaseId) return SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_LEASE;
  if (!isTerminalSupervisionWorktreeAssignmentStatus(assignment.status)) {
    return SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE;
  }
  if ((reference.claims ?? []).some((claim) => claim.assignmentId === assignmentId)) {
    return SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_CLAIMS;
  }
  if ((reference.completionEvidence ?? []).some((record) => (
    record.sourceAssignmentId === assignmentId && record.status === 'pending'
  ))) return SUPERVISION_WORKTREE_GC_REASONS.PENDING_COMPLETION_EVIDENCE;
  if (assignment.status === 'cancelled' || assignment.status === 'recovered') {
    const completionResolved = (reference.completionEvidence ?? []).some((record) => (
      record.sourceAssignmentId === assignmentId
      && (record.status === 'adopted' || record.status === 'discarded')
    ));
    if (!completionResolved && !isTerminalSupervisionWorktreeTaskStatus(task.status)) {
      const activeSibling = task.assignments.some((candidate) => (
        candidate.assignmentId !== assignmentId
        && !isTerminalSupervisionWorktreeAssignmentStatus(candidate.status)
      ));
      const age = typeof assignment.updatedAt === 'number' ? now - assignment.updatedAt : 0;
      if (activeSibling && age < handoffGraceMs) {
        return SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE;
      }
    }
  }
  return undefined;
}

function taskHasMergedAuthority(reference: SupervisionWorktreeRegistryReference): boolean {
  const task = reference.task;
  const finalization = task?.finalization;
  if (task?.status !== 'finalized' || !finalization) return false;
  if (!/^[0-9a-f]{40}$/.test(task.commitSha ?? '')
    || finalization.commitSha !== task.commitSha) return false;
  return finalization.pushResult === 'pushed' || finalization.pushResult === 'already_present';
}

async function getWorktreeBlocksByCanonicalPath(
  repoPath: string,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<Map<string, string> | undefined> {
  const buildMap = async () => {
    const worktreeResult = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
    if (!worktreeResult.ok) return undefined;
    const blocks = worktreeResult.stdout.split(/\n\n+/u);
    const resolved = await Promise.all(blocks.map(async (block) => {
      const worktreeLine = block.split('\n').find((line) => line.startsWith('worktree '));
      if (!worktreeLine) return undefined;
      const listed = await realpath(worktreeLine.slice('worktree '.length)).catch(() => undefined);
      return listed ? [listed, block] as const : undefined;
    }));
    const map = new Map<string, string>();
    for (const entry of resolved) {
      if (entry) map.set(entry[0], entry[1]);
    }
    return map;
  };
  if (!cache) return buildMap();
  const commonDir = await resolveGitCommonDir(repoPath, cache);
  let promise = cache.worktreeBlocksByCommonDir.get(commonDir);
  if (!promise) {
    promise = buildMap();
    cache.worktreeBlocksByCommonDir.set(commonDir, promise);
  }
  return promise;
}

export async function inspectSupervisionGitWorktree(
  repoPath: string,
  options?: { cache?: TaskPairBranchPatchCache; skipRemoteCheck?: boolean },
): Promise<SupervisionWorktreeGitInspection> {
  const cache = options?.cache instanceof TaskPairBranchPatchCacheImpl ? options.cache : undefined;
  const [inside, statusResult, commonResult] = await Promise.all([
    runGit(repoPath, ['rev-parse', '--is-inside-work-tree']),
    runGit(repoPath, ['--no-optional-locks', 'status', '--porcelain=v2', '--untracked-files=normal']),
    runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  ]);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { ok: false, reason: SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE };
  }
  if (!statusResult.ok) return { ok: false, reason: SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE };
  const statusLines = statusResult.stdout.split('\n').filter(Boolean);
  const untracked = statusLines.some((line) => line.startsWith('? '));
  const dirty = statusLines.some((line) => !line.startsWith('? '));

  if (!commonResult.ok || !commonResult.stdout.trim()) {
    return { ok: false, reason: SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE };
  }
  const commonDir = resolve(repoPath, commonResult.stdout.trim());
  const blockMap = await getWorktreeBlocksByCanonicalPath(repoPath, cache);
  if (!blockMap) return { ok: false, reason: SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE };
  const canonicalRepoPath = await realpath(repoPath).catch(() => undefined);
  const block = canonicalRepoPath ? blockMap.get(canonicalRepoPath) : undefined;
  const locked = block?.split('\n').some((line) => line === 'locked' || line.startsWith('locked ')) ?? false;

  let branchOnly = false;
  let unpushed = false;
  if (!options?.skipRemoteCheck) {
    const branch = await runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch.ok && branch.stdout.trim()) {
      const upstream = await runGit(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
      if (!upstream.ok || !upstream.stdout.trim()) {
        branchOnly = true;
      } else {
        const ahead = await runGit(repoPath, ['rev-list', '--count', '@{upstream}..HEAD']);
        unpushed = !ahead.ok || Number.parseInt(ahead.stdout.trim(), 10) > 0;
      }
    } else {
      const remoteContains = await runGit(repoPath, ['for-each-ref', '--format=%(refname)', '--contains', 'HEAD', 'refs/remotes']);
      unpushed = !remoteContains.ok || remoteContains.stdout.trim().length === 0;
    }
  }

  return {
    ok: true,
    commonDir,
    registered: Boolean(block),
    locked,
    dirty,
    untracked,
    branchOnly,
    unpushed,
  };
}

/**
 * Commits a pair's executor made (`base..HEAD`) that no remote has. Unlike the
 * generic `unpushed` check this ignores the base itself, so a worktree at an
 * untouched base in a project without any remote holds nothing unique.
 * Undefined when git cannot answer (callers then keep the worktree).
 */
export async function countTaskPairUnpushedCommits(repoPath: string, baseRevision: string): Promise<number | undefined> {
  const result = await runGit(repoPath, ['rev-list', '--count', `${baseRevision}..HEAD`, '--not', '--remotes']);
  if (!result.ok) return undefined;
  const count = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(count) ? count : undefined;
}

/** The integration ref a worktree's commits are measured against unless a caller names another. */
export const TASK_PAIR_DEFAULT_INTEGRATION_REF = 'origin/dev' as const;

const CHERRY_SEMAPHORE = new AsyncSemaphore(2);

/**
 * The executor commits after `baseRevision` (up to `head`, default HEAD) that are neither reachable from nor
 * patch-equivalent to `integrationRef` (default origin/dev): what Brain has not integrated yet. Oldest first.
 * `undefined` when git cannot tell (unknown revision, missing ref, timeout).
 */
export async function listTaskPairCommitsNotInIntegration(
  repoPath: string,
  baseRevision: string,
  options: { integrationRef?: string; head?: string; run?: TaskPairGitRunner } = {},
): Promise<string[] | undefined> {
  const exec = options.run ?? runGit;
  const head = options.head ?? 'HEAD';
  const integrationRef = options.integrationRef ?? TASK_PAIR_DEFAULT_INTEGRATION_REF;
  const commits = await exec(repoPath, ['rev-list', '--reverse', `${baseRevision}..${head}`]);
  if (!commits.ok) return undefined;
  const hashes = commits.stdout.trim().split(/\s+/u).filter(Boolean);
  if (hashes.length === 0) return [];
  const cherry = options.run
    ? await exec(repoPath, ['cherry', integrationRef, head])
    : await CHERRY_SEMAPHORE.run(() => exec(repoPath, ['cherry', integrationRef, head]));
  if (!cherry.ok) return undefined;
  const unique = new Set(cherry.stdout.split(/\r?\n/u).flatMap((line) => {
    const match = /^\+\s+([0-9a-f]{40})$/u.exec(line.trim());
    return match ? [match[1]] : [];
  }));
  return hashes.filter((hash) => unique.has(hash));
}

/** Runs one git command in `cwd`; the worktree GC's own `runGit` by default, a caller's off-main/injected runner otherwise. */
export type TaskPairGitRunner = (cwd: string, args: readonly string[]) => Promise<{ ok: boolean; stdout: string }>;

export interface TaskPairBranchRef {
  /** Full ref name (`refs/heads/dev`, `refs/remotes/origin/dev`). */
  ref: string;
  /** The commit the branch points at. */
  tip: string;
}

/** `refs/heads/dev` -> `dev`, `refs/remotes/origin/dev` -> `origin/dev`. */
export function shortTaskPairBranchName(ref: string): string {
  return ref.replace(/^refs\/(?:heads|remotes)\//u, '');
}

interface TaskPairBranchRefListing {
  refs: TaskPairBranchRef[];
  truncated: boolean;
}

async function listTaskPairBranchRefsWithTruncation(
  repoPath: string,
  options: { limit?: number; run?: TaskPairGitRunner } = {},
): Promise<TaskPairBranchRefListing | undefined> {
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_TASK_PAIR_BRANCH_REF_LIMIT));
  const run = options.run ?? runGit;
  // Request limit + 1 so we know whether any lower-sorted local/remote refs were omitted.
  const out = await run(repoPath, ['for-each-ref', '--sort=-committerdate', `--count=${limit + 1}`, '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes']);
  if (!out.ok) return undefined;
  const lines = out.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const truncated = lines.length > limit;
  const refs: TaskPairBranchRef[] = [];
  for (const line of lines) {
    const match = /^([0-9a-f]{40,64}) (\S+)$/u.exec(line);
    if (!match || /^refs\/remotes\/[^/]+\/HEAD$/u.test(match[2]!)) continue;
    refs.push({ ref: match[2]!, tip: match[1]! });
    if (refs.length >= limit) break;
  }
  return { refs, truncated };
}

/**
 * Every local and remote branch (newest commit first, at most `limit`; a remote's symbolic `HEAD` is left out, it only repeats another
 * branch). The one enumeration shared by the worktree GC and the integration reminder, so both read the same set of "branches".
 * `undefined` when git cannot tell.
 */
export async function listTaskPairBranchRefs(
  repoPath: string,
  options: { limit?: number; run?: TaskPairGitRunner } = {},
): Promise<TaskPairBranchRef[] | undefined> {
  return (await listTaskPairBranchRefsWithTruncation(repoPath, options))?.refs;
}

/**
 * The branches (local and remote) that contain `head` as an ancestor, in ONE git call however many branches the repository has.
 * `undefined` when git cannot tell.
 */
export async function listTaskPairBranchesContaining(
  repoPath: string,
  head: string,
  options: { run?: TaskPairGitRunner } = {},
): Promise<string[] | undefined> {
  const run = options.run ?? runGit;
  const out = await run(repoPath, ['for-each-ref', '--contains', head, '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  if (!out.ok) return undefined;
  return out.stdout.split(/\r?\n/u).map((ref) => ref.trim()).filter((ref) => ref && !/^refs\/remotes\/[^/]+\/HEAD$/u.test(ref));
}

const PRIMARY_TASK_PAIR_INTEGRATION_REFS = [
  'refs/heads/dev',
  'refs/remotes/origin/dev',
  'refs/heads/main',
  'refs/remotes/origin/main',
  'refs/heads/master',
  'refs/remotes/origin/master',
] as const;
const DEFAULT_TASK_PAIR_BRANCH_REF_LIMIT = 2_000;
const PATCH_ID_STREAM_TIMEOUT_MS = 60_000;
const CONTAINS_BATCH_SIZE = 64;
const CHERRY_FALLBACK_CONCURRENCY = 2;
const PATCH_INDEX_MAX_SHARDS = 2;
const PATCH_ID_BATCH_SIZE = 500;
const PATCH_ID_SEMAPHORE = new AsyncSemaphore(PATCH_INDEX_MAX_SHARDS);
const EMPTY_DIFF_PATCH_KEY = '__empty_diff__';
const DEFAULT_COMMIT_PATCH_ID_CACHE_MAX = 10_000;
const WORKTREE_RESULT_CACHE_MAX = 512;
// Exceeds both the 15-minute workspace-kept reminder retry cadence and the 60-minute hourly sweep.
const WORKTREE_RESULT_CACHE_TTL_MS = 2 * 60 * 60_000;
const EPHEMERAL_PAIR_REF_RE = /^refs\/(?:heads|remotes\/[^/]+)\/pair\//u;

let commitPatchIdCacheMaxForTests = DEFAULT_COMMIT_PATCH_ID_CACHE_MAX;
let branchRefLimitForTests = DEFAULT_TASK_PAIR_BRANCH_REF_LIMIT;

const commitPatchIdCache = new Map<string, string>();
const worktreeResultCache = new Map<string, { commits: string[]; at: number }>();
const inFlightCommitChecks = new Map<string, Promise<string[] | undefined>>();

/** Test helper to bound LRU capacity / branch ref limit in counterexample tests. */
export function setTaskPairCacheBoundsForTests(bounds?: {
  commitPatchIdMax?: number;
  branchRefLimit?: number;
}): void {
  commitPatchIdCacheMaxForTests = bounds?.commitPatchIdMax ?? DEFAULT_COMMIT_PATCH_ID_CACHE_MAX;
  branchRefLimitForTests = bounds?.branchRefLimit ?? DEFAULT_TASK_PAIR_BRANCH_REF_LIMIT;
}

/** Test helper to clear cross-sweep caches and restore default bounds between isolated unit tests. */
export function resetTaskPairCommitCacheForTests(): void {
  commitPatchIdCache.clear();
  worktreeResultCache.clear();
  inFlightCommitChecks.clear();
  commitPatchIdCacheMaxForTests = DEFAULT_COMMIT_PATCH_ID_CACHE_MAX;
  branchRefLimitForTests = DEFAULT_TASK_PAIR_BRANCH_REF_LIMIT;
}

function isEphemeralPairBranchRef(ref: string): boolean {
  return EPHEMERAL_PAIR_REF_RE.test(ref);
}

function getCachedCommitPatchId(sha: string): string | undefined {
  const value = commitPatchIdCache.get(sha);
  if (value === undefined) return undefined;
  commitPatchIdCache.delete(sha);
  commitPatchIdCache.set(sha, value);
  return value;
}

function setCachedCommitPatchId(sha: string, patchId: string): void {
  if (commitPatchIdCache.has(sha)) commitPatchIdCache.delete(sha);
  commitPatchIdCache.set(sha, patchId);
  const limit = Math.max(0, commitPatchIdCacheMaxForTests);
  while (commitPatchIdCache.size > limit) {
    const oldest = commitPatchIdCache.keys().next().value;
    if (oldest === undefined) break;
    commitPatchIdCache.delete(oldest);
  }
}

function getCachedWorktreeResult(key: string, now = Date.now()): string[] | undefined {
  const entry = worktreeResultCache.get(key);
  if (!entry) return undefined;
  if (now - entry.at > WORKTREE_RESULT_CACHE_TTL_MS) {
    worktreeResultCache.delete(key);
    return undefined;
  }
  worktreeResultCache.delete(key);
  worktreeResultCache.set(key, entry);
  return [...entry.commits];
}

function setCachedWorktreeResult(key: string, commits: readonly string[], now = Date.now()): void {
  if (worktreeResultCache.has(key)) worktreeResultCache.delete(key);
  worktreeResultCache.set(key, { commits: [...commits], at: now });
  while (worktreeResultCache.size > WORKTREE_RESULT_CACHE_MAX) {
    const oldest = worktreeResultCache.keys().next().value;
    if (oldest === undefined) break;
    worktreeResultCache.delete(oldest);
  }
}

function computeBranchRefsDigest(refs: readonly TaskPairBranchRef[]): string {
  return createHash('sha1')
    .update(refs.map((entry) => `${entry.ref}\u0000${entry.tip}`).sort().join('\n'))
    .digest('hex');
}

export interface TaskPairBranchPatchCache {
  /** Register a worktree and its base revision before scanning a sweep so the repo anchor can be computed once. */
  registerWorktreeBase(worktreePath: string, baseRevision: string): void;
}

interface CommonDirPatchIndex {
  ready: Promise<void>;
  anchor: string | undefined;
  patchIdToCommits: Promise<Map<string, string[]> | undefined>;
}

interface Tier3BranchIndex {
  subjectFilesKeyToShas: Map<string, string[]>;
  pickedFromEntries: Array<{ src: string; sha: string }>;
}

interface CommonDirTier3Index {
  anchor: string | undefined;
  index: Promise<Tier3BranchIndex | undefined>;
}

const TIER3_MAX_RANGE_COMMITS = 3_000;
const TIER3_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const TIER3_MAX_RAW_CACHE_BYTES = 8 * 1024 * 1024;
const TIER3_MAX_RAW_CACHE_ENTRIES = 1_024;
const TIER3_TIMEOUT_MS = 10_000;

let tier3MaxCommitsForTests: number | undefined;
let tier3MaxBufferBytesForTests: number | undefined;
let tier3MaxRawCacheBytesForTests: number | undefined;
let tier3MaxRawCacheEntriesForTests: number | undefined;
let tier3TimeoutMsForTests: number | undefined;

/** Override Tier-3 cherry-pick scan bounds in unit tests; pass undefined to restore defaults. */
export function setTier3BranchScanLimitsForTests(limits?: {
  maxCommits?: number;
  maxBufferBytes?: number;
  maxRawCacheBytes?: number;
  maxRawCacheEntries?: number;
  timeoutMs?: number;
}): void {
  tier3MaxCommitsForTests = limits?.maxCommits;
  tier3MaxBufferBytesForTests = limits?.maxBufferBytes;
  tier3MaxRawCacheBytesForTests = limits?.maxRawCacheBytes;
  tier3MaxRawCacheEntriesForTests = limits?.maxRawCacheEntries;
  tier3TimeoutMsForTests = limits?.timeoutMs;
}

export interface Tier3RawCacheStats {
  cachedBytes: number;
  inFlightBytes: number;
  peakBytes: number;
  maxBytes: number;
  entries: number;
  evictions: number;
  budgetRejections: number;
  hits: number;
}

/** Read Tier-3 raw-evidence cache accounting stats in unit tests. */
export function getTier3RawCacheStatsForTests(cache: TaskPairBranchPatchCache): Tier3RawCacheStats {
  const impl = cache as TaskPairBranchPatchCacheImpl;
  return impl.tier3RawCache.stats();
}

interface Tier3RawLease<T> {
  value: T;
  release(): void;
}

interface Tier3RawCacheEntry {
  value: unknown;
  bytes: number;
  refs: number;
}

interface Tier3RawInFlight {
  promise: Promise<Tier3RawCacheEntry | undefined>;
  waiters: number;
}

class Tier3RawByteCache {
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly lru = new Map<string, Tier3RawCacheEntry>();
  private readonly inFlight = new Map<string, Tier3RawInFlight>();
  private cachedBytes = 0;
  private inFlightBytes = 0;
  private peakBytes = 0;
  private evictions = 0;
  private budgetRejections = 0;
  private hits = 0;

  constructor(
    maxBytes = tier3MaxRawCacheBytesForTests ?? TIER3_MAX_RAW_CACHE_BYTES,
    maxEntries = tier3MaxRawCacheEntriesForTests ?? TIER3_MAX_RAW_CACHE_ENTRIES,
  ) {
    this.maxBytes = Math.max(0, maxBytes);
    this.maxEntries = Math.max(1, maxEntries);
  }

  get limitBytes(): number {
    return this.maxBytes;
  }

  stats(): Tier3RawCacheStats {
    return {
      cachedBytes: this.cachedBytes,
      inFlightBytes: this.inFlightBytes,
      peakBytes: this.peakBytes,
      maxBytes: this.maxBytes,
      entries: this.lru.size,
      evictions: this.evictions,
      budgetRejections: this.budgetRejections,
      hits: this.hits,
    };
  }

  private recordPeak(): void {
    const total = this.cachedBytes + this.inFlightBytes;
    if (total > this.peakBytes) this.peakBytes = total;
  }

  private evictForBytes(needed: number): boolean {
    if (needed < 0) return false;
    if (this.cachedBytes + this.inFlightBytes + needed <= this.maxBytes) return true;
    for (const [key, entry] of this.lru) {
      if (entry.refs > 0) continue;
      this.lru.delete(key);
      this.cachedBytes -= entry.bytes;
      this.evictions += 1;
      if (this.cachedBytes + this.inFlightBytes + needed <= this.maxBytes) return true;
    }
    return false;
  }

  private evictForNewSlot(): boolean {
    if (this.lru.size + this.inFlight.size < this.maxEntries) return true;
    for (const [key, entry] of this.lru) {
      if (entry.refs > 0) continue;
      this.lru.delete(key);
      this.cachedBytes -= entry.bytes;
      this.evictions += 1;
      if (this.lru.size + this.inFlight.size < this.maxEntries) return true;
    }
    return false;
  }

  reserveInFlight(bytes: number): boolean {
    if (bytes <= 0) return true;
    if (!this.evictForBytes(bytes)) {
      this.budgetRejections += 1;
      return false;
    }
    this.inFlightBytes += bytes;
    this.recordPeak();
    return true;
  }

  releaseInFlight(bytes: number): void {
    if (bytes <= 0) return;
    this.inFlightBytes = Math.max(0, this.inFlightBytes - bytes);
  }

  recordBudgetRejection(): void {
    this.budgetRejections += 1;
  }

  private makeLease<T>(entry: Tier3RawCacheEntry): Tier3RawLease<T> {
    let released = false;
    return {
      value: entry.value as T,
      release: () => {
        if (released) return;
        released = true;
        entry.refs = Math.max(0, entry.refs - 1);
      },
    };
  }

  async getOrLoad<T>(
    key: string,
    loader: () => Promise<{ value: T; bytes: number } | undefined>,
  ): Promise<Tier3RawLease<T> | undefined> {
    const cached = this.lru.get(key);
    if (cached) {
      // Promote to MRU.
      this.lru.delete(key);
      this.lru.set(key, cached);
      cached.refs += 1;
      this.hits += 1;
      return this.makeLease<T>(cached);
    }

    const active = this.inFlight.get(key);
    if (active) {
      active.waiters += 1;
      const entry = await active.promise;
      return entry ? this.makeLease<T>(entry) : undefined;
    }

    if (!this.evictForNewSlot()) {
      this.budgetRejections += 1;
      return undefined;
    }

    const state: Tier3RawInFlight = { promise: Promise.resolve(undefined), waiters: 1 };
    this.inFlight.set(key, state);
    state.promise = (async (): Promise<Tier3RawCacheEntry | undefined> => {
      try {
        const loaded = await loader();
        if (!loaded) return undefined;
        const entry: Tier3RawCacheEntry = {
          value: loaded.value,
          bytes: loaded.bytes,
          refs: state.waiters,
        };
        // Reservation was already counted inside `inFlightBytes`; transfer directly to `cachedBytes`.
        this.releaseInFlight(loaded.bytes);
        this.lru.set(key, entry);
        this.cachedBytes += loaded.bytes;
        this.recordPeak();
        return entry;
      } catch {
        return undefined;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    const entry = await state.promise;
    return entry ? this.makeLease<T>(entry) : undefined;
  }
}

interface Tier3CommitMeta {
  subject: string;
  isEvidence: boolean;
  files: string[];
}

function makeSubjectFilesKey(subject: string, sortedFiles: readonly string[]): string {
  return `${subject}\0${sortedFiles.join('\0')}`;
}

function parseNameOnlyLines(raw: string): string[] {
  const files: string[] = [];
  for (const line of raw.split('\n')) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (clean.length > 0) files.push(clean);
  }
  files.sort();
  return files;
}

async function readTier3CommitMetadata(
  repoPath: string,
  commits: readonly string[],
): Promise<Map<string, Tier3CommitMeta> | undefined> {
  if (commits.length === 0) return new Map();
  const timeoutMs = tier3TimeoutMsForTests ?? TIER3_TIMEOUT_MS;
  const maxBuffer = tier3MaxBufferBytesForTests ?? TIER3_MAX_BUFFER_BYTES;
  const endObserve = observeGitStart('log', ['--no-walk', '--no-renames', '--name-only']);
  try {
    const result = await execFileAsync(
      'git',
      [
        '-c', 'core.quotePath=false',
        'log',
        '--no-walk',
        '--no-renames',
        '--format=%x1e%H%x1f%s%x1d',
        '--name-only',
        ...commits,
      ],
      { cwd: repoPath, timeout: timeoutMs, maxBuffer, encoding: 'utf8' },
    );
    const meta = new Map<string, Tier3CommitMeta>();
    for (const record of result.stdout.split('\x1e')) {
      if (!record) continue;
      const filesSep = record.lastIndexOf('\x1d');
      if (filesSep < 0) return undefined;
      const header = record.slice(0, filesSep);
      const filesRaw = record.slice(filesSep + 1);
      const subjSep = header.indexOf('\x1f');
      if (subjSep < 0) return undefined;
      const sha = header.slice(0, subjSep).trim().toLowerCase();
      const subject = header.slice(subjSep + 1).trim();
      if (!sha) continue;
      meta.set(sha, {
        subject,
        isEvidence: subject.toLowerCase().startsWith(TASK_PAIR_EVIDENCE_COMMIT_PREFIX),
        files: parseNameOnlyLines(filesRaw),
      });
    }
    return meta;
  } catch {
    return undefined;
  } finally {
    endObserve();
  }
}

const DIFF_GIT_PREFIX = Buffer.from('diff --git ');
const INDEX_PREFIX = Buffer.from('index ');
const HUNK_PREFIX = Buffer.from('@@ ');
const BINARY_PATCH_PREFIX = Buffer.from('GIT binary patch');
const BINARY_DELTA_PREFIX = Buffer.from('delta ');
const NO_NEWLINE_PREFIX = Buffer.from('\\ No newline at end of file');
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/u;
const INDEX_HEADER_RE = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: [0-7]+)?$/u;
const ZERO_OID_RE = /^0+$/u;

interface BufferLineSlice {
  start: number;
  end: number;
  next: number;
}

interface ParsedTier3Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  body: Buffer;
}

interface ParsedTier3FileDiff {
  headerBytes: Buffer;
  oldOid?: string;
  newOid?: string;
  isBinary: boolean;
  isBinaryDelta: boolean;
  binaryBodyBytes?: Buffer;
  hunks: ParsedTier3Hunk[];
}

interface ParsedTier3CommitPatch {
  files: ParsedTier3FileDiff[];
}

function splitBufferLines(buf: Buffer): BufferLineSlice[] {
  const lines: BufferLineSlice[] = [];
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    if (nl < 0) {
      lines.push({ start, end: buf.length, next: buf.length });
      break;
    }
    lines.push({ start, end: nl, next: nl + 1 });
    start = nl + 1;
  }
  return lines;
}

function hasPrefix(buf: Buffer, start: number, end: number, prefix: Buffer): boolean {
  if (end - start < prefix.length) return false;
  return buf.subarray(start, start + prefix.length).equals(prefix);
}

function parseHunkHeader(line: Buffer): { oldStart: number; oldCount: number; newStart: number; newCount: number } | undefined {
  const text = line.toString('latin1');
  const match = HUNK_HEADER_RE.exec(text);
  if (!match) return undefined;
  const oldStart = Number.parseInt(match[1]!, 10);
  const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
  const newStart = Number.parseInt(match[3]!, 10);
  const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
  if (!Number.isSafeInteger(oldStart) || !Number.isSafeInteger(oldCount)
    || !Number.isSafeInteger(newStart) || !Number.isSafeInteger(newCount)) {
    return undefined;
  }
  return { oldStart, oldCount, newStart, newCount };
}

function parseTier3CommitPatch(rawDiff: Buffer): ParsedTier3CommitPatch | undefined {
  if (rawDiff.length === 0) return undefined;
  const lines = splitBufferLines(rawDiff);
  const files: ParsedTier3FileDiff[] = [];

  let current: {
    headerSlices: Buffer[];
    oldOid?: string;
    newOid?: string;
    isBinary: boolean;
    isBinaryDelta: boolean;
    binaryBodyStart?: number;
    binaryBodyBytes?: Buffer;
    hunks: ParsedTier3Hunk[];
    inHeader: boolean;
    inBinary: boolean;
  } | undefined;

  let activeHunk: {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    oldRem: number;
    newRem: number;
    bodyStart: number;
  } | undefined;

  const finalizeFile = (endOffset: number) => {
    if (!current) return;
    if (current.inBinary && current.binaryBodyStart !== undefined) {
      current.binaryBodyBytes = rawDiff.subarray(current.binaryBodyStart, endOffset);
      current.inBinary = false;
    }
    files.push({
      headerBytes: Buffer.concat(current.headerSlices),
      oldOid: current.oldOid,
      newOid: current.newOid,
      isBinary: current.isBinary,
      isBinaryDelta: current.isBinaryDelta,
      binaryBodyBytes: current.binaryBodyBytes,
      hunks: current.hunks,
    });
    current = undefined;
  };

  for (const { start, end, next } of lines) {
    if (activeHunk) {
      if (activeHunk.oldRem === 0 && activeHunk.newRem === 0) {
        if (hasPrefix(rawDiff, start, end, NO_NEWLINE_PREFIX)) {
          continue;
        }
        current!.hunks.push({
          oldStart: activeHunk.oldStart,
          oldCount: activeHunk.oldCount,
          newStart: activeHunk.newStart,
          newCount: activeHunk.newCount,
          body: rawDiff.subarray(activeHunk.bodyStart, start),
        });
        activeHunk = undefined;
      } else {
        const tag = start < end ? rawDiff[start] : -1;
        if (tag === 0x2d) activeHunk.oldRem -= 1;
        else if (tag === 0x2b) activeHunk.newRem -= 1;
        else if (tag === 0x20) {
          activeHunk.oldRem -= 1;
          activeHunk.newRem -= 1;
        } else if (tag === 0x5c) {
          // `\ No newline at end of file` does not consume hunk line counts.
        } else {
          return undefined;
        }
        if (activeHunk.oldRem < 0 || activeHunk.newRem < 0) return undefined;
        continue;
      }
    }

    if (current?.inBinary) {
      if (hasPrefix(rawDiff, start, end, DIFF_GIT_PREFIX)) {
        finalizeFile(start);
      } else {
        if (hasPrefix(rawDiff, start, end, BINARY_DELTA_PREFIX)) {
          current.isBinaryDelta = true;
        }
        continue;
      }
    }

    if (hasPrefix(rawDiff, start, end, DIFF_GIT_PREFIX)) {
      finalizeFile(start);
      current = {
        headerSlices: [rawDiff.subarray(start, next)],
        isBinary: false,
        isBinaryDelta: false,
        hunks: [],
        inHeader: true,
        inBinary: false,
      };
      continue;
    }

    if (!current) return undefined;

    if (hasPrefix(rawDiff, start, end, BINARY_PATCH_PREFIX)) {
      current.inHeader = false;
      current.inBinary = true;
      current.isBinary = true;
      current.binaryBodyStart = start;
      continue;
    }

    if (hasPrefix(rawDiff, start, end, HUNK_PREFIX)) {
      const header = parseHunkHeader(rawDiff.subarray(start, end));
      if (!header) return undefined;
      current.inHeader = false;
      activeHunk = {
        ...header,
        oldRem: header.oldCount,
        newRem: header.newCount,
        bodyStart: next,
      };
      continue;
    }

    if (current.inHeader) {
      if (hasPrefix(rawDiff, start, end, INDEX_PREFIX)) {
        const match = INDEX_HEADER_RE.exec(rawDiff.subarray(start, end).toString('latin1'));
        if (match) {
          current.oldOid = match[1]!.toLowerCase();
          current.newOid = match[2]!.toLowerCase();
          continue;
        }
      }
      current.headerSlices.push(rawDiff.subarray(start, next));
      continue;
    }

    return undefined;
  }

  if (activeHunk) {
    if (activeHunk.oldRem !== 0 || activeHunk.newRem !== 0) return undefined;
    current!.hunks.push({
      oldStart: activeHunk.oldStart,
      oldCount: activeHunk.oldCount,
      newStart: activeHunk.newStart,
      newCount: activeHunk.newCount,
      body: rawDiff.subarray(activeHunk.bodyStart, rawDiff.length),
    });
  }
  finalizeFile(rawDiff.length);
  return files.length > 0 ? { files } : undefined;
}

function normalizeRawBuffer(chunks: Buffer[], totalBytes: number): Buffer {
  if (totalBytes <= 0 || chunks.length === 0) return Buffer.alloc(0);
  if (chunks.length === 1) {
    const only = chunks[0]!;
    // Trim oversized stream slab allocations so retained slices match accounted byteLength.
    return only.byteLength >= 4096 && only.buffer.byteLength > only.byteLength
      ? Buffer.from(only)
      : only;
  }
  const merged = Buffer.concat(chunks, totalBytes);
  chunks.length = 0;
  return merged;
}

function execGitBuffer(
  repoPath: string,
  args: readonly string[],
  observeSubcommand: string,
  observeArgs: readonly string[],
  rawCache: Tier3RawByteCache,
): Promise<{ raw: Buffer; reservedBytes: number } | undefined> {
  const timeoutMs = tier3TimeoutMsForTests ?? TIER3_TIMEOUT_MS;
  const maxBuffer = Math.min(tier3MaxBufferBytesForTests ?? TIER3_MAX_BUFFER_BYTES, rawCache.limitBytes);
  return new Promise((resolvePromise) => {
    const endObserve = observeGitStart(observeSubcommand, observeArgs);
    const child = spawn('git', ['-C', repoPath, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    let settled = false;
    let totalBytes = 0;
    let reservedBytes = 0;
    const chunks: Buffer[] = [];
    const killChild = () => {
      try { if (!child.killed && child.exitCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    const onStdoutError = () => { /* ignore errors after destroying stdout on abort */ };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBuffer) {
        if (totalBytes > rawCache.limitBytes) rawCache.recordBudgetRejection();
        finish(undefined);
        return;
      }
      if (!rawCache.reserveInFlight(buf.byteLength)) {
        finish(undefined);
        return;
      }
      reservedBytes += buf.byteLength;
      chunks.push(buf);
    };
    const onError = () => {
      if (settled) return;
      finish(undefined);
    };
    const onClose = (code: number | null) => {
      if (settled) return;
      if (code !== 0) {
        finish(undefined);
        return;
      }
      const raw = normalizeRawBuffer(chunks, totalBytes);
      finish({ raw, reservedBytes });
    };
    const finish = (result: { raw: Buffer; reservedBytes: number } | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('error', onError);
      child.off('close', onClose);
      if (!result) {
        killChild();
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        if (reservedBytes > 0) {
          rawCache.releaseInFlight(reservedBytes);
          reservedBytes = 0;
        }
      }
      chunks.length = 0;
      endObserve();
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();
    if (!child.stdout) {
      finish(undefined);
      return;
    }
    child.stdout.on('error', onStdoutError);
    child.stdout.on('data', onData);
    child.on('error', onError);
    child.on('close', onClose);
  });
}

async function readParsedTier3CommitPatch(
  repoPath: string,
  sha: string,
  rawCache: Tier3RawByteCache,
): Promise<Tier3RawLease<ParsedTier3CommitPatch> | undefined> {
  const key = `p:${sha.toLowerCase()}`;
  const observeArgs = ['--no-commit-id', '--root', '-p', '--unified=0', '--binary', '--full-index', '--no-renames'];
  return rawCache.getOrLoad(key, async () => {
    const res = await execGitBuffer(
      repoPath,
      [
        '-c', 'core.quotePath=false',
        'diff-tree',
        '--no-commit-id',
        '--root',
        '-p',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--binary',
        '--full-index',
        '--unified=0',
        sha,
      ],
      'diff-tree',
      observeArgs,
      rawCache,
    );
    if (!res) return undefined;
    try {
      const parsed = parseTier3CommitPatch(res.raw);
      if (!parsed) {
        rawCache.releaseInFlight(res.reservedBytes);
        return undefined;
      }
      return { value: parsed, bytes: res.reservedBytes };
    } catch (error) {
      rawCache.releaseInFlight(res.reservedBytes);
      throw error;
    }
  });
}

async function readParentBlobDiffHunks(
  repoPath: string,
  pOldOid: string,
  bOldOid: string,
  rawCache: Tier3RawByteCache,
): Promise<Tier3RawLease<ParsedTier3Hunk[]> | undefined> {
  const key = `d:${pOldOid.toLowerCase()}\0${bOldOid.toLowerCase()}`;
  return rawCache.getOrLoad(key, async () => {
    const res = await execGitBuffer(
      repoPath,
      [
        '-c', 'core.quotePath=false',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--no-renames',
        '--unified=0',
        pOldOid,
        bOldOid,
      ],
      'diff',
      ['--unified=0', pOldOid, bOldOid],
      rawCache,
    );
    if (!res) return undefined;
    try {
      const parsed = parseTier3CommitPatch(res.raw);
      if (!parsed || parsed.files.length !== 1) {
        rawCache.releaseInFlight(res.reservedBytes);
        return undefined;
      }
      const file = parsed.files[0]!;
      if (file.isBinary || file.hunks.length === 0) {
        rawCache.releaseInFlight(res.reservedBytes);
        return undefined;
      }
      return { value: file.hunks, bytes: res.reservedBytes };
    } catch (error) {
      rawCache.releaseInFlight(res.reservedBytes);
      throw error;
    }
  });
}

async function readBlobLinesRaw(
  repoPath: string,
  oid: string,
  rawCache: Tier3RawByteCache,
): Promise<Tier3RawLease<Buffer[]> | undefined> {
  const key = `b:${oid.toLowerCase()}`;
  return rawCache.getOrLoad(key, async () => {
    const res = await execGitBuffer(
      repoPath,
      ['cat-file', 'blob', oid],
      'cat-file',
      ['blob', oid],
      rawCache,
    );
    if (!res) return undefined;
    try {
      const lines = splitBufferLines(res.raw).map(({ start, next }) => res.raw.subarray(start, next));
      return { value: lines, bytes: res.reservedBytes };
    } catch (error) {
      rawCache.releaseInFlight(res.reservedBytes);
      throw error;
    }
  });
}

function extractAddedHunkLinesRaw(body: Buffer): Buffer[] | undefined {
  const out: Buffer[] = [];
  for (const { start, end, next } of splitBufferLines(body)) {
    if (hasPrefix(body, start, end, NO_NEWLINE_PREFIX)) {
      if (out.length === 0) return undefined;
      const last = out[out.length - 1]!;
      if (last.length > 0 && last[last.length - 1] === 0x0a) {
        out[out.length - 1] = last.subarray(0, last.length - 1);
      }
      continue;
    }
    if (start < end && body[start] === 0x2b) {
      out.push(body.subarray(start + 1, next));
    }
  }
  return out;
}

function canPureDiffHunkSlideToAmbiguate(
  hunk: ParsedTier3Hunk,
  diffHunk: ParsedTier3Hunk,
  pLines: readonly Buffer[],
): boolean {
  if (diffHunk.oldCount === 0 && diffHunk.newCount > 0) {
    const insLines = extractAddedHunkLinesRaw(diffHunk.body);
    if (!insLines || insLines.length !== diffHunk.newCount) return true;
    const k = insLines.length;
    let lo = diffHunk.oldStart;
    let hi = diffHunk.oldStart;
    const rotDown = [...insLines];
    while (hi < pLines.length && pLines[hi]!.equals(rotDown[0]!)) {
      rotDown.push(rotDown.shift()!);
      hi += 1;
    }
    const rotUp = [...insLines];
    while (lo > 0 && pLines[lo - 1]!.equals(rotUp[k - 1]!)) {
      rotUp.unshift(rotUp.pop()!);
      lo -= 1;
    }
    if (hunk.oldCount === 0) {
      return !(hi < hunk.oldStart || lo > hunk.oldStart);
    }
    const s = hunk.oldStart;
    const e = hunk.oldStart + hunk.oldCount - 1;
    return !(hi < s || lo >= e);
  }
  if (diffHunk.newCount === 0 && diffHunk.oldCount > 0) {
    const k = diffHunk.oldCount;
    let lo = diffHunk.oldStart;
    let hi = diffHunk.oldStart;
    while (hi + k - 1 < pLines.length && pLines[hi - 1]!.equals(pLines[hi + k - 1]!)) {
      hi += 1;
    }
    while (lo > 1 && pLines[lo - 2]!.equals(pLines[lo + k - 2]!)) {
      lo -= 1;
    }
    if (hunk.oldCount === 0) {
      return !(hi + k - 1 < hunk.oldStart || lo > hunk.oldStart + 1);
    }
    const s = hunk.oldStart;
    const e = hunk.oldStart + hunk.oldCount - 1;
    return !(hi + k - 1 < s || lo > e);
  }
  return false;
}

async function areTier3FileDiffsEquivalent(
  repoPath: string,
  pFile: ParsedTier3FileDiff,
  bFile: ParsedTier3FileDiff,
  rawCache: Tier3RawByteCache,
): Promise<boolean> {
  if (!pFile.headerBytes.equals(bFile.headerBytes)) return false;
  if (pFile.isBinary !== bFile.isBinary) return false;
  if (pFile.isBinary) {
    if (!pFile.binaryBodyBytes || !bFile.binaryBodyBytes) return false;
    if (!pFile.binaryBodyBytes.equals(bFile.binaryBodyBytes)) return false;
    if (pFile.isBinaryDelta || bFile.isBinaryDelta) {
      return pFile.oldOid !== undefined && pFile.oldOid === bFile.oldOid
        && pFile.newOid !== undefined && pFile.newOid === bFile.newOid;
    }
    return true;
  }
  if (pFile.hunks.length !== bFile.hunks.length) return false;
  for (let i = 0; i < pFile.hunks.length; i += 1) {
    const ph = pFile.hunks[i]!;
    const bh = bFile.hunks[i]!;
    if (ph.oldCount !== bh.oldCount || ph.newCount !== bh.newCount) return false;
    if (!ph.body.equals(bh.body)) return false;
  }
  if (pFile.hunks.length === 0) return true;

  if (!pFile.oldOid || !bFile.oldOid) return false;
  const pCreated = ZERO_OID_RE.test(pFile.oldOid);
  const bCreated = ZERO_OID_RE.test(bFile.oldOid);
  const pDeleted = pFile.newOid !== undefined && ZERO_OID_RE.test(pFile.newOid);
  const bDeleted = bFile.newOid !== undefined && ZERO_OID_RE.test(bFile.newOid);
  if (pCreated !== bCreated || pDeleted !== bDeleted) return false;

  // Identical parent blob (or create/delete): exact coordinates must match without spawning git diff.
  if (pCreated || pDeleted || pFile.oldOid === bFile.oldOid) {
    for (let i = 0; i < pFile.hunks.length; i += 1) {
      const ph = pFile.hunks[i]!;
      const bh = bFile.hunks[i]!;
      if (ph.oldStart !== bh.oldStart || ph.newStart !== bh.newStart) return false;
    }
    return true;
  }

  const parentLease = await readParentBlobDiffHunks(repoPath, pFile.oldOid, bFile.oldOid, rawCache);
  if (!parentLease) return false;
  const parentHunks = parentLease.value;

  const hasPureInsertOrDelete = parentHunks.some(
    (d) => (d.oldCount === 0 && d.newCount > 0) || (d.newCount === 0 && d.oldCount > 0),
  );
  let pLinesLease: Tier3RawLease<Buffer[]> | undefined;
  const eofAppendedParentHunks = new Set<ParsedTier3Hunk>();

  try {
    for (let i = 0; i < pFile.hunks.length; i += 1) {
      const ph = pFile.hunks[i]!;
      const bh = bFile.hunks[i]!;
      let delta = 0;
      for (const d of parentHunks) {
        if (ph.oldCount > 0) {
          const rangeStart = ph.oldStart;
          const rangeEnd = ph.oldStart + ph.oldCount - 1;
          if (d.oldCount > 0) {
            const dEnd = d.oldStart + d.oldCount - 1;
            if (dEnd < rangeStart) {
              delta += d.newCount - d.oldCount;
            } else if (d.oldStart > rangeEnd) {
              // strictly after
            } else {
              return false;
            }
          } else {
            if (d.oldStart < rangeStart) {
              delta += d.newCount;
            } else if (d.oldStart >= rangeEnd) {
              // strictly after
            } else {
              return false;
            }
          }
        } else {
          const pos = ph.oldStart;
          if (d.oldCount > 0) {
            const dEnd = d.oldStart + d.oldCount - 1;
            if (dEnd < pos) {
              delta += d.newCount - d.oldCount;
            } else if (d.oldStart > pos + 1) {
              // strictly after
            } else {
              return false;
            }
          } else {
            if (d.oldStart < pos) {
              delta += d.newCount;
            } else if (d.oldStart === pos) {
              // Concurrent pure EOF appends: allow only when both hunks are pure insertions
              // strictly at the original file EOF and the final coordinates still match exactly.
              if (ph.newCount > 0 && d.newCount > 0) {
                if (!pLinesLease) {
                  pLinesLease = await readBlobLinesRaw(repoPath, pFile.oldOid, rawCache);
                  if (!pLinesLease) return false;
                }
                if (pos === pLinesLease.value.length) {
                  delta += d.newCount;
                  eofAppendedParentHunks.add(d);
                  continue;
                }
              }
              return false;
            }
          }
        }
      }
      if (ph.oldStart + delta !== bh.oldStart || ph.newStart + delta !== bh.newStart) {
        return false;
      }
      if (hasPureInsertOrDelete) {
        if (!pLinesLease) {
          pLinesLease = await readBlobLinesRaw(repoPath, pFile.oldOid, rawCache);
          if (!pLinesLease) return false;
        }
        for (const d of parentHunks) {
          if (eofAppendedParentHunks.has(d)) continue;
          if (canPureDiffHunkSlideToAmbiguate(ph, d, pLinesLease.value)) return false;
        }
      }
    }
    return true;
  } finally {
    pLinesLease?.release();
    parentLease.release();
  }
}

async function areTier3CommitPatchesEquivalent(
  repoPath: string,
  pairPatch: ParsedTier3CommitPatch,
  branchPatch: ParsedTier3CommitPatch,
  rawCache: Tier3RawByteCache,
): Promise<boolean> {
  if (pairPatch.files.length !== branchPatch.files.length) return false;
  for (let i = 0; i < pairPatch.files.length; i += 1) {
    if (!(await areTier3FileDiffsEquivalent(repoPath, pairPatch.files[i]!, branchPatch.files[i]!, rawCache))) {
      return false;
    }
  }
  return true;
}

async function isCommitAncestorOfTip(
  repoPath: string,
  sha: string,
  tip: string,
  commonDir: string,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<boolean> {
  const lowerSha = sha.toLowerCase();
  const lowerTip = tip.toLowerCase();
  if (lowerSha === lowerTip) return true;
  const key = `${commonDir}\0${lowerSha}\0${lowerTip}`;
  if (cache?.tier3AncestorByPair.has(key)) {
    return (await cache.tier3AncestorByPair.get(key)) === true;
  }
  const promise = runGit(repoPath, ['merge-base', '--is-ancestor', lowerSha, lowerTip]).then((res) => res.ok);
  if (cache) cache.tier3AncestorByPair.set(key, promise);
  return promise;
}

async function filterEvidenceOnlyCommits(
  repoPath: string,
  remaining: string[],
): Promise<string[]> {
  if (remaining.length === 0) return [];
  const commitMeta = await readTier3CommitMetadata(repoPath, remaining);
  if (!commitMeta) return remaining;
  return remaining.filter((hash) => commitMeta.get(hash.toLowerCase())?.isEvidence !== true);
}

function streamTier3BranchIndex(
  repoPath: string,
  snapshotTips: readonly string[],
  anchor: string | undefined,
): Promise<Tier3BranchIndex | undefined> {
  if (snapshotTips.length === 0) {
    return Promise.resolve({ subjectFilesKeyToShas: new Map(), pickedFromEntries: [] });
  }
  const maxCommits = tier3MaxCommitsForTests ?? TIER3_MAX_RANGE_COMMITS;
  const maxBuffer = tier3MaxBufferBytesForTests ?? TIER3_MAX_BUFFER_BYTES;
  const timeoutMs = tier3TimeoutMsForTests ?? TIER3_TIMEOUT_MS;
  return new Promise((resolvePromise) => {
    const args = [
      '-c', 'core.quotePath=false',
      'log',
      '--stdin',
      '--no-merges',
      '--no-renames',
      // Request one extra record so hitting the limit is detected deterministically and fails safe.
      `--max-count=${maxCommits + 1}`,
      '--format=%x1e%H%x1f%s%x1f%b%x1d',
      '--name-only',
    ];
    const stdinLines = [...snapshotTips, ...(anchor ? [`^${anchor}`] : [])];
    const stdinInput = `${stdinLines.join('\n')}\n`;
    const endObserve = observeGitStart('log', args, stdinInput);
    const child = spawn('git', ['-C', repoPath, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const killChild = () => {
      try { if (!child.killed && child.exitCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    const onStdoutError = () => { /* ignore errors after destroying stdout on abort */ };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBuffer) {
        finish(undefined);
        return;
      }
      chunks.push(buf);
    };
    const onError = () => {
      if (settled) return;
      finish(undefined);
    };
    const onClose = (code: number | null) => {
      if (settled) return;
      if (code !== 0) {
        finish(undefined);
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf8');
      const subjectFilesKeyToShas = new Map<string, string[]>();
      const pickedFromEntries: Array<{ src: string; sha: string }> = [];
      let recordCount = 0;
      for (const record of stdout.split('\x1e')) {
        if (!record) continue;
        recordCount += 1;
        if (recordCount > maxCommits) {
          // Branch history exceeded `--max-count`: treat index as truncated and fail safe.
          finish(undefined);
          return;
        }
        const filesSep = record.lastIndexOf('\x1d');
        if (filesSep < 0) {
          finish(undefined);
          return;
        }
        const header = record.slice(0, filesSep);
        const filesRaw = record.slice(filesSep + 1);
        const shaSep = header.indexOf('\x1f');
        if (shaSep < 0) {
          finish(undefined);
          return;
        }
        const branchSha = header.slice(0, shaSep).trim().toLowerCase();
        const rest = header.slice(shaSep + 1);
        const bodySep = rest.indexOf('\x1f');
        if (bodySep < 0 || !branchSha) {
          finish(undefined);
          return;
        }
        const subject = rest.slice(0, bodySep).trim();
        const body = rest.slice(bodySep + 1);
        for (const match of body.matchAll(TASK_PAIR_CHERRY_PICK_FROM_RE)) {
          const src = match[1]!.toLowerCase();
          if (src.length >= 7) pickedFromEntries.push({ src, sha: branchSha });
        }
        if (subject.length > 0) {
          const files = parseNameOnlyLines(filesRaw);
          if (files.length > 0) {
            const key = makeSubjectFilesKey(subject, files);
            const list = subjectFilesKeyToShas.get(key);
            if (list) list.push(branchSha);
            else subjectFilesKeyToShas.set(key, [branchSha]);
          }
        }
      }
      finish({ subjectFilesKeyToShas, pickedFromEntries });
    };
    const finish = (result: Tier3BranchIndex | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('error', onError);
      child.off('close', onClose);
      if (!result) {
        killChild();
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stdin?.destroy(); } catch { /* ignore */ }
      }
      chunks.length = 0;
      endObserve();
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();
    if (!child.stdout || !child.stdin) {
      finish(undefined);
      return;
    }
    child.stdin.on('error', () => { /* ignore EPIPE if child exits early */ });
    child.stdin.end(stdinInput);
    child.stdout.on('error', onStdoutError);
    child.stdout.on('data', onData);
    child.on('error', onError);
    child.on('close', onClose);
  });
}

async function getTier3BranchIndex(
  repoPath: string,
  integrationRefs: readonly TaskPairBranchRef[],
  anchorRevision: string | undefined,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<Tier3BranchIndex | undefined> {
  const snapshotTips = [...new Set(integrationRefs.map((entry) => entry.tip))];
  if (snapshotTips.length === 0) {
    return { subjectFilesKeyToShas: new Map(), pickedFromEntries: [] };
  }
  if (!cache) return streamTier3BranchIndex(repoPath, snapshotTips, anchorRevision);

  const commonDir = await resolveGitCommonDir(repoPath, cache);
  const tipsDigest = computeBranchRefsDigest(integrationRefs);
  const cacheKey = `${commonDir}\0${tipsDigest}`;
  const getLocalTier3 = (anchorRev: string): Promise<Tier3BranchIndex | undefined> => {
    const localKey = `${cacheKey}\0${anchorRev}`;
    let promise = cache.tier3IndexByCommonDirTipsAnchor.get(localKey);
    if (!promise) {
      promise = streamTier3BranchIndex(repoPath, snapshotTips, anchorRev).then((res) => {
        if (res === undefined) {
          let failed = cache.failedTier3AnchorsByKey.get(cacheKey);
          if (!failed) { failed = new Set(); cache.failedTier3AnchorsByKey.set(cacheKey, failed); }
          failed.add(anchorRev);
        }
        return res;
      });
      cache.tier3IndexByCommonDirTipsAnchor.set(localKey, promise);
    }
    return promise;
  };
  const runSerialized = async (): Promise<Tier3BranchIndex | undefined> => {
    const failedAnchors = cache.failedTier3AnchorsByKey.get(cacheKey);
    const existing = cache.tier3IndexByCommonDirTips.get(cacheKey);
    if (existing) {
      const existingResult = await existing.index;
      if (existingResult !== undefined) {
        if (existing.anchor === undefined) return existingResult;
        if (anchorRevision) {
          const isAncestor = await runGit(repoPath, ['merge-base', '--is-ancestor', existing.anchor, anchorRevision]);
          if (isAncestor.ok) return existingResult;
        }
      } else if (existing.anchor === anchorRevision) {
        return undefined;
      } else if (anchorRevision !== undefined) {
        return getLocalTier3(anchorRevision);
      }
    }
    const seededBases: string[] = [];
    if (anchorRevision) seededBases.push(anchorRevision);
    if (existing?.anchor) seededBases.push(existing.anchor);
    const registeredBases = await Promise.all(
      cache.registeredWorktrees.map(async (item) => (
        (await resolveGitCommonDir(item.worktreePath, cache)) === commonDir ? item.baseRevision : undefined
      )),
    );
    for (const base of registeredBases) {
      if (base) seededBases.push(base);
    }
    const anchor = anchorRevision === undefined
      ? undefined
      : await resolveCommonAnchor(repoPath, seededBases);
    const anchorToken = anchor ?? '__none__';
    if (failedAnchors?.has(anchorToken)) {
      if (anchor !== anchorRevision && anchorRevision !== undefined) {
        return getLocalTier3(anchorRevision);
      }
      return undefined;
    }
    const resolved = await streamTier3BranchIndex(repoPath, snapshotTips, anchor);
    if (resolved !== undefined) {
      cache.tier3IndexByCommonDirTips.set(cacheKey, { anchor, index: Promise.resolve(resolved) });
      return resolved;
    }
    // Remember this overflowing pooled anchor for the entire batch so subsequent
    // worktrees skip the failing scan immediately and fall back to their own anchor.
    let failed = cache.failedTier3AnchorsByKey.get(cacheKey);
    if (!failed) { failed = new Set(); cache.failedTier3AnchorsByKey.set(cacheKey, failed); }
    failed.add(anchorToken);
    if (anchor !== anchorRevision && anchorRevision !== undefined) {
      return getLocalTier3(anchorRevision);
    }
    return undefined;
  };
  const tail = cache.tier3IndexBuildTailByCommonDirTips.get(cacheKey) ?? Promise.resolve();
  const next = tail.then(runSerialized);
  cache.tier3IndexBuildTailByCommonDirTips.set(cacheKey, next.then(() => undefined, () => undefined));
  return next;
}

async function matchTier3AgainstRefs(
  repoPath: string,
  nonEvidenceAll: readonly string[],
  startingBest: string[],
  commitMeta: ReadonlyMap<string, Tier3CommitMeta>,
  targetRefs: readonly TaskPairBranchRef[],
  branchIndex: Tier3BranchIndex,
  tier2UniqueByTip: Map<string, Set<string>>,
  headSha: string,
  commonDir: string,
  rawCache: Tier3RawByteCache,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<{ best: string[]; failed: boolean }> {
  let currentBest = startingBest;
  const targetRefSet = new Set(targetRefs.map((entry) => entry.ref));
  const coveredRefsByCommit = new Map<string, Set<string>>();
  const candidateRefNames = new Set<string>();
  const refsByName = new Map<string, TaskPairBranchRef[]>();
  for (const entry of targetRefs) {
    const list = refsByName.get(entry.ref);
    if (list) list.push(entry);
    else refsByName.set(entry.ref, [entry]);
  }

  for (const hash of nonEvidenceAll) {
    const lowerHash = hash.toLowerCase();
    const meta = commitMeta.get(lowerHash);
    if (!meta) continue;
    const matchedBranchShas = new Set<string>();
    for (const entry of branchIndex.pickedFromEntries) {
      if (entry.src.length >= 7 && (lowerHash.startsWith(entry.src) || entry.src.startsWith(lowerHash))) {
        matchedBranchShas.add(entry.sha);
      }
    }
    if (meta.subject.length > 0 && meta.files.length > 0) {
      const shas = branchIndex.subjectFilesKeyToShas.get(makeSubjectFilesKey(meta.subject, meta.files));
      if (shas && shas.length > 0) {
        const unverifiedShas = shas.filter((sha) => !matchedBranchShas.has(sha));
        if (unverifiedShas.length > 0) {
          const pairLease = await readParsedTier3CommitPatch(repoPath, hash, rawCache);
          if (pairLease) {
            try {
              for (const sha of unverifiedShas) {
                const branchLease = await readParsedTier3CommitPatch(repoPath, sha, rawCache);
                if (!branchLease) continue;
                try {
                  if (await areTier3CommitPatchesEquivalent(repoPath, pairLease.value, branchLease.value, rawCache)) {
                    matchedBranchShas.add(sha);
                  }
                } finally {
                  branchLease.release();
                }
              }
            } finally {
              pairLease.release();
            }
          }
        }
      }
    }
    if (matchedBranchShas.size === 0) continue;
    const containing = await listBranchesContainingAnyCommit(repoPath, [...matchedBranchShas], cache);
    if (!containing) return { best: startingBest, failed: true };
    const validRefs = new Set<string>();
    for (const ref of containing) {
      if (!targetRefSet.has(ref)) continue;
      // Verify against the immutable snapshot tip SHA captured in `targetRefs` (not live ref state)
      // so a branch moving mid-scan can never splice Tier-2 and Tier-3 coverage from two different tips.
      const snapshotEntries = refsByName.get(ref) ?? [];
      let containedInSnapshot = false;
      for (const snap of snapshotEntries) {
        for (const matchedSha of matchedBranchShas) {
          if (await isCommitAncestorOfTip(repoPath, matchedSha, snap.tip, commonDir, cache)) {
            containedInSnapshot = true;
            break;
          }
        }
        if (containedInSnapshot) break;
      }
      if (containedInSnapshot) {
        validRefs.add(ref);
        candidateRefNames.add(ref);
      }
    }
    if (validRefs.size > 0) coveredRefsByCommit.set(hash, validRefs);
  }

  if (candidateRefNames.size === 0) return { best: currentBest, failed: false };

  // Evaluate single-branch coverage per non-ephemeral ref tip (never union matches across unrelated branches).
  const candidateRefs = dedupeBranchRefsByTip(targetRefs.filter((entry) => candidateRefNames.has(entry.ref)));
  for (const entry of [...candidateRefs.primaryRefs, ...candidateRefs.remainingRefs]) {
    const uncoveredByTier3 = nonEvidenceAll.filter((hash) => !coveredRefsByCommit.get(hash)?.has(entry.ref));
    if (uncoveredByTier3.length === 0) return { best: [], failed: false };
    let uniqueSet = tier2UniqueByTip.get(entry.tip);
    if (!uniqueSet) {
      const cherry = await CHERRY_SEMAPHORE.run(() => runGit(repoPath, ['cherry', entry.tip, headSha]));
      if (!cherry.ok) continue;
      uniqueSet = parseGitCherryUnique(cherry.stdout);
      tier2UniqueByTip.set(entry.tip, uniqueSet);
    }
    const stillMissing = uncoveredByTier3.filter((hash) => uniqueSet!.has(hash));
    if (stillMissing.length === 0) return { best: [], failed: false };
    if (stillMissing.length < currentBest.length) currentBest = stillMissing;
  }

  return { best: currentBest, failed: false };
}

async function filterTier3IntegratedCommits(
  repoPath: string,
  pairCommits: readonly string[],
  best: string[],
  integrationRefs: readonly TaskPairBranchRef[],
  tier2UniqueByTip: Map<string, Set<string>>,
  baseSha: string,
  headSha: string,
  topPrimaryTip: string | undefined,
  precomputedAnchor: string | undefined,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<string[]> {
  if (best.length === 0 || integrationRefs.length === 0) return best;
  const allToRead = [...new Set([...pairCommits, ...best])];
  const commitMeta = await readTier3CommitMetadata(repoPath, allToRead);
  if (!commitMeta) return best;

  const isEvidenceHash = (hash: string) => commitMeta.get(hash.toLowerCase())?.isEvidence === true;
  const nonEvidenceAll = pairCommits.filter((hash) => !isEvidenceHash(hash));
  if (nonEvidenceAll.length === 0) return [];
  let currentBest = best.filter((hash) => !isEvidenceHash(hash));
  if (currentBest.length === 0) return [];

  const anchor = precomputedAnchor !== undefined
    ? precomputedAnchor
    : await resolveEffectivePatchAnchor(repoPath, baseSha, headSha, topPrimaryTip);
  const commonDir = await resolveGitCommonDir(repoPath, cache);
  const rawCache = cache?.tier3RawCache ?? new Tier3RawByteCache();

  // Stage 1: scan primary integration refs first so unrelated stale branches pushing the combined
  // commit count past TIER3_MAX_RANGE_COMMITS cannot poison matches already present on origin/dev.
  const primaryRefNameSet = new Set<string>(PRIMARY_TASK_PAIR_INTEGRATION_REFS);
  const primaryRefs = integrationRefs.filter((entry) => primaryRefNameSet.has(entry.ref));
  const hasNonPrimaryRefs = primaryRefs.length < integrationRefs.length;

  const tryMatchRefs = async (
    targetRefs: readonly TaskPairBranchRef[],
  ): Promise<{ matched: boolean; best: string[]; failed: boolean }> => {
    const index = await getTier3BranchIndex(repoPath, targetRefs, anchor, cache);
    if (!index) return { matched: false, best: currentBest, failed: true };
    const result = await matchTier3AgainstRefs(
      repoPath,
      nonEvidenceAll,
      currentBest,
      commitMeta,
      targetRefs,
      index,
      tier2UniqueByTip,
      headSha,
      commonDir,
      rawCache,
      cache,
    );
    return { matched: true, best: result.best, failed: result.failed };
  };

  let primarySucceeded = false;
  if (primaryRefs.length > 0) {
    const grouped = await tryMatchRefs(primaryRefs);
    if (grouped.matched) {
      if (grouped.failed) return best;
      if (grouped.best.length === 0) return [];
      currentBest = grouped.best;
      primarySucceeded = true;
    } else {
      // Grouped primary scan truncated/failed (e.g. stale local `dev` + healthy `origin/dev`).
      // Retry each unique primary tip individually in PRIMARY_TASK_PAIR_INTEGRATION_REFS order
      // so one stale primary branch cannot poison another healthy primary ref.
      const primaryByRef = new Map<string, TaskPairBranchRef>();
      for (const entry of primaryRefs) {
        if (!primaryByRef.has(entry.ref)) primaryByRef.set(entry.ref, entry);
      }
      const seenPrimaryTips = new Set<string>();
      for (const name of PRIMARY_TASK_PAIR_INTEGRATION_REFS) {
        const entry = primaryByRef.get(name);
        if (!entry || seenPrimaryTips.has(entry.tip)) continue;
        seenPrimaryTips.add(entry.tip);
        const sameTipPrimaryRefs = primaryRefs.filter((ref) => ref.tip === entry.tip);
        const single = await tryMatchRefs(sameTipPrimaryRefs);
        if (!single.matched) continue;
        if (single.failed) return best;
        if (single.best.length === 0) return [];
        if (single.best.length < currentBest.length) currentBest = single.best;
        primarySucceeded = true;
      }
    }
  }

  // Stage 2: fall back to ALL non-ephemeral integrationRefs (preserving every ref name and
  // snapshot tip, including non-primary aliases sharing a tip with a primary ref) only if
  // Stage 1 did not cover every non-evidence commit.
  if (!hasNonPrimaryRefs) return primarySucceeded ? currentBest : best;
  const fallback = await tryMatchRefs(integrationRefs);
  if (!fallback.matched || fallback.failed) return primarySucceeded ? currentBest : best;
  return fallback.best;
}

class TaskPairBranchPatchCacheImpl implements TaskPairBranchPatchCache {
  readonly commonDirPromises = new Map<string, Promise<string | undefined>>();
  readonly branchRefsByCommonDir = new Map<string, Promise<TaskPairBranchRefListing | undefined>>();
  readonly worktreeBlocksByCommonDir = new Map<string, Promise<Map<string, string> | undefined>>();
  readonly containsRefsByCommonDirKey = new Map<string, Promise<Set<string> | undefined>>();
  readonly patchIndexByCommonDir = new Map<string, CommonDirPatchIndex>();
  readonly patchIndexByCommonDirAnchor = new Map<string, Promise<Map<string, string[]> | undefined>>();
  readonly failedPatchAnchorsByCommonDir = new Map<string, Set<string>>();
  readonly patchIndexBuildTailByCommonDir = new Map<string, Promise<void>>();
  readonly tier3IndexByCommonDirTips = new Map<string, CommonDirTier3Index>();
  readonly tier3IndexByCommonDirTipsAnchor = new Map<string, Promise<Tier3BranchIndex | undefined>>();
  readonly failedTier3AnchorsByKey = new Map<string, Set<string>>();
  readonly tier3IndexBuildTailByCommonDirTips = new Map<string, Promise<void>>();
  readonly tier3RawCache = new Tier3RawByteCache();
  readonly tier3AncestorByPair = new Map<string, Promise<boolean>>();
  readonly registeredWorktrees: Array<{ worktreePath: string; baseRevision: string }> = [];

  registerWorktreeBase(worktreePath: string, baseRevision: string): void {
    if (!worktreePath || !baseRevision) return;
    this.registeredWorktrees.push({ worktreePath, baseRevision });
  }
}

/** Create a sweep-scoped cache sharing branch ref enumerations and patch-id scans per git commonDir. */
export function createTaskPairBranchPatchCache(): TaskPairBranchPatchCache {
  return new TaskPairBranchPatchCacheImpl();
}

function parseGitCherryUnique(stdout: string): Set<string> {
  return new Set(stdout.split(/\r?\n/u).flatMap((line) => {
    const match = /^\+\s+([0-9a-f]{40,64})$/u.exec(line.trim());
    return match ? [match[1]!] : [];
  }));
}

async function resolveGitCommonDir(repoPath: string, cache?: TaskPairBranchPatchCacheImpl): Promise<string> {
  if (!cache) {
    const out = await runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return out.ok && out.stdout.trim() ? out.stdout.trim() : repoPath;
  }
  let promise = cache.commonDirPromises.get(repoPath);
  if (!promise) {
    promise = runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      .then((out) => (out.ok && out.stdout.trim() ? out.stdout.trim() : repoPath));
    cache.commonDirPromises.set(repoPath, promise);
  }
  return (await promise) ?? repoPath;
}

function streamPatchIdPipeline(
  repoPath: string,
  producerArgs: readonly string[],
  stdinInput?: string,
  timeoutMs = PATCH_ID_STREAM_TIMEOUT_MS,
): Promise<Map<string, string> | undefined> {
  return new Promise((resolvePromise) => {
    const endProducerObserve = observeGitStart(producerArgs[0] ?? 'diff-tree', producerArgs, stdinInput);
    const endPatchObserve = observeGitStart('patch-id', ['patch-id', '--stable']);
    const producerChild = spawn(
      'git',
      ['-C', repoPath, '-c', 'color.ui=false', '-c', 'log.showSignature=false', ...producerArgs],
      { stdio: [stdinInput !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'] },
    );
    const patchChild = spawn(
      'git',
      ['patch-id', '--stable'],
      { cwd: repoPath, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    let settled = false;
    let producerExited = false;
    let producerCode: number | null = null;
    let patchExited = false;
    let patchCode: number | null = null;
    let stdout = '';
    const finish = (result: Map<string, string> | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      endProducerObserve();
      endPatchObserve();
      resolvePromise(result);
    };
    const killBoth = () => {
      try { if (!producerChild.killed && producerChild.exitCode === null) producerChild.kill('SIGKILL'); } catch { /* ignore */ }
      try { if (!patchChild.killed && patchChild.exitCode === null) patchChild.kill('SIGKILL'); } catch { /* ignore */ }
    };
    const timer = setTimeout(() => {
      killBoth();
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();

    const maybeComplete = () => {
      if (!producerExited || !patchExited) return;
      if (producerCode !== 0 || patchCode !== 0) {
        finish(undefined);
        return;
      }
      const map = new Map<string, string>();
      for (const line of stdout.split(/\r?\n/u)) {
        const match = /^([0-9a-f]{40,64})\s+([0-9a-f]{40,64})$/u.exec(line.trim());
        if (match) map.set(match[2]!, match[1]!);
      }
      finish(map);
    };

    if (!producerChild.stdout || !patchChild.stdin || !patchChild.stdout) {
      killBoth();
      finish(undefined);
      return;
    }
    producerChild.stdout.pipe(patchChild.stdin);
    producerChild.stdout.on('error', () => { killBoth(); finish(undefined); });
    if (stdinInput !== undefined && producerChild.stdin) {
      producerChild.stdin.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'EPIPE') return;
        killBoth();
        finish(undefined);
      });
      producerChild.stdin.end(stdinInput);
    }
    patchChild.stdin.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'EPIPE') return;
      killBoth();
      finish(undefined);
    });
    patchChild.stdout.setEncoding('utf8');
    patchChild.stdout.on('data', (chunk: string) => { stdout += chunk; });
    producerChild.on('error', () => { killBoth(); finish(undefined); });
    patchChild.on('error', () => { killBoth(); finish(undefined); });
    producerChild.on('close', (code) => { producerExited = true; producerCode = code; maybeComplete(); });
    patchChild.on('close', (code) => { patchExited = true; patchCode = code; maybeComplete(); });
  });
}

function streamCommitPatchIdsFromList(
  repoPath: string,
  commits: readonly string[],
  timeoutMs = PATCH_ID_STREAM_TIMEOUT_MS,
): Promise<Map<string, string> | undefined> {
  if (commits.length === 0) return Promise.resolve(new Map());
  return PATCH_ID_SEMAPHORE.run(() => streamPatchIdPipeline(
    repoPath,
    ['diff-tree', '--stdin', '-p', '--root', '--no-ext-diff', '--no-color', '--no-merges'],
    `${commits.join('\n')}\n`,
    timeoutMs,
  ));
}

async function resolveCommitPatchIds(
  repoPath: string,
  commits: readonly string[],
  timeoutMs = PATCH_ID_STREAM_TIMEOUT_MS,
): Promise<Map<string, string> | undefined> {
  const result = new Map<string, string>();
  const uncached: string[] = [];
  const seenUncached = new Set<string>();
  for (const sha of commits) {
    if (result.has(sha) || seenUncached.has(sha)) continue;
    const cached = getCachedCommitPatchId(sha);
    if (cached !== undefined) {
      result.set(sha, cached);
    } else {
      seenUncached.add(sha);
      uncached.push(sha);
    }
  }
  if (uncached.length === 0) return result;

  const batches: string[][] = [];
  for (let i = 0; i < uncached.length; i += PATCH_ID_BATCH_SIZE) {
    batches.push(uncached.slice(i, i + PATCH_ID_BATCH_SIZE));
  }
  const batchOk = await Promise.all(
    batches.map(async (batch) => {
      const map = await streamCommitPatchIdsFromList(repoPath, batch, timeoutMs);
      if (!map) return false;
      // Write directly into this call's result map so LRU eviction during large or concurrent scans
      // never turns already-computed commits into EMPTY_DIFF_PATCH_KEY.
      for (const sha of batch) {
        const patchId = map.get(sha) ?? EMPTY_DIFF_PATCH_KEY;
        result.set(sha, patchId);
        setCachedCommitPatchId(sha, patchId);
      }
      return true;
    }),
  );
  if (batchOk.some((ok) => !ok)) return undefined;
  return result;
}

function dedupeBranchRefsByTip(listed: readonly TaskPairBranchRef[]): {
  primaryRefs: TaskPairBranchRef[];
  remainingRefs: TaskPairBranchRef[];
} {
  const byRef = new Map<string, TaskPairBranchRef>();
  for (const entry of listed) {
    if (!byRef.has(entry.ref)) byRef.set(entry.ref, entry);
  }
  const seenTips = new Set<string>();
  const primaryRefs: TaskPairBranchRef[] = [];
  for (const name of PRIMARY_TASK_PAIR_INTEGRATION_REFS) {
    const entry = byRef.get(name);
    if (!entry || seenTips.has(entry.tip)) continue;
    seenTips.add(entry.tip);
    primaryRefs.push(entry);
  }
  const remainingRefs: TaskPairBranchRef[] = [];
  for (const entry of listed) {
    if (seenTips.has(entry.tip)) continue;
    seenTips.add(entry.tip);
    remainingRefs.push(entry);
  }
  return { primaryRefs, remainingRefs };
}

async function checkRefsWithCherry(
  repoPath: string,
  head: string,
  refs: readonly TaskPairBranchRef[],
  hashes: readonly string[],
  initialBest: string[],
  concurrency = 1,
  uniqueByTip?: Map<string, Set<string>>,
): Promise<string[]> {
  let best = initialBest;
  if (refs.length === 0 || best.length === 0) return best;
  // Pass each branch's immutable snapshot tip SHA rather than its mutable ref name so `git cherry`
  // evaluates the exact branch state captured in `branchTipsDigest` without ref-mutation TOCTOU.
  const runLimitedCherry = (tip: string) => CHERRY_SEMAPHORE.run(() => runGit(repoPath, ['cherry', tip, head]));
  const effectiveConcurrency = Math.max(1, Math.min(CHERRY_FALLBACK_CONCURRENCY, concurrency, refs.length));
  if (effectiveConcurrency <= 1) {
    for (const entry of refs) {
      const cherry = await runLimitedCherry(entry.tip);
      if (!cherry.ok) continue;
      const unique = parseGitCherryUnique(cherry.stdout);
      uniqueByTip?.set(entry.tip, unique);
      const uniquePairCommits = hashes.filter((hash) => unique.has(hash));
      if (uniquePairCommits.length === 0) return [];
      if (uniquePairCommits.length < best.length) best = uniquePairCommits;
    }
    return best;
  }
  let index = 0;
  let stopped = false;
  await Promise.all(Array.from({ length: effectiveConcurrency }, async () => {
    while (!stopped) {
      const currentIndex = index++;
      if (currentIndex >= refs.length) return;
      const entry = refs[currentIndex]!;
      const cherry = await runLimitedCherry(entry.tip);
      if (stopped || !cherry.ok) continue;
      const unique = parseGitCherryUnique(cherry.stdout);
      uniqueByTip?.set(entry.tip, unique);
      const uniquePairCommits = hashes.filter((hash) => unique.has(hash));
      if (uniquePairCommits.length === 0) {
        best = [];
        stopped = true;
        return;
      }
      if (uniquePairCommits.length < best.length) best = uniquePairCommits;
    }
  }));
  return best;
}

async function resolveCommonAnchor(repoPath: string, candidateBases: readonly string[]): Promise<string | undefined> {
  const unique = [...new Set(candidateBases.filter(Boolean))];
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  const octopus = await runGit(repoPath, ['merge-base', '--octopus', ...unique]);
  if (octopus.ok && octopus.stdout.trim()) {
    return octopus.stdout.trim().split(/\s+/u)[0];
  }
  let current = unique[0]!;
  for (let i = 1; i < unique.length; i++) {
    const pairBase = await runGit(repoPath, ['merge-base', current, unique[i]!]);
    if (!pairBase.ok || !pairBase.stdout.trim()) return undefined;
    current = pairBase.stdout.trim().split(/\s+/u)[0]!;
  }
  return current;
}

function streamGitNonMergeHashes(
  repoPath: string,
  anchor: string | undefined,
  timeoutMs = PATCH_ID_STREAM_TIMEOUT_MS,
): Promise<string[] | undefined> {
  return new Promise((resolvePromise) => {
    const args = [
      'rev-list',
      '--no-merges',
      // Git matches --exclude relative to refs/heads for --branches and refs/remotes for --remotes.
      '--exclude=pair/*',
      '--branches',
      '--exclude=*/pair/*',
      '--remotes',
      ...(anchor ? ['--not', anchor] : []),
    ];
    const endObserve = observeGitStart('rev-list', args);
    const child = spawn(
      'git',
      ['-C', repoPath, ...args],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let settled = false;
    let stdout = '';
    const finish = (result: string[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      endObserve();
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      try { if (!child.killed && child.exitCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();
    if (!child.stdout) {
      finish(undefined);
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.on('error', () => finish(undefined));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(undefined);
        return;
      }
      finish(stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean));
    });
  });
}

async function getBranchPatchIndex(
  repoPath: string,
  anchorRevision: string | undefined,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<Map<string, string[]> | undefined> {
  const buildForAnchor = async (anchor: string | undefined): Promise<Map<string, string[]> | undefined> => {
    const allNonMergeHashes = await streamGitNonMergeHashes(repoPath, anchor);
    if (!allNonMergeHashes) return undefined;
    if (allNonMergeHashes.length === 0) return new Map();

    const commitToPatch = await resolveCommitPatchIds(repoPath, allNonMergeHashes);
    if (!commitToPatch) return undefined;

    const patchToCommits = new Map<string, string[]>();
    for (const [sha, patchId] of commitToPatch) {
      const list = patchToCommits.get(patchId);
      if (list) list.push(sha);
      else patchToCommits.set(patchId, [sha]);
    }
    return patchToCommits;
  };

  if (!cache) return buildForAnchor(anchorRevision);

  const commonDir = await resolveGitCommonDir(repoPath, cache);
  const getLocalPatch = (anchorRev: string): Promise<Map<string, string[]> | undefined> => {
    const localKey = `${commonDir}\0${anchorRev}`;
    let promise = cache.patchIndexByCommonDirAnchor.get(localKey);
    if (!promise) {
      promise = buildForAnchor(anchorRev).then((res) => {
        if (res === undefined) {
          let failed = cache.failedPatchAnchorsByCommonDir.get(commonDir);
          if (!failed) { failed = new Set(); cache.failedPatchAnchorsByCommonDir.set(commonDir, failed); }
          failed.add(anchorRev);
        }
        return res;
      });
      cache.patchIndexByCommonDirAnchor.set(localKey, promise);
    }
    return promise;
  };
  const runSerialized = async (): Promise<Map<string, string[]> | undefined> => {
    const failedAnchors = cache.failedPatchAnchorsByCommonDir.get(commonDir);
    const existing = cache.patchIndexByCommonDir.get(commonDir);
    if (existing) {
      await existing.ready;
      const existingResult = await existing.patchIdToCommits;
      if (existingResult !== undefined) {
        if (existing.anchor === undefined) return existingResult;
        if (anchorRevision) {
          const isAncestor = await runGit(repoPath, ['merge-base', '--is-ancestor', existing.anchor, anchorRevision]);
          if (isAncestor.ok) return existingResult;
        }
      } else if (existing.anchor === anchorRevision) {
        return undefined;
      } else if (anchorRevision !== undefined) {
        return getLocalPatch(anchorRevision);
      }
    }

    const seededBases: string[] = [];
    if (anchorRevision) seededBases.push(anchorRevision);
    if (existing?.anchor) seededBases.push(existing.anchor);
    const registeredBases = await Promise.all(
      cache.registeredWorktrees.map(async (item) => (
        (await resolveGitCommonDir(item.worktreePath, cache)) === commonDir ? item.baseRevision : undefined
      )),
    );
    for (const base of registeredBases) {
      if (base) seededBases.push(base);
    }
    const anchor = anchorRevision === undefined
      ? undefined
      : await resolveCommonAnchor(repoPath, seededBases);
    const anchorToken = anchor ?? '__none__';
    if (failedAnchors?.has(anchorToken)) {
      if (anchor !== anchorRevision && anchorRevision !== undefined) {
        return getLocalPatch(anchorRevision);
      }
      return undefined;
    }
    const resolved = await buildForAnchor(anchor);
    if (resolved !== undefined) {
      const entry: CommonDirPatchIndex = {
        ready: Promise.resolve(),
        anchor,
        patchIdToCommits: Promise.resolve(resolved),
      };
      cache.patchIndexByCommonDir.set(commonDir, entry);
      return resolved;
    }
    let failed = cache.failedPatchAnchorsByCommonDir.get(commonDir);
    if (!failed) { failed = new Set(); cache.failedPatchAnchorsByCommonDir.set(commonDir, failed); }
    failed.add(anchorToken);
    if (anchor !== anchorRevision && anchorRevision !== undefined) {
      return getLocalPatch(anchorRevision);
    }
    return undefined;
  };

  const tail = cache.patchIndexBuildTailByCommonDir.get(commonDir) ?? Promise.resolve();
  const next = tail.then(runSerialized);
  cache.patchIndexBuildTailByCommonDir.set(commonDir, next.then(() => undefined, () => undefined));
  return next;
}

async function listBranchesContainingAnyCommit(
  repoPath: string,
  commitShas: readonly string[],
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<Set<string> | undefined> {
  const runUncached = async () => {
    const matching = new Set<string>();
    for (let i = 0; i < commitShas.length; i += CONTAINS_BATCH_SIZE) {
      const batch = commitShas.slice(i, i + CONTAINS_BATCH_SIZE);
      const containsArgs = batch.flatMap((sha) => ['--contains', sha]);
      const out = await runGit(repoPath, ['for-each-ref', ...containsArgs, '--format=%(refname)', 'refs/heads', 'refs/remotes']);
      if (!out.ok) return undefined;
      for (const line of out.stdout.split(/\r?\n/u)) {
        const ref = line.trim();
        if (ref && !/^refs\/remotes\/[^/]+\/HEAD$/u.test(ref)) matching.add(ref);
      }
    }
    return matching;
  };
  if (!cache) return runUncached();
  const commonDir = await resolveGitCommonDir(repoPath, cache);
  const key = `${commonDir}\0${[...commitShas].sort().join(',')}`;
  let promise = cache.containsRefsByCommonDirKey.get(key);
  if (!promise) {
    promise = runUncached();
    cache.containsRefsByCommonDirKey.set(key, promise);
  }
  return promise;
}

const COMMIT_HEX_RE = /^[0-9a-f]{40,64}$/iu;

async function resolveCommonDirAndHead(
  repoPath: string,
  head: string,
  baseRevision: string,
): Promise<{ commonDir: string; headSha: string; baseSha: string } | undefined> {
  const revInfo = await runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--verify', `${head}^{commit}`]);
  if (!revInfo.ok) return undefined;
  const lines = revInfo.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return undefined;
  const commonDir = resolve(repoPath, lines[0]!);
  const headSha = lines[1]!.toLowerCase();
  if (!COMMIT_HEX_RE.test(headSha)) return undefined;

  let baseSha: string;
  if (COMMIT_HEX_RE.test(baseRevision)) {
    baseSha = baseRevision.toLowerCase();
  } else {
    const baseInfo = await runGit(repoPath, ['rev-parse', '--verify', `${baseRevision}^{commit}`]);
    if (!baseInfo.ok) return undefined;
    const resolvedBase = baseInfo.stdout.trim().toLowerCase();
    if (!COMMIT_HEX_RE.test(resolvedBase)) return undefined;
    baseSha = resolvedBase;
  }
  return { commonDir, headSha, baseSha };
}

async function resolveEffectivePatchAnchor(
  repoPath: string,
  baseSha: string,
  headSha: string,
  topPrimaryTip: string | undefined,
): Promise<string | undefined> {
  const baseAncestorCheck = await runGit(repoPath, ['merge-base', '--is-ancestor', baseSha, headSha]);
  if (baseAncestorCheck.ok) return baseSha;

  const baseMerge = await runGit(repoPath, ['merge-base', baseSha, headSha]);
  if (baseMerge.ok) {
    const anchor = baseMerge.stdout.trim().split(/\s+/u)[0];
    if (anchor) return anchor;
  }
  if (topPrimaryTip) {
    const primaryMerge = await runGit(repoPath, ['merge-base', topPrimaryTip, headSha]);
    if (primaryMerge.ok) {
      const anchor = primaryMerge.stdout.trim().split(/\s+/u)[0];
      if (anchor) return anchor;
    }
  }
  return undefined;
}

async function isHeadContainedInSnapshotRefs(
  repoPath: string,
  headSha: string,
  containingBranches: readonly string[],
  snapshotRefs: readonly TaskPairBranchRef[],
): Promise<boolean> {
  if (containingBranches.length === 0) return false;
  const tipByRef = new Map<string, string>();
  for (const entry of snapshotRefs) {
    if (!tipByRef.has(entry.ref)) tipByRef.set(entry.ref, entry.tip);
  }
  const candidateTips = new Set<string>();
  for (const ref of containingBranches) {
    const tip = tipByRef.get(ref);
    if (tip) candidateTips.add(tip);
  }
  for (const tip of candidateTips) {
    if (tip === headSha) return true;
    const ancestor = await runGit(repoPath, ['merge-base', '--is-ancestor', headSha, tip]);
    if (ancestor.ok) return true;
  }
  return false;
}

/**
 * Compute the stable patch-id of the net diff `baseSha..headSha` (for whole-range
 * squash-merge detection). Returns `undefined` for empty diffs, errors, or timeouts.
 */
function computeRangeNetPatchId(
  repoPath: string,
  baseSha: string,
  headSha: string,
  timeoutMs = PATCH_ID_STREAM_TIMEOUT_MS,
): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    const diffArgs = ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index', `${baseSha}..${headSha}`];
    const diffChild = spawn('git', ['-C', repoPath, ...diffArgs], { stdio: ['ignore', 'pipe', 'ignore'] });
    const patchChild = spawn('git', ['patch-id', '--stable'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    let sawDiffBytes = false;
    let patchOut = '';
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (!diffChild.killed && diffChild.exitCode === null) diffChild.kill('SIGKILL'); } catch { /* ignore */ }
      try { if (!patchChild.killed && patchChild.exitCode === null) patchChild.kill('SIGKILL'); } catch { /* ignore */ }
      resolvePromise(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    let diffCode: number | null = null;
    let patchCode: number | null = null;
    const maybeResolve = () => {
      if (diffCode === null || patchCode === null) return;
      if (diffCode !== 0 || patchCode !== 0 || !sawDiffBytes) { finish(undefined); return; }
      const firstLine = patchOut.split(/\r?\n/u).find(Boolean)?.trim();
      const patchId = firstLine?.split(/\s+/u)[0];
      finish(patchId && /^[0-9a-f]{40}$/iu.test(patchId) ? patchId.toLowerCase() : undefined);
    };
    diffChild.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) sawDiffBytes = true;
      if (!patchChild.stdin?.destroyed) patchChild.stdin?.write(chunk);
    });
    diffChild.stdout?.on('end', () => {
      if (!patchChild.stdin?.destroyed) patchChild.stdin?.end();
    });
    diffChild.stdout?.on('error', () => finish(undefined));
    patchChild.stdin?.on('error', () => { /* ignore EPIPE */ });
    patchChild.stdout?.setEncoding('utf8');
    patchChild.stdout?.on('data', (chunk: string) => { patchOut += chunk; });
    patchChild.stdout?.on('error', () => finish(undefined));
    diffChild.on('error', () => finish(undefined));
    patchChild.on('error', () => finish(undefined));
    diffChild.on('close', (code) => { diffCode = code ?? 1; maybeResolve(); });
    patchChild.on('close', (code) => { patchCode = code ?? 1; maybeResolve(); });
  });
}

/**
 * True when the whole range `baseSha..headSha` is represented by a single commit on
 * a non-ephemeral branch snapshot (either via `(cherry picked from commit <headSha>)`
 * trailer or via matching non-empty net-diff `patch-id --stable`).
 */
async function isWholeRangeSquashIntegrated(
  repoPath: string,
  baseSha: string,
  headSha: string,
  pairCommits: readonly string[],
  remainingCommits: readonly string[],
  integrationRefs: readonly TaskPairBranchRef[],
  anchor: string | undefined,
  cache?: TaskPairBranchPatchCacheImpl,
): Promise<boolean> {
  if (baseSha === headSha || integrationRefs.length === 0) return false;
  const integrationRefSet = new Set(integrationRefs.map((entry) => entry.ref));
  const refsByName = new Map<string, TaskPairBranchRef[]>();
  for (const entry of integrationRefs) {
    const list = refsByName.get(entry.ref);
    if (list) list.push(entry);
    else refsByName.set(entry.ref, [entry]);
  }
  const hasSnapshotCommitInSingleBranch = async (branchShas: readonly string[]): Promise<boolean> => {
    if (branchShas.length === 0) return false;
    const containing = await listBranchesContainingAnyCommit(repoPath, branchShas, cache);
    if (!containing) return false;
    for (const ref of containing) {
      if (!integrationRefSet.has(ref)) continue;
      const entries = refsByName.get(ref);
      if (!entries) continue;
      for (const sha of branchShas) {
        for (const entry of entries) {
          if (sha.toLowerCase() === entry.tip.toLowerCase()) return true;
          const anc = await runGit(repoPath, ['merge-base', '--is-ancestor', sha, entry.tip]);
          if (anc.ok) return true;
        }
      }
    }
    return false;
  };

  // 1) Compute non-empty net diff patch-id of `baseSha..headSha` FIRST.
  // Both trailer-based and patch-id-based squash matching require the matched
  // branch commit to cover the ENTIRE range (matching `netPatchId`), so a single
  // `git cherry-pick -x HEAD` onto a branch missing earlier commits NEVER fools GC.
  const netPatchId = await computeRangeNetPatchId(repoPath, baseSha, headSha);
  if (!netPatchId) return false;

  const matchingTrailerShas = async (targetRefs: readonly TaskPairBranchRef[]): Promise<string[]> => {
    const idx = await getTier3BranchIndex(repoPath, targetRefs, anchor, cache);
    if (!idx) return [];
    const lowerHead = headSha.toLowerCase();
    return [...new Set(
      idx.pickedFromEntries
        .filter((entry) => entry.src.length >= 7 && (lowerHead.startsWith(entry.src) || entry.src.startsWith(lowerHead)))
        .map((entry) => entry.sha),
    )];
  };
  const verifyFullRangeCommitShas = async (candidateShas: readonly string[]): Promise<boolean> => {
    if (candidateShas.length === 0) return false;
    const candidatePatchIds = await resolveCommitPatchIds(repoPath, candidateShas);
    if (!candidatePatchIds) return false;
    const covering = candidateShas.filter((sha) => candidatePatchIds.get(sha)?.toLowerCase() === netPatchId);
    return hasSnapshotCommitInSingleBranch(covering);
  };

  // Trailer-indexed lookup: verifies the commit carrying `(cherry picked from commit <headSha>)`
  // actually covers the full `baseSha..headSha` net diff on a single non-ephemeral branch snapshot.
  const primaryRefNameSet = new Set<string>(PRIMARY_TASK_PAIR_INTEGRATION_REFS);
  const primaryRefs = integrationRefs.filter((entry) => primaryRefNameSet.has(entry.ref));
  if (primaryRefs.length > 0 && await verifyFullRangeCommitShas(await matchingTrailerShas(primaryRefs))) {
    return true;
  }
  if (primaryRefs.length < integrationRefs.length && await verifyFullRangeCommitShas(await matchingTrailerShas(integrationRefs))) {
    return true;
  }

  // 2) Whole-range non-empty net diff `patch-id --stable` match on a single non-ephemeral branch snapshot.
  // Restrict to genuine multi-commit squash-merges so an unpushed `--allow-empty` commit sitting on top
  // of an already cherry-picked single commit is never falsely swallowed by the identical net diff.
  const commitPatchIds = await resolveCommitPatchIds(repoPath, [...new Set([...pairCommits, ...remainingCommits])]);
  if (!commitPatchIds) return false;
  const isNonEmpty = (sha: string) => {
    const pid = commitPatchIds.get(sha);
    return pid !== undefined && pid !== EMPTY_DIFF_PATCH_KEY;
  };
  if (remainingCommits.some((sha) => !isNonEmpty(sha))) return false;
  if (pairCommits.filter(isNonEmpty).length < 2) return false;
  const patchIndex = await getBranchPatchIndex(repoPath, anchor, cache);
  if (!patchIndex) return false;
  const matchingShas = patchIndex.get(netPatchId);
  if (!matchingShas || matchingShas.length === 0) return false;
  return hasSnapshotCommitInSingleBranch(matchingShas);
}

/**
 * The executor commits after `baseRevision` that are not represented by any
 * local or remote branch. A cherry-picked equivalent is considered
 * integrated. Worktrees are shared with the project repository, so checking
 * every branch is the safe rule: a pair may be merged to a release or feature
 * branch instead of the project's preferred integration branch.
 * A head already reachable from a branch is answered by one git call (no per-branch cherry).
 */
export async function listTaskPairCommitsNotInAnyBranch(
  repoPath: string,
  baseRevision: string,
  options: { head?: string; cache?: TaskPairBranchPatchCache } = {},
): Promise<string[] | undefined> {
  const head = options.head ?? 'HEAD';
  const cache = options.cache instanceof TaskPairBranchPatchCacheImpl ? options.cache : undefined;
  const resolved = await resolveCommonDirAndHead(repoPath, head, baseRevision);
  if (!resolved) return undefined;
  const { commonDir, headSha, baseSha } = resolved;
  if (headSha === baseSha) return [];

  let listing: TaskPairBranchRefListing | undefined;
  if (cache) {
    if (!cache.commonDirPromises.has(repoPath)) {
      cache.commonDirPromises.set(repoPath, Promise.resolve(commonDir));
    }
    let refPromise = cache.branchRefsByCommonDir.get(commonDir);
    if (!refPromise) {
      refPromise = listTaskPairBranchRefsWithTruncation(repoPath, { limit: branchRefLimitForTests });
      cache.branchRefsByCommonDir.set(commonDir, refPromise);
    }
    listing = await refPromise;
  } else {
    listing = await listTaskPairBranchRefsWithTruncation(repoPath, { limit: branchRefLimitForTests });
  }
  if (!listing) return undefined;
  let activeListing = listing;

  // When branch enumeration is truncated, branchTipsDigest omits older refs that unbounded
  // `for-each-ref --contains` checks, so disable result caching and run live reachability checks.
  const canUseResultCache = !activeListing.truncated;
  const initialDigest = canUseResultCache ? computeBranchRefsDigest(activeListing.refs) : '';
  const initialCacheKey = `${commonDir}\0${headSha}\0${baseSha}\0${initialDigest}`;
  if (canUseResultCache) {
    const cachedResult = getCachedWorktreeResult(initialCacheKey);
    if (cachedResult !== undefined) return cachedResult;

    const existingInFlight = inFlightCommitChecks.get(initialCacheKey);
    if (existingInFlight) {
      const shared = await existingInFlight;
      return shared ? [...shared] : undefined;
    }
  }

  let effectiveListingForCache: TaskPairBranchRefListing = activeListing;

  const compute = async (): Promise<string[] | undefined> => {
    const [commits, containingBranches] = await Promise.all([
      runGit(repoPath, ['rev-list', '--reverse', `${baseSha}..${headSha}`]),
      listTaskPairBranchesContaining(repoPath, headSha),
    ]);
    if (!commits.ok) return undefined;
    const hashes = commits.stdout.trim().split(/\s+/u).filter(Boolean);
    if (hashes.length === 0) return [];
    const nonEphemeralContaining = containingBranches?.filter((ref) => !isEphemeralPairBranchRef(ref));
    if (nonEphemeralContaining?.length) {
      if (activeListing.truncated) {
        return [];
      }
      // Verify `for-each-ref --contains` against the captured immutable tip snapshot so a branch
      // created/moved after `listing` can never cache `[]` under an older digest that lacked it.
      if (await isHeadContainedInSnapshotRefs(repoPath, headSha, nonEphemeralContaining, activeListing.refs)) {
        return [];
      }
      const refreshed = await listTaskPairBranchRefsWithTruncation(repoPath, { limit: branchRefLimitForTests });
      if (!refreshed) return undefined;
      activeListing = refreshed;
      effectiveListingForCache = refreshed;
      if (cache && !refreshed.truncated) {
        cache.branchRefsByCommonDir.set(commonDir, Promise.resolve(refreshed));
      }
      if (refreshed.truncated) {
        return [];
      }
      if (await isHeadContainedInSnapshotRefs(repoPath, headSha, nonEphemeralContaining, refreshed.refs)) {
        return [];
      }
      // Branch already disappeared between `--contains` and refresh (ABA): ignore stale `--contains`
      // and continue evaluating against the refreshed immutable ref tips instead of returning `[]`.
    }

    // Exclude ephemeral pair-private branches (`refs/heads/pair/*`) from cherry-pick integration targets
    // so sibling active/unmerged pair branches neither count as integrated nor cause O(W * B) cherry scans.
    const integrationRefs = activeListing.refs.filter((entry) => !isEphemeralPairBranchRef(entry.ref));
    if (integrationRefs.length === 0) return filterEvidenceOnlyCommits(repoPath, hashes);

    const { primaryRefs, remainingRefs } = dedupeBranchRefsByTip(integrationRefs);
    const allDedupedRefs = [...primaryRefs, ...remainingRefs];
    const topPrimaryTip = primaryRefs[0]?.tip;
    const tier2UniqueByTip = new Map<string, Set<string>>();
    const applyTier3 = async (pairCommits: readonly string[], remaining: string[], precomputedAnchor?: string): Promise<string[]> => {
      if (remaining.length === 0) return [];
      const afterTier3 = await filterTier3IntegratedCommits(
        repoPath,
        pairCommits,
        remaining,
        integrationRefs,
        tier2UniqueByTip,
        baseSha,
        headSha,
        topPrimaryTip,
        precomputedAnchor,
        cache,
      );
      if (afterTier3.length === 0) return [];
      const anchor = precomputedAnchor !== undefined
        ? precomputedAnchor
        : await resolveEffectivePatchAnchor(repoPath, baseSha, headSha, topPrimaryTip);
      if (await isWholeRangeSquashIntegrated(repoPath, baseSha, headSha, pairCommits, afterTier3, integrationRefs, anchor, cache)) {
        return [];
      }
      return afterTier3;
    };

    if (allDedupedRefs.length <= 8) {
      let best = await checkRefsWithCherry(repoPath, headSha, primaryRefs, hashes, hashes, 1, tier2UniqueByTip);
      if (best.length === 0) return [];
      if (remainingRefs.length > 0) {
        best = await checkRefsWithCherry(repoPath, headSha, remainingRefs, hashes, best, CHERRY_FALLBACK_CONCURRENCY, tier2UniqueByTip);
      }
      return applyTier3(hashes, best);
    }

    const primarySet = new Set(primaryRefs);
    const fallbackRefs = async (
      pairCommits: readonly string[],
      initialBest: string[],
      refsToCheck: readonly TaskPairBranchRef[],
      precomputedAnchor?: string,
    ) => {
      const orderedPrimary = refsToCheck.filter((entry) => primarySet.has(entry));
      const orderedRemaining = refsToCheck.filter((entry) => !primarySet.has(entry));
      let currentBest = await checkRefsWithCherry(repoPath, headSha, orderedPrimary, hashes, initialBest, 1, tier2UniqueByTip);
      if (currentBest.length === 0) return [];
      if (orderedRemaining.length > 0) {
        currentBest = await checkRefsWithCherry(repoPath, headSha, orderedRemaining, hashes, currentBest, CHERRY_FALLBACK_CONCURRENCY, tier2UniqueByTip);
      }
      return applyTier3(pairCommits, currentBest, precomputedAnchor);
    };

    const nonMergeResult = await runGit(repoPath, [
      'rev-list',
      '--reverse',
      '--no-merges',
      `${baseSha}..${headSha}`,
      ...(topPrimaryTip ? ['--not', topPrimaryTip] : []),
    ]);
    if (!nonMergeResult.ok) return fallbackRefs(hashes, hashes, allDedupedRefs);
    const nonMergeHashes = nonMergeResult.stdout.trim().split(/\s+/u).filter(Boolean);
    if (nonMergeHashes.length === 0) return [];

    const nonMergeSet = new Set(nonMergeHashes);
    const pairNonMergeCommits = hashes.filter((hash) => nonMergeSet.has(hash));
    let best = pairNonMergeCommits;
    let uncheckedRefs = allDedupedRefs;

    const effectiveAnchor = await resolveEffectivePatchAnchor(repoPath, baseSha, headSha, topPrimaryTip);

    const headPatchIds = await resolveCommitPatchIds(repoPath, best);
    if (!headPatchIds) {
      return fallbackRefs(pairNonMergeCommits, best, uncheckedRefs, effectiveAnchor);
    }

    const patchIndex = await getBranchPatchIndex(repoPath, effectiveAnchor, cache);
    if (!patchIndex) {
      return fallbackRefs(pairNonMergeCommits, best, uncheckedRefs, effectiveAnchor);
    }

    const collectMatchingBranchShas = (targetHashes: readonly string[]) => {
      const shas = new Set<string>();
      for (const hash of targetHashes) {
        const patchId = headPatchIds.get(hash) ?? EMPTY_DIFF_PATCH_KEY;
        const candidates = patchIndex.get(patchId);
        if (!candidates) continue;
        for (const sha of candidates) shas.add(sha);
      }
      return shas;
    };

    let matchingBranchShas = collectMatchingBranchShas(best);
    if (matchingBranchShas.size === 0) return applyTier3(pairNonMergeCommits, best, effectiveAnchor);

    let candidateRefNames = await listBranchesContainingAnyCommit(repoPath, [...matchingBranchShas], cache);
    if (!candidateRefNames) {
      return fallbackRefs(pairNonMergeCommits, best, uncheckedRefs, effectiveAnchor);
    }
    let matchingRefs = uncheckedRefs.filter((entry) => candidateRefNames!.has(entry.ref));
    if (matchingRefs.length === 0) return applyTier3(pairNonMergeCommits, best, effectiveAnchor);

    if (matchingRefs.length > 2 && primaryRefs.length > 0 && candidateRefNames.has(primaryRefs[0]!.ref)) {
      const topPrimary = primaryRefs[0]!;
      best = await checkRefsWithCherry(repoPath, headSha, [topPrimary], hashes, best, 1, tier2UniqueByTip);
      if (best.length === 0) return [];
      uncheckedRefs = uncheckedRefs.filter((entry) => entry.ref !== topPrimary.ref);
      matchingBranchShas = collectMatchingBranchShas(best);
      if (matchingBranchShas.size === 0) return applyTier3(pairNonMergeCommits, best, effectiveAnchor);
      candidateRefNames = await listBranchesContainingAnyCommit(repoPath, [...matchingBranchShas], cache);
      if (!candidateRefNames) {
        return fallbackRefs(pairNonMergeCommits, best, uncheckedRefs, effectiveAnchor);
      }
      matchingRefs = uncheckedRefs.filter((entry) => candidateRefNames!.has(entry.ref));
      if (matchingRefs.length === 0) return applyTier3(pairNonMergeCommits, best, effectiveAnchor);
    }

    best = await checkRefsWithCherry(repoPath, headSha, matchingRefs, hashes, best, CHERRY_FALLBACK_CONCURRENCY, tier2UniqueByTip);
    return applyTier3(pairNonMergeCommits, best, effectiveAnchor);
  };

  if (!canUseResultCache) {
    return compute();
  }

  const promise = compute().then((result) => {
    if (result !== undefined && !effectiveListingForCache.truncated) {
      const keyDigest = computeBranchRefsDigest(effectiveListingForCache.refs);
      setCachedWorktreeResult(`${commonDir}\0${headSha}\0${baseSha}\0${keyDigest}`, result);
    }
    return result;
  });
  inFlightCommitChecks.set(initialCacheKey, promise);
  try {
    const result = await promise;
    return result ? [...result] : undefined;
  } finally {
    inFlightCommitChecks.delete(initialCacheKey);
  }
}

/** Count executor commits after base that are not integrated into any branch. */
export async function countTaskPairCommitsNotInAnyBranch(
  repoPath: string,
  baseRevision: string,
  options: { head?: string; cache?: TaskPairBranchPatchCache } = {},
): Promise<number | undefined> {
  return (await listTaskPairCommitsNotInAnyBranch(repoPath, baseRevision, options))?.length;
}

/** Count executor commits after base that are not patch-equivalent to origin/dev. */
export async function countTaskPairCommitsNotInDev(repoPath: string, baseRevision: string): Promise<number | undefined> {
  return (await listTaskPairCommitsNotInIntegration(repoPath, baseRevision))?.length;
}

export async function readGitHeadSha(repoPath: string): Promise<string | undefined> {
  const result = await runGit(repoPath, ['--no-optional-locks', 'rev-parse', 'HEAD']);
  const sha = result.stdout.trim();
  return result.ok && /^[0-9a-f]{40}$/iu.test(sha) ? sha.toLowerCase() : undefined;
}

/** Shared pre-delete Git state check: confirms clean, unlocked, registered, and unchanged HEAD. */
export async function verifyWorktreeCleanAtHead(
  repoPath: string,
  expectedHead: string | undefined,
  inspectOnce: () => Promise<SupervisionWorktreeGitInspection>,
  options?: { allowUnregistered?: boolean },
): Promise<
  | { ok: true; inspection: SupervisionWorktreeGitInspection }
  | { ok: false; reason: 'unreadable' | 'unregistered' | 'locked' | 'dirty' | 'untracked' | 'head_changed'; inspection?: SupervisionWorktreeGitInspection }
> {
  const inspection = await inspectOnce();
  if (!inspection.ok) return { ok: false, reason: 'unreadable', inspection };
  if (inspection.registered === false && !options?.allowUnregistered) return { ok: false, reason: 'unregistered', inspection };
  if (inspection.locked) return { ok: false, reason: 'locked', inspection };
  if (inspection.dirty) return { ok: false, reason: 'dirty', inspection };
  if (inspection.untracked) return { ok: false, reason: 'untracked', inspection };
  if (expectedHead) {
    const currentHead = await readGitHeadSha(repoPath);
    if (!currentHead || currentHead !== expectedHead.toLowerCase()) {
      return { ok: false, reason: 'head_changed', inspection };
    }
  }
  return { ok: true, inspection };
}

export async function removeRegisteredGitWorktree(
  inspection: SupervisionWorktreeGitInspection,
  repoPath: string,
  options?: { force?: boolean },
): Promise<boolean> {
  if (!inspection.commonDir) return false;
  if (inspection.registered === false) {
    await rm(repoPath, { recursive: true, force: false });
    return true;
  }
  const args = [
    `--git-dir=${inspection.commonDir}`,
    'worktree',
    'remove',
    ...(options?.force === false ? [] : ['--force']),
    repoPath,
  ];
  const removed = await runGit(dirname(inspection.commonDir), args);
  return removed.ok;
}

async function pruneGitRegistrations(commonDir: string, apply: boolean): Promise<string[]> {
  const args = [
    `--git-dir=${commonDir}`,
    'worktree',
    'prune',
    '--verbose',
    '--expire',
    'now',
    ...(apply ? [] : ['--dry-run']),
  ];
  const result = await runGit(dirname(commonDir), args);
  if (!result.ok) return [];
  return result.stderr.concat(result.stdout).split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 128);
}

async function readMetadata(candidatePath: string): Promise<{ metadata: SupervisionWorktreeMetadata; text: string } | undefined> {
  const metadataPath = join(candidatePath, 'metadata.json');
  const metadataStat = await lstat(metadataPath);
  if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || metadataStat.size > METADATA_MAX_BYTES) return undefined;
  const text = await readFile(metadataPath, 'utf8');
  const raw = JSON.parse(text) as Partial<SupervisionWorktreeMetadata>;
  if (!raw || typeof raw !== 'object'
    || typeof raw.taskId !== 'string' || !raw.taskId
    || typeof raw.assignmentId !== 'string' || !raw.assignmentId
    || typeof raw.sessionName !== 'string' || !raw.sessionName
    || typeof raw.baseRevision !== 'string' || !raw.baseRevision
    || typeof raw.repoPath !== 'string' || !raw.repoPath
    || typeof raw.createdAt !== 'string' || !raw.createdAt) return undefined;
  return { metadata: raw as SupervisionWorktreeMetadata, text };
}

async function directoryHasEntry(path: string): Promise<boolean> {
  const handle = await opendir(path);
  try {
    const first = await handle.read();
    return first !== null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function inspectCandidateContents(candidatePath: string, repoRequired: boolean): Promise<SupervisionWorktreeGcReason | undefined> {
  const handle = await opendir(candidatePath);
  let entries = 0;
  try {
    for await (const entry of handle) {
      entries += 1;
      if (entries > 64) return SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT;
      if (entry.name === 'metadata.json') continue;
      if (entry.name === 'repo') {
        if (!repoRequired) return SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT;
        continue;
      }
      if (EVIDENCE_NAME.test(entry.name)) {
        const evidencePath = join(candidatePath, entry.name);
        const evidenceStat = await lstat(evidencePath);
        if (evidenceStat.isSymbolicLink() || !evidenceStat.isDirectory()) {
          return SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT;
        }
        if (await directoryHasEntry(evidencePath)) return SUPERVISION_WORKTREE_GC_REASONS.UNIQUE_EVIDENCE;
        continue;
      }
      return SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return undefined;
}

async function scanCandidatePaths(
  worktreesRoot: string,
  deps: SupervisionWorktreeGcDeps,
): Promise<{ candidates: CandidatePath[]; truncated: boolean }> {
  const rootReal = await realpath(worktreesRoot);
  const rootStat = await lstat(worktreesRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('worktrees_root_not_canonical');
  const candidates: CandidatePath[] = [];
  let projects = 0;
  let sessions = 0;
  let assignments = 0;
  let observed = 0;
  let truncated = false;
  const projectHandle = await opendir(rootReal);
  try {
    for await (const projectEntry of projectHandle) {
      if (projects >= SUPERVISION_WORKTREE_GC_MAX_PROJECTS) { truncated = true; break; }
      projects += 1;
      observed += 1;
      deps.onScanOperation?.('project');
      if (observed % 32 === 0) await (deps.yieldControl ?? nextTurn)();
      if (projectEntry.name.startsWith('.')) continue;
      const projectPath = join(rootReal, projectEntry.name);
      const projectStat = await lstat(projectPath).catch(() => undefined);
      if (!projectStat?.isDirectory() || projectStat.isSymbolicLink()) continue;
      const sessionHandle = await opendir(projectPath).catch(() => undefined);
      if (!sessionHandle) continue;
      try {
        for await (const sessionEntry of sessionHandle) {
          if (sessions >= SUPERVISION_WORKTREE_GC_MAX_SESSIONS) { truncated = true; break; }
          sessions += 1;
          observed += 1;
          deps.onScanOperation?.('session');
          if (observed % 32 === 0) await (deps.yieldControl ?? nextTurn)();
          if (!SESSION_NAME.test(sessionEntry.name)) continue;
          const sessionPath = join(projectPath, sessionEntry.name);
          const sessionStat = await lstat(sessionPath).catch(() => undefined);
          if (!sessionStat?.isDirectory() || sessionStat.isSymbolicLink()) continue;
          const assignmentHandle = await opendir(sessionPath).catch(() => undefined);
          if (!assignmentHandle) continue;
          try {
            for await (const assignmentEntry of assignmentHandle) {
              if (assignments >= SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS) { truncated = true; break; }
              assignments += 1;
              observed += 1;
              deps.onScanOperation?.('assignment');
              if (observed % 32 === 0) await (deps.yieldControl ?? nextTurn)();
              const quarantineMatch = QUARANTINED_ASSIGNMENT_NAME.exec(assignmentEntry.name);
              if (!ASSIGNMENT_NAME.test(assignmentEntry.name) && !quarantineMatch) continue;
              const candidatePath = join(sessionPath, assignmentEntry.name);
              const candidateStat = await lstat(candidatePath).catch(() => undefined);
              if (!candidateStat?.isDirectory() || candidateStat.isSymbolicLink()) continue;
              const repoPath = join(candidatePath, 'repo');
              const key = [projectEntry.name, sessionEntry.name, assignmentEntry.name].join('/');
              candidates.push({
                key, assignmentId: quarantineMatch?.[1] ?? assignmentEntry.name, candidatePath, repoPath,
                sessionName: sessionEntry.name,
                ...(quarantineMatch ? { quarantine: true } : {}),
              });
            }
          } finally {
            await assignmentHandle.close().catch(() => {});
          }
          if (truncated) break;
        }
      } finally {
        await sessionHandle.close().catch(() => {});
      }
      if (truncated) break;
    }
  } finally {
    await projectHandle.close().catch(() => {});
  }
  return { candidates: candidates.sort((left, right) => left.key.localeCompare(right.key)), truncated };
}

async function protectedCandidate(candidatePath: string, protectedPaths: readonly string[]): Promise<boolean> {
  const candidateCanonical = await realpath(candidatePath).catch(() => resolve(candidatePath));
  for (const path of protectedPaths) {
    const canonical = await realpath(path).catch(() => resolve(path));
    if (canonical === candidateCanonical
      || relative(candidateCanonical, canonical).split(/[\\/]/)[0] !== '..') return true;
  }
  return false;
}

async function evaluateCandidate(
  candidate: CandidatePath,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
  branchPatchCache?: TaskPairBranchPatchCache,
  allowStrip = false,
): Promise<{
  entry: SupervisionWorktreeGcEntry;
  metadataText?: string;
  inspection?: SupervisionWorktreeGitInspection;
  verifiedHead?: string;
  repoMissing?: boolean;
  orphan?: boolean;
  backupRequired?: boolean;
}> {
  const retain = (reason: SupervisionWorktreeGcReason, taskId?: string, detail?: string) => ({
    entry: {
      key: candidate.key,
      assignmentId: candidate.assignmentId,
      ...(taskId ? { taskId } : {}),
      path: candidate.candidatePath,
      repoPath: candidate.repoPath,
      action: 'retain' as const,
      reason,
      ...(detail ? { detail } : {}),
    },
  });
  if (await protectedCandidate(candidate.candidatePath, deps.protectedPaths ?? [process.cwd()])) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.PROTECTED_PATH);
  }
  const parsed = await readMetadata(candidate.candidatePath).catch(() => undefined);
  const candidateRepoPath = await realpath(candidate.repoPath).catch(() => undefined);
  const metadataRepoPath = parsed
    ? await realpath(parsed.metadata.repoPath).catch(() => undefined)
    : candidateRepoPath;
  const originalCandidatePath = parsed ? dirname(resolve(parsed.metadata.repoPath)) : undefined;
  const quarantineMetadataMatches = Boolean(parsed && candidate.quarantine && !candidateRepoPath
    && originalCandidatePath
    && basename(originalCandidatePath) === candidate.assignmentId
    && basename(candidate.candidatePath).startsWith(`${basename(originalCandidatePath)}.gc-`)
    && basename(resolve(parsed.metadata.repoPath)) === 'repo');
  const missingRepoMetadataMatches = Boolean(parsed && !candidateRepoPath
    && resolve(parsed.metadata.repoPath) === resolve(candidate.repoPath));
  if (parsed && (
    parsed.metadata.assignmentId !== candidate.assignmentId
    || ((!metadataRepoPath || metadataRepoPath !== candidateRepoPath)
      && !missingRepoMetadataMatches && !quarantineMetadataMatches)
    || parsed.metadata.sessionName !== candidate.sessionName
  )) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT, undefined, 'metadata_layout');
  }
  if (candidate.assignmentId.startsWith(TASK_PAIR_WORKTREE_PREFIX)) {
    return evaluateTaskPairCandidate(candidate, parsed, projectName, deps, candidateRepoPath, retain, branchPatchCache, allowStrip);
  }
  let reference: SupervisionWorktreeRegistryReference;
  try {
    deps.onScanOperation?.('registry');
    if (parsed) reference = await deps.resolveRegistryReference(parsed.metadata);
    else if (deps.resolveRegistryReferenceByAssignment) {
      reference = await deps.resolveRegistryReferenceByAssignment({
        assignmentId: candidate.assignmentId,
        sessionName: candidate.sessionName,
        repoPath: candidate.repoPath,
      });
    } else return retain(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT);
  } catch {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE, parsed?.metadata.taskId);
  }
  const taskId = parsed?.metadata.taskId ?? reference.assignment?.taskId;
  if (!reference.available) return retain(SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE, taskId);
  if (candidate.quarantine) {
    const candidateStat = await lstat(candidate.candidatePath).catch(() => undefined);
    const graceMs = Math.max(60_000, deps.quarantineGraceMs ?? SUPERVISION_QUARANTINE_GRACE_MS);
    if (!candidateStat || (deps.now?.() ?? Date.now()) - candidateStat.mtimeMs < graceMs) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED, taskId, 'quarantine_grace');
    }
  }
  if (!reference.assignment && !reference.task && deps.reclaimOrphans) {
    const candidateStat = await lstat(candidate.candidatePath).catch(() => undefined);
    const createdAt = parsed ? Date.parse(parsed.metadata.createdAt) : Number.NaN;
    const observedAt = Number.isFinite(createdAt) ? createdAt : candidateStat?.mtimeMs;
    const graceMs = Math.max(60_000, deps.orphanGraceMs ?? SUPERVISION_WORKTREE_GC_ORPHAN_GRACE_MS);
    if (!observedAt || (deps.now?.() ?? Date.now()) - observedAt < graceMs) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_OWNER, taskId);
    }
    if (!candidate.external) {
      let contentReason: SupervisionWorktreeGcReason | undefined;
      try { contentReason = await inspectCandidateContents(candidate.candidatePath, Boolean(candidateRepoPath)); } catch {
        return retain(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT, taskId);
      }
      if (contentReason) return retain(contentReason, taskId);
    }
    if (!candidateRepoPath) {
      return {
        entry: {
          key: candidate.key, assignmentId: candidate.assignmentId,
          taskId: taskId ?? `orphan-${candidate.assignmentId}`,
          path: candidate.candidatePath, repoPath: candidate.repoPath,
          action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE,
          detail: 'orphan_shell',
        },
        metadataText: parsed?.text ?? '', repoMissing: true, orphan: true,
      };
    }
    deps.onScanOperation?.('git');
    const inspection = await (deps.inspectGit ?? inspectSupervisionGitWorktree)(candidate.repoPath);
    if (!inspection.ok) return retain(inspection.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE, taskId);
    if (inspection.locked) return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED, taskId);
    return {
      entry: {
        key: candidate.key, assignmentId: candidate.assignmentId,
        taskId: taskId ?? `orphan-${candidate.assignmentId}`,
        path: candidate.candidatePath, repoPath: candidate.repoPath,
        action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE,
        detail: inspection.dirty || inspection.untracked || inspection.branchOnly || inspection.unpushed
          ? 'orphan_backup_required' : 'orphan',
      },
      metadataText: parsed?.text ?? '', inspection, orphan: true,
      backupRequired: Boolean(inspection.dirty || inspection.untracked || inspection.branchOnly || inspection.unpushed),
    };
  }
  if (!reference.assignment || !reference.task
    || reference.assignment.assignmentId !== candidate.assignmentId
    || reference.assignment.taskId !== taskId
    || reference.task.taskId !== taskId
    || !reference.task.assignments.some((assignment) => assignment.assignmentId === candidate.assignmentId)
    || (!parsed && reference.assignment.assignmentId !== candidate.assignmentId)) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_OWNER, taskId);
  }
  if (reference.task.projectName !== projectName) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH, taskId);
  }
  const terminalReason = terminalAssignmentReason(
    reference,
    candidate.assignmentId,
    deps.now?.() ?? Date.now(),
    Math.max(60_000, deps.handoffGraceMs ?? SUPERVISION_WORKTREE_HANDOFF_GRACE_MS),
  );
  if (terminalReason) return retain(terminalReason, taskId);
  let contentReason: SupervisionWorktreeGcReason | undefined;
  try { contentReason = await inspectCandidateContents(candidate.candidatePath, Boolean(candidateRepoPath)); } catch {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT, taskId, 'content_inspection');
  }
  if (contentReason) return retain(contentReason, taskId);
  // Legacy/partially-completed GC layouts can retain only the assignment shell
  // after Git already removed `repo/`. Query the registry by immutable
  // assignment id and apply every authority/evidence/lease/content gate above;
  // an empty shell is then recoverable work, not a permanent invalid_layout.
  if (!candidateRepoPath) {
    return {
      entry: {
        key: candidate.key,
        assignmentId: candidate.assignmentId,
        taskId,
        path: candidate.candidatePath,
        repoPath: candidate.repoPath,
        action: 'delete',
        reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE,
        detail: 'legacy_shell_without_repo',
      },
      metadataText: parsed?.text ?? '',
      repoMissing: true,
    };
  }
  const repoStat = await lstat(candidate.repoPath).catch(() => undefined);
  if (!repoStat?.isDirectory() || repoStat.isSymbolicLink()) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT, taskId);
  }
  deps.onScanOperation?.('git');
  const inspection = await (deps.inspectGit ?? inspectSupervisionGitWorktree)(candidate.repoPath);
  if (!inspection.ok) return retain(inspection.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE, taskId);
  const merged = taskHasMergedAuthority(reference);
  if (!inspection.registered && !deps.preserveTerminalChanges) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_UNREGISTERED, taskId);
  }
  if (inspection.locked) return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED, taskId);
  if (!deps.preserveTerminalChanges && !merged) {
    if (inspection.untracked) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId);
    if (inspection.dirty) return retain(SUPERVISION_WORKTREE_GC_REASONS.DIRTY, taskId);
    if (inspection.branchOnly) return retain(SUPERVISION_WORKTREE_GC_REASONS.BRANCH_ONLY, taskId);
    if (inspection.unpushed) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH, taskId);
  }
  // Terminal assignment state is the durable lifecycle authority for its
  // disposable worktree. Audit/finalization evidence belongs to the task and
  // is often held by a different assignment; requiring it here permanently
  // retained auditors, integration owners, and cancelled predecessors. Local
  // dirty/unpushed bytes are preserved above before any removal.
  return {
    entry: {
      key: candidate.key,
      assignmentId: candidate.assignmentId,
      taskId,
      path: candidate.candidatePath,
      repoPath: candidate.repoPath,
      action: 'delete',
      reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE,
    },
    metadataText: parsed?.text ?? '',
    inspection,
    // Once the registry proves the task finalized with a pushed/already-present
    // commit, repository bytes are authoritative. Local dirt no longer merits
    // a duplicate patch. Uncertain or unmerged owners keep the fail-safe backup.
    backupRequired: !merged && Boolean(
      inspection.dirty || inspection.untracked || inspection.branchOnly || inspection.unpushed
    ),
  };
}

/**
 * A pair worktree is removed only once its pair ended and only when nothing in
 * it exists solely there. Unlike terminal legacy worktrees it is never backed up
 * and deleted: uncommitted, untracked or unpushed work keeps it (the pair engine
 * has told Brain), and a later pass removes it once it is clean.
 */
async function evaluateTaskPairCandidate(
  candidate: CandidatePath,
  parsed: { metadata: SupervisionWorktreeMetadata; text: string } | undefined,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
  candidateRepoPath: string | undefined,
  retain: (reason: SupervisionWorktreeGcReason, taskId?: string, detail?: string) => { entry: SupervisionWorktreeGcEntry },
  branchPatchCache?: TaskPairBranchPatchCache,
  allowStrip = false,
): Promise<{ entry: SupervisionWorktreeGcEntry; metadataText?: string; inspection?: SupervisionWorktreeGitInspection; verifiedHead?: string; repoMissing?: boolean; orphan?: boolean }> {
  if (!parsed) return retain(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT, undefined, 'pair_metadata');
  const taskId = parsed.metadata.taskId;
  if (!deps.resolveTaskPairWorktree) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_OWNER, taskId, 'pair');
  let reference: TaskPairWorktreeReference;
  try {
    deps.onScanOperation?.('registry');
    reference = await deps.resolveTaskPairWorktree({ taskId, repoPath: parsed.metadata.repoPath });
  } catch {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE, taskId);
  }
  if (!reference.available) return retain(SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE, taskId);

  const deleteEntry = (detail?: string): SupervisionWorktreeGcEntry => ({
    key: candidate.key, assignmentId: candidate.assignmentId, taskId,
    path: candidate.candidatePath, repoPath: candidate.repoPath,
    action: 'delete', reason: SUPERVISION_WORKTREE_GC_REASONS.ELIGIBLE, ...(detail ? { detail } : {}),
  });

  const hasProcess = deps.hasProcessInside
    ?? (async (targetPath: string) => (await findProcessesInsidePaths([targetPath])).length > 0);

  // Orphan pair_* reclamation (strictly opt-in via reclaimOrphans, 48h grace, cross-project isolated).
  if (!reference.found) {
    if (!deps.reclaimOrphans) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_OWNER, taskId, 'pair');
    const candidateStat = await lstat(candidate.candidatePath).catch(() => undefined);
    const createdAt = Date.parse(parsed.metadata.createdAt);
    const observedAt = Number.isFinite(createdAt) ? createdAt : candidateStat?.mtimeMs;
    const graceMs = Math.max(60_000, deps.orphanGraceMs ?? TASK_PAIR_WORKSPACE_RETENTION_MS);
    if (!observedAt || (deps.now?.() ?? Date.now()) - observedAt < graceMs) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_OWNER, taskId, 'pair_orphan_grace');
    }
    if (deps.isForeignProjectSession && await deps.isForeignProjectSession(parsed.metadata.sessionName, projectName)) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH, taskId, 'pair_orphan_session');
    }
    if (await hasProcess(candidate.candidatePath)) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_orphan_process');
    }
    if (!candidateRepoPath) {
      const contentReason = await inspectCandidateContents(candidate.candidatePath, false).catch(() => SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT);
      if (contentReason) return retain(contentReason, taskId, 'pair_orphan_shell');
      return { entry: deleteEntry('pair_orphan_shell'), metadataText: parsed.text, repoMissing: true, orphan: true };
    }
    deps.onScanOperation?.('git');
    let inspection = deps.inspectGit
      ? await deps.inspectGit(candidate.repoPath)
      : await inspectSupervisionGitWorktree(candidate.repoPath, { cache: branchPatchCache, skipRemoteCheck: true });
    if (!inspection.ok) return retain(inspection.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE, taskId);
    // Cross-project safety redline: orphan pair_* with repo/ must prove its git commonDir belongs
    // exclusively to projectName (never unresolvable, never shared ambiguously with another registered project).
    if (!deps.resolveAllowedCommonDirs || !inspection.commonDir) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH, taskId, 'pair_orphan_unknown_repo');
    }
    const allowedCommonDirs = await deps.resolveAllowedCommonDirs(projectName);
    const canonicalCommonDir = await realpath(inspection.commonDir).catch(() => inspection.commonDir!);
    if (!allowedCommonDirs.has(canonicalCommonDir)) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH, taskId, 'pair_orphan_foreign_repo');
    }
    if (deps.resolveForeignCommonDirs) {
      const foreignCommonDirs = await deps.resolveForeignCommonDirs(projectName);
      if (foreignCommonDirs.has(canonicalCommonDir)) {
        return retain(SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH, taskId, 'pair_orphan_shared_repo');
      }
    }
    if (inspection.locked) return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED, taskId);
    if (inspection.dirty) return retain(SUPERVISION_WORKTREE_GC_REASONS.DIRTY, taskId, 'pair_orphan');
    let hasOnlySymlinks = false;
    if (inspection.untracked) {
      const symlinkCheck = await hasOnlyStrippableHeavySymlinks(candidate.repoPath);
      if (!symlinkCheck?.allStrippable || symlinkCheck.paths.length === 0) {
        return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId, 'pair_orphan');
      }
      hasOnlySymlinks = true;
    }
    const verifiedHead = await readGitHeadSha(candidate.repoPath);
    const notInAnyBranch = deps.countTaskPairCommitsNotInAnyBranch
      ? await deps.countTaskPairCommitsNotInAnyBranch(candidate.repoPath, parsed.metadata.baseRevision)
      : deps.countTaskPairCommitsNotInDev
        ? await deps.countTaskPairCommitsNotInDev(candidate.repoPath, parsed.metadata.baseRevision)
        : await countTaskPairCommitsNotInAnyBranch(candidate.repoPath, parsed.metadata.baseRevision, { cache: branchPatchCache });
    if (notInAnyBranch === undefined || notInAnyBranch > 0) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH, taskId, 'pair_orphan');
    }
    const checkOrphanGate = () => checkTaskPairFinalMutableGate(
      candidate.candidatePath,
      parsed.metadata,
      candidate.assignmentId,
      projectName,
      deps,
      true,
      hasProcess,
    );
    const retainForGate = (gate: Exclude<TaskPairMutableGateResult, 'ok'>) => (
      gate === 'active_process'
        ? retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_orphan_process')
        : retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_orphan_changed')
    );
    if (hasOnlySymlinks && allowStrip) {
      const lastGate: { value: TaskPairMutableGateResult } = { value: 'ok' };
      const stillEligible = async () => {
        lastGate.value = await checkOrphanGate();
        return lastGate.value === 'ok';
      };
      if (!(await stillEligible())) return retainForGate(lastGate.value === 'ok' ? 'unauthorized' : lastGate.value);
      const stripped = await stripHeavyIgnoredDirs(candidate.repoPath, { stillEligible });
      if (stripped.aborted) return retainForGate(lastGate.value === 'ok' ? 'unauthorized' : lastGate.value);
      if (!stripped.ok || stripped.skipped.some((entry) => entry.reason === 'error' || entry.reason === 'type_changed' || entry.reason === 'tracked' || entry.reason === 'not_ignored')) {
        return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId, 'pair_orphan');
      }
      inspection = deps.inspectGit
        ? await deps.inspectGit(candidate.repoPath)
        : await inspectSupervisionGitWorktree(candidate.repoPath, { cache: branchPatchCache, skipRemoteCheck: true });
      if (!inspection.ok) return retain(inspection.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE, taskId);
      if (inspection.locked) return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED, taskId);
      if (inspection.dirty) return retain(SUPERVISION_WORKTREE_GC_REASONS.DIRTY, taskId, 'pair_orphan');
      if (inspection.untracked) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId, 'pair_orphan');
    }
    const finalOrphanGate = await checkOrphanGate();
    if (finalOrphanGate !== 'ok') return retainForGate(finalOrphanGate);
    return { entry: deleteEntry('pair_orphan'), metadataText: parsed.text, inspection, verifiedHead, orphan: true };
  }

  if (reference.projectName !== projectName) return retain(SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH, taskId);
  if (!reference.terminal) return retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_open');
  // An ended pair keeps its worktree for the retention period.
  if (!reference.retentionElapsed) return retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_retention');
  // A finished non-git pair whose work has not landed back into the project is never stripped or deleted (not even after dismiss).
  if (reference.unapplied) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH, taskId, 'pair_unapplied');
  const checkPairGate = () => checkTaskPairFinalMutableGate(
    candidate.candidatePath,
    parsed.metadata,
    candidate.assignmentId,
    projectName,
    deps,
    false,
    hasProcess,
  );
  const retainPairForGate = (gate: Exclude<TaskPairMutableGateResult, 'ok'>) => (
    gate === 'active_process'
      ? retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_active_process')
      : gate === 'unapplied'
        ? retain(SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH, taskId, 'pair_unapplied')
        : retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_changed')
  );
  if (await hasProcess(candidate.candidatePath)) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, taskId, 'pair_active_process');
  }
  if (!candidateRepoPath) {
    const shellGate = await checkPairGate();
    if (shellGate !== 'ok') return retainPairForGate(shellGate);
    return { entry: deleteEntry('pair_shell_without_repo'), metadataText: parsed.text, repoMissing: true };
  }
  deps.onScanOperation?.('git');
  let inspection = deps.inspectGit
    ? await deps.inspectGit(candidate.repoPath)
    : await inspectSupervisionGitWorktree(candidate.repoPath, { cache: branchPatchCache, skipRemoteCheck: true });
  if (!inspection.ok) return retain(inspection.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE, taskId);
  if (inspection.locked) return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED, taskId);
  if (inspection.dirty) return retain(SUPERVISION_WORKTREE_GC_REASONS.DIRTY, taskId, 'pair_kept');
  let hasOnlySymlinks = false;
  if (inspection.untracked) {
    const symlinkCheck = await hasOnlyStrippableHeavySymlinks(candidate.repoPath);
    if (!symlinkCheck?.allStrippable || symlinkCheck.paths.length === 0) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId, 'pair_kept');
    }
    hasOnlySymlinks = true;
  }
  const verifiedHead = await readGitHeadSha(candidate.repoPath);
  const notInAnyBranch = deps.countTaskPairCommitsNotInAnyBranch
    ? await deps.countTaskPairCommitsNotInAnyBranch(candidate.repoPath, parsed.metadata.baseRevision)
    : deps.countTaskPairCommitsNotInDev
      ? await deps.countTaskPairCommitsNotInDev(candidate.repoPath, parsed.metadata.baseRevision)
      : await countTaskPairCommitsNotInAnyBranch(candidate.repoPath, parsed.metadata.baseRevision, { cache: branchPatchCache });
  if ((notInAnyBranch === undefined || notInAnyBranch > 0) && !reference.skipUnpushed) {
    return retain(SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH, taskId, 'pair_kept');
  }
  if (hasOnlySymlinks && allowStrip) {
    const lastGate: { value: TaskPairMutableGateResult } = { value: 'ok' };
    const stillEligible = async () => {
      lastGate.value = await checkPairGate();
      return lastGate.value === 'ok';
    };
    if (!(await stillEligible())) return retainPairForGate(lastGate.value === 'ok' ? 'unauthorized' : lastGate.value);
    const stripped = await stripHeavyIgnoredDirs(candidate.repoPath, { stillEligible });
    if (stripped.aborted) return retainPairForGate(lastGate.value === 'ok' ? 'unauthorized' : lastGate.value);
    if (!stripped.ok || stripped.skipped.some((entry) => entry.reason === 'error' || entry.reason === 'type_changed' || entry.reason === 'tracked' || entry.reason === 'not_ignored')) {
      return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId, 'pair_kept');
    }
    inspection = deps.inspectGit
      ? await deps.inspectGit(candidate.repoPath)
      : await inspectSupervisionGitWorktree(candidate.repoPath, { cache: branchPatchCache, skipRemoteCheck: true });
    if (!inspection.ok) return retain(inspection.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE, taskId);
    if (inspection.locked) return retain(SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED, taskId);
    if (inspection.dirty) return retain(SUPERVISION_WORKTREE_GC_REASONS.DIRTY, taskId, 'pair_kept');
    if (inspection.untracked) return retain(SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED, taskId, 'pair_kept');
  }
  const finalPairGate = await checkPairGate();
  if (finalPairGate !== 'ok') return retainPairForGate(finalPairGate);
  return { entry: deleteEntry('pair_ended'), metadataText: parsed.text, inspection, verifiedHead };
}

async function writeJsonAtomic(path: string, value: unknown, runId: string): Promise<void> {
  const temporary = `${path}.${runId}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function readJournal(path: string): Promise<GcJournal | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > METADATA_MAX_BYTES) return undefined;
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<GcJournal>;
    if (parsed.version !== JOURNAL_VERSION || typeof parsed.runId !== 'string'
      || typeof parsed.candidatePath !== 'string' || typeof parsed.repoPath !== 'string'
      || typeof parsed.assignmentId !== 'string' || typeof parsed.taskId !== 'string'
      || typeof parsed.projectName !== 'string' || !parsed.projectName
      || typeof parsed.metadataText !== 'string'
      || !['planned', 'git_removed', 'quarantined'].includes(String(parsed.state))) return undefined;
    return parsed as GcJournal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

export async function acquireWorktreeRunLock(
  path: string,
  runId: string,
  now: number,
  pid: number,
  isProcessAlive: (pid: number) => boolean,
): Promise<boolean> {
  const payload = `${JSON.stringify({ runId, pid, startedAt: now })}\n`;
  try {
    const handle = await open(path, 'wx', 0o600);
    await handle.writeFile(payload);
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
  }
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > METADATA_MAX_BYTES) return false;
    const lock = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown; startedAt?: unknown };
    const ownerPid = Number(lock.pid);
    const startedAt = Number(lock.startedAt);
    if (!Number.isFinite(startedAt) || now - startedAt < SUPERVISION_WORKTREE_GC_LOCK_STALE_MS
      || isProcessAlive(ownerPid)) return false;
    const stalePath = `${path}.stale.${runId}`;
    await rename(path, stalePath);
    const handle = await open(path, 'wx', 0o600);
    await handle.writeFile(payload);
    await handle.close();
    await unlink(stalePath).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function releaseWorktreeRunLock(path: string, runId: string): Promise<void> {
  try {
    const lock = JSON.parse(await readFile(path, 'utf8')) as { runId?: unknown };
    if (lock.runId === runId) await unlink(path);
  } catch { /* a lost/replaced lock must never be removed */ }
}

const acquireRunLock = acquireWorktreeRunLock;
const releaseRunLock = releaseWorktreeRunLock;

type TaskPairMutableGateResult = 'ok' | 'active_process' | 'unapplied' | 'unauthorized';

/** Apply-time authorization check for a pair worktree (shared across plan, strip, pre-delete, and post-git-remove recovery). */
async function resolveTaskPairRemovalAuthorization(
  metadata: SupervisionWorktreeMetadata | undefined,
  assignmentId: string,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
  orphan = false,
): Promise<Exclude<TaskPairMutableGateResult, 'active_process'>> {
  if (!assignmentId.startsWith(TASK_PAIR_WORKTREE_PREFIX) || !metadata || !deps.resolveTaskPairWorktree) return 'unauthorized';
  const reference = await Promise.resolve(deps.resolveTaskPairWorktree({ taskId: metadata.taskId, repoPath: metadata.repoPath }))
    .catch((): TaskPairWorktreeReference => ({ available: false }));
  if (orphan) {
    if (!deps.reclaimOrphans || !reference.available || reference.found !== false) return 'unauthorized';
    if (deps.isForeignProjectSession && await deps.isForeignProjectSession(metadata.sessionName, projectName)) return 'unauthorized';
    return 'ok';
  }
  if (!reference.available || reference.found !== true || reference.terminal !== true
    || reference.retentionElapsed !== true || reference.projectName !== projectName) return 'unauthorized';
  if (reference.unapplied === true) return 'unapplied';
  return 'ok';
}

/**
 * Unified final mutable-state gate for pair worktrees: checks active processes FIRST (async),
 * then re-checks current ownership / retention / unapplied state so a reopen or apply-back
 * regression occurring during the process scan always blocks mutation.
 */
async function checkTaskPairFinalMutableGate(
  candidatePath: string,
  metadata: SupervisionWorktreeMetadata | undefined,
  assignmentId: string,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
  orphan = false,
  hasProcessFn?: (targetPath: string) => Promise<boolean>,
): Promise<TaskPairMutableGateResult> {
  const hasProcess = hasProcessFn
    ?? deps.hasProcessInside
    ?? (async (targetPath: string) => (await findProcessesInsidePaths([targetPath])).length > 0);
  if (await hasProcess(candidatePath)) return 'active_process';
  return resolveTaskPairRemovalAuthorization(metadata, assignmentId, projectName, deps, orphan);
}

/** Apply-time re-check for a pair worktree: its pair still exists (in this project, ended, landed), or is still an allowed orphan. */
async function taskPairRemovalStillAuthorized(
  metadata: SupervisionWorktreeMetadata | undefined,
  assignmentId: string,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
  orphan = false,
): Promise<boolean> {
  return (await resolveTaskPairRemovalAuthorization(metadata, assignmentId, projectName, deps, orphan)) === 'ok';
}

/**
 * Shared final deletion check for quarantined directories (used by both normal post-git-remove
 * and `state === 'quarantined'` crash recovery). Re-checks metadata, contents, active processes
 * on `quarantinePath`, and current pair ownership / unapplied state immediately before deletion.
 */
async function verifyQuarantinedDeletionAllowed(
  quarantinePath: string,
  journal: GcJournal,
  root: string,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
): Promise<'ok' | 'contents' | 'blocked'> {
  const expectedQuarantine = `${resolve(journal.candidatePath)}.gc-${journal.runId}`;
  const resolvedQuarantine = resolve(quarantinePath);
  if (resolvedQuarantine !== expectedQuarantine
    || relative(root, resolvedQuarantine).startsWith('..')
    || await lstat(journal.candidatePath).then(() => true, () => false)) {
    return 'blocked';
  }
  const quarantineStat = await lstat(resolvedQuarantine).catch(() => undefined);
  if (!quarantineStat || !quarantineStat.isDirectory() || quarantineStat.isSymbolicLink()) {
    return 'blocked';
  }
  const parsed = await readMetadata(resolvedQuarantine).catch(() => undefined);
  const metadataMatches = journal.metadataText ? Boolean(parsed && parsed.text === journal.metadataText) : !parsed;
  if (!metadataMatches || (parsed && (parsed.metadata.assignmentId !== journal.assignmentId || parsed.metadata.taskId !== journal.taskId))) {
    return 'blocked';
  }
  const reference = await Promise.resolve(parsed
    ? deps.resolveRegistryReference(parsed.metadata)
    : deps.resolveRegistryReferenceByAssignment?.({
      assignmentId: journal.assignmentId,
      sessionName: journal.sessionName ?? basename(dirname(journal.candidatePath)),
      repoPath: journal.repoPath,
    }) ?? { available: false })
    .catch((): SupervisionWorktreeRegistryReference => ({ available: false }));
  const isPairWorktree = journal.assignmentId.startsWith(TASK_PAIR_WORKTREE_PREFIX);
  const orphanStillUnknown = !isPairWorktree && journal.orphan && reference?.available
    && !reference.assignment && !reference.task;
  const terminalStillAuthorized = !journal.orphan && Boolean(reference?.available)
    && Boolean(reference?.assignment) && Boolean(reference?.task)
    && reference!.assignment!.assignmentId === journal.assignmentId
    && reference!.assignment!.taskId === journal.taskId
    && reference!.task!.taskId === journal.taskId
    && reference!.task!.projectName === projectName
    && reference!.task!.assignments.some((assignment) => assignment.assignmentId === journal.assignmentId)
    && !terminalAssignmentReason(
      reference!,
      journal.assignmentId,
      deps.now?.() ?? Date.now(),
      Math.max(60_000, deps.handoffGraceMs ?? SUPERVISION_WORKTREE_HANDOFF_GRACE_MS),
    );
  const pairStillEnded = await taskPairRemovalStillAuthorized(parsed?.metadata, journal.assignmentId, projectName, deps, Boolean(journal.orphan));
  if (!orphanStillUnknown && !terminalStillAuthorized && !pairStillEnded) {
    return 'blocked';
  }
  if (await inspectCandidateContents(resolvedQuarantine, false).catch(() => SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT)) {
    return 'contents';
  }
  // Always re-check live processes with cwd inside the quarantined path right before deletion,
  // and for pair worktrees re-verify ownership / unapplied after the async process scan.
  const hasProcess = deps.hasProcessInside
    ?? (async (targetPath: string) => (await findProcessesInsidePaths([targetPath])).length > 0);
  if (isPairWorktree) {
    const gate = await checkTaskPairFinalMutableGate(
      resolvedQuarantine,
      parsed?.metadata,
      journal.assignmentId,
      projectName,
      deps,
      Boolean(journal.orphan),
      hasProcess,
    );
    if (gate !== 'ok') return 'blocked';
  } else if (await hasProcess(resolvedQuarantine)) {
    return 'blocked';
  }
  return 'ok';
}

async function postGitRemoveCandidate(
  journalPath: string,
  journal: GcJournal,
  worktreesRoot: string,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
): Promise<boolean> {
  const candidatePath = resolve(journal.candidatePath);
  const root = await realpath(worktreesRoot).catch(() => resolve(worktreesRoot));
  if (journal.external) {
    if (!await safeExternalIntegrationPath(candidatePath)) return false;
  } else if (relative(root, candidatePath).startsWith('..')
    || (basename(candidatePath) !== journal.assignmentId
      && !basename(candidatePath).startsWith(`${journal.assignmentId}.gc-`))) {
    return false;
  }
  if (await protectedCandidate(candidatePath, deps.protectedPaths ?? [process.cwd()])) return false;
  const candidateStat = await lstat(candidatePath).catch(() => undefined);
  if (!candidateStat) return true;
  if (!candidateStat.isDirectory() || candidateStat.isSymbolicLink()) return false;
  const parsed = await readMetadata(candidatePath).catch(() => undefined);
  if (journal.metadataText
    ? (!parsed || parsed.text !== journal.metadataText || parsed.metadata.taskId !== journal.taskId
      || parsed.metadata.assignmentId !== journal.assignmentId)
    : Boolean(parsed)) return false;
  const reference = await Promise.resolve(parsed
    ? deps.resolveRegistryReference(parsed.metadata)
    : deps.resolveRegistryReferenceByAssignment?.({
      assignmentId: journal.assignmentId,
      sessionName: journal.sessionName ?? basename(dirname(candidatePath)),
      repoPath: journal.repoPath,
    }) ?? { available: false })
    .catch((): SupervisionWorktreeRegistryReference => ({ available: false }));
  const isPairWorktree = journal.assignmentId.startsWith(TASK_PAIR_WORKTREE_PREFIX);
  const orphanStillUnknown = !isPairWorktree && journal.orphan && reference.available
    && !reference.assignment && !reference.task;
  const terminalStillAuthorized = !journal.orphan && reference.available
    && Boolean(reference.assignment) && Boolean(reference.task)
    && reference.assignment!.assignmentId === journal.assignmentId
    && reference.assignment!.taskId === journal.taskId
    && reference.task!.taskId === journal.taskId
    && reference.task!.projectName === projectName
    && reference.task!.assignments.some((assignment) => assignment.assignmentId === journal.assignmentId)
    && !terminalAssignmentReason(
      reference,
      journal.assignmentId,
      deps.now?.() ?? Date.now(),
      Math.max(60_000, deps.handoffGraceMs ?? SUPERVISION_WORKTREE_HANDOFF_GRACE_MS),
    );
  const pairStillEnded = await taskPairRemovalStillAuthorized(parsed?.metadata, journal.assignmentId, projectName, deps, Boolean(journal.orphan));
  if (!orphanStillUnknown && !terminalStillAuthorized && !pairStillEnded) return false;
  if (await lstat(journal.repoPath).then(() => true, () => false)) return false;
  const contentReason = await inspectCandidateContents(candidatePath, false).catch(
    () => SUPERVISION_WORKTREE_GC_REASONS.UNKNOWN_CONTENT,
  );
  if (contentReason) return false;
  if (isPairWorktree) {
    const finalGate = await checkTaskPairFinalMutableGate(
      candidatePath,
      parsed?.metadata,
      journal.assignmentId,
      projectName,
      deps,
      Boolean(journal.orphan),
    );
    if (finalGate !== 'ok') return false;
  }
  const quarantinePath = `${candidatePath}.gc-${journal.runId}`;
  await rename(candidatePath, quarantinePath);
  await utimes(quarantinePath, new Date(), new Date());
  const quarantinedJournal: GcJournal = {
    ...journal,
    state: 'quarantined',
    quarantinePath,
    updatedAt: deps.now?.() ?? Date.now(),
  };
  await writeJsonAtomic(journalPath, quarantinedJournal, journal.runId);
  const quarantineGate = await verifyQuarantinedDeletionAllowed(quarantinePath, quarantinedJournal, root, projectName, deps);
  if (quarantineGate === 'contents') {
    if (!await lstat(candidatePath).then(() => true, () => false)) await rename(quarantinePath, candidatePath).catch(() => {});
    return false;
  }
  if (quarantineGate !== 'ok') {
    return false;
  }
  await (deps.removeDirectory ?? removeTree)(quarantinePath);
  if (!journal.external) await removeEmptySessionParentDir(candidatePath, root);
  return true;
}

async function recoverInterruptedApply(
  journalPath: string,
  worktreesRoot: string,
  projectName: string,
  deps: SupervisionWorktreeGcDeps,
): Promise<{ ok: boolean; deleted: number; mutations: number; releasedBytes: number; assignmentId?: string }> {
  const journal = await readJournal(journalPath);
  if (!journal) return { ok: true, deleted: 0, mutations: 0, releasedBytes: 0 };
  if (journal.projectName !== projectName) {
    return { ok: false, deleted: 0, mutations: 0, releasedBytes: 0, assignmentId: journal.assignmentId };
  }
  if (journal.state === 'planned') {
    const repoExists = await lstat(journal.repoPath).then(() => true, () => false);
    if (repoExists) {
      const inspection = await (deps.inspectGit ?? inspectSupervisionGitWorktree)(journal.repoPath)
        .catch((): SupervisionWorktreeGitInspection => ({ ok: false }));
      if (!inspection.ok) {
        return { ok: false, deleted: 0, mutations: 0, releasedBytes: 0, assignmentId: journal.assignmentId };
      }
      await unlink(journalPath).catch(() => {});
      return { ok: true, deleted: 0, mutations: 1, releasedBytes: 0 };
    }
    const promoted = { ...journal, state: 'git_removed' as const };
    const removed = await postGitRemoveCandidate(
      journalPath, promoted, worktreesRoot, projectName, deps,
    ).catch(() => false);
    if (!removed) return { ok: false, deleted: 0, mutations: 0, releasedBytes: 0, assignmentId: journal.assignmentId };
    await unlink(journalPath).catch(() => {});
    return { ok: true, deleted: 1, mutations: 1, releasedBytes: journal.candidateBytes ?? 0, assignmentId: journal.assignmentId };
  }
  if (journal.state === 'quarantined' && journal.quarantinePath) {
    const root = await realpath(worktreesRoot).catch(() => resolve(worktreesRoot));
    const quarantinePath = resolve(journal.quarantinePath);
    const expectedQuarantine = `${resolve(journal.candidatePath)}.gc-${journal.runId}`;
    if (quarantinePath !== expectedQuarantine || relative(root, quarantinePath).startsWith('..')
      || await lstat(journal.candidatePath).then(() => true, () => false)) {
      return { ok: false, deleted: 0, mutations: 0, releasedBytes: 0, assignmentId: journal.assignmentId };
    }
    const quarantineStat = await lstat(journal.quarantinePath).catch(() => undefined);
    if (!quarantineStat) {
      await unlink(journalPath).catch(() => {});
      return { ok: true, deleted: 1, mutations: 1, releasedBytes: journal.candidateBytes ?? 0, assignmentId: journal.assignmentId };
    }
    const quarantineGate = await verifyQuarantinedDeletionAllowed(quarantinePath, journal, root, projectName, deps);
    if (quarantineGate !== 'ok') {
      return { ok: false, deleted: 0, mutations: 0, releasedBytes: 0, assignmentId: journal.assignmentId };
    }
    await (deps.removeDirectory ?? removeTree)(quarantinePath);
    if (!journal.external) await removeEmptySessionParentDir(journal.candidatePath, root);
    await unlink(journalPath).catch(() => {});
    return { ok: true, deleted: 1, mutations: 1, releasedBytes: journal.candidateBytes ?? 0, assignmentId: journal.assignmentId };
  }
  const removed = await postGitRemoveCandidate(journalPath, journal, worktreesRoot, projectName, deps).catch(() => false);
  if (!removed) return { ok: false, deleted: 0, mutations: 0, releasedBytes: 0, assignmentId: journal.assignmentId };
  await unlink(journalPath).catch(() => {});
  return { ok: true, deleted: 1, mutations: 1, releasedBytes: journal.candidateBytes ?? 0, assignmentId: journal.assignmentId };
}

export async function runSupervisionWorktreeGc(
  input: SupervisionWorktreeGcInput,
  deps: SupervisionWorktreeGcDeps,
): Promise<SupervisionWorktreeGcResult> {
  const mode = input.mode ?? 'dryRun';
  const runId = randomUUID();
  const root = resolve(input.worktreesRoot ?? defaultWorktreesRoot());
  const limit = boundedLimit(input.limit);
  const now = deps.now?.() ?? Date.now();
  const diagnostics: SupervisionWorktreeGcResult['diagnostics'] = [];
  const empty = (reason: SupervisionWorktreeGcReason, lock: SupervisionWorktreeGcResult['lock']): SupervisionWorktreeGcResult => ({
    mode, runId, root, scanned: 0, mutations: 0, deleted: 0, releasedBytes: 0,
    retained: reason === SUPERVISION_WORKTREE_GC_REASONS.CONCURRENT_RUN ? 1 : 0,
    hasMore: false, lock, registryAvailable: reason !== SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE,
    entries: reason === SUPERVISION_WORKTREE_GC_REASONS.CONCURRENT_RUN ? [{
      key: '', assignmentId: '', path: root, repoPath: '', action: 'retain', reason,
    }] : [], staleRegistrations: [], diagnostics,
  });

  const rootStat = await lstat(root).catch(() => undefined);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    diagnostics.push({ code: 'worktrees_root_invalid' });
    return empty(SUPERVISION_WORKTREE_GC_REASONS.INVALID_LAYOUT, 'not_required');
  }

  const lockPath = join(root, '.supervision-worktree-gc.lock');
  const journalPath = join(root, '.supervision-worktree-gc-journal.json');
  let lockAcquired = false;
  if (mode === 'apply') {
    try {
      lockAcquired = await acquireRunLock(
        lockPath,
        runId,
        now,
        deps.pid ?? process.pid,
        deps.isProcessAlive ?? defaultIsProcessAlive,
      );
    } catch { lockAcquired = false; }
    if (!lockAcquired) return empty(SUPERVISION_WORKTREE_GC_REASONS.CONCURRENT_RUN, 'busy');
  }

  try {
    let recoveredDeleted = 0;
    let recoveredMutations = 0;
    let releasedBytes = 0;
    if (mode === 'apply') {
      const recovery = await recoverInterruptedApply(journalPath, root, input.projectName, deps);
      if (!recovery.ok) {
        return {
          ...empty(SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED, 'acquired'),
          retained: 1,
          entries: [{
            key: '', assignmentId: recovery.assignmentId ?? '', path: root, repoPath: '', action: 'retain',
            reason: SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED,
          }],
        };
      }
      recoveredDeleted = recovery.deleted;
      recoveredMutations = recovery.mutations;
      releasedBytes = recovery.releasedBytes;
    }

    if (mode === 'apply' && recoveredMutations >= limit) {
      // Do not even enumerate a fresh candidate after recovery consumes the
      // page. The conservative hasMore signal asks the caller for one bounded
      // follow-up, which can safely discover whether any candidate remains.
      return {
        mode,
        runId,
        root,
        scanned: 0,
        mutations: recoveredMutations,
        deleted: recoveredDeleted,
        releasedBytes,
        retained: 0,
        hasMore: true,
        lock: 'acquired',
        registryAvailable: true,
        entries: [],
        staleRegistrations: [],
        diagnostics,
      };
    }

    let scannedPaths: Awaited<ReturnType<typeof scanCandidatePaths>>;
    try { scannedPaths = await scanCandidatePaths(root, deps); } catch (error) {
      diagnostics.push({ code: safeErrorCode(error) });
      return { ...empty(SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE, mode === 'apply' ? 'acquired' : 'not_required'), diagnostics };
    }
    if (deps.reclaimOrphans && deps.listExternalOrphanWorktrees) {
      const externalPaths = await Promise.resolve(deps.listExternalOrphanWorktrees(input.projectName))
        .catch((): readonly string[] => []);
      for (const externalPath of externalPaths.slice(0, SUPERVISION_WORKTREE_GC_MAX_ASSIGNMENTS)) {
        if (!await safeExternalIntegrationPath(externalPath)) continue;
        const canonical = await realpath(externalPath).catch(() => undefined);
        const info = canonical ? await lstat(canonical).catch(() => undefined) : undefined;
        if (!canonical || !info?.isDirectory() || info.isSymbolicLink()) continue;
        const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
        scannedPaths.candidates.push({
          key: `~external/${digest}`,
          assignmentId: `asg_external${digest}`,
          candidatePath: canonical,
          repoPath: canonical,
          sessionName: 'deck_external_integration',
          external: true,
        });
      }
      scannedPaths.candidates.sort((left, right) => left.key.localeCompare(right.key));
    }
    const afterCursor = scannedPaths.candidates.filter((candidate) => !input.cursor || candidate.key > input.cursor);
    // Crash recovery and fresh candidates share one apply mutation budget.
    // A successful recovery mutation consumes capacity before the page is
    // evaluated, so limit=1 can never recover one directory and delete a
    // second directory in the same run.
    const remainingMutationBudget = mode === 'apply'
      ? Math.max(0, limit - recoveredMutations)
      : limit;
    const batch = afterCursor.slice(0, remainingMutationBudget);
    const entries: SupervisionWorktreeGcEntry[] = [];
    const commonDirs = new Set<string>();
    let deleted = recoveredDeleted;
    let mutations = recoveredMutations;
    let registryAvailable = true;
    const branchPatchCache = createTaskPairBranchPatchCache();
    const evaluatedBatch: Array<{
      candidate: CandidatePath;
      evaluated: Awaited<ReturnType<typeof evaluateCandidate>>;
    }> = [];
    for (const candidate of batch) {
      const evaluated = await evaluateCandidate(candidate, input.projectName, deps, branchPatchCache);
      if (evaluated.entry.reason === SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE) registryAvailable = false;
      if (evaluated.inspection?.commonDir && commonDirs.size < SUPERVISION_WORKTREE_GC_MAX_COMMON_DIRS) {
        commonDirs.add(evaluated.inspection.commonDir);
      }
      evaluatedBatch.push({ candidate, evaluated });
      await (deps.yieldControl ?? nextTurn)();
    }

    // Registry availability is a run-wide deletion authority. If any lookup
    // cannot be proven, apply deletes nothing from this page; it must never
    // partially delete before discovering that the authority source is down.
    if (mode === 'apply' && !registryAvailable) {
      for (const { evaluated } of evaluatedBatch) {
        entries.push(evaluated.entry.action === 'delete'
          ? { ...evaluated.entry, action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.REGISTRY_UNAVAILABLE }
          : evaluated.entry);
      }
    }

    for (const { candidate, evaluated } of evaluatedBatch) {
      if (mode === 'apply' && !registryAvailable) break;
      if (mode === 'dryRun' || evaluated.entry.action !== 'delete'
        || (!evaluated.inspection && !evaluated.repoMissing)
        || evaluated.metadataText === undefined) {
        entries.push(evaluated.entry);
        continue;
      }

      // Repeat every registry, evidence and Git admission gate immediately
      // before mutation. A dirty/re-activated candidate is retained.
      const revalidated = await evaluateCandidate(candidate, input.projectName, deps, undefined, true);
      if (revalidated.entry.action !== 'delete'
        || (!revalidated.inspection && !revalidated.repoMissing)
        || revalidated.metadataText === undefined) {
        entries.push(revalidated.entry);
        await (deps.yieldControl ?? nextTurn)();
        continue;
      }
      if (revalidated.inspection && revalidated.backupRequired) {
        const preserved = await preserveCandidateState(
          candidate, revalidated.inspection, input.projectName, deps,
        ).catch(() => ({ ok: false, detail: 'backup_exception' }));
        if (!preserved.ok) {
          diagnostics.push({ code: preserved.detail ?? 'backup_failed', assignmentId: candidate.assignmentId });
          entries.push({
            ...revalidated.entry,
            action: 'retain',
            reason: SUPERVISION_WORKTREE_GC_REASONS.BACKUP_FAILED,
            detail: preserved.detail,
          });
          await (deps.yieldControl ?? nextTurn)();
          continue;
        }
      }
      const journal: GcJournal = {
        version: JOURNAL_VERSION,
        runId,
        state: revalidated.repoMissing ? 'git_removed' : 'planned',
        candidatePath: candidate.candidatePath,
        repoPath: candidate.repoPath,
        assignmentId: candidate.assignmentId,
        taskId: revalidated.entry.taskId!,
        projectName: input.projectName,
        metadataText: revalidated.metadataText,
        sessionName: candidate.sessionName,
        candidateBytes: Math.max(0, await (deps.measureDirectoryBytes ?? directoryBytes)(candidate.candidatePath)),
        ...(revalidated.orphan ? { orphan: true } : {}),
        ...(candidate.external ? { external: true } : {}),
        updatedAt: deps.now?.() ?? Date.now(),
      };
      // Re-verify active processes, Git cleanliness / HEAD, and current ownership / unapplied state
      // AFTER byte measurement and backup, immediately before persisting the journal or mutating git / disk.
      let removalInspection = revalidated.inspection;
      const isPairWorktree = candidate.assignmentId.startsWith(TASK_PAIR_WORKTREE_PREFIX);
      if (isPairWorktree) {
        if (!revalidated.repoMissing) {
          const gitCheck = await verifyWorktreeCleanAtHead(
            candidate.repoPath,
            revalidated.verifiedHead,
            () => (deps.inspectGit
              ? deps.inspectGit(candidate.repoPath)
              : inspectSupervisionGitWorktree(candidate.repoPath, { skipRemoteCheck: true })),
            { allowUnregistered: revalidated.inspection?.registered === false },
          );
          if (!gitCheck.ok) {
            const reason = gitCheck.reason === 'dirty'
              ? SUPERVISION_WORKTREE_GC_REASONS.DIRTY
              : gitCheck.reason === 'untracked'
                ? SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED
                : gitCheck.reason === 'locked'
                  ? SUPERVISION_WORKTREE_GC_REASONS.GIT_LOCKED
                  : gitCheck.reason === 'unregistered'
                    ? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNREGISTERED
                    : gitCheck.reason === 'head_changed'
                      ? SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH
                      : (gitCheck.inspection?.reason ?? SUPERVISION_WORKTREE_GC_REASONS.GIT_UNAVAILABLE);
            const detail = gitCheck.reason === 'head_changed'
              ? (revalidated.orphan ? 'pair_orphan_head_changed' : 'pair_head_changed')
              : (revalidated.orphan ? 'pair_orphan' : 'pair_kept');
            entries.push({ ...revalidated.entry, action: 'retain', reason, detail });
            await (deps.yieldControl ?? nextTurn)();
            continue;
          }
          removalInspection = gitCheck.inspection;
        }
        const latestParsed = await readMetadata(candidate.candidatePath).catch(() => undefined);
        const metadataUnchanged = Boolean(latestParsed && latestParsed.text === revalidated.metadataText);
        const finalGate = metadataUnchanged
          ? await checkTaskPairFinalMutableGate(
            candidate.candidatePath,
            latestParsed!.metadata,
            candidate.assignmentId,
            input.projectName,
            deps,
            Boolean(revalidated.orphan),
          )
          : 'unauthorized';
        if (finalGate !== 'ok') {
          entries.push({
            ...revalidated.entry,
            action: 'retain',
            reason: finalGate === 'unapplied'
              ? SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH
              : SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE,
            detail: finalGate === 'active_process'
              ? (revalidated.orphan ? 'pair_orphan_process' : 'pair_active_process')
              : finalGate === 'unapplied'
                ? 'pair_unapplied'
                : (revalidated.orphan ? 'pair_orphan_changed' : 'pair_changed'),
          });
          await (deps.yieldControl ?? nextTurn)();
          continue;
        }
      }
      mutations += 1;
      await writeJsonAtomic(journalPath, journal, runId);
      const removedGit = revalidated.repoMissing || await (deps.removeRegisteredWorktree
        ? deps.removeRegisteredWorktree(removalInspection!, candidate.repoPath)
        : removeRegisteredGitWorktree(removalInspection!, candidate.repoPath, { force: !isPairWorktree }));
      if (!removedGit) {
        diagnostics.push({ code: 'git_worktree_remove_failed', assignmentId: candidate.assignmentId });
        const postFailure = await (deps.inspectGit ?? inspectSupervisionGitWorktree)(candidate.repoPath)
          .catch((): SupervisionWorktreeGitInspection => ({ ok: false }));
        const safelyUnchanged = postFailure.ok && postFailure.registered === true;
        entries.push({
          ...revalidated.entry,
          action: 'retain',
          reason: safelyUnchanged
            ? SUPERVISION_WORKTREE_GC_REASONS.APPLY_FAILED
            : SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED,
        });
        if (safelyUnchanged) await unlink(journalPath).catch(() => {});
        await (deps.yieldControl ?? nextTurn)();
        if (!safelyUnchanged) break;
        continue;
      }
      const gitRemovedJournal: GcJournal = {
        ...journal,
        state: 'git_removed',
        updatedAt: deps.now?.() ?? Date.now(),
      };
      await writeJsonAtomic(journalPath, gitRemovedJournal, runId);
      const removedCandidate = await postGitRemoveCandidate(
        journalPath, gitRemovedJournal, root, input.projectName, deps,
      ).catch(() => false);
      if (!removedCandidate) {
        diagnostics.push({ code: 'post_git_remove_revalidation_failed', assignmentId: candidate.assignmentId });
        entries.push({ ...revalidated.entry, action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.RECOVERY_BLOCKED });
        break;
      }
      await unlink(journalPath).catch(() => {});
      deleted += 1;
      releasedBytes += journal.candidateBytes ?? 0;
      entries.push(revalidated.entry);
      await (deps.yieldControl ?? nextTurn)();
    }

    const staleRegistrations: string[] = [];
    for (const commonDir of mode === 'apply' && !registryAvailable ? [] : commonDirs) {
      const rows = await (deps.pruneRegistrations ?? pruneGitRegistrations)(commonDir, mode === 'apply');
      for (const row of rows) if (staleRegistrations.length < 128) staleRegistrations.push(row);
      await (deps.yieldControl ?? nextTurn)();
    }
    const hasMore = scannedPaths.truncated || afterCursor.length > batch.length;
    const artifactRetention = await deps.sweepRetainedArtifacts?.(mode, limit).catch((error) => {
      diagnostics.push({ code: safeErrorCode(error) });
      return undefined;
    });
    return {
      mode,
      runId,
      root,
      scanned: batch.length,
      mutations,
      deleted,
      releasedBytes,
      retained: entries.filter((entry) => entry.action === 'retain').length,
      hasMore,
      ...(hasMore && batch.length ? { nextCursor: batch.at(-1)!.key } : {}),
      lock: mode === 'apply' ? 'acquired' : 'not_required',
      registryAvailable,
      entries,
      staleRegistrations,
      diagnostics,
      ...(artifactRetention ? { artifactRetention } : {}),
    };
  } finally {
    if (lockAcquired) await releaseRunLock(lockPath, runId);
  }
}
