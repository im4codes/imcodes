import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  isKnownTestProjectDir,
  isKnownTestProjectName,
  isKnownTestSessionName,
} from '../../shared/test-session-guard.js';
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
import {
  encodePairWake,
  pairWakeAllowed,
  queuedPairWakeAllowed,
} from '../../src/daemon/task-pairs/wake-authority.js';
import * as delivery from '../../src/daemon/task-pairs/delivery.js';
import { listTaskPairCommitsNotInAnyBranch } from '../../src/daemon/supervision-worktree-gc.js';
import { taskPairMessageIdPrefix } from '../../src/daemon/task-pairs/delivery.js';

const TEST_PROJECT = 'e2e_stack';
const TEST_BRAIN = 'deck_e2e_stack_brain';
const TEST_EXEC = 'deck_e2e_stack_w1';
const TEST_AUD = 'deck_e2e_stack_w2';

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
  return mkdtempSync(join(tmpdir(), `imcodes-e2e-stack-${prefix}-`));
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
    brain: TEST_BRAIN,
    executor: TEST_EXEC,
    auditor: TEST_AUD,
    round: 1,
    blocking: ['P0'],
    flags: [],
    flagSides: {},
    previousAuditors: [],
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
    delivery.setTaskPairDeliveryDepsForTests(undefined);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delivery.setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairWorkspaceDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    testStore = undefined;
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses test-session-guard compliant project, session, and temp directory names', () => {
    const dir = makeTempDir('guard-check');
    cleanupDirs.push(dir);
    expect(isKnownTestProjectName(TEST_PROJECT)).toBe(true);
    expect(isKnownTestSessionName(TEST_BRAIN)).toBe(true);
    expect(isKnownTestSessionName(TEST_EXEC)).toBe(true);
    expect(isKnownTestSessionName(TEST_AUD)).toBe(true);
    expect(isKnownTestProjectDir(dir)).toBe(true);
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
    const provision = await provisionTaskPairWorkspace(TEST_PROJECT, pairB, {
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

  it('allows base-conflict notice ONLY for Brain matching epoch through real wake-authority guard and delivers once in scheduler', async () => {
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
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_a1',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-a1'), base: devHead, lastHead: headA1, createdAt: 1, status: 'ended' },
      material: { head: headA1, base: devHead, at: 1 },
    }));
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_a2',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-a2'), base: devHead, lastHead: headA2, createdAt: 2, status: 'ended' },
      material: { head: headA2, base: devHead, at: 2 },
    }));
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_b',
      status: 'queued',
      scheduling: { epoch: 1, manual: false, dependsOn: ['tsk_a1', 'tsk_a2'], since: 3, writer: TEST_BRAIN },
    }));

    // Direct wake-authority assertions (Brain allowed on matching epoch; workers and stale epochs blocked).
    const binding = [{ project: TEST_PROJECT, taskId: 'tsk_b', epoch: 1 }];
    expect(pairWakeAllowed(binding, TASK_PAIR_DEPENDENCY_BLOCKED_REASON, TEST_BRAIN)).toBe(true);
    expect(pairWakeAllowed(binding, TASK_PAIR_DEPENDENCY_BLOCKED_REASON, TEST_EXEC)).toBe(false);
    expect(pairWakeAllowed(binding, TASK_PAIR_DEPENDENCY_BLOCKED_REASON, TEST_AUD)).toBe(false);
    expect(pairWakeAllowed([{ project: TEST_PROJECT, taskId: 'tsk_b', epoch: 0 }], TASK_PAIR_DEPENDENCY_BLOCKED_REASON, TEST_BRAIN)).toBe(false);

    const queuedId = `${taskPairMessageIdPrefix('tsk_b', TASK_PAIR_DEPENDENCY_BLOCKED_REASON, 'epoch-1-base-conflict')}${encodePairWake(binding, TASK_PAIR_DEPENDENCY_BLOCKED_REASON, 'epoch-1-base-conflict')}abc`;
    expect(queuedPairWakeAllowed(TEST_BRAIN, queuedId)).toBe(true);
    expect(queuedPairWakeAllowed(TEST_EXEC, queuedId)).toBe(false);

    // Go through the REAL sendTaskPairMessage + pairWakeAllowed path!
    const sent: Array<{ target: string; text: string; messageId: string }> = [];
    delivery.setTaskPairDeliveryDepsForTests({
      send: async (target, text, messageId) => {
        sent.push({ target, text, messageId });
      },
    });

    const automation = new TaskPairAutomation();
    await automation.reconcileSuspensions();
    await automation.reconcileSuspensions(); // second tick must NOT duplicate Brain notice

    const afterBlocked = store.getPair(TEST_PROJECT, 'tsk_b')!.state;
    expect(afterBlocked.scheduling?.dependsOn).toEqual(['tsk_a1', 'tsk_a2']);
    expect(afterBlocked.scheduling?.baseConflictNotified).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toBe(TEST_BRAIN);
    expect(sent[0]?.messageId).toContain(TASK_PAIR_DEPENDENCY_BLOCKED_REASON);
    expect(sent[0]?.text).toContain('tsk_a1');
    expect(sent[0]?.text).toContain('tsk_a2');

    // Integrate A1 into dev -> only A2 remains unintegrated -> auto-stacks onto A2!
    git(repo, 'merge', '--no-ff', '-m', 'merge A1', headA1);
    await automation.reconcileSuspensions();

    const afterUnblocked = store.getPair(TEST_PROJECT, 'tsk_b')!.state;
    expect(afterUnblocked.scheduling?.dependsOn).toEqual([]);
    expect(afterUnblocked.scheduling?.resolvedDependencyBase).toBe(headA2);
    expect(afterUnblocked.scheduling?.baseConflictNotified).toBeUndefined();
    expect(afterUnblocked.scheduling?.baseConflictRetryAt).toBeUndefined();
  });

  it('reverts baseConflictNotified and retries after backoff when blocked-dependency delivery fails', async () => {
    const repo = makeTempDir('notify-retry');
    const stateDir = makeTempDir('notify-retry-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const ghostSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

    setTaskPairWorkspaceDepsForTests({
      env: { ...process.env, IMCODES_STATE_DIR: stateDir },
      projectRootOf: () => repo,
    });

    const store = getTaskPairStore();
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_ghost',
      status: 'done',
      material: { head: ghostSha, base: devHead, at: 1 },
    }));
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_wait',
      status: 'queued',
      scheduling: { epoch: 2, manual: false, dependsOn: ['tsk_ghost'], since: 2, writer: TEST_BRAIN },
    }));

    let nowMs = 1_000_000;
    let attempts = 0;
    delivery.setTaskPairDeliveryDepsForTests({
      send: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transport down');
      },
    });

    const automation = new TaskPairAutomation({ now: () => nowMs });
    await automation.reconcileSuspensions();

    const afterFail = store.getPair(TEST_PROJECT, 'tsk_wait')!.state.scheduling!;
    expect(attempts).toBe(1);
    expect(afterFail.baseConflictNotified).toBeUndefined();
    expect(afterFail.baseConflictRetryAt).toBeGreaterThan(nowMs);

    // Before backoff expires, do not retry tightly.
    await automation.reconcileSuspensions();
    expect(attempts).toBe(1);

    // After backoff expires, retry succeeds and marks notified.
    nowMs = afterFail.baseConflictRetryAt! + 1;
    await automation.reconcileSuspensions();
    const afterRetry = store.getPair(TEST_PROJECT, 'tsk_wait')!.state.scheduling!;
    expect(attempts).toBe(2);
    expect(afterRetry.baseConflictNotified).toBe(true);
    expect(afterRetry.baseConflictRetryAt).toBeUndefined();
  });

  it('re-verifies live dependencies at first-time worktree creation and fails closed on missing bases or probe errors', async () => {
    const repo = makeTempDir('reverify');
    const stateDir = makeTempDir('reverify-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'from A\n', 'feat: A');
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };
    const store = getTaskPairStore();

    // Case 1: upstream merged AFTER unlock, BEFORE first provision -> branch from current dev HEAD (not stale headA).
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_merge_after',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-merge'), base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
      material: { head: headA, base: devHead, at: 1 },
    }));
    git(repo, 'merge', '--no-ff', '-m', 'merge A post-unlock', headA);
    const mergedDevHead = git(repo, 'rev-parse', 'HEAD');

    const pairMerged = makePair({
      taskId: 'tsk_after_merge',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 2,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_merge_after', head: headA, integrated: false }],
      },
    });
    const provMerged = await provisionTaskPairWorkspace(TEST_PROJECT, pairMerged, { env, projectRootOf: () => repo });
    expect(provMerged.ok).toBe(true);
    if (provMerged.ok) {
      expect(provMerged.source).toBe('default');
      expect(provMerged.base).toBe(mergedDevHead);
    }

    // Case 2: upstream was integrated at unlock, then repo switched branch where headA is NOT an ancestor -> re-stack onto headA.
    git(repo, 'checkout', '-b', 'other-branch', devHead);
    const pairBranchSwitch = makePair({
      taskId: 'tsk_after_switch',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 3,
        writer: 'daemon',
        resolvedDependencySources: [{ taskId: 'tsk_merge_after', head: headA, integrated: true }],
      },
    });
    const provSwitched = await provisionTaskPairWorkspace(TEST_PROJECT, pairBranchSwitch, { env, projectRootOf: () => repo });
    expect(provSwitched.ok).toBe(true);
    if (provSwitched.ok) {
      expect(provSwitched.source).toBe('dependencyBase');
      expect(provSwitched.base).toBe(headA);
      expect(existsSync(join(provSwitched.path, 'a.txt'))).toBe(true);
    }

    // Case 3: upstream dismissed AFTER unlock -> branch from current HEAD (not headA).
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_dismiss_after',
      status: 'done',
      integrationDismissedAt: Date.now(),
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-dismiss'), base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
      material: { head: headA, base: devHead, at: 1 },
    }));
    const pairDismissed = makePair({
      taskId: 'tsk_after_dismiss',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 4,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_dismiss_after', head: headA, integrated: false }],
      },
    });
    const provDismissed = await provisionTaskPairWorkspace(TEST_PROJECT, pairDismissed, { env, projectRootOf: () => repo });
    expect(provDismissed.ok).toBe(true);
    if (provDismissed.ok) {
      expect(provDismissed.source).toBe('default');
      expect(provDismissed.base).toBe(devHead);
    }

    // Case 4: missing requestedBaseCommit fails closed (never falls back to HEAD or task dir).
    const ghostSha = '0123456789abcdef0123456789abcdef01234567';
    const provBadRequested = await provisionTaskPairWorkspace(
      TEST_PROJECT,
      makePair({ taskId: 'tsk_bad_req', status: 'queued', requestedBaseCommit: ghostSha }),
      { env, projectRootOf: () => repo },
    );
    expect(provBadRequested).toMatchObject({ ok: false, dependencyBlocked: true });

    // Case 5: missing resolvedDependencyBase (no sources) fails closed.
    const provBadDep = await provisionTaskPairWorkspace(
      TEST_PROJECT,
      makePair({
        taskId: 'tsk_bad_dep',
        status: 'queued',
        scheduling: { epoch: 1, manual: false, dependsOn: [], since: 5, writer: 'daemon', resolvedDependencyBase: ghostSha },
      }),
      { env, projectRootOf: () => repo },
    );
    expect(provBadDep).toMatchObject({ ok: false, dependencyBlocked: true });

    // Case 6: transient git probe error fails closed instead of pretending non-git.
    const probeErrorRes = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{ state: makePair({ taskId: 'tsk_probe', status: 'done', material: { head: headA, base: devHead, at: 1 } }) }],
      requireSingleBase: true,
      gitDeps: { probeGitWorkTree: async () => 'error' },
    });
    expect(probeErrorRes.ok).toBe(false);
    if (!probeErrorRes.ok) expect(probeErrorRes.reason).toBe('ancestry_error');

    // Case 7: non-dismissed code worktree upstream missing recorded head fails closed even without passRound (e.g. auditor=none).
    const missingHeadRes = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{
        state: makePair({
          taskId: 'tsk_no_head',
          status: 'done',
          auditor: 'none',
          workspace: { kind: 'worktree', path: join(stateDir, 'wt-no-head'), base: devHead, createdAt: 1, status: 'ended' },
        }),
      }],
      requireSingleBase: true,
    });
    expect(missingHeadRes.ok).toBe(false);
    if (!missingHeadRes.ok) expect(missingHeadRes.reason).toBe('missing_commit');
  });

  it('resolves live worktree HEAD for auditor=none done upstream missing cached head, fails closed when unreadable, and stacks after backfill', async () => {
    const repo = makeTempDir('no-aud-head');
    const stateDir = makeTempDir('no-aud-head-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };

    // Provision a real worktree for upstream A (auditor=none), commit headA, and DO NOT store lastHead/material/passRound.
    const upPair = makePair({
      taskId: 'tsk_no_aud_a',
      title: 'No-auditor upstream A',
      status: 'done',
      auditor: 'none',
    });
    const provA = await provisionTaskPairWorkspace(TEST_PROJECT, upPair, { env, projectRootOf: () => repo });
    expect(provA.ok).toBe(true);
    if (!provA.ok) return;
    writeFileSync(join(provA.path, 'no-aud.txt'), 'from no-auditor A\n');
    git(provA.path, 'add', 'no-aud.txt');
    git(provA.path, 'commit', '-m', 'feat: no-auditor A');
    const headA = git(provA.path, 'rev-parse', 'HEAD');

    const upWithoutCache = makePair({
      taskId: 'tsk_no_aud_a',
      title: 'No-auditor upstream A',
      status: 'done',
      auditor: 'none',
      workspace: { kind: 'worktree', path: provA.path, base: devHead, createdAt: 1, status: 'ended' },
    });

    const resolvedLive = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{ state: upWithoutCache }],
      requireSingleBase: true,
    });
    expect(resolvedLive.ok).toBe(true);
    if (!resolvedLive.ok) return;
    expect(resolvedLive.base).toBe(headA);

    const provB = await provisionTaskPairWorkspace(
      TEST_PROJECT,
      makePair({
        taskId: 'tsk_no_aud_b',
        status: 'queued',
        scheduling: {
          epoch: 1,
          manual: false,
          dependsOn: [],
          since: 2,
          writer: 'daemon',
          resolvedDependencyBase: resolvedLive.base,
          resolvedDependencySources: resolvedLive.sources,
        },
      }),
      { env, projectRootOf: () => repo },
    );
    expect(provB.ok).toBe(true);
    if (!provB.ok) return;
    expect(provB.base).toBe(headA);
    expect(existsSync(join(provB.path, 'no-aud.txt'))).toBe(true);

    // If the ended worktree is removed AND no cached head exists, fail closed with missing_commit.
    rmSync(provA.path, { recursive: true, force: true });
    const missingRes = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{ state: upWithoutCache }],
      requireSingleBase: true,
    });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.reason).toBe('missing_commit');

    // Once lastHead is backfilled, resolution retries cleanly and stacks onto headA.
    const backfilledRes = await resolveDependencyBase({
      projectRoot: repo,
      deps: [{
        state: {
          ...upWithoutCache,
          workspace: { kind: 'worktree', path: provA.path, base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
        },
      }],
      requireSingleBase: true,
    });
    expect(backfilledRes.ok).toBe(true);
    if (backfilledRes.ok) expect(backfilledRes.base).toBe(headA);
  });

  it('propagates re-verified dependency base/sources through real runQueue into scheduling and dispatched trailer', async () => {
    const repo = makeTempDir('rq-reverify');
    const stateDir = makeTempDir('rq-reverify-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'from A\n', 'feat: A');
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };

    setTaskPairWorkspaceDepsForTests({
      env,
      projectRootOf: () => repo,
    });

    const store = getTaskPairStore();
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_sw_up',
      title: 'Upstream A',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-sw-up'), base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
      material: { head: headA, base: devHead, at: 1 },
    }));
    // Unlock-time state claimed integrated:true with NO resolvedDependencyBase.
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_sw_down',
      title: 'Downstream B',
      status: 'queued',
      brief: 'Implement B on top of A',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 2,
        writer: 'daemon',
        resolvedDependencySources: [{ taskId: 'tsk_sw_up', title: 'Upstream A', head: headA, integrated: true }],
      },
    }));

    const sent: Array<{ target: string; text: string; messageId: string }> = [];
    delivery.setTaskPairDeliveryDepsForTests({
      send: async (target, text, messageId) => {
        sent.push({ target, text, messageId });
      },
    });

    const automation = new TaskPairAutomation({ isBusy: () => false });
    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);

    const dispatched = store.getPair(TEST_PROJECT, 'tsk_sw_down')!.state;
    expect(dispatched.status).toBe('working');
    expect(dispatched.workspace?.base).toBe(headA);
    expect(dispatched.scheduling?.resolvedDependencyBase).toBe(headA);
    expect(dispatched.scheduling?.resolvedDependencySources).toEqual([
      expect.objectContaining({ taskId: 'tsk_sw_up', head: headA, integrated: false }),
    ]);
    const execMsg = sent.find((m) => m.target === TEST_EXEC && m.messageId.includes(':dispatch:'));
    expect(execMsg?.text).toContain(`Workspace stacked on upstream tsk_sw_up (${headA.slice(0, 12)}); base=${headA}.`);

    // Reverse direction: unintegrated at unlock, merged into dev before runQueue -> clears stale stacked base & note.
    git(repo, 'merge', '--no-ff', '-m', 'merge A', headA);
    const mergedHead = git(repo, 'rev-parse', 'HEAD');
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_sw_merged_down',
      title: 'Downstream C',
      status: 'queued',
      executor: 'deck_e2e_stack_w3',
      auditor: 'deck_e2e_stack_w4',
      brief: 'Implement C after merge',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 3,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_sw_up', title: 'Upstream A', head: headA, integrated: false }],
      },
    }));
    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);
    const dispatchedMerged = store.getPair(TEST_PROJECT, 'tsk_sw_merged_down')!.state;
    expect(dispatchedMerged.status).toBe('working');
    expect(dispatchedMerged.workspace?.base).toBe(mergedHead);
    expect(dispatchedMerged.scheduling?.resolvedDependencyBase).toBeUndefined();
    const execMergedMsg = sent.find((m) => m.target === 'deck_e2e_stack_w3' && m.messageId.includes(':dispatch:'));
    expect(execMergedMsg?.text).not.toContain('Workspace stacked on upstream');
  });

  it('fails closed at outer provisionTaskPairWorkspace when git probe errors and recovers cleanly on retry', async () => {
    const repo = makeTempDir('outer-probe');
    const stateDir = makeTempDir('outer-probe-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const featureSha = makeCommitOnDetached(repo, devHead, 'feature.txt', 'ok\n', 'feat: base');
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };

    // Case A: explicit baseCommit with transient probe error -> blocked, no COW/in_place/dir created; succeeds on retry.
    const reqPair = makePair({ taskId: 'tsk_outer_req', status: 'queued', requestedBaseCommit: featureSha });
    const reqBlocked = await provisionTaskPairWorkspace(TEST_PROJECT, reqPair, {
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => 'error',
    });
    expect(reqBlocked).toMatchObject({ ok: false, dependencyBlocked: true });
    expect(existsSync(join(stateDir, 'works'))).toBe(false);

    const reqNotGit = await provisionTaskPairWorkspace(TEST_PROJECT, reqPair, {
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => 'not_git',
    });
    expect(reqNotGit).toMatchObject({ ok: false, dependencyBlocked: true });

    const reqRetry = await provisionTaskPairWorkspace(TEST_PROJECT, reqPair, {
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => 'git',
    });
    expect(reqRetry.ok).toBe(true);
    if (reqRetry.ok) {
      expect(reqRetry.kind).toBe('worktree');
      expect(reqRetry.base).toBe(featureSha);
      expect(existsSync(join(reqRetry.path, 'feature.txt'))).toBe(true);
    }

    // Case B: unintegrated git dependency with transient probe error -> blocked, no non-git fallback; succeeds on retry.
    const depPair = makePair({
      taskId: 'tsk_outer_dep',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 1,
        writer: 'daemon',
        resolvedDependencyBase: featureSha,
        resolvedDependencySources: [{ taskId: 'tsk_up', head: featureSha, integrated: false }],
      },
    });
    const depBlocked = await provisionTaskPairWorkspace(TEST_PROJECT, depPair, {
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => 'error',
    });
    expect(depBlocked).toMatchObject({ ok: false, dependencyBlocked: true });
    expect(existsSync(join(stateDir, 'works'))).toBe(false);

    const depRetry = await provisionTaskPairWorkspace(TEST_PROJECT, depPair, {
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => 'git',
    });
    expect(depRetry.ok).toBe(true);
    if (depRetry.ok) {
      expect(depRetry.kind).toBe('worktree');
      expect(depRetry.base).toBe(featureSha);
    }
  });

  it('preserves dependencyUpdate and re-verifies pending worktree after manual pause during prepareWorkspace', async () => {
    const repo = makeTempDir('intr-manual');
    const stateDir = makeTempDir('intr-manual-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'from A\n', 'feat: A');
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };

    const store = getTaskPairStore();
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_intr_up',
      title: 'Upstream A',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-intr-up'), base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
      material: { head: headA, base: devHead, at: 1 },
    }));
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_intr_man',
      title: 'Interrupted manual',
      status: 'queued',
      brief: 'Build on A after manual pause',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 2,
        writer: 'daemon',
        resolvedDependencySources: [{ taskId: 'tsk_intr_up', title: 'Upstream A', head: headA, integrated: true }],
      },
    }));

    let pausedOnce = false;
    setTaskPairWorkspaceDepsForTests({
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => {
        if (!pausedOnce) {
          pausedOnce = true;
          pausePair(TEST_PROJECT, 'tsk_intr_man', TEST_BRAIN, 'manual', undefined, 'hold');
        }
        return 'git';
      },
    });

    const sent: Array<{ target: string; text: string; messageId: string }> = [];
    delivery.setTaskPairDeliveryDepsForTests({
      send: async (target, text, messageId) => {
        sent.push({ target, text, messageId });
      },
    });

    const automation = new TaskPairAutomation({ isBusy: () => false });
    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);

    const mid = store.getPair(TEST_PROJECT, 'tsk_intr_man')!.state;
    expect(mid.status).toBe('queued');
    expect(mid.scheduling?.manual).toBe(true);
    expect(mid.workspace?.pendingDispatchReverify).toBe(true);
    expect(mid.workspace?.base).toBe(headA);

    resumePair(TEST_PROJECT, 'tsk_intr_man', TEST_BRAIN);
    await automation.reconcileSuspensions();

    const after = store.getPair(TEST_PROJECT, 'tsk_intr_man')!.state;
    expect(after.status).toBe('working');
    expect(after.workspace?.pendingDispatchReverify).toBeUndefined();
    expect(after.workspace?.base).toBe(headA);
    expect(git(after.workspace!.path, 'rev-parse', 'HEAD')).toBe(headA);
    expect(after.scheduling?.resolvedDependencyBase).toBe(headA);
    expect(after.scheduling?.resolvedDependencySources).toEqual([
      expect.objectContaining({ taskId: 'tsk_intr_up', head: headA, integrated: false }),
    ]);
    const execMsg = sent.find((m) => m.target === TEST_EXEC && m.messageId.includes(':dispatch:'));
    expect(execMsg?.text).toContain(`Workspace stacked on upstream tsk_intr_up (${headA.slice(0, 12)}); base=${headA}.`);
  });

  it('replaces clean pending worktree when dependencies change during prepareWorkspace and refuses to discard dirty edits', async () => {
    const repo = makeTempDir('intr-dep');
    const stateDir = makeTempDir('intr-dep-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'from A\n', 'feat: A');
    const headC = makeCommitOnDetached(repo, headA, 'c.txt', 'from C\n', 'feat: C');
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };

    const store = getTaskPairStore();
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_intr_a',
      title: 'Upstream A',
      status: 'done',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-intr-a'), base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
      material: { head: headA, base: devHead, at: 1 },
    }));
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_intr_c',
      title: 'Successor C',
      status: 'working',
      executor: 'deck_e2e_stack_w5',
      auditor: 'deck_e2e_stack_w6',
      workspace: { kind: 'worktree', path: join(stateDir, 'wt-intr-c'), base: headA, lastHead: headC, createdAt: 2, status: 'active' },
    }));
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_intr_dep',
      title: 'Interrupted dep change',
      status: 'queued',
      brief: 'Build on latest upstream',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 3,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_intr_a', title: 'Upstream A', head: headA, integrated: false }],
      },
    }));

    let repointed = false;
    setTaskPairWorkspaceDepsForTests({
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => {
        if (!repointed) {
          repointed = true;
          pausePair(TEST_PROJECT, 'tsk_intr_dep', TEST_BRAIN, 'dependencies', ['tsk_intr_c'], 'switch to C');
        }
        return 'git';
      },
    });

    const sent: Array<{ target: string; text: string; messageId: string }> = [];
    delivery.setTaskPairDeliveryDepsForTests({
      send: async (target, text, messageId) => {
        sent.push({ target, text, messageId });
      },
    });

    const automation = new TaskPairAutomation({ isBusy: () => false });
    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);

    const mid = store.getPair(TEST_PROJECT, 'tsk_intr_dep')!.state;
    expect(mid.status).toBe('queued');
    expect(mid.scheduling?.dependsOn).toEqual(['tsk_intr_c']);
    expect(mid.workspace?.pendingDispatchReverify).toBe(true);
    expect(mid.workspace?.base).toBe(headA);

    // Finish C, then interrupt the A -> C replacement with a SECOND manual pause!
    const upCStored = store.getPair(TEST_PROJECT, 'tsk_intr_c')!;
    const upC = upCStored.state;
    store.savePair(TEST_PROJECT, {
      ...upC,
      status: 'done',
      material: { head: headC, base: headA, at: 4 },
      workspace: { ...upC.workspace!, status: 'ended', lastHead: headC },
    }, { expectedRevision: upCStored.revision });

    let secondPaused = false;
    setTaskPairWorkspaceDepsForTests({
      env,
      projectRootOf: () => repo,
      probeGitWorkTree: async () => {
        if (!secondPaused) {
          secondPaused = true;
          pausePair(TEST_PROJECT, 'tsk_intr_dep', TEST_BRAIN, 'manual', undefined, 'second hold');
        }
        return 'git';
      },
    });
    await automation.reconcileSuspensions();

    const afterSecondPause = store.getPair(TEST_PROJECT, 'tsk_intr_dep')!.state;
    expect(afterSecondPause.status).toBe('queued');
    expect(afterSecondPause.scheduling?.manual).toBe(true);
    expect(afterSecondPause.workspace?.pendingDispatchReverify).toBe(true);
    expect(afterSecondPause.workspace?.base).toBe(headC);
    expect(git(afterSecondPause.workspace!.path, 'rev-parse', 'HEAD')).toBe(headC);
    expect(sent.filter((m) => m.target === TEST_EXEC && m.messageId.includes(':dispatch:'))).toHaveLength(0);

    resumePair(TEST_PROJECT, 'tsk_intr_dep', TEST_BRAIN);
    await automation.reconcileSuspensions();

    const after = store.getPair(TEST_PROJECT, 'tsk_intr_dep')!.state;
    expect(after.status).toBe('working');
    expect(after.workspace?.pendingDispatchReverify).toBeUndefined();
    expect(after.workspace?.base).toBe(headC);
    expect(git(after.workspace!.path, 'rev-parse', 'HEAD')).toBe(headC);
    expect(existsSync(join(after.workspace!.path, 'c.txt'))).toBe(true);
    const meta = JSON.parse(readFileSync(join(dirname(after.workspace!.path), 'metadata.json'), 'utf8')) as { baseRevision: string };
    expect(meta.baseRevision).toBe(headC);
    expect(after.scheduling?.resolvedDependencyBase).toBe(headC);
    expect(after.scheduling?.resolvedDependencySources).toEqual([
      expect.objectContaining({ taskId: 'tsk_intr_c', head: headC, integrated: false }),
    ]);
    const dispatchMsgs = sent.filter((m) => m.target === TEST_EXEC && m.messageId.includes(':dispatch:'));
    expect(dispatchMsgs).toHaveLength(1);
    expect(dispatchMsgs[0]?.text).toContain(`Workspace stacked on upstream tsk_intr_c (${headC.slice(0, 12)}); base=${headC}.`);

    // Restart/SQLite-lag safety: disk HEAD & ownership-matched metadata.baseRevision are C while SQLite still says A -> reuses C cleanly.
    const lagProv = await provisionTaskPairWorkspace(TEST_PROJECT, {
      ...after,
      status: 'queued',
      workspace: { ...after.workspace!, base: headA, pendingDispatchReverify: true },
    }, { env, projectRootOf: () => repo });
    expect(lagProv.ok).toBe(true);
    if (lagProv.ok) {
      expect(lagProv.base).toBe(headC);
      expect(git(lagProv.path, 'rev-parse', 'HEAD')).toBe(headC);
    }

    // Extra local commit safety: pending worktree with a real local commit beyond both workspace.base and metadata.baseRevision fails closed!
    const extraPair = makePair({
      taskId: 'tsk_extra_commit',
      status: 'queued',
      executor: 'deck_e2e_stack_w9',
      auditor: 'deck_e2e_stack_w10',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 6,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_intr_a', head: headA, integrated: false }],
      },
    });
    const extraProv = await provisionTaskPairWorkspace(TEST_PROJECT, extraPair, { env, projectRootOf: () => repo });
    expect(extraProv.ok).toBe(true);
    if (!extraProv.ok) return;
    writeFileSync(join(extraProv.path, 'local-commit.txt'), 'keep commit\n');
    git(extraProv.path, 'add', 'local-commit.txt');
    git(extraProv.path, 'commit', '-m', 'local work');
    const extraHead = git(extraProv.path, 'rev-parse', 'HEAD');
    const extraBlocked = await provisionTaskPairWorkspace(TEST_PROJECT, {
      ...extraPair,
      workspace: { kind: 'worktree', path: extraProv.path, base: headA, createdAt: 6, status: 'active', pendingDispatchReverify: true },
      scheduling: {
        ...extraPair.scheduling!,
        resolvedDependencyBase: headC,
        resolvedDependencySources: [{ taskId: 'tsk_intr_c', head: headC, integrated: false }],
      },
    }, { env, projectRootOf: () => repo });
    expect(extraBlocked).toMatchObject({ ok: false, dependencyBlocked: true });
    expect(git(extraProv.path, 'rev-parse', 'HEAD')).toBe(extraHead);

    // Safety check: dirty pending worktree MUST NOT be replaced or wiped.
    const dirtyPair = makePair({
      taskId: 'tsk_dirty_pending',
      status: 'queued',
      executor: 'deck_e2e_stack_w7',
      auditor: 'deck_e2e_stack_w8',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 5,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_intr_a', head: headA, integrated: false }],
      },
    });
    const dirtyProv = await provisionTaskPairWorkspace(TEST_PROJECT, dirtyPair, { env, projectRootOf: () => repo });
    expect(dirtyProv.ok).toBe(true);
    if (!dirtyProv.ok) return;
    const dirtyFile = join(dirtyProv.path, 'keep-me.txt');
    writeFileSync(dirtyFile, 'do not lose\n');
    store.savePair(TEST_PROJECT, {
      ...dirtyPair,
      workspace: { kind: 'worktree', path: dirtyProv.path, base: headA, createdAt: 5, status: 'active', pendingDispatchReverify: true },
      scheduling: {
        ...dirtyPair.scheduling!,
        resolvedDependencyBase: headC,
        resolvedDependencySources: [{ taskId: 'tsk_intr_c', head: headC, integrated: false }],
      },
    });

    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);
    const dirtyAfter = store.getPair(TEST_PROJECT, 'tsk_dirty_pending')!.state;
    expect(dirtyAfter.status).toBe('queued');
    expect(dirtyAfter.workspace?.pendingDispatchReverify).toBe(true);
    expect(readFileSync(dirtyFile, 'utf8')).toBe('do not lose\n');
    expect(sent.some((m) => m.target === TEST_BRAIN && m.messageId.includes('tsk_dirty_pending') && m.messageId.includes(TASK_PAIR_DEPENDENCY_BLOCKED_REASON))).toBe(true);
  });

  it('keeps pair queued and sends deduplicated Brain notice through real wake guard when runQueue hits dependencyBlocked', async () => {
    const repo = makeTempDir('runqueue-blocked');
    const stateDir = makeTempDir('runqueue-blocked-state');
    cleanupDirs.push(repo, stateDir);
    initRepo(repo);
    const ghostSha = '0123456789abcdef0123456789abcdef01234567';

    setTaskPairWorkspaceDepsForTests({
      env: { ...process.env, IMCODES_STATE_DIR: stateDir },
      projectRootOf: () => repo,
    });

    const store = getTaskPairStore();
    store.savePair(TEST_PROJECT, makePair({
      taskId: 'tsk_rq_blocked',
      status: 'queued',
      requestedBaseCommit: ghostSha,
    }));

    const sent: Array<{ target: string; text: string; messageId: string }> = [];
    delivery.setTaskPairDeliveryDepsForTests({
      send: async (target, text, messageId) => {
        sent.push({ target, text, messageId });
      },
    });

    const automation = new TaskPairAutomation({
      isBusy: () => false,
    });
    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);
    await automation.runQueue(TEST_PROJECT, TEST_BRAIN);

    const after = store.getPair(TEST_PROJECT, 'tsk_rq_blocked')!.state;
    expect(after.status).toBe('queued');
    expect(after.workspace).toBeUndefined();
    expect(after.scheduling?.baseConflictNotified).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toBe(TEST_BRAIN);
    expect(sent[0]?.messageId).toContain(TASK_PAIR_DEPENDENCY_BLOCKED_REASON);
    expect(sent[0]?.text).toContain(ghostSha);
  });

  it('preserves workspace.base and GC metadata.baseRevision when rebuilding a missing stacked worktree from lastHead or materialHead', async () => {
    const repo = makeTempDir('rebuild-stacked');
    const stateDir = makeTempDir('rebuild-stacked-state');
    cleanupDirs.push(repo, stateDir);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'upstream-a.txt', 'from A\n', 'feat: upstream A');
    const env = { ...process.env, IMCODES_STATE_DIR: stateDir };

    const basePair = makePair({
      taskId: 'tsk_rebuild',
      status: 'working',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: [],
        since: 1,
        writer: 'daemon',
        resolvedDependencyBase: headA,
        resolvedDependencySources: [{ taskId: 'tsk_a', head: headA, integrated: false }],
      },
    });
    const initial = await provisionTaskPairWorkspace(TEST_PROJECT, basePair, { env, projectRootOf: () => repo });
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(initial.base).toBe(headA);

    writeFileSync(join(initial.path, 'downstream-b.txt'), 'from B\n');
    git(initial.path, 'add', 'downstream-b.txt');
    git(initial.path, 'commit', '-m', 'feat: downstream B');
    const headB = git(initial.path, 'rev-parse', 'HEAD');

    // Delete the worktree directory on disk, simulating a missing workspace.
    rmSync(initial.path, { recursive: true, force: true });
    expect(existsSync(initial.path)).toBe(false);

    // Rebuild from lastHead: checkout must be headB, while base and metadata.baseRevision stay headA!
    const rebuiltFromLastHead = await provisionTaskPairWorkspace(TEST_PROJECT, {
      ...basePair,
      workspace: { kind: 'worktree', path: initial.path, base: headA, lastHead: headB, createdAt: 1, status: 'active' },
    }, { env, projectRootOf: () => repo });
    expect(rebuiltFromLastHead.ok).toBe(true);
    if (!rebuiltFromLastHead.ok) return;
    expect(rebuiltFromLastHead.source).toBe('lastHead');
    expect(git(rebuiltFromLastHead.path, 'rev-parse', 'HEAD')).toBe(headB);
    expect(rebuiltFromLastHead.base).toBe(headA);
    const meta1 = JSON.parse(readFileSync(join(dirname(rebuiltFromLastHead.path), 'metadata.json'), 'utf8')) as { baseRevision: string };
    expect(meta1.baseRevision).toBe(headA);

    const material = await resolveTaskPairMaterial({
      ...basePair,
      workspace: { kind: 'worktree', path: rebuiltFromLastHead.path, base: rebuiltFromLastHead.base, lastHead: headB, createdAt: 2, status: 'active' },
    });
    expect(material.base).toBe(headA);
    expect(material.head).toBe(headB);
    expect(git(rebuiltFromLastHead.path, 'diff', '--name-only', `${material.base}..${material.head}`)).toBe('downstream-b.txt');

    // GC keeps B while unintegrated and clears it once merged into dev.
    const unintegratedBefore = await listTaskPairCommitsNotInAnyBranch(rebuiltFromLastHead.path, meta1.baseRevision);
    expect(unintegratedBefore).toEqual([headB]);
    git(repo, 'merge', '--no-ff', '-m', 'merge B', headB);
    const unintegratedAfter = await listTaskPairCommitsNotInAnyBranch(rebuiltFromLastHead.path, meta1.baseRevision);
    expect(unintegratedAfter).toEqual([]);

    // Also verify rebuild from materialHead (no lastHead) preserves original base headA.
    rmSync(rebuiltFromLastHead.path, { recursive: true, force: true });
    const rebuiltFromMaterial = await provisionTaskPairWorkspace(TEST_PROJECT, {
      ...basePair,
      workspace: { kind: 'worktree', path: rebuiltFromLastHead.path, base: headA, createdAt: 1, status: 'active' },
      material: { worktree: rebuiltFromLastHead.path, head: headB, base: headA, at: 2 },
    }, { env, projectRootOf: () => repo });
    expect(rebuiltFromMaterial.ok).toBe(true);
    if (!rebuiltFromMaterial.ok) return;
    expect(rebuiltFromMaterial.source).toBe('materialHead');
    expect(rebuiltFromMaterial.base).toBe(headA);
    expect(git(rebuiltFromMaterial.path, 'rev-parse', 'HEAD')).toBe(headB);
    const meta2 = JSON.parse(readFileSync(join(dirname(rebuiltFromMaterial.path), 'metadata.json'), 'utf8')) as { baseRevision: string };
    expect(meta2.baseRevision).toBe(headA);
  });

  it('validates explicit baseCommit securely (rejects flags, non-hex, missing commits) and provisions stacked worktree', async () => {
    const repo = makeTempDir('explicit-base');
    const stateDir = makeTempDir('explicit-base-state');
    const nonGit = makeTempDir('explicit-non-git');
    cleanupDirs.push(repo, stateDir, nonGit);
    const { devHead } = initRepo(repo);
    const featureSha = makeCommitOnDetached(repo, devHead, 'feature.txt', 'hello\n', 'feat: explicit base');

    expect(await validateExplicitBaseCommit(repo, '--upload-pack=evil')).toMatchObject({ ok: false });
    expect(await validateExplicitBaseCommit(repo, 'not-a-sha')).toMatchObject({ ok: false });
    expect(await validateExplicitBaseCommit(repo, '0123456789abcdef0123456789abcdef01234567')).toMatchObject({ ok: false });
    expect(await validateExplicitBaseCommit(nonGit, featureSha)).toMatchObject({ ok: false });

    const shortOk = await validateExplicitBaseCommit(repo, featureSha.slice(0, 12));
    expect(shortOk).toEqual({ ok: true, commit: featureSha });

    const pair = makePair({
      taskId: 'tsk_explicit',
      status: 'queued',
      requestedBaseCommit: featureSha,
    });
    const provision = await provisionTaskPairWorkspace(TEST_PROJECT, pair, {
      env: { ...process.env, IMCODES_STATE_DIR: stateDir },
      projectRootOf: () => repo,
    });
    expect(provision.ok).toBe(true);
    if (!provision.ok) return;
    expect(provision.source).toBe('requestedBase');
    expect(provision.base).toBe(featureSha);
    expect(existsSync(join(provision.path, 'feature.txt'))).toBe(true);
  });

  it('runs zero git commands for workspace=dir/none and preserves all non-dismissed upstream refs in dispatch briefs', async () => {
    const repo = makeTempDir('dir-none-refs');
    cleanupDirs.push(repo);
    const { devHead } = initRepo(repo);
    const headA = makeCommitOnDetached(repo, devHead, 'a.txt', 'a\n', 'feat: A');
    const headB = makeCommitOnDetached(repo, devHead, 'b.txt', 'b\n', 'feat: B');
    const wtA = join(repo, 'fake-wt-a');
    const wtB = join(repo, 'fake-wt-b');

    const probeSpy = vi.fn(async () => 'git' as const);
    const isGitSpy = vi.fn(async () => true);
    const resolveSpy = vi.fn(async () => headA);
    const ancestorSpy = vi.fn(async () => false);

    const resolved = await resolveDependencyBase({
      projectRoot: repo,
      deps: [
        {
          state: makePair({
            taskId: 'tsk_a',
            status: 'done',
            workspace: { kind: 'worktree', path: wtA, base: devHead, lastHead: headA, createdAt: 1, status: 'ended' },
            material: { worktree: wtA, head: headA, base: devHead, at: 1 },
          }),
        },
        {
          state: makePair({
            taskId: 'tsk_b',
            status: 'done',
            workspace: { kind: 'worktree', path: wtB, base: devHead, lastHead: headB, createdAt: 2, status: 'ended' },
            material: { worktree: wtB, head: headB, base: devHead, at: 2 },
          }),
        },
        {
          state: makePair({
            taskId: 'tsk_dismissed',
            status: 'done',
            integrationDismissedAt: Date.now(),
            workspace: { kind: 'worktree', path: join(repo, 'wt-dis'), base: devHead, lastHead: headB, createdAt: 3, status: 'ended' },
          }),
        },
      ],
      requireSingleBase: false,
      gitDeps: {
        probeGitWorkTree: probeSpy,
        isGitWorkTree: isGitSpy,
        resolveCommit: resolveSpy,
        isAncestor: ancestorSpy,
      },
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.base).toBeUndefined();
    expect(probeSpy).not.toHaveBeenCalled();
    expect(isGitSpy).not.toHaveBeenCalled();
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(ancestorSpy).not.toHaveBeenCalled();
    expect(resolved.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: 'tsk_a', head: headA, worktree: wtA }),
      expect.objectContaining({ taskId: 'tsk_b', head: headB, worktree: wtB }),
      expect.objectContaining({ taskId: 'tsk_dismissed', dismissed: true }),
    ]));
    expect(resolved.sources).toHaveLength(3);
    expect(resolved.sources.find((s) => s.taskId === 'tsk_a')?.integrated).toBeUndefined();

    // Mixed sources (one integrated:false, one unverified undefined, one dismissed):
    // must keep BOTH non-dismissed references and omit dismissed.
    const mixedSources = [
      { taskId: 'tsk_a', head: headA, worktree: wtA, integrated: false },
      { taskId: 'tsk_b', head: headB, worktree: wtB },
      { taskId: 'tsk_dismissed', head: headB, worktree: join(repo, 'wt-dis'), dismissed: true },
    ];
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
        resolvedDependencySources: mixedSources,
      },
    });
    const brief = buildExecutorPairBrief(nonePair);
    expect(brief).toContain('Upstream references:');
    expect(brief).toContain(`tsk_a (head=${headA}, worktree=${wtA}, unintegrated)`);
    expect(brief).toContain(`tsk_b (head=${headB}, worktree=${wtB})`);
    expect(brief).not.toContain('tsk_dismissed');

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
        resolvedDependencySources: mixedSources,
      },
    });
    const trailer = buildDispatchTrailer(dirPair);
    expect(trailer).toContain(`tsk_a (head=${headA}, worktree=${wtA}, unintegrated)`);
    expect(trailer).toContain(`tsk_b (head=${headB}, worktree=${wtB})`);
    expect(trailer).not.toContain('tsk_dismissed');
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

    const store = getTaskPairStore();
    store.savePair(TEST_PROJECT, makePair({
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
        baseConflictNotified: true,
        baseConflictRetryAt: 99999,
      },
    }));
    const paused = pausePair(TEST_PROJECT, 'tsk_pause', TEST_BRAIN, 'manual', undefined, 'hold');
    expect(paused.state.scheduling?.resolvedDependencyBase).toBe('b'.repeat(40));
    expect(paused.state.scheduling?.baseConflictNotified).toBe(true);
    expect(paused.state.scheduling?.baseConflictRetryAt).toBe(99999);
    const resumed = resumePair(TEST_PROJECT, 'tsk_pause', TEST_BRAIN);
    expect(resumed.state.scheduling?.resolvedDependencyBase).toBe('b'.repeat(40));
    expect(resumed.state.scheduling?.resolvedDependencySources).toEqual([{ taskId: 'tsk_u', head: 'b'.repeat(40), integrated: false }]);

    expect(TASK_PAIR_WORKSPACE_RULES).toContain('stacked worktree');
    expect(TASK_PAIR_WORKSPACE_RULES).toContain('release freeze');
    expect(TASK_PAIR_WORKSPACE_RULES).toContain('baseCommit');
  });
});
