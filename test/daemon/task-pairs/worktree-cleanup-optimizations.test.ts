import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TASK_PAIR_CLONE_EXCLUDE_DIR_NAMES,
  TASK_PAIR_HEAVY_DIR_NAMES,
  TASK_PAIR_HEAVY_STRIP_VERSION,
  TASK_PAIR_WORKSPACE_RETENTION_MS,
  taskPairCanSkipUnpushedOnCleanup,
  taskPairWorkspaceIsUnapplied,
  taskPairWorkspaceRetentionMs,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import { removeSession, upsertSession, type SessionRecord } from '../../../src/store/session-store.js';
import { createSupervisionWorktreeGcDeps } from '../../../src/daemon/supervision-registry-port.js';
import { getSupervisionTaskRegistry } from '../../../src/daemon/supervision-state-store.js';
import { TaskPairStore, setTaskPairStoreForTests } from '../../../src/daemon/task-pairs/store.js';
import { taskPairService } from '../../../src/daemon/task-pairs/service.js';
import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';
import {
  hasOnlyStrippableHeavySymlinks,
  removeEmptySessionParentDir,
  removeTree,
  stripHeavyIgnoredDirs,
  trackedUnder,
} from '../../../src/daemon/task-pairs/workspace-hygiene.js';
import { releaseTaskPairWorkspace } from '../../../src/daemon/task-pairs/workspace.js';
import {
  SUPERVISION_WORKTREE_GC_REASONS,
  createTaskPairBranchPatchCache,
  inspectSupervisionGitWorktree,
  listTaskPairCommitsNotInAnyBranch,
  removeRegisteredGitWorktree,
  resetTaskPairCommitCacheForTests,
  runSupervisionWorktreeGc,
  setTaskPairGitObserverForTests,
  setTier3BranchScanLimitsForTests,
} from '../../../src/daemon/supervision-worktree-gc.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
}

function initRepo(dir: string, gitignore = 'node_modules/\ndist/\n'): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'dev');
  writeFileSync(join(dir, '.gitignore'), gitignore);
  writeFileSync(join(dir, 'app.txt'), 'line1\nline2\nline3\n');
  git(dir, 'add', '.gitignore', 'app.txt');
  git(dir, 'commit', '-qm', 'initial');
  return git(dir, 'rev-parse', 'HEAD');
}

