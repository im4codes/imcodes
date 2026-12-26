import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TASK_PAIR_CLONE_EXCLUDE_DIR_NAMES,
  TASK_PAIR_HEAVY_DIR_NAMES,
  TASK_PAIR_HEAVY_STRIP_VERSION,
  TASK_PAIR_WORKSPACE_RETENTION_MS,
  taskPairCanSkipUnpushedOnCleanup,
  taskPairWorkspaceRetentionMs,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import {
  hasOnlyStrippableHeavySymlinks,
  removeEmptySessionParentDir,
  removeTree,
  stripHeavyIgnoredDirs,
} from '../../../src/daemon/task-pairs/workspace-hygiene.js';
import { releaseTaskPairWorkspace } from '../../../src/daemon/task-pairs/workspace.js';
import {
  SUPERVISION_WORKTREE_GC_REASONS,
  createTaskPairBranchPatchCache,
  inspectSupervisionGitWorktree,
  listTaskPairCommitsNotInAnyBranch,
  resetTaskPairCommitCacheForTests,
  runSupervisionWorktreeGc,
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
    root = mkdtempSync(join(tmpdir(), 'imcodes-wgc-opt-'));
    resetTaskPairCommitCacheForTests();
    setTier3BranchScanLimitsForTests(undefined);
  });

  afterEach(() => {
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

    // Re-add only heavy symlinks and verify dryRun release does NOT unlink them on disk.
    rmSync(join(wt, 'my_link'));
    symlinkSync(externalDeps, join(wt, 'node_modules'));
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

    // Adding a real untracked source file must block both dryRun and real release.
    writeFileSync(join(wt, 'unsaved.ts'), 'export const x = 1;\n');
    expect(await releaseTaskPairWorkspace(pair, { dryRun: true })).toEqual({ action: 'kept', reason: 'untracked' });
    rmSync(join(wt, 'unsaved.ts'));

    // Real release unlinks symlink, removes worktree, and cleans empty deck_wgc_exec parent.
    const real = await releaseTaskPairWorkspace(pair, { dryRun: false });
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

    // Case A: Multi-commit branch squash-merged via (cherry picked from commit <head>) trailer.
    const wtA = join(root, 'wt-squash-trailer');
    git(repo, 'worktree', 'add', '--detach', wtA, base);
    commitFile(wtA, 'a.txt', 'a1\n', 'part 1');
    const headA = commitFile(wtA, 'b.txt', 'b1\n', 'part 2');
    commitFile(repo, 'squash-a.txt', 'squashed-via-trailer\n', `squash A\n\n(cherry picked from commit ${headA})`);
    expect(await listTaskPairCommitsNotInAnyBranch(wtA, base)).toEqual([]);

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
    const wtNew = join(root, 'wt-new');
    git(repo, 'worktree', 'add', '--detach', wtOld, oldBase);
    git(repo, 'worktree', 'add', '--detach', wtNew, recentBase);
    commitFile(wtOld, 'old.txt', 'old\n', 'old unmerged');
    commitFile(wtNew, 'new.txt', 'new\n', 'new feat');
    // Integrate new feat onto dev with concurrent EOF shift (needs Tier-3!) and low maxRangeCommits=4.
    commitFile(repo, 'app.txt', 'line1\nline2\nline3\nshift\n', 'shift dev');
    commitFile(repo, 'new.txt', 'new\n', 'new feat');

    setTier3BranchScanLimitsForTests({ maxRangeCommits: 4 });
    const cache = createTaskPairBranchPatchCache();
    cache.registerWorktreeBase(wtOld, oldBase);
    cache.registerWorktreeBase(wtNew, recentBase);

    const oldMissing = await listTaskPairCommitsNotInAnyBranch(wtOld, oldBase, { cache });
    expect(oldMissing && oldMissing.length).toBeGreaterThan(0);
    // Newer worktree must NOT be poisoned by wtOld overflowing pooled commonAnchor.
    expect(await listTaskPairCommitsNotInAnyBranch(wtNew, recentBase, { cache })).toEqual([]);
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
});
