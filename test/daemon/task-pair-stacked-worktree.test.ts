import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TASK_PAIR_WORKSPACE_NONE,
  TASK_PAIR_WORKSPACE_RULES,
  type TaskPairState,
} from '../../shared/task-pair.js';
import {
  projectPairScheduling,
  readPairScheduling,
  TASK_PAIR_DEPENDENCY_BLOCKED_REASON,
} from '../../shared/task-pair-suspension.js';
import {
  resolveDependencyBase,
  validateExplicitBaseCommit,
} from '../../src/daemon/task-pairs/dependency-base.js';
import {
  provisionTaskPairWorkspace,
  setTaskPairWorkspaceDepsForTests,
} from '../../src/daemon/task-pairs/workspace.js';
import { resolveTaskPairMaterial } from '../../src/daemon/task-pairs/material.js';
import {
  buildDispatchTrailer,
  buildExecutorPairBrief,
} from '../../src/daemon/task-pairs/messages.js';
import { pausePair, resumePair } from '../../src/daemon/task-pairs/suspension.js';
import { getTaskPairStore, setTaskPairStoreForTests, TaskPairStore } from '../../src/daemon/task-pairs/store.js';
import { TaskPairAutomation } from '../../src/daemon/task-pairs/scheduler.js';
import * as delivery from '../../src/daemon/task-pairs/delivery.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'IMCodes Test',
      GIT_AUTHOR_EMAIL: 'test@imcodes.invalid',
      GIT_COMMITTER_NAME: 'IMCodes Test',
      GIT_COMMITTER_EMAIL: 'test@imcodes.invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `imcodes-test-${prefix}-`));
}

function initRepo(dir: string): { devHead: string } {
  git(dir, 'init', '-b', 'dev');
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  git(dir, 'add', 'base.txt');
  git(dir, 'commit', '-m', 'base commit');
  return { devHead: git(dir, 'rev-parse', 'HEAD') };
}