function commitFile(dir: string, rel: string, content: string, message: string): string {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function makePair(overrides: Partial<TaskPairState> & { workspace: TaskPairState['workspace'] }): TaskPairState {
  const now = Date.now();
  return {
    taskId: 'tsk_wgc_test_1',
    title: 'test',
    project: 'proj-a',
    brain: 'deck_wgc_brain',
    executor: 'deck_wgc_exec',
    auditor: 'none',
    status: 'done',
    round: 1,
    blocking: ['P0'],
    flags: [],
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
    ...overrides,
  } as TaskPairState;
}

describe('worktree cleanup optimizations (tsk_11b7d74558)', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'imcodes-wgc-opt-')));
    resetTaskPairCommitCacheForTests();
    setTier3BranchScanLimitsForTests(undefined);
  });

  afterEach(() => {
    setTaskPairGitObserverForTests(undefined);
    resetTaskPairCommitCacheForTests();
    setTier3BranchScanLimitsForTests(undefined);
    rmSync(root, { recursive: true, force: true });
  });

  it('1. expands heavy dir allowlist, safely unlinks untracked heavy symlinks, leaves targets intact, and honors dryRun', async () => {
    for (const dir of ['target', '.venv', 'venv', '__pycache__', '.gradle', '.mypy_cache', '.pytest_cache', '.tox']) {
      expect(TASK_PAIR_HEAVY_DIR_NAMES).toContain(dir);
      expect(TASK_PAIR_CLONE_EXCLUDE_DIR_NAMES).toContain(dir);
    }
    expect(TASK_PAIR_HEAVY_STRIP_VERSION).toBeGreaterThanOrEqual(2);

    const repo = join(root, 'repo-main');
    const base = initRepo(repo, 'node_modules/\n');
    const wtParent = join(root, 'wt', 'imcodes', 'deck_wgc_exec', 'pair_tsk_sym');
    const wt = join(wtParent, 'repo');
    mkdirSync(dirname(wtParent), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', wt, base);

    const externalDeps = join(root, 'external-deps');
    mkdirSync(externalDeps, { recursive: true });
    writeFileSync(join(externalDeps, 'sentinel.txt'), 'intact');
    symlinkSync(externalDeps, join(wt, 'node_modules'));
    commitFile(wt, 'web/index.ts', 'export {};\n', 'track web');
    symlinkSync(externalDeps, join(wt, 'web', 'node_modules'));
    // Non-heavy symlink must never be removed.
    symlinkSync(externalDeps, join(wt, 'my_link'));
    // Tracked file under a heavy-named dir must never be removed.
    commitFile(wt, 'dist/tracked.txt', 'keep', 'track dist');
    git(repo, 'branch', '-f', 'integrated/sym', git(wt, 'rev-parse', 'HEAD'));

    // With non-heavy symlink present, worktree is NOT purely heavy symlinks.
    const mixed = await hasOnlyStrippableHeavySymlinks(wt);
    expect(mixed?.allStrippable).toBe(false);

    // Real strip removes ONLY untracked heavy symlinks; target, tracked dist/, and my_link survive.
    const stripped = await stripHeavyIgnoredDirs(wt);
    expect([...stripped.removed].sort()).toEqual(['node_modules', 'web/node_modules']);
    expect(() => lstatSync(join(wt, 'node_modules'))).toThrow();
    expect(() => lstatSync(join(wt, 'web', 'node_modules'))).toThrow();
    expect(readFileSync(join(externalDeps, 'sentinel.txt'), 'utf8')).toBe('intact');
    expect(existsSync(join(wt, 'dist', 'tracked.txt'))).toBe(true);
    expect(lstatSync(join(wt, 'my_link')).isSymbolicLink()).toBe(true);

    // Re-add only heavy symlinks, touch tracked file mtime, and verify dryRun leaves BOTH symlinks AND .git/index unchanged.
    rmSync(join(wt, 'my_link'));
    symlinkSync(externalDeps, join(wt, 'node_modules'));
    const gitDir = git(wt, 'rev-parse', '--path-format=absolute', '--git-dir');
    const indexPath = join(gitDir, 'index');
    const trackedFile = join(wt, 'app.txt');
    const future = new Date(Date.now() + 60_000);
    utimesSync(trackedFile, future, future);
    const indexHashBefore = createHash('sha256').update(readFileSync(indexPath)).digest('hex');

    const pair = makePair({
      workspace: {
        kind: 'worktree',
        path: wt,
        base,
        createdAt: Date.now() - 10_000,
        status: 'ended',
        endedAt: Date.now() - 10_000,
      },
    });
    const checkOnly = await hasOnlyStrippableHeavySymlinks(wt);
    expect(checkOnly).toEqual({ allStrippable: true, paths: ['node_modules'] });

    const dry = await releaseTaskPairWorkspace(pair, { dryRun: true });
    expect(dry).toEqual({ action: 'removed' });
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(createHash('sha256').update(readFileSync(indexPath)).digest('hex')).toBe(indexHashBefore);

    const gcDry = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'dryRun',
      worktreesRoot: join(root, 'wt'),
    }, {
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
      protectedPaths: [],
      hasProcessInside: async () => false,
    });
    expect(gcDry.deleted).toBe(0);
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(createHash('sha256').update(readFileSync(indexPath)).digest('hex')).toBe(indexHashBefore);

    // Losing ownership right before strip must NOT unlink the symlink!
    let checks = 0;
    const aborted = await releaseTaskPairWorkspace(pair, {
      dryRun: false,
      hasProcessInside: async () => false,
      beforeRemove: () => {
        checks += 1;
        return checks === 1 ? true : false;
      },
    });
    expect(aborted).toEqual({ action: 'skipped' });
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);

    // Active process on an already-integrated worktree MUST block removal!
    expect(await releaseTaskPairWorkspace(pair, { dryRun: false, hasProcessInside: async () => true })).toEqual({ action: 'kept', reason: 'active_process' });
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);

    // Adding a real untracked source file must block both dryRun and real release.
    writeFileSync(join(wt, 'unsaved.ts'), 'export const x = 1;\n');
    expect(await releaseTaskPairWorkspace(pair, { dryRun: true })).toEqual({ action: 'kept', reason: 'untracked' });
    rmSync(join(wt, 'unsaved.ts'));

    // Real release unlinks symlink, removes worktree, and cleans empty deck_wgc_exec parent.
    const real = await releaseTaskPairWorkspace(pair, { dryRun: false, hasProcessInside: async () => false });
    expect(real).toEqual({ action: 'removed' });
    expect(existsSync(wtParent)).toBe(false);
    expect(existsSync(dirname(wtParent))).toBe(false);
    expect(readFileSync(join(externalDeps, 'sentinel.txt'), 'utf8')).toBe('intact');
  });

  it('2. inspectSupervisionGitWorktree handles large untracked directories with --untracked-files=normal', async () => {
    const repo = join(root, 'big-untracked');
    initRepo(repo);
    const bigDir = join(repo, 'huge_generated');
    mkdirSync(bigDir, { recursive: true });
    // Expand size would exceed 1MB maxBuffer under --untracked-files=all when filenames are long.
    const prefix = 'generated_artifact_filename_padding_segment_'.repeat(3);
    for (let i = 0; i < 8_000; i += 1) {
      writeFileSync(join(bigDir, `${prefix}${i}.dat`), '');
    }
    const inspection = await inspectSupervisionGitWorktree(repo, { skipRemoteCheck: true });
    expect(inspection.ok).toBe(true);
    expect(inspection.untracked).toBe(true);
    expect(inspection.dirty).toBe(false);
  });

  it('3a. recognizes whole-range squash-merge by trailer and net-diff patch-id without matching empty diff or ephemeral pair/* refs', async () => {
    const repo = join(root, 'squash-repo');
    const base = initRepo(repo);

    // Case A: True multi-commit squash-merge with matching net diff AND (cherry picked from commit <head>) trailer.
    const wtA = join(root, 'wt-squash-trailer');
    git(repo, 'worktree', 'add', '--detach', wtA, base);
    commitFile(wtA, 'a.txt', 'a1\n', 'part 1');
    const headA = commitFile(wtA, 'b.txt', 'b1\n', 'part 2');
    writeFileSync(join(repo, 'a.txt'), 'a1\n');
    writeFileSync(join(repo, 'b.txt'), 'b1\n');
    git(repo, 'add', 'a.txt', 'b.txt');
    git(repo, 'commit', '-qm', `squash A\n\n(cherry picked from commit ${headA})`);
    expect(await listTaskPairCommitsNotInAnyBranch(wtA, base)).toEqual([]);

    // Case A2 (COUNTEREXAMPLE): only HEAD (commit b) cherry-picked with -x while earlier commit a is MISSING -> MUST stay unintegrated!
    const wtA2 = join(root, 'wt-only-head-picked');
    git(repo, 'worktree', 'add', '--detach', wtA2, base);
    commitFile(wtA2, 'only-a.txt', 'missing-a\n', 'commit a');
    const headA2 = commitFile(wtA2, 'only-b.txt', 'picked-b\n', 'commit b');
    git(repo, 'cherry-pick', '-x', headA2);
    const missingA2 = await listTaskPairCommitsNotInAnyBranch(wtA2, base);
    expect(missingA2 && missingA2.length).toBeGreaterThan(0);

    // Case A3 (COUNTEREXAMPLE): unrelated commit body carrying (cherry picked from commit <head>) trailer -> MUST stay unintegrated!
    const wtA3 = join(root, 'wt-unrelated-trailer');
    git(repo, 'worktree', 'add', '--detach', wtA3, base);
    commitFile(wtA3, 'real-a.txt', 'real-a\n', 'real a');
    const headA3 = commitFile(wtA3, 'real-b.txt', 'real-b\n', 'real b');
    commitFile(repo, 'unrelated-trailer.txt', 'nope\n', `unrelated\n\n(cherry picked from commit ${headA3})`);
    const missingA3 = await listTaskPairCommitsNotInAnyBranch(wtA3, base);
    expect(missingA3 && missingA3.length).toBeGreaterThan(0);

    // Case B: Multi-commit branch squash-merged with identical net diff (no trailer).
    const wtB = join(root, 'wt-squash-net');
    git(repo, 'worktree', 'add', '--detach', wtB, base);
    commitFile(wtB, 'n1.txt', 'one\n', 'net 1');
    commitFile(wtB, 'n2.txt', 'two\n', 'net 2');
    // Single squash commit on dev with identical net diff.
    writeFileSync(join(repo, 'n1.txt'), 'one\n');
    writeFileSync(join(repo, 'n2.txt'), 'two\n');
    git(repo, 'add', 'n1.txt', 'n2.txt');
    git(repo, 'commit', '-qm', 'squash B');
    expect(await listTaskPairCommitsNotInAnyBranch(wtB, base)).toEqual([]);

    // Case C: Ephemeral refs/heads/pair/* branch MUST NOT satisfy integration.
    const wtC = join(root, 'wt-ephemeral');
    git(repo, 'worktree', 'add', '--detach', wtC, base);
    commitFile(wtC, 'eph1.txt', 'e1\n', 'eph 1');
    const headC = commitFile(wtC, 'eph2.txt', 'e2\n', 'eph 2');
    git(repo, 'branch', 'pair/tsk_other', headC);
    const missingC = await listTaskPairCommitsNotInAnyBranch(wtC, base);
    expect(missingC && missingC.length).toBeGreaterThan(0);

    // Case D: Self-reverting multi-commit range (empty net diff) must NOT falsely match unrelated commits.
    const wtD = join(root, 'wt-revert');
    git(repo, 'worktree', 'add', '--detach', wtD, base);
    commitFile(wtD, 'temp.txt', 'hello\n', 'add temp');
    rmSync(join(wtD, 'temp.txt'));
    git(wtD, 'add', '-A');
    git(wtD, 'commit', '-qm', 'revert temp');
    const missingD = await listTaskPairCommitsNotInAnyBranch(wtD, base);
    expect(missingD && missingD.length).toBeGreaterThan(0);
  });

  it('3b. Tier-3 matches concurrent pure EOF append cherry-pick without -x, while rejecting real conflict/mid-file overlap', async () => {
    const repo = join(root, 'eof-repo');
    const base = initRepo(repo);

    // Pair appends feat-b at EOF.
    const wt = join(root, 'wt-eof');
    git(repo, 'worktree', 'add', '--detach', wt, base);
    commitFile(wt, 'app.txt', 'line1\nline2\nline3\nfeat-b\n', 'add feat-b');

    // dev concurrently appends feat-a at EOF, then receives feat-b (no -x trailer).
    commitFile(repo, 'app.txt', 'line1\nline2\nline3\nfeat-a\n', 'add feat-a');
    commitFile(repo, 'app.txt', 'line1\nline2\nline3\nfeat-a\nfeat-b\n', 'add feat-b');
    expect(await listTaskPairCommitsNotInAnyBranch(wt, base)).toEqual([]);

    // Counterexample: concurrent pure insert at same MIDDLE line must NOT match as EOF append.
    const wtMid = join(root, 'wt-mid');
    git(repo, 'worktree', 'add', '--detach', wtMid, base);
    commitFile(wtMid, 'app.txt', 'line1\nmid-b\nline2\nline3\n', 'add mid-b');
    const repo2 = join(root, 'mid-repo');
    const base2 = initRepo(repo2);
    const wtMid2 = join(root, 'wt-mid-2');
    git(repo2, 'worktree', 'add', '--detach', wtMid2, base2);
    commitFile(wtMid2, 'app.txt', 'line1\nmid-b\nline2\nline3\n', 'add mid-b');
    commitFile(repo2, 'app.txt', 'line1\nmid-a\nline2\nline3\n', 'add mid-a');
    commitFile(repo2, 'app.txt', 'line1\nmid-a\nmid-b\nline2\nline3\n', 'add mid-b');
    const midMissing = await listTaskPairCommitsNotInAnyBranch(wtMid2, base2);
    expect(midMissing && midMissing.length).toBeGreaterThan(0);
  });

  it('3c. pooled commonAnchor overflow falls back per-worktree without poisoning newer worktrees', async () => {
    const repo = join(root, 'anchor-repo');
    const oldBase = initRepo(repo);
    for (let i = 0; i < 6; i += 1) {
      commitFile(repo, `filler-${i}.txt`, `${i}\n`, `filler ${i}`);
    }
    const recentBase = git(repo, 'rev-parse', 'HEAD');

    const wtOld = join(root, 'wt-old');
    const wtNew1 = join(root, 'wt-new-1');
    const wtNew2 = join(root, 'wt-new-2');
    git(repo, 'worktree', 'add', '--detach', wtOld, oldBase);
    git(repo, 'worktree', 'add', '--detach', wtNew1, recentBase);
    git(repo, 'worktree', 'add', '--detach', wtNew2, recentBase);
    commitFile(wtOld, 'old.txt', 'old\n', 'old unmerged');
    commitFile(wtNew1, 'app.txt', 'line1\nline2\nline3\nnew-1\n', 'new feat 1');
    commitFile(wtNew2, 'app.txt', 'line1\nline2\nline3\nnew-2\n', 'new feat 2');
    // Shift dev with a concurrent EOF append so BOTH wtNew1 and wtNew2 genuinely need Tier-3!
    commitFile(repo, 'app.txt', 'line1\nline2\nline3\nshift\n', 'shift dev');
    commitFile(repo, 'app.txt', 'line1\nline2\nline3\nshift\nnew-1\n', 'new feat 1');
    commitFile(repo, 'app.txt', 'line1\nline2\nline3\nshift\nnew-1\nnew-2\n', 'new feat 2');

    // Add enough branches so the fast index path (>8 refs) is actually exercised and pooled anchor overflows maxRangeCommits=4.
    for (let i = 0; i < 9; i += 1) {
      git(repo, 'branch', `extra/b${i}`, recentBase);
    }

    const logCalls: Array<{ cmd: string; stdin: string }> = [];
    setTaskPairGitObserverForTests((event) => {
      if (event.phase === 'start' && (event.subcommand === 'log' || event.args.includes('--use-mailmap'))) {
        logCalls.push({ cmd: event.args.join(' '), stdin: event.stdin ?? '' });
      }
    });
    setTier3BranchScanLimitsForTests({ maxRangeCommits: 4 });
    const cache = createTaskPairBranchPatchCache();
    cache.registerWorktreeBase(wtOld, oldBase);
    cache.registerWorktreeBase(wtNew1, recentBase);
    cache.registerWorktreeBase(wtNew2, recentBase);

    const oldMissing = await listTaskPairCommitsNotInAnyBranch(wtOld, oldBase, { cache });
    expect(oldMissing && oldMissing.length).toBeGreaterThan(0);
    // Overflowing pooled Tier-3 anchor scan (`^<oldBase>`) ran at most once per distinct ref set (primary + all).
    const scansAfterOld = logCalls.filter(
      (call) => call.cmd.includes('--max-count=') && call.stdin.includes(`^${oldBase}`),
    ).length;
    expect(scansAfterOld).toBe(2);
    // Neither newer worktree is poisoned by wtOld overflowing pooled commonAnchor.
    expect(await listTaskPairCommitsNotInAnyBranch(wtNew1, recentBase, { cache })).toEqual([]);
    expect(await listTaskPairCommitsNotInAnyBranch(wtNew2, recentBase, { cache })).toEqual([]);
    // Neither newer worktree may re-scan the already-failed pooled `^<oldBase>` anchor.
    const scansAfterNew = logCalls.filter(
      (call) => call.cmd.includes('--max-count=') && call.stdin.includes(`^${oldBase}`),
    ).length;
    expect(scansAfterNew).toBe(scansAfterOld);
  });

  it('4. skips unpushed for dismissed immediately and cancelled after 48h while enforcing dirty/active_process guards', async () => {
    const repo = join(root, 'lifecycle-repo');
    const base = initRepo(repo);
    const now = Date.now();

    const makeWt = (id: string) => {
      const wt = join(root, `wt-${id}`, 'repo');
      mkdirSync(dirname(wt), { recursive: true });
      git(repo, 'worktree', 'add', '--detach', wt, base);
      commitFile(wt, `${id}.txt`, `unpushed-${id}\n`, `unpushed ${id}`);
      return wt;
    };

    // Dismissed pair skips unpushed immediately, still respects dirty.
    const wtDis = makeWt('dis');
    const disPair = makePair({
      taskId: 'tsk_dis',
      status: 'done',
      integrationDismissedAt: now - 1000,
      workspace: { kind: 'worktree', path: wtDis, base, createdAt: now - 2000, status: 'ended', endedAt: now - 2000 },
    });
    expect(taskPairCanSkipUnpushedOnCleanup(disPair, now)).toBe(true);
    writeFileSync(join(wtDis, 'app.txt'), 'dirty\n');
    expect(await releaseTaskPairWorkspace(disPair, { now })).toEqual({ action: 'kept', reason: 'dirty' });
    git(wtDis, 'checkout', '--', 'app.txt');
    expect(await releaseTaskPairWorkspace(disPair, { now, hasProcessInside: async () => true })).toEqual({ action: 'kept', reason: 'active_process' });
    expect(await releaseTaskPairWorkspace(disPair, { now, hasProcessInside: async () => false })).toEqual({ action: 'removed' });

    // Cancelled pair keeps unpushed within 48h grace, removes after 48h (no bundle backup).
    const wtCan = makeWt('can');
    const canPair = makePair({
      taskId: 'tsk_can',
      status: 'cancelled',
      workspace: { kind: 'worktree', path: wtCan, base, createdAt: now - 5000, status: 'ended', endedAt: now - 3600_000 },
    });
    expect(taskPairCanSkipUnpushedOnCleanup(canPair, now)).toBe(false);
    expect(await releaseTaskPairWorkspace(canPair, { now })).toEqual({ action: 'kept', reason: 'unpushed' });
    const afterGrace = now + TASK_PAIR_WORKSPACE_RETENTION_MS;
    expect(taskPairCanSkipUnpushedOnCleanup(canPair, afterGrace)).toBe(true);
    expect(await releaseTaskPairWorkspace(canPair, { now: afterGrace, hasProcessInside: async () => false })).toEqual({ action: 'removed' });
  });

  it('5. honors explicit minAgeMs on dir workspaces while keeping default 48h sweep window and removes read-only trees', async () => {
    const dirPair = makePair({
      workspace: { kind: 'dir', path: join(root, 'plain-dir'), createdAt: Date.now(), status: 'ended', endedAt: Date.now() },
    });
    expect(taskPairWorkspaceRetentionMs(dirPair, 0)).toBe(TASK_PAIR_WORKSPACE_RETENTION_MS);
    expect(taskPairWorkspaceRetentionMs(dirPair, 0, { explicitMinAgeMs: 0 })).toBe(0);

    const roDir = join(root, 'ro-workspace');
    const nested = join(roDir, 'sub');
    mkdirSync(nested, { recursive: true });
    const roFile = join(nested, 'locked.txt');
    writeFileSync(roFile, 'readonly');
    chmodSync(roFile, 0o400);
    chmodSync(nested, 0o500);
    await removeTree(roDir);
    if (process.getuid?.() !== 0) {
      const blockedParent = join(root, 'eacces-parent');
      const blockedChild = join(blockedParent, 'child');
      mkdirSync(blockedChild, { recursive: true });
      chmodSync(blockedParent, 0o000);
      try {
        await expect(removeTree(blockedChild)).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        chmodSync(blockedParent, 0o700);
      }
      expect(existsSync(blockedChild)).toBe(true);
    }
    expect(existsSync(roDir)).toBe(false);
  });

  it('6. reclaims orphan pair_* safely with strict cross-project commonDir isolation and cleans empty deck_* parents', async () => {
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const baseA = initRepo(repoA);
    const baseB = initRepo(repoB);
    const wtRoot = join(root, 'worktrees');
    const oldIso = new Date(Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000).toISOString();

    const makeOrphan = (session: string, id: string, repo: string, base: string, withRepo = true) => {
      const assignmentDir = join(wtRoot, 'imcodes', session, id);
      const repoDir = join(assignmentDir, 'repo');
      if (withRepo) {
        mkdirSync(dirname(assignmentDir), { recursive: true });
        git(repo, 'worktree', 'add', '--detach', repoDir, base);
      } else {
        mkdirSync(assignmentDir, { recursive: true });
      }
      writeFileSync(join(assignmentDir, 'metadata.json'), JSON.stringify({
        taskId: id.replace(/^pair_/, ''),
        assignmentId: id,
        sessionName: session,
        baseRevision: base,
        repoPath: repoDir,
        createdAt: oldIso,
      }));
      return assignmentDir;
    };

    const orphanA = makeOrphan('deck_exec_a', 'pair_tsk_orphan_a', repoA, baseA, true);
    const orphanB = makeOrphan('deck_exec_b', 'pair_tsk_orphan_b', repoB, baseB, true);
    const shellOrphan = makeOrphan('deck_exec_shell', 'pair_tsk_orphan_shell', repoA, baseA, false);
    const commonA = git(repoA, 'rev-parse', '--path-format=absolute', '--git-common-dir');

    const res = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
      limit: 10,
    }, {
      reclaimOrphans: true,
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: false }),
      resolveAllowedCommonDirs: () => new Set([commonA]),
      resolveForeignCommonDirs: () => new Set(),
      isForeignProjectSession: (session) => session === 'deck_exec_b',
      hasProcessInside: async () => false,
    });

    expect(res.deleted).toBe(2);
    expect(existsSync(orphanA)).toBe(false);
    expect(existsSync(dirname(orphanA))).toBe(false); // empty deck_exec_a removed
    expect(existsSync(shellOrphan)).toBe(false);
    expect(existsSync(dirname(shellOrphan))).toBe(false); // empty deck_exec_shell removed
    expect(existsSync(orphanB)).toBe(true); // foreign repo B MUST survive!
    const bEntry = res.entries.find((e) => e.assignmentId === 'pair_tsk_orphan_b');
    expect(bEntry).toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH });

    // removeEmptySessionParentDir must never remove non-deck_* or root directories.
    const safeDir = join(wtRoot, 'imcodes', 'other', 'child');
    mkdirSync(safeDir, { recursive: true });
    expect(await removeEmptySessionParentDir(safeDir, wtRoot)).toBe(false);
    expect(existsSync(dirname(safeDir))).toBe(true);
  });

  it('7. keeps project-specific ignores out of base TS code and adds web/artifacts/ to .gitignore', () => {
    const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore.split(/\r?\n/u)).toContain('web/artifacts/');
    for (const rel of ['shared/task-pair.ts', 'src/daemon/task-pairs/workspace-hygiene.ts', 'src/daemon/task-pairs/workspace.ts', 'src/daemon/supervision-worktree-gc.ts']) {
      const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
      expect(content).not.toContain('web/artifacts');
      expect(content).not.toContain('.pair-');
    }
  });

  it('8. production createSupervisionWorktreeGcDeps isolates shared commonDir and foreign repo/ orphan sessions', async () => {
    const sharedRepo = join(root, 'shared-repo');
    const foreignRepo = join(root, 'foreign-repo');
    const baseShared = initRepo(sharedRepo);
    const baseForeign = initRepo(foreignRepo);
    const wtRoot = join(root, 'prod-wt');
    const oldIso = new Date(Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000).toISOString();

    const makeSession = (name: string, projectName: string, projectDir: string): SessionRecord => ({
      name,
      projectName,
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 2,
    } as SessionRecord);

    const sNames = ['deck_wgc_px_brain', 'deck_wgc_py_brain', 'deck_wgc_pz_brain'];
    upsertSession(makeSession(sNames[0]!, 'proj-wgc-x', sharedRepo));
    upsertSession(makeSession(sNames[1]!, 'proj-wgc-y', sharedRepo));
    upsertSession(makeSession(sNames[2]!, 'proj-wgc-z', foreignRepo));

    const makeOrphan = (session: string, id: string, repo: string, base: string) => {
      const assignmentDir = join(wtRoot, 'imcodes', session, id);
      const repoDir = join(assignmentDir, 'repo');
      mkdirSync(dirname(assignmentDir), { recursive: true });
      git(repo, 'worktree', 'add', '--detach', repoDir, base);
      writeFileSync(join(assignmentDir, 'metadata.json'), JSON.stringify({
        taskId: id.replace(/^pair_/, ''),
        assignmentId: id,
        sessionName: session,
        baseRevision: base,
        repoPath: repoDir,
        createdAt: oldIso,
      }));
      return assignmentDir;
    };

    const sharedOrphan = makeOrphan(sNames[0]!, 'pair_tsk_shared', sharedRepo, baseShared);
    const foreignSessionOrphan = makeOrphan(sNames[1]!, 'pair_tsk_fsess', sharedRepo, baseShared);
    const foreignRepoOrphan = makeOrphan(sNames[0]!, 'pair_tsk_frepo', foreignRepo, baseForeign);

    try {
      const prodDeps = createSupervisionWorktreeGcDeps();
      const res = await runSupervisionWorktreeGc({
        projectName: 'proj-wgc-x',
        mode: 'apply',
        worktreesRoot: wtRoot,
        limit: 10,
      }, {
        ...prodDeps,
        resolveTaskPairWorktree: () => ({ available: true, found: false }),
        hasProcessInside: async () => false,
      });

      expect(res.deleted).toBe(0);
      expect(existsSync(sharedOrphan)).toBe(true);
      expect(existsSync(foreignSessionOrphan)).toBe(true);
      expect(existsSync(foreignRepoOrphan)).toBe(true);
      expect(res.entries.find((e) => e.assignmentId === 'pair_tsk_shared')).toMatchObject({
        action: 'retain',
        reason: SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH,
        detail: 'pair_orphan_shared_repo',
      });
      expect(res.entries.find((e) => e.assignmentId === 'pair_tsk_fsess')).toMatchObject({
        action: 'retain',
        reason: SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH,
        detail: 'pair_orphan_session',
      });
      expect(res.entries.find((e) => e.assignmentId === 'pair_tsk_frepo')).toMatchObject({
        action: 'retain',
        reason: SUPERVISION_WORKTREE_GC_REASONS.PROJECT_MISMATCH,
        detail: 'pair_orphan_foreign_repo',
      });
    } finally {
      for (const name of sNames) removeSession(name);
    }
  });

  it('9. sweepWorkspaces wakes periodic worktree GC for registered session projects even with zero ended pairs', async () => {
    const store = new TaskPairStore(join(root, 'empty-pairs.sqlite'));
    setTaskPairStoreForTests(store);
    const sessName = 'deck_wgc_wake_brain';
    upsertSession({
      name: sessName,
      projectName: 'proj-wgc-wake',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: root,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 2,
    } as SessionRecord);
    const registry = getSupervisionTaskRegistry();
    const spy = vi.spyOn(registry, 'requestWorktreeGc').mockImplementation(() => {});
    try {
      const now = Date.now() + 2 * 60 * 60_000;
      await taskPairService.sweepWorkspaces(now);
      expect(spy).toHaveBeenCalledWith('proj-wgc-wake', now);
    } finally {
      spy.mockRestore();
      removeSession(sessName);
      setTaskPairStoreForTests(undefined);
    }
  });

  it('10. gcWorkspaces reports failed with EACCES detail and leaves workspace status non-removed', async () => {
    if (process.getuid?.() === 0) return;
    const store = new TaskPairStore(join(root, 'eacces-pairs.sqlite'));
    setTaskPairStoreForTests(store);
    const blockedParent = join(root, 'gc-eacces-parent');
    const blockedDir = join(blockedParent, 'pair-dir');
    mkdirSync(blockedDir, { recursive: true });
    const now = Date.now();
    const pair = makePair({
      taskId: 'tsk_gc_eacces',
      project: 'proj-gc-eacces',
      brain: 'deck_gc_eacces_brain',
      status: 'done',
      workspace: {
        kind: 'dir',
        path: blockedDir,
        createdAt: now - 10_000,
        status: 'ended',
        endedAt: now - 10_000,
      },
    });
    putTaskPairFixture(store, 'proj-gc-eacces', pair);
    chmodSync(blockedParent, 0o000);
    try {
      const entries = await taskPairService.gcWorkspaces('proj-gc-eacces', 'deck_gc_eacces_brain', {
        dryRun: false,
        minAgeMs: 0,
        now,
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: 'failed' });
      expect(entries[0]?.detail).toMatch(/EACCES/u);
      expect(store.getPair('proj-gc-eacces', 'tsk_gc_eacces')?.state.workspace?.status).not.toBe('removed');
    } finally {
      chmodSync(blockedParent, 0o700);
      setTaskPairStoreForTests(undefined);
    }
  });

  it('11. runSupervisionWorktreeGc apply mode blocks heavy symlink unlink on active process or ownership loss', async () => {
    const repo = join(root, 'gc-apply-repo');
    const base = initRepo(repo, 'node_modules/\n');
    const wtRoot = join(root, 'gc-apply-wt');
    const assignmentDir = join(wtRoot, 'imcodes', 'deck_wgc_exec', 'pair_tsk_apply_guard');
    const wt = join(assignmentDir, 'repo');
    mkdirSync(dirname(assignmentDir), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', wt, base);
    const ext = join(root, 'gc-apply-ext');
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, 'keep.txt'), 'ok');
    symlinkSync(ext, join(wt, 'node_modules'));
    writeFileSync(join(assignmentDir, 'metadata.json'), JSON.stringify({
      taskId: 'tsk_apply_guard',
      assignmentId: 'pair_tsk_apply_guard',
      sessionName: 'deck_wgc_exec',
      baseRevision: base,
      repoPath: wt,
      createdAt: new Date(Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000).toISOString(),
    }));

    // (a) Active process on integrated pair worktree with heavy symlink MUST NOT unlink.
    const activeRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
      hasProcessInside: async () => true,
    });
    expect(activeRes.deleted).toBe(0);
    expect(activeRes.entries[0]).toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, detail: 'pair_active_process' });
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);

    // (b) Ownership lost right before strip MUST NOT unlink.
    let lookups = 0;
    const lostRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => {
        lookups += 1;
        // Lookup 1: plan initial; Lookup 2: plan finalPairGate; Lookup 3: revalidate initial; Lookup 4: stillEligible right before strip.
        return lookups < 4
          ? { available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }
          : { available: true, found: true, projectName: 'proj-a', terminal: false, retentionElapsed: false };
      },
      hasProcessInside: async () => false,
    });
    expect(lookups).toBe(4);
    expect(lostRes.deleted).toBe(0);
    expect(lostRes.entries[0]).toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, detail: 'pair_changed' });
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(ext, 'keep.txt'), 'utf8')).toBe('ok');
  });

  it('12. runSupervisionWorktreeGc blocks deletion when candidate becomes active during commit scan or byte measurement', async () => {
    const repo = join(root, 'gc-race-repo');
    const base = initRepo(repo, 'node_modules/\n');
    const wtRoot = join(root, 'gc-race-wt');
    const assignmentDir = join(wtRoot, 'imcodes', 'deck_wgc_exec', 'pair_tsk_race');
    const wt = join(assignmentDir, 'repo');
    mkdirSync(dirname(assignmentDir), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', wt, base);
    writeFileSync(join(assignmentDir, 'metadata.json'), JSON.stringify({
      taskId: 'tsk_race',
      assignmentId: 'pair_tsk_race',
      sessionName: 'deck_wgc_exec',
      baseRevision: base,
      repoPath: wt,
      createdAt: new Date(Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000).toISOString(),
    }));

    // (a) Active process appears during the 2nd commit scan (revalidate pass).
    let activeA = false;
    let countCalls = 0;
    let removeCalledA = false;
    const scanRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
      countTaskPairCommitsNotInAnyBranch: async () => {
        countCalls += 1;
        if (countCalls === 2) activeA = true;
        return 0;
      },
      hasProcessInside: async () => activeA,
      removeRegisteredWorktree: async () => {
        removeCalledA = true;
        return false;
      },
    });
    expect(countCalls).toBe(2);
    expect(removeCalledA).toBe(false);
    expect(scanRes.deleted).toBe(0);
    expect(scanRes.entries[0]).toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, detail: 'pair_active_process' });
    expect(existsSync(wt)).toBe(true);

    // (b) Active process appears during measureDirectoryBytes (right before journal/delete).
    let activeB = false;
    let removeCalledB = false;
    const measureRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
      countTaskPairCommitsNotInAnyBranch: async () => 0,
      measureDirectoryBytes: async () => {
        activeB = true;
        return 123;
      },
      hasProcessInside: async () => activeB,
      removeRegisteredWorktree: async () => {
        removeCalledB = true;
        return false;
      },
    });
    expect(removeCalledB).toBe(false);
    expect(measureRes.deleted).toBe(0);
    expect(measureRes.entries[0]).toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE, detail: 'pair_active_process' });
    expect(existsSync(wt)).toBe(true);
  });

  it('13. releaseTaskPairWorkspace re-checks ownership after async process check for dir and shell, and aborts strip on mid-strip active process', async () => {
    // (a) dir: owner flips to reopened during async hasProcessInside -> skipped, dir survives.
    const plainDir = join(root, 'dir-owner-race');
    mkdirSync(plainDir, { recursive: true });
    let ownerAllowedDir = true;
    const dirPair = makePair({
      taskId: 'tsk_dir_race',
      workspace: { kind: 'dir', path: plainDir, createdAt: Date.now() - 10_000, status: 'ended', endedAt: Date.now() - 10_000 },
    });
    const dirRes = await releaseTaskPairWorkspace(dirPair, {
      hasProcessInside: async () => {
        ownerAllowedDir = false;
        return false;
      },
      beforeRemove: () => ownerAllowedDir,
    });
    expect(dirRes).toEqual({ action: 'skipped' });
    expect(existsSync(plainDir)).toBe(true);

    // (b) missing-repo/ shell: owner flips during async hasProcessInside -> skipped, shell survives.
    const shellRoot = join(root, 'shell-owner-race');
    mkdirSync(shellRoot, { recursive: true });
    let ownerAllowedShell = true;
    const shellPair = makePair({
      taskId: 'tsk_shell_race',
      workspace: { kind: 'worktree', path: join(shellRoot, 'repo'), createdAt: Date.now() - 10_000, status: 'ended', endedAt: Date.now() - 10_000 },
    });
    const shellRes = await releaseTaskPairWorkspace(shellPair, {
      hasProcessInside: async () => {
        ownerAllowedShell = false;
        return false;
      },
      beforeRemove: () => ownerAllowedShell,
    });
    expect(shellRes).toEqual({ action: 'skipped' });
    expect(existsSync(shellRoot)).toBe(true);

    // (c) worktree with two heavy symlinks: process appears mid-strip -> aborts with active_process, second symlink survives.
    const repo = join(root, 'mid-strip-repo');
    const base = initRepo(repo, 'node_modules/\n');
    const wt = join(root, 'mid-strip-wt', 'repo');
    mkdirSync(dirname(wt), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', wt, base);
    commitFile(wt, 'web/index.ts', 'export {};\n', 'track web');
    git(repo, 'branch', '-f', 'integrated/mid-strip', git(wt, 'rev-parse', 'HEAD'));
    const ext = join(root, 'mid-strip-ext');
    mkdirSync(ext, { recursive: true });
    symlinkSync(ext, join(wt, 'node_modules'));
    symlinkSync(ext, join(wt, 'web', 'node_modules'));
    let processChecks = 0;
    const stripPair = makePair({
      taskId: 'tsk_mid_strip',
      workspace: { kind: 'worktree', path: wt, base, createdAt: Date.now() - 10_000, status: 'ended', endedAt: Date.now() - 10_000 },
    });
    const midRes = await releaseTaskPairWorkspace(stripPair, {
      hasProcessInside: async () => {
        processChecks += 1;
        // Check 1: initialGate (false); Check 2: first symlink (false); Check 3: second symlink (true -> abort!).
        return processChecks >= 3;
      },
    });
    expect(midRes).toEqual({ action: 'kept', reason: 'active_process' });
    expect(processChecks).toBeGreaterThanOrEqual(3);
    expect(existsSync(wt)).toBe(true);
    expect(lstatSync(join(wt, 'web', 'node_modules')).isSymbolicLink()).toBe(true);
  });

  it('14. unapplied non-git git_init/cow done+dismissed worktrees are never stripped or deleted by release or supervision GC past 48h', async () => {
    const repo = join(root, 'nongit-unapplied-repo');
    const base = initRepo(repo, 'node_modules/\n');
    const wtRoot = join(root, 'nongit-unapplied-wt');
    const assignmentDir = join(wtRoot, 'imcodes', 'deck_wgc_exec', 'pair_tsk_nongit_u');
    const wt = join(assignmentDir, 'repo');
    mkdirSync(dirname(assignmentDir), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', wt, base);
    commitFile(wt, 'unique-nongit.txt', 'must keep\n', 'unique unapplied commit');
    const ext = join(root, 'nongit-ext');
    mkdirSync(ext, { recursive: true });
    symlinkSync(ext, join(wt, 'node_modules'));
    const oldEndedAt = Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000;
    writeFileSync(join(assignmentDir, 'metadata.json'), JSON.stringify({
      taskId: 'tsk_nongit_u',
      assignmentId: 'pair_tsk_nongit_u',
      sessionName: 'deck_wgc_exec',
      baseRevision: base,
      repoPath: wt,
      createdAt: new Date(oldEndedAt).toISOString(),
    }));

    const store = new TaskPairStore(join(root, 'nongit-pairs.sqlite'));
    setTaskPairStoreForTests(store);
    try {
      const conflictPair = makePair({
        taskId: 'tsk_nongit_u',
        project: 'proj-ng',
        status: 'done',
        integrationDismissedAt: oldEndedAt + 1000,
        workspace: {
          kind: 'worktree',
          path: wt,
          base,
          createdAt: oldEndedAt - 1000,
          status: 'ended',
          endedAt: oldEndedAt,
          nonGit: { mode: 'git_init', applyBack: { status: 'conflict', at: oldEndedAt } },
        },
      });
      putTaskPairFixture(store, 'proj-ng', conflictPair);

      // Shared predicate & direct release both block unapplied even with dismiss + >48h.
      expect(taskPairWorkspaceIsUnapplied(conflictPair)).toBe(true);
      expect(taskPairCanSkipUnpushedOnCleanup(conflictPair, Date.now())).toBe(false);
      expect(await releaseTaskPairWorkspace(conflictPair, { hasProcessInside: async () => false })).toEqual({ action: 'kept', reason: 'unapplied' });

      // Production registry exposes unapplied: true and skipUnpushed: false.
      const prodDeps = createSupervisionWorktreeGcDeps();
      const ref = await prodDeps.resolveTaskPairWorktree!({ taskId: 'tsk_nongit_u', repoPath: wt });
      expect(ref).toMatchObject({ available: true, found: true, projectName: 'proj-ng', terminal: true, retentionElapsed: true, skipUnpushed: false, unapplied: true });

      const retainedRes = await runSupervisionWorktreeGc({
        projectName: 'proj-ng',
        mode: 'apply',
        worktreesRoot: wtRoot,
      }, {
        ...prodDeps,
        protectedPaths: [],
        hasProcessInside: async () => false,
      });
      expect(retainedRes.deleted).toBe(0);
      expect(retainedRes.entries[0]).toMatchObject({
        action: 'retain',
        reason: SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH,
        detail: 'pair_unapplied',
      });
      expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(wt, 'unique-nongit.txt'), 'utf8')).toBe('must keep\n');

      // Also verify cow with missing applyBack is treated as unapplied.
      const cowPair = makePair({
        taskId: 'tsk_cow_u',
        project: 'proj-ng',
        status: 'done',
        integrationDismissedAt: oldEndedAt + 1000,
        workspace: {
          kind: 'dir',
          path: join(root, 'cow-dir'),
          createdAt: oldEndedAt - 1000,
          status: 'ended',
          endedAt: oldEndedAt,
          nonGit: { mode: 'cow' },
        },
      });
      expect(taskPairWorkspaceIsUnapplied(cowPair)).toBe(true);
      expect(taskPairCanSkipUnpushedOnCleanup(cowPair, Date.now())).toBe(false);

      // Positive control: once applyBack is 'applied', dismissed git_init is eligible and reclaimed by supervision GC.
      putTaskPairFixture(store, 'proj-ng', {
        ...conflictPair,
        workspace: {
          ...conflictPair.workspace!,
          nonGit: { mode: 'git_init', applyBack: { status: 'applied', at: oldEndedAt + 2000 } },
        },
      });
      const appliedRef = await prodDeps.resolveTaskPairWorktree!({ taskId: 'tsk_nongit_u', repoPath: wt });
      expect(appliedRef).toMatchObject({ available: true, found: true, skipUnpushed: true });
      expect(appliedRef.unapplied).toBeUndefined();

      const deletedRes = await runSupervisionWorktreeGc({
        projectName: 'proj-ng',
        mode: 'apply',
        worktreesRoot: wtRoot,
      }, {
        ...prodDeps,
        protectedPaths: [],
        hasProcessInside: async () => false,
      });
      expect(deletedRes.deleted).toBe(1);
      expect(existsSync(assignmentDir)).toBe(false);
    } finally {
      setTaskPairStoreForTests(undefined);
    }
  });

  it('15. re-verifies Git cleanliness and HEAD after byte measurement and uses non-force remove for clean pair worktrees', async () => {
    const repo = join(root, 'gc-dirty-race-repo');
    const base = initRepo(repo, 'node_modules/\n');
    const wtRoot = join(root, 'gc-dirty-race-wt');
    const assignmentDir = join(wtRoot, 'imcodes', 'deck_wgc_exec', 'pair_tsk_dirty_race');
    const wt = join(assignmentDir, 'repo');
    mkdirSync(dirname(assignmentDir), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', wt, base);
    writeFileSync(join(assignmentDir, 'metadata.json'), JSON.stringify({
      taskId: 'tsk_dirty_race',
      assignmentId: 'pair_tsk_dirty_race',
      sessionName: 'deck_wgc_exec',
      baseRevision: base,
      repoPath: wt,
      createdAt: new Date(Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000).toISOString(),
    }));

    // (a) Tracked edit + new untracked file saved during measureDirectoryBytes -> remove NOT called, files intact.
    let removeCalledA = false;
    let mutatedA = false;
    const dirtyRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
      hasProcessInside: async () => false,
      measureDirectoryBytes: async () => {
        if (!mutatedA) {
          mutatedA = true;
          writeFileSync(join(wt, 'app.txt'), 'unsaved editor change\n');
          writeFileSync(join(wt, 'new-source.ts'), 'export const keepMe = 1;\n');
        }
        return 42;
      },
      removeRegisteredWorktree: async () => {
        removeCalledA = true;
        return false;
      },
    });
    expect(removeCalledA).toBe(false);
    expect(dirtyRes.deleted).toBe(0);
    expect(dirtyRes.entries[0]).toMatchObject({ action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.DIRTY });
    expect(readFileSync(join(wt, 'app.txt'), 'utf8')).toBe('unsaved editor change\n');
    expect(readFileSync(join(wt, 'new-source.ts'), 'utf8')).toBe('export const keepMe = 1;\n');

    // (c) Direct non-force removeRegisteredGitWorktree refuses removal when untracked file exists.
    const dirtyInspection = await inspectSupervisionGitWorktree(wt, { skipRemoteCheck: true });
    expect(await removeRegisteredGitWorktree(dirtyInspection, wt, { force: false })).toBe(false);
    expect(existsSync(join(wt, 'new-source.ts'))).toBe(true);

    // Clean worktree again, then (b) new commit (HEAD moves) during measureDirectoryBytes -> remove NOT called!
    git(wt, 'checkout', '--', 'app.txt');
    rmSync(join(wt, 'new-source.ts'));
    let removeCalledB = false;
    let mutatedB = false;
    const headRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
      hasProcessInside: async () => false,
      measureDirectoryBytes: async () => {
        if (!mutatedB) {
          mutatedB = true;
          commitFile(wt, 'late-commit.txt', 'committed late\n', 'late commit');
        }
        return 64;
      },
      removeRegisteredWorktree: async () => {
        removeCalledB = true;
        return false;
      },
    });
    expect(removeCalledB).toBe(false);
    expect(headRes.deleted).toBe(0);
    expect(headRes.entries[0]).toMatchObject({
      action: 'retain',
      reason: SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH,
      detail: 'pair_head_changed',
    });
    expect(readFileSync(join(wt, 'late-commit.txt'), 'utf8')).toBe('committed late\n');
  });

  it('16. stripHeavyIgnoredDirs rejects symlink replaced by regular file or directory and re-checks ignore eligibility', async () => {
    const ext = join(root, 'replace-ext');
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, 'sentinel.txt'), 'intact');

    // (a) Trailing-slash untracked heavy symlink replaced by regular file -> skipped type_changed, file intact.
    const repoA = join(root, 'replace-a');
    initRepo(repoA, 'node_modules/\n');
    symlinkSync(ext, join(repoA, 'node_modules'));
    const resA = await stripHeavyIgnoredDirs(repoA, {
      stillEligible: () => {
        rmSync(join(repoA, 'node_modules'));
        writeFileSync(join(repoA, 'node_modules'), 'real regular file');
        return true;
      },
    });
    expect(resA.removed).toEqual([]);
    expect(resA.skipped).toContainEqual({ path: 'node_modules', reason: 'type_changed' });
    expect(readFileSync(join(repoA, 'node_modules'), 'utf8')).toBe('real regular file');
    expect(readFileSync(join(ext, 'sentinel.txt'), 'utf8')).toBe('intact');

    // (b) Trailing-slash untracked heavy symlink replaced by regular directory -> skipped type_changed, dir intact.
    const repoB = join(root, 'replace-b');
    initRepo(repoB, 'node_modules/\n');
    symlinkSync(ext, join(repoB, 'node_modules'));
    const resB = await stripHeavyIgnoredDirs(repoB, {
      stillEligible: () => {
        rmSync(join(repoB, 'node_modules'));
        mkdirSync(join(repoB, 'node_modules'), { recursive: true });
        writeFileSync(join(repoB, 'node_modules', 'keep.txt'), 'dir data');
        return true;
      },
    });
    expect(resB.removed).toEqual([]);
    expect(resB.skipped).toContainEqual({ path: 'node_modules', reason: 'type_changed' });
    expect(readFileSync(join(repoB, 'node_modules', 'keep.txt'), 'utf8')).toBe('dir data');

    // (c) Non-trailing-slash ignored heavy symlink replaced by regular file -> skipped type_changed, file intact.
    const repoC = join(root, 'replace-c');
    initRepo(repoC, 'node_modules\n');
    symlinkSync(ext, join(repoC, 'node_modules'));
    const resC = await stripHeavyIgnoredDirs(repoC, {
      stillEligible: () => {
        rmSync(join(repoC, 'node_modules'));
        writeFileSync(join(repoC, 'node_modules'), 'keep ignored replacement file');
        return true;
      },
    });
    expect(resC.removed).toEqual([]);
    expect(resC.skipped).toContainEqual({ path: 'node_modules', reason: 'type_changed' });
    expect(readFileSync(join(repoC, 'node_modules'), 'utf8')).toBe('keep ignored replacement file');

    // (d) Ignored dist/ loses ignore rule during stillEligible -> skipped not_ignored, dir intact.
    const repoD = join(root, 'replace-d');
    initRepo(repoD, 'dist/\n');
    mkdirSync(join(repoD, 'dist'), { recursive: true });
    writeFileSync(join(repoD, 'dist', 'keep.txt'), 'now unignored');
    const resD = await stripHeavyIgnoredDirs(repoD, {
      stillEligible: () => {
        writeFileSync(join(repoD, '.gitignore'), '');
        return true;
      },
    });
    expect(resD.removed).toEqual([]);
    expect(resD.skipped).toContainEqual({ path: 'dist', reason: 'not_ignored' });
    expect(readFileSync(join(repoD, 'dist', 'keep.txt'), 'utf8')).toBe('now unignored');

    // (e) Untracked heavy symlink replaced by regular file during the 2nd trackedUnder call -> skipped type_changed, file & target intact.
    const repoE = join(root, 'replace-e');
    initRepo(repoE, 'node_modules/\n');
    symlinkSync(ext, join(repoE, 'node_modules'));
    let checksE = 0;
    const resE = await stripHeavyIgnoredDirs(repoE, {
      tracked: async (rp, paths) => {
        checksE += 1;
        const result = await trackedUnder(rp, paths);
        if (checksE === 2) {
          rmSync(join(repoE, 'node_modules'));
          writeFileSync(join(repoE, 'node_modules'), 'replaced during trackedUnder');
        }
        return result;
      },
    });
    expect(checksE).toBe(2);
    expect(resE.removed).toEqual([]);
    expect(resE.skipped).toContainEqual({ path: 'node_modules', reason: 'type_changed' });
    expect(readFileSync(join(repoE, 'node_modules'), 'utf8')).toBe('replaced during trackedUnder');
    expect(readFileSync(join(ext, 'sentinel.txt'), 'utf8')).toBe('intact');

    // (f) Ignored dist (no trailing slash) replaced by regular file during the 2nd trackedUnder call -> skipped type_changed, file intact.
    const repoF = join(root, 'replace-f');
    initRepo(repoF, 'dist\n');
    mkdirSync(join(repoF, 'dist'), { recursive: true });
    writeFileSync(join(repoF, 'dist', 'old.js'), 'old');
    let checksF = 0;
    const resF = await stripHeavyIgnoredDirs(repoF, {
      tracked: async (rp, paths) => {
        checksF += 1;
        const result = await trackedUnder(rp, paths);
        if (checksF === 2) {
          rmSync(join(repoF, 'dist'), { recursive: true, force: true });
          writeFileSync(join(repoF, 'dist'), 'dist replaced with file');
        }
        return result;
      },
    });
    expect(checksF).toBe(2);
    expect(resF.removed).toEqual([]);
    expect(resF.skipped).toContainEqual({ path: 'dist', reason: 'type_changed' });
    expect(readFileSync(join(repoF, 'dist'), 'utf8')).toBe('dist replaced with file');
  });

  it('17. quarantined crash recovery keeps directory and journal while a real process cwd is inside, then retries cleanly after exit', async () => {
    const wtRoot = join(root, 'quar-wt');
    const runId = 'quar-run-1';
    const candidatePath = join(wtRoot, 'imcodes', 'deck_wgc_exec', 'pair_tsk_quar');
    const quarantinePath = `${candidatePath}.gc-${runId}`;
    const repoPath = join(candidatePath, 'repo');
    mkdirSync(quarantinePath, { recursive: true });
    const oldIso = new Date(Date.now() - TASK_PAIR_WORKSPACE_RETENTION_MS - 3600_000).toISOString();
    const metadataText = JSON.stringify({
      taskId: 'tsk_quar',
      assignmentId: 'pair_tsk_quar',
      sessionName: 'deck_wgc_exec',
      baseRevision: 'a'.repeat(40),
      repoPath,
      createdAt: oldIso,
    });
    writeFileSync(join(quarantinePath, 'metadata.json'), metadataText);
    const journalPath = join(wtRoot, '.supervision-worktree-gc-journal.json');
    writeFileSync(journalPath, JSON.stringify({
      version: 1,
      runId,
      state: 'quarantined',
      candidatePath,
      quarantinePath,
      repoPath,
      assignmentId: 'pair_tsk_quar',
      taskId: 'tsk_quar',
      projectName: 'proj-a',
      metadataText,
      sessionName: 'deck_wgc_exec',
      candidateBytes: 100,
      updatedAt: Date.now(),
    }));

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { cwd: quarantinePath, stdio: 'ignore' });
    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        child.once('spawn', () => resolveSpawn());
        child.once('error', rejectSpawn);
      });
      let removeDirCalled = false;
      const blockedRes = await runSupervisionWorktreeGc({
        projectName: 'proj-a',
        mode: 'apply',
        worktreesRoot: wtRoot,
      }, {
        protectedPaths: [],
        resolveRegistryReference: () => ({ available: true }),
        resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
        removeDirectory: async () => {
          removeDirCalled = true;
        },
      });
      expect(removeDirCalled).toBe(false);
      expect(blockedRes.deleted).toBe(0);
      expect(existsSync(quarantinePath)).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
    } finally {
      child.kill('SIGKILL');
      await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
    }

    // After process exits, recovery deletes the quarantined directory and clears the journal.
    const retryRes = await runSupervisionWorktreeGc({
      projectName: 'proj-a',
      mode: 'apply',
      worktreesRoot: wtRoot,
    }, {
      protectedPaths: [],
      resolveRegistryReference: () => ({ available: true }),
      resolveTaskPairWorktree: () => ({ available: true, found: true, projectName: 'proj-a', terminal: true, retentionElapsed: true }),
    });
    expect(retryRes.deleted).toBe(1);
    expect(existsSync(quarantinePath)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
  });
});