function makeCommitOnDetached(repo: string, parent: string, file: string, content: string, message: string): string {
  const prevBranch = git(repo, 'symbolic-ref', '--short', 'HEAD');
  git(repo, 'checkout', '--detach', parent);
  writeFileSync(join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-m', message);
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', prevBranch);
  return sha;
}

function makePair(overrides: Partial<TaskPairState> & Pick<TaskPairState, 'taskId' | 'status'>): TaskPairState {
  const now = Date.now();
  return {
    brain: 'deck_teststack_brain',
    executor: 'deck_teststack_w1',
    auditor: 'deck_teststack_w2',
    round: 1,
    blocking: ['P0'],
    flags: [],
    capCounts: {},
    capRound: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('task-pairs stacked worktree dependency base resolution', () => {
  const cleanupDirs: string[] = [];
  let testStore: TaskPairStore | undefined;

  beforeEach(() => {
    const dbDir = makeTempDir('pair-store');
    cleanupDirs.push(dbDir);
    testStore = new TaskPairStore(join(dbDir, 'pairs.sqlite'));
    setTaskPairStoreForTests(testStore);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    setTaskPairWorkspaceDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    testStore = undefined;
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-stacks downstream worktree onto unintegrated upstream head (incident counterexample)', async () => {
    const repo = makeTempDir('stacked-repo');
    const stateDir = makeTempDir('stacked-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'upstream-a.txt', 'from A\n', 'feat: upstream A');

    const depA = makePair({
      taskId: 'tsk_a',
      title: 'Upstream A',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-a'), base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
      material: { worktree: join(stateDir, 'wt-a'), head: headA, base: devHead, at: 2 },
    });

    const resolved = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{ state: depA }],
      requireSingleBase: true,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.base).toBe(headA);
    expect(resolved.sources).toEqual([
      expect.objectContaining({
        taskId: 'tsk_a',
        title: 'Upstream A',
        head: headA,
        integrated: false,
      }),
    ]);

    const pairB = makePair({
      taskId: 'tsk_b',
      title: 'Downstream B',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 3,
        writer: 'daemon',
        resolvedDependencyBase: resolved.base,
        resolvedDependencySources: resolved.sources,
      },
    });
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };
    const provision = await provisionTaskPairWorkspace('teststack', pairB, {
      env,
      projectRootOf: () => repo,
    });
    expect(provision.ok).toBe(true);
    if (!provision.ok) return;
    expect(provision.kind).toBe('worktree');
    expect(provision.base).toBe(headA);
    expect(provision.source).toBe('dependencyBase');
    expect(git(provision.path, 'rev-parse', 'HEAD')).toBe(headA);
    expect(existsSync(join(provision.path, 'upstream-a.txt'))).toBe(true);
    expect(readFileSync(join(provision.path, 'upstream-a.txt'), 'utf8')).toBe('from A\n');

    // Commit B's own incremental work and confirm READY_FOR_AUDIT diff is strictly A.head..B.head.
    writeFileSync(join(provision.path, 'downstream-b.txt'), 'from B\n');
    git(provision.path, 'add', 'downstream-b.txt');
    git(provision.path, 'commit', '-m', 'feat: downstream B');
    const headB = git(provision.path, 'rev-parse', 'HEAD');

    const material = await resolveTaskPairMaterial({
      ...pairB,
      workspace: { kind: 'worktree', path: provision.path, base: provision.base, lastHead: headB, createdAt: 4, status: 'active' },
      material: { worktree: provision.path, head: headB, base: provision.base, at: 5 },
    });
    expect(material.base).toBe(headA);
    expect(material.head).toBe(headB);
    expect(git(provision.path, 'diff', '--name-only', `${material.base}..${material.head}`)).toBe('downstream-b.txt');

    // Dispatch trailer explicitly documents the stacked base.
    const trailer = buildDispatchTrailer({
      ...pairB,
      workspace: { kind: 'worktree', path: provision.path, base: provision.base, lastHead: headA, createdAt: 4, status: 'active' },
    });
    expect(trailer).toContain(`Workspace stacked on upstream tsk_a (${headA.slice(0, 12)}); base=${headA}.`);
  });

  it('reduces a linear unintegrated chain (A -> B) to unique tip B.head', async () => {
    const repo = makeTempDir('linear-chain');
    cleanupDirs.push(repo);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'a\n', 'commit A');
    const headB = makeCommitOnDetached(repo, headA, 'b.txt', 'b\n', 'commit B');

    const resolved = await resolveDependencyBase({
      projectRoot: repo,
      deps: [
        { state: makePair({ taskId: 'tsk_a', status: 'done', material: { head: headA, base: devHead, at: 1 } }) },
        { state: makePair({ taskId: 'tsk_b', status: 'done', material: { head: headB, base: headA, at: 2 } }) },
      ],
      requireSingleBase: true,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.base).toBe(headB);
  });

  it('uses default HEAD when upstream is already integrated or marked integration=dismiss', async () => {
    const repo = makeTempDir('integrated-dismiss');
    cleanupDirs.push(repo);
    const { devHead } = initRepo(repo);
    const dismissedHead = makeCommitOnDetached(repo, devHead, 'dismissed.txt', 'nope\n', 'dismissed');

    const integratedRes = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{ state: makePair({ taskId: 'tsk_int', status: 'done', material: { head: devHead, at: 1 } }) }],
      requireSingleBase: true,
    });
    expect(integratedRes).toEqual({
      ok: true,
      base: undefined,
      sources: [expect.objectContaining({ taskId: 'tsk_int', head: devHead, integrated: true })],
    });

    const dismissedRes = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{
        state: makePair({
          taskId: 'tsk_dis',
          status: 'done',
          integrationDismissedAt: Date.now(),
          material: { head: dismissedHead, base: devHead, at: 1 },
        }),
      }],
      requireSingleBase: true,
    });
    expect(dismissedRes).toEqual({
      ok: true,
      base: undefined,
      sources: [expect.objectContaining({ taskId: 'tsk_dis', head: dismissedHead, dismissed: true })],
    });
  });

  it('blocks diverged unintegrated upstreams in scheduler with deduplicated Brain notice, then unlocks after merge', async () => {
    const repo = makeTempDir('diverged');
    const stateDir = makeTempDir('diverged-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA1 = makeCommitOnDetached(repo, devHead, 'a1.txt', 'a1\n', 'feat: A1');
    const headA2 = makeCommitOnDetached(repo, devHead, 'a2.txt', 'a2\n', 'feat: A2');

    setTaskPairWorkspaceDepsForTests({
      env: { ...process.env, IMCODES_STATE_DIR: stateDir },
      projectRootOf: () => repo,
    });

    const store = getTaskPairStore();
    store.savePair('teststack', makePair({
      taskId: 'tsk_a1',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-a1'), base: devHead, lastHead: headA1, createdAt: 1, status: 'ended' },
      material: { head: headA1, base: devHead, at: 1 },
    }));
    store.savePair('teststack', makePair({
      taskId: 'tsk_a2',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-a2'), base: devHead, lastHead: headA2, createdAt: 2, status: 'ended' },
      material: { head: headA2, base: devHead, at: 2 },
    }));
    store.savePair('teststack', makePair({
      taskId: 'tsk_b',
      status: 'queued',
      scheduling: { epoch: 1, manual: false, dependsOn: ['tsk_a1', 'tsk_a2'], since: 3, writer: 'deck_teststack_brain' },
    }));

    const sent: Array<{ target: string; taskId: string; reason: string; text: string }> = [];
    vi.spyOn(delivery, 'sendTaskPairMessage').mockImplementation(async (target, taskId, reason, text) => {
      sent.push({ target, taskId, reason, text });
      return 'sent';
    });

    const automation = new TaskPairAutomation();
    await automation.reconcileSuspensions();
    await automation.reconcileSuspensions(); // second tick must NOT duplicate Brain notice

    const afterBlocked = store.getPair('teststack', 'tsk_b')!.state;
    expect(afterBlocked.scheduling?.dependsOn).toEqual(['tsk_a1', 'tsk_a2']);
    expect(afterBlocked.scheduling?.baseConflictNotified).toBe(true);
    const conflictNotices = sent.filter((m) => m.reason === TASK_PAIR_DEPENDENCY_BLOCKED_REASON);
    expect(conflictNotices).toHaveLength(1);
    expect(conflictNotices[0]?.text).toContain('tsk_a1');
    expect(conflictNotices[0]?.text).toContain('tsk_a2');

    // Integrate A1 into dev -> only A2 remains unintegrated -> auto-stacks onto A2!
    git(repo, 'merge', '--no-ff', '-m', 'merge A1', headA1);
    await automation.reconcileSuspensions();

    const afterUnblocked = store.getPair('teststack', 'tsk_b')!.state;
    expect(afterUnblocked.scheduling?.dependsOn).toEqual([]);
    expect(afterUnblocked.scheduling?.resolvedDependencyBase).toBe(headA2);
    expect(afterUnblocked.scheduling?.baseConflictNotified).toBeUndefined();
  });

  it('fails closed when an upstream commit object is missing from the repository', async () => {
    const repo = makeTempDir('missing-obj');
    cleanupDirs.push(repo);
    initRepo(repo);
    const ghostSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

    const resolved = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{ state: makePair({ taskId: 'tsk_ghost', status: 'done', material: { head: ghostSha, at: 1 } }) }],
      requireSingleBase: true,
    });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.reason).toBe('missing_commit');
    expect(resolved.detail).toContain('tsk_ghost');
  });

  it('validates explicit baseCommit securely (rejects flags, non-hex, missing commits) and provisions stacked worktree', async () => {
    const repo = makeTempDir('explicit-base');
    const stateDir = makeTempDir('explicit-base-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const featureSha = makeCommitOnDetached(repo, devHead, 'feature.txt', 'hello\n', 'feat: explicit base');

    expect(await validateExplicitBaseCommit(repo, '--upload-pack=evil')).toMatchObject({ ok: false });
    expect(await validateExplicitBaseCommit(repo, 'not-a-sha')).toMatchObject({ ok: false });
    expect(await validateExplicitBaseCommit(repo, '0123456789abcdef0123456789abcdef01234567')).toMatchObject({ ok: false });
    expect(await validateExplicitBaseCommit(makeTempDir('non-git-dir'), featureSha)).toMatchObject({ ok: false });

    const shortOk = await validateExplicitBaseCommit(repo, featureSha.slice(0, 12));
    expect(shortOk).toEqual({ ok: true, commit: featureSha });

    const pair = makePair({
      taskId: 'tsk_explicit',
      status: 'queued',
      requestedBaseCommit: featureSha,
    });
    const provision = await provisionTaskPairWorkspace('teststack', pair, {
      env: { ...process.env, IMCODES_STATE_DIR: stateDir },
      projectRootOf: () => repo,
    });
    expect(provision.ok).toBe(true);
    if (!provision.ok) return;
    expect(provision.source).toBe('requestedBase');
    expect(provision.base).toBe(featureSha);
    expect(existsSync(join(provision.path, 'feature.txt'))).toBe(true);
  });

  it('attaches upstream worktree and head references to workspace=dir and workspace=none dispatch briefs', async () => {
    const repo = makeTempDir('dir-none-refs');
    cleanupDirs.push(repo);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'a\n', 'feat: A');
    const wtA = join(repo, 'fake-wt-a');

    const resolved = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{
        state: makePair({
          taskId: 'tsk_a',
          status: 'done',
          workspace: { kind: 'worktree', path: wtA, base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
          material: { worktree: wtA, head: headA, base: devHead, at: 1 },
        }),
      }],
      requireSingleBase: false,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.base).toBeUndefined();

    const nonePair = makePair({
      taskId: 'tsk_verify',
      status: 'working',
      workspaceKind: TASK_PAIR_WORKSPACE_NONE,
      brief: 'Verify E2E against upstream',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 1,
        writer: 'daemon',
        resolvedDependencySources: resolved.sources,
      },
    });
    const brief = buildExecutorPairBrief(nonePair);
    expect(brief).toContain('Upstream references:');
    expect(brief).toContain(`tsk_a (head=${headA}, worktree=${wtA}, unintegrated)`);

    const dirPair = makePair({
      taskId: 'tsk_dir',
      status: 'working',
      workspaceKind: 'dir',
      workspace: { kind: 'dir', path: join(repo, 'task-dir'), createdAt: 1, status: 'active' },
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 1,
        writer: 'daemon',
        resolvedDependencySources: resolved.sources,
      },
    });
    expect(buildDispatchTrailer(dirPair)).toContain(`tsk_a (head=${headA}, worktree=${wtA}, unintegrated)`);
  });

  it('skips git ancestry checks for non-git projects and preserves scheduling metadata across manual pause/resume and wire projection', async () => {
    const nonGit = makeTempDir('plain-non-git');
    mkdirSync(nonGit, { recursive: true });
    cleanupDirs.push(nonGit);
    const isAncestorSpy = vi.fn();

    const nonGitRes = await resolveDependencyBase({
      projectRoot: nonGit,
      deps: [{ state: makePair({ taskId: 'tsk_dir_up', status: 'done', workspace: { kind: 'dir', path: nonGit, createdAt: 1, status: 'ended' } }) }],
      requireSingleBase: true,
      gitDeps: { isAncestor: isAncestorSpy },
    });
    expect(nonGitRes.ok).toBe(true);
    expect(isAncestorSpy).not.toHaveBeenCalled();

    const projected = projectPairScheduling({
      epoch: 2,
      manual: false,
      dependsOn: [],
      since: 10,
      writer: 'daemon',
      resolvedDependencyBase: 'a'.repeat(40),
      resolvedDependencySources: [{ taskId: 'tsk_a', head: 'a'.repeat(40), worktree: '/wt/a', integrated: false }],
    });
    expect(projected.resolvedDependencyBase).toBe('a'.repeat(40));
    expect(projected.resolvedDependencySources).toBeUndefined();
    const restored = readPairScheduling(projected);
    expect(restored?.resolvedDependencyBase).toBe('a'.repeat(40));
    expect(restored?.resolvedDependencySources).toEqual([{ taskId: 'tsk_a', head: 'a'.repeat(40), worktree: '/wt/a', integrated: false }]);

    // Manual pause + resume preserves resolved stacked metadata.
    const store = getTaskPairStore();
    store.savePair('teststack', makePair({
      taskId: 'tsk_pause',
      status: 'working',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 1,
        writer: 'daemon',
        resolvedDependencyBase: 'b'.repeat(40),
        resolvedDependencySources: [{ taskId: 'tsk_u', head: 'b'.repeat(40), integrated: false }],
      },
    }));
    const paused = pausePair('teststack', 'tsk_pause', 'deck_teststack_brain', 'manual', undefined, 'hold');
    expect(paused.state.scheduling?.resolvedDependencyBase).toBe('b'.repeat(40));
    const resumed = resumePair('teststack', 'tsk_pause', 'deck_teststack_brain');
    expect(resumed.state.scheduling?.resolvedDependencyBase).toBe('b'.repeat(40));
    expect(resumed.state.scheduling?.resolvedDependencySources).toEqual([{ taskId: 'tsk_u', head: 'b'.repeat(40), integrated: false }]);

    // Contract explicitly documents stacked worktree & release freeze rules.
    expect(TASK_PAIR_WORKSPACE_RULES).toContain('stacked worktree');
    expect(TASK_PAIR_WORKSPACE_RULES).toContain('release freeze');
    expect(TASK_PAIR_WORKSPACE_RULES).toContain('baseCommit');
  });
});
