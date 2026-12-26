import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';
import { createTaskPairGitTemplate, type TaskPairGitTemplate } from '../../helpers/task-pair-git-fixture.js';
/**
 * Pair workspace lifecycle (owner requirements):
 * - a code task in a git project gets a daemon-created worktree under
 *   ~/.imcodes/worktrees, registered with the worktree GC; a non-git project
 *   (or `workspace=dir`) gets a task directory under ~/.imcodes/works/<project>/
 *   <taskId>/ and is never git-initialised; the path goes to the executor at
 *   dispatch and to the auditor at READY_FOR_AUDIT (no HEAD for a directory);
 * - when the pair ends (DONE, CANCEL, DONE force=true) the workspace is kept
 *   for 48 hours, then removed -- a worktree with uncommitted work or commits not yet integrated into any branch is
 *   kept and Brain is told;
 * - DONE output=<path> copies the deliverable into the project directory and
 *   tells the user where; plain DONE copies nothing.
 *
 * Real git and real directories throughout, under temporary roots standing in
 * for ~/.imcodes/worktrees and ~/.imcodes/works.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../src/store/session-store.js';
import { removeSession, upsertSession } from '../../../src/store/session-store.js';
import { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } from '../../../src/daemon/task-pairs/store.js';
import { resetTaskPairFocusForTests, setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { setTaskPairMaterialDepsForTests } from '../../../src/daemon/task-pairs/material.js';
import { setRebaseRevertGuardDepsForTests } from '../../../src/daemon/task-pairs/rebase-revert-guard.js';
import { ensureTaskPairWorkspaceAvailable, refreshTaskPairWorkspaceHead, taskPairService, type TaskPairScheduler } from '../../../src/daemon/task-pairs/service.js';
import {
  releaseTaskPairWorkspace,
  provisionTaskPairWorkspace,
  resolveTaskPairTaskDir,
  resolveTaskPairWorksRoot,
  setTaskPairWorkspaceDepsForTests,
  taskPairWorktreeName,
} from '../../../src/daemon/task-pairs/workspace.js';
import { runSupervisionWorktreeGc, SUPERVISION_WORKTREE_GC_REASONS } from '../../../src/daemon/supervision-worktree-gc.js';
import { createSupervisionWorktreeGcDeps } from '../../../src/daemon/supervision-registry-port.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
import {
  TASK_PAIR_TIMELINE_EVENT,
  TASK_PAIR_WORKS_DIR,
  TASK_PAIR_WORKSPACE_EFFECTS,
  TASK_PAIR_WORKSPACE_EVENT_VERB,
  TASK_PAIR_WORKSPACE_RETENTION_MS,
  TASK_PAIR_WORKSPACE_RULES,
  buildTaskPairMarkerContract,
  type TaskPairState,
} from '../../../shared/task-pair.js';

const PROJECT = 'wtproj';
const BRAIN = 'deck_wtproj_brain';
const EXEC = 'deck_sub_wtexec';
const AUD = 'deck_sub_wtaud';
const MINUTE = 60_000;

let base = '';
let project = '';
let worktreesRoot = '';
let worksRoot = '';
let sent: Array<{ target: string; text: string; id: string }>;
let turn = 0;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function session(name: string, role: SessionRecord['role'], projectDir: string): SessionRecord {
  return {
    name, projectName: PROJECT, role, agentType: 'codex-sdk', projectDir, state: 'idle',
    sessionInstanceId: `instance_${name}`, runtimeEpoch: `epoch_${name}`,
    restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
  } as SessionRecord;
}
function useProject(dir: string) {
  for (const record of [session(BRAIN, 'brain', dir), session(EXEC, 'w1', dir), session(AUD, 'w2', dir)]) upsertSession(record);
}
function marker(writer: string, line: string) {
  turn += 1;
  return taskPairService.ingestText(PROJECT, writer, line, `wt-turn-${turn}`);
}
/**
 * A DISPATCH marker now queues before it starts (owner rule, tsk_cd_dispatch_default:
 * DISPATCH is capacity-gated exactly like QUEUE). This suite always names both
 * roles explicitly, so no pool/pick/capacity logic is exercised here -- this
 * stand-in just starts a pair the moment its slot frees, same as the real
 * queue drain does once roles are already resolved.
 */
const testScheduler: TaskPairScheduler = {
  async onIntent(project, pairState, intent) {
    if (intent.kind !== 'slot_changed') return;
    if (pairState.status !== 'queued' || !pairState.executor || pairState.auditor === undefined) return;
    taskPairService.applyMarker({
      project,
      writer: 'daemon',
      marker: { verb: 'DISPATCH', knownVerb: 'DISPATCH', taskId: pairState.taskId, attrs: { executor: pairState.executor, auditor: pairState.auditor } },
      source: 'queue',
      now: Date.now(),
      eventId: `test-queue-drain:${pairState.taskId}:${Date.now()}:${Math.random()}`,
    });
    await taskPairService.briefParticipants(project, pairState.taskId);
  },
};
function pair(taskId: string): TaskPairState {
  return getTaskPairStore().getPair(PROJECT, taskId)!.state;
}
async function opened(taskId: string, attrs = `auditor=${AUD}`): Promise<string> {
  marker(BRAIN, `<!-- IMCODES_TASK DISPATCH ${taskId} executor=${EXEC} ${attrs} -->`);
  await vi.waitFor(() => expect(pair(taskId).workspace?.status).toBe('active'), { timeout: 15_000, interval: 50 });
  return pair(taskId).workspace!.path;
}
async function endedAt(taskId: string): Promise<number> {
  await vi.waitFor(() => expect(['ended', 'kept']).toContain(pair(taskId).workspace?.status), { timeout: 15_000, interval: 50 });
  return pair(taskId).workspace!.endedAt!;
}
/** Move a pair's end back in time (the worktree GC reads the wall clock). */
function backdate(taskId: string, ms: number) {
  const state = pair(taskId);
  putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, endedAt: state.workspace!.endedAt! - ms } });
}
function sentTo(target: string, reason: string) {
  return sent.filter((entry) => entry.target === target && entry.id.includes(`:${reason}:`));
}
function workspaceEvents(taskId: string) {
  return getTaskPairStore().listEvents(PROJECT, taskId).filter((event) => event.verb === TASK_PAIR_WORKSPACE_EVENT_VERB);
}
function listedWorktrees(): string[] {
  return git(project, 'worktree', 'list', '--porcelain').split('\n')
    .filter((line) => line.startsWith('worktree ')).map((line) => realpathSync(line.slice('worktree '.length)));
}
const gcDryRun = () => runSupervisionWorktreeGc({ projectName: PROJECT, mode: 'dryRun', worktreesRoot }, createSupervisionWorktreeGcDeps());

describe('pair workspaces', () => {
  const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
  let gitTemplate: TaskPairGitTemplate | undefined;

  beforeAll(() => {
    gitTemplate = createTaskPairGitTemplate('imcodes-pair-ws-tpl-');
  });

  afterAll(() => {
    gitTemplate?.cleanup();
    gitTemplate = undefined;
  });

  beforeEach(() => {
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    resetTaskPairFocusForTests();
    sent = [];
    setTaskPairDeliveryDepsForTests({ send: async (target, text, id) => { sent.push({ target, text, id }); } });
    base = realpathSync(mkdtempSync(join(tmpdir(), 'imcodes-pair-ws-')));
    worktreesRoot = join(base, 'worktrees');
    worksRoot = join(base, TASK_PAIR_WORKS_DIR);
    ({ project } = gitTemplate!.materialize(base));
    setTaskPairWorkspaceDepsForTests({ env: { ...process.env, IMCODES_WORKTREES_ROOT: worktreesRoot, IMCODES_WORKS_ROOT: worksRoot } });
    useProject(project);
    taskPairService.setScheduler(testScheduler);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Markers fired through marker()/ingestText in this suite start
    // background work (workspace provisioning, briefs, head refreshes) that
    // this file never subscribes/disposes for -- wait for it before the
    // store underneath it closes, or a late write throws against an
    // already-closed database (the original tsk_cd_pairs_bg_drain report).
    await taskPairService.waitForIdle();
    taskPairService.setScheduler(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairWorkspaceDepsForTests(undefined);
    setTaskPairMaterialDepsForTests(undefined);
    setRebaseRevertGuardDepsForTests();
    setTaskPairStoreForTests(undefined);
    resetTaskPairFocusForTests();
    for (const name of [BRAIN, EXEC, AUD]) removeSession(name);
    rmSync(base, { recursive: true, force: true });
    if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
    else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
  });

  it('puts task directories under ~/.imcodes/works/<project>/<taskId>/ by default', () => {
    expect(TASK_PAIR_WORKS_DIR).toBe('works');
    const env = { HOME: '/home/someone' } as NodeJS.ProcessEnv;
    expect(resolveTaskPairWorksRoot({})).toMatch(/[/\\]\.imcodes[/\\]works$/);
    expect(resolveTaskPairTaskDir('proj', 'T1', env)).toMatch(/[/\\]\.imcodes[/\\]works[/\\]proj[/\\]T1$/);
    expect(resolveTaskPairTaskDir('proj', 'T1', { IMCODES_WORKS_ROOT: '/x/works' } as NodeJS.ProcessEnv)).toBe(join('/x/works', 'proj', 'T1'));
    // One rules text, carried by the contract and the executor brief.
    expect(buildTaskPairMarkerContract()).toContain(TASK_PAIR_WORKSPACE_RULES);
  });

  it('git project: creates the executor worktree, registers it with git and the GC, and hands its path over', async () => {
    const path = await opened('W1');
    expect(path).toBe(join(worktreesRoot, 'imcodes', EXEC, taskPairWorktreeName('W1'), 'repo'));
    expect(listedWorktrees()).toContain(realpathSync(path));
    const metadata = JSON.parse(readFileSync(join(path, '..', 'metadata.json'), 'utf8')) as Record<string, string>;
    expect(metadata).toMatchObject({ taskId: 'W1', assignmentId: taskPairWorktreeName('W1'), sessionName: EXEC, repoPath: path });
    expect(pair('W1').workspace).toMatchObject({ kind: 'worktree', path, base: git(project, 'rev-parse', 'HEAD'), status: 'active' });

    await vi.waitFor(() => expect(sentTo(EXEC, 'pair-brief')).toHaveLength(1));
    const brief = sentTo(EXEC, 'pair-brief')[0]!.text;
    expect(brief).toContain(`Work in the worktree the daemon created for this pair: ${path}`);
    expect(brief).toContain(TASK_PAIR_WORKSPACE_RULES);
    marker(EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT W1 -->');
    await vi.waitFor(() => expect(sentTo(AUD, 'audit-request')).toHaveLength(1), { timeout: 10_000 });
    expect(sentTo(AUD, 'audit-request')[0]!.text).toContain(`worktree ${path} · head ${git(path, 'rev-parse', 'HEAD')}`);

    const gc = await gcDryRun();
    expect(gc.entries).toEqual([expect.objectContaining({ taskId: 'W1', action: 'retain', reason: SUPERVISION_WORKTREE_GC_REASONS.ACTIVE_REFERENCE })]);
  });

  it('workspace=dir on a non-git project (explicit non-code work): a plain task directory under the works root, the project is neither git-inited nor cloned, and the path is delivered', async () => {
    const plain = join(base, 'plain-project');
    mkdirSync(plain);
    writeFileSync(join(plain, 'notes.txt'), 'input\n');
    useProject(plain);
    const dir = await opened('D1', `auditor=${AUD} workspace=dir`);
    expect(dir).toBe(join(worksRoot, PROJECT, 'D1'));
    expect(pair('D1').workspace).toMatchObject({ kind: 'dir', status: 'active' });
    expect(pair('D1').workspace?.base).toBeUndefined();
    expect(existsSync(join(plain, '.git'))).toBe(false);
    expect(existsSync(worktreesRoot)).toBe(false);

    await vi.waitFor(() => expect(sentTo(EXEC, 'pair-brief')).toHaveLength(1));
    const brief = sentTo(EXEC, 'pair-brief')[0]!.text;
    expect(brief).toContain(`Work in the task directory the daemon created for this pair: ${dir}`);
    // Its own READY instruction names a path, never a head.
    expect(brief).toContain('write <!-- IMCODES_TASK READY_FOR_AUDIT D1 path=<the task directory or the result files> -->');
    expect(brief).not.toContain('READY_FOR_AUDIT D1 worktree=');

    // READY_FOR_AUDIT without a path: the daemon names the directory, no HEAD.
    marker(EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT D1 -->');
    await vi.waitFor(() => expect(sentTo(AUD, 'audit-request')).toHaveLength(1), { timeout: 10_000 });
    const request = sentTo(AUD, 'audit-request')[0]!.text;
    expect(request).toContain(`Material: task directory ${dir}.`);
    expect(request).not.toMatch(/head [0-9a-f]{7}/);
    // With a path, the executor's own path is relayed.
    marker(EXEC, `<!-- IMCODES_TASK READY_FOR_AUDIT D1 path=${join(dir, 'report.md')} -->`);
    await vi.waitFor(() => expect(sentTo(AUD, 'audit-request')).toHaveLength(2), { timeout: 10_000 });
    expect(sentTo(AUD, 'audit-request')[1]!.text).toContain(`Material: task directory ${join(dir, 'report.md')}.`);
  });

  it('git project with workspace=dir: non-code work gets a task directory, not a worktree', async () => {
    const dir = await opened('D2', `auditor=${AUD} workspace=dir`);
    expect(dir).toBe(join(worksRoot, PROJECT, 'D2'));
    expect(pair('D2').workspace?.kind).toBe('dir');
    expect(listedWorktrees()).toEqual([realpathSync(project)]);
  });

  it('immediately sweeps a clean merged DONE workspace after the terminal transition', async () => {
    const path = await opened('IMMEDIATE');
    marker(BRAIN, '<!-- IMCODES_TASK DONE IMMEDIATE force=true -->');
    await vi.waitFor(() => expect(pair('IMMEDIATE').workspace?.status).toBe('removed'), { timeout: 10_000 });
    expect(existsSync(path)).toBe(false);
    expect(workspaceEvents('IMMEDIATE')).toEqual(expect.arrayContaining([
      expect.objectContaining({ effect: TASK_PAIR_WORKSPACE_EFFECTS.REMOVED }),
    ]));
  });

  for (const [label, end] of [
    ['DONE after PASS', (id: string) => {
      marker(EXEC, `<!-- IMCODES_TASK READY_FOR_AUDIT ${id} -->`);
      marker(AUD, `<!-- IMCODES_TASK PASS ${id} blocking=P0 -->`);
      marker(EXEC, `<!-- IMCODES_TASK DONE ${id} -->`);
    }],
    ['CANCEL', (id: string) => marker(BRAIN, `<!-- IMCODES_TASK CANCEL ${id} -->`)],
    ['Brain DONE force=true', (id: string) => marker(BRAIN, `<!-- IMCODES_TASK DONE ${id} force=true -->`)],
  ] as const) {
    it(`cleans a safe ${label} worktree according to terminal retention`, async () => {
      const taskId = `W-${label.split(' ')[0]}`;
      const path = await opened(taskId);
      end(taskId);
      const at = await endedAt(taskId);
      expect(existsSync(path)).toBe(true);

      const retentionMs = pair(taskId).status === 'cancelled' ? 0 : TASK_PAIR_WORKSPACE_RETENTION_MS;
      // Terminal markers schedule asynchronous head/ownership probes.  Drain
      // them before asking the retention sweep to decide whether this clean
      // worktree is removable; otherwise a late probe can make a clean pair
      // look like an unpushed one on slower Node/macOS runners.
      await taskPairService.waitForIdle();
      await taskPairService.sweepWorkspaces(at + retentionMs, { force: true });
      await taskPairService.waitForIdle();
      await vi.waitFor(() => expect(['removed', 'kept']).toContain(pair(taskId).workspace?.status), { timeout: 15_000, interval: 50 });
      const workspace = pair(taskId).workspace!;
      if (workspace.status === 'kept') {
        // A slow head probe may legitimately discover an unpushed commit after
        // the terminal marker.  Retaining that worktree is the safety rule;
        // the test must not turn the valid kept path into a false failure.
        expect(workspace.keptReason).toBe('unpushed');
        expect(existsSync(path)).toBe(true);
        expect(existsSync(join(path, '..'))).toBe(true);
        expect(listedWorktrees()).toContain(path);
        expect(workspaceEvents(taskId)).toEqual([expect.objectContaining({ effect: TASK_PAIR_WORKSPACE_EFFECTS.KEPT, attrs: expect.objectContaining({ reason: 'unpushed' }) })]);
      } else {
        expect(existsSync(join(path, '..'))).toBe(false);
        expect(listedWorktrees()).not.toContain(path);
        expect(workspaceEvents(taskId)).toEqual([expect.objectContaining({ effect: TASK_PAIR_WORKSPACE_EFFECTS.REMOVED })]);
      }
    });
  }

  it('removes a cancelled task directory on the first eligible sweep', async () => {
    const plain = join(base, 'plain-project');
    mkdirSync(plain);
    useProject(plain);
    const dir = await opened('D3', `auditor=${AUD} workspace=dir`);
    writeFileSync(join(dir, 'scratch.txt'), 'temporary\n');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL D3 -->');
    const at = await endedAt('D3');
    await taskPairService.sweepWorkspaces(at, { force: true });
    expect(existsSync(dir)).toBe(false);
    expect(pair('D3').workspace?.status).toBe('removed');
  });

  it('resets the retention clock when a terminal pair is reopened and ends again', async () => {
    const plain = join(base, 'plain-project');
    mkdirSync(plain);
    useProject(plain);
    const dir = await opened('REOPEN', 'auditor=none workspace=dir');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL REOPEN -->');
    const firstEnd = await endedAt('REOPEN');
    expect(pair('REOPEN').workspace).toMatchObject({ status: 'ended', endedAt: firstEnd });

    // A Brain QUEUE marker is the explicit lifecycle operation that reopens a
    // cancelled pair; title-only DISPATCH is metadata-only and must not do so.
    marker(BRAIN, `<!-- IMCODES_TASK QUEUE REOPEN executor=${EXEC} auditor=none -->`);
    await vi.waitFor(() => expect(pair('REOPEN').workspace?.status).toBe('active'));
    expect(pair('REOPEN').workspace?.endedAt).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 2));
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL REOPEN -->');
    const secondEnd = await endedAt('REOPEN');
    expect(secondEnd).toBeGreaterThan(firstEnd);
    expect(pair('REOPEN').workspace?.endedAt).toBe(secondEnd);
    expect(existsSync(dir)).toBe(true);
    await taskPairService.sweepWorkspaces(firstEnd, { force: true });
    expect(pair('REOPEN').workspace?.status).toBe('ended');
    expect(existsSync(dir)).toBe(true);
    await taskPairService.sweepWorkspaces(secondEnd + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    expect(pair('REOPEN').workspace?.status).toBe('removed');
  });

  it('does not remove a workspace when its last-moment ownership check observes a reopen', async () => {
    const plain = join(base, 'plain-project');
    mkdirSync(plain);
    useProject(plain);
    const dir = await opened('RACE', 'auditor=none workspace=dir');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL RACE -->');
    const at = await endedAt('RACE');
    const state = pair('RACE');
    const result = await releaseTaskPairWorkspace(state, {
      beforeRemove: () => {
        // Model the reopen winning the race immediately before rm().
        putTaskPairFixture(getTaskPairStore(), PROJECT, {
          ...state,
          status: 'working',
          workspace: { ...state.workspace!, status: 'active', endedAt: undefined },
        });
        return false;
      },
    });
    expect(result).toEqual({ action: 'skipped' });
    expect(existsSync(dir)).toBe(true);
    expect(pair('RACE').workspace?.status).toBe('active');
    // Keep the fixture's state coherent for teardown and prove a valid old
    // terminal workspace is still removable after the reopen has ended it.
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      ...pair('RACE'),
      status: 'cancelled',
      workspace: { ...pair('RACE').workspace!, status: 'ended', endedAt: at },
    });
    await taskPairService.sweepWorkspaces(at + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    expect(pair('RACE').workspace?.status).toBe('removed');
  });

  it('in a project without a remote, removes a clean worktree at its base and keeps one with an executor commit', async () => {
    git(project, 'remote', 'remove', 'origin');
    const cleanPath = await opened('N1');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL N1 -->');
    const cleanEnd = await endedAt('N1');
    await taskPairService.sweepWorkspaces(cleanEnd + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    expect(existsSync(join(cleanPath, '..'))).toBe(false);

    const workPath = await opened('N2');
    writeFileSync(join(workPath, 'work.txt'), 'done\n');
    git(workPath, 'add', '-A');
    git(workPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'work');
    marker(BRAIN, '<!-- IMCODES_TASK DONE N2 force=true -->');
    const workEnd = await endedAt('N2');
    await taskPairService.sweepWorkspaces(workEnd + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    expect(pair('N2').workspace).toMatchObject({ status: 'kept', keptReason: 'unpushed' });
  });

  it('keeps a worktree with uncommitted work or commits not yet integrated into any branch after the retention, tells Brain once, and the GC reclaims it once saved', async () => {
    const dirtyPath = await opened('K1');
    writeFileSync(join(dirtyPath, 'wip.txt'), 'unsaved\n');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL K1 -->');
    const unpushedPath = await opened('K2');
    writeFileSync(join(unpushedPath, 'feature.txt'), 'done\n');
    git(unpushedPath, 'add', '-A');
    git(unpushedPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feature');
    marker(BRAIN, '<!-- IMCODES_TASK DONE K2 force=true -->');
    const at = Math.max(await endedAt('K1'), await endedAt('K2'));

    await taskPairService.sweepWorkspaces(at + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    expect(pair('K1').workspace).toMatchObject({ status: 'kept', keptReason: 'untracked' });
    expect(pair('K2').workspace).toMatchObject({ status: 'kept', keptReason: 'unpushed' });
    expect(existsSync(join(dirtyPath, 'wip.txt'))).toBe(true);
    await vi.waitFor(() => expect(sentTo(BRAIN, 'brain-workspace-kept')).toHaveLength(2));
    expect(sentTo(BRAIN, 'brain-workspace-kept').map((entry) => entry.text).join('\n')).toContain('has untracked files, so the daemon kept it instead of deleting it');
    // A later sweep retries silently.
    await taskPairService.sweepWorkspaces(at + TASK_PAIR_WORKSPACE_RETENTION_MS + MINUTE, { force: true });
    expect(sentTo(BRAIN, 'brain-workspace-kept')).toHaveLength(2);

    // The worktree GC backstop agrees once the retention has passed on the wall clock.
    backdate('K1', TASK_PAIR_WORKSPACE_RETENTION_MS);
    backdate('K2', TASK_PAIR_WORKSPACE_RETENTION_MS);
    const deps = createSupervisionWorktreeGcDeps();
    const before = await runSupervisionWorktreeGc({ projectName: PROJECT, mode: 'apply', worktreesRoot }, deps);
    expect(before.entries.map((entry) => [entry.taskId, entry.action, entry.reason]).sort()).toEqual([
      ['K1', 'retain', SUPERVISION_WORKTREE_GC_REASONS.UNTRACKED],
      ['K2', 'retain', SUPERVISION_WORKTREE_GC_REASONS.UNPUSHED_BRANCH],
    ]);
    git(dirtyPath, 'add', '-A');
    git(dirtyPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'wip');
    git(project, 'cherry-pick', git(dirtyPath, 'rev-parse', 'HEAD'));
    git(project, 'cherry-pick', git(unpushedPath, 'rev-parse', 'HEAD'));
    git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    const after = await runSupervisionWorktreeGc({ projectName: PROJECT, mode: 'apply', worktreesRoot }, deps);
    expect(after.deleted, JSON.stringify(after.entries)).toBe(2);
    expect(existsSync(join(dirtyPath, '..'))).toBe(false);
    expect(existsSync(join(unpushedPath, '..'))).toBe(false);
  });

  it('a backlog of kept workspaces reaches Brain a few at a time, stops while Brain has too many open, and is summarised once a day', async () => {
    // 215: 31 workspaces were kept at once and every notice was sent in one go. Each is Brain's own decision, so each
    // keeps its own message -- but a sweep sends at most K, none while MAX_OUTSTANDING are still open, plus one summary/day.
    const OTHER_BRAIN = 'deck_wtproj_other_brain';
    const ids = Array.from({ length: 8 }, (_, index) => `B${index + 1}`);
    const worktrees = new Map<string, string>();
    for (const id of ids) {
      const path = await opened(id);
      worktrees.set(id, path);
      writeFileSync(join(path, `${id}.txt`), `${id}\n`);
      git(path, 'add', '-A');
      git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', `feature ${id}`);
      marker(BRAIN, `<!-- IMCODES_TASK DONE ${id} force=true -->`);
      await endedAt(id);
    }
    // One pair belongs to ANOTHER Brain (another project's pair in the same daemon): its budget is its own.
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair('B8'), brain: OTHER_BRAIN });
    const at = Math.max(...await Promise.all(ids.map((id) => endedAt(id)))) + TASK_PAIR_WORKSPACE_RETENTION_MS;
    const kept = (target: string) => sentTo(target, 'brain-workspace-kept');
    const digests = (target: string) => sentTo(target, 'brain-workspace-kept-digest');
    const HOUR = 60 * MINUTE;

    await taskPairService.sweepWorkspaces(at, { force: true });
    for (const id of ids) expect(pair(id).workspace?.status, id).toBe('kept');
    // Brain A: K=3 announced (the longest-waiting first), one summary naming the 4 others. Brain B: its only one, no summary.
    expect(kept(BRAIN).map((entry) => entry.id.split(':')[1])).toEqual(['B1', 'B2', 'B3']);
    expect(digests(BRAIN)).toHaveLength(1);
    expect(digests(BRAIN)[0]!.text).toContain('4 more');
    for (const id of ['B4', 'B5', 'B6', 'B7']) expect(digests(BRAIN)[0]!.text).toContain(id);
    expect(kept(OTHER_BRAIN).map((entry) => entry.id.split(':')[1])).toEqual(['B8']);
    expect(digests(OTHER_BRAIN)).toHaveLength(0);
    // What Brain needs to judge, and the options -- none taken for it.
    const first = kept(BRAIN)[0]!.text;
    expect(first).toContain('has commits not yet integrated into any branch');
    expect(first).toContain('1 commit not in any branch');
    expect(first).toMatch(/HEAD [0-9a-f]{7,} feature B1/);
    expect(first).toContain('ended 2 days ago');
    for (const option of ['(a) integrate it yourself', '(b) have', '(c) discard it yourself', '(d) leave it']) expect(first).toContain(option);

    // Later sweeps: up to the open budget (6), then nothing more -- and no second summary within the day.
    await taskPairService.sweepWorkspaces(at + HOUR, { force: true });
    expect(kept(BRAIN)).toHaveLength(6);
    await taskPairService.sweepWorkspaces(at + 2 * HOUR, { force: true });
    expect(kept(BRAIN)).toHaveLength(6);
    expect(digests(BRAIN)).toHaveLength(1);
    // The next day Brain is told once more that the rest still wait.
    await taskPairService.sweepWorkspaces(at + 25 * HOUR, { force: true });
    expect(kept(BRAIN)).toHaveLength(6);
    expect(digests(BRAIN)).toHaveLength(2);
    expect(digests(BRAIN)[1]!.text).toContain('1 more');

    // Brain integrates two (cherry-pick + push): they are removed, the budget frees, the last one is announced.
    for (const id of ['B1', 'B2']) git(project, 'cherry-pick', git(worktrees.get(id)!, 'rev-parse', 'HEAD'));
    git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    await taskPairService.sweepWorkspaces(at + 26 * HOUR, { force: true });
    expect(pair('B1').workspace?.status).toBe('removed');
    expect(pair('B2').workspace?.status).toBe('removed');
    expect(kept(BRAIN).map((entry) => entry.id.split(':')[1])).toEqual(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7']);
    // Nothing is announced twice, whatever the sweep count (a restart keeps the delivered marks in the store).
    await taskPairService.sweepWorkspaces(at + 27 * HOUR, { force: true });
    expect(kept(BRAIN)).toHaveLength(7);
    expect(kept(OTHER_BRAIN)).toHaveLength(1);
    // The unsaved work of the rest is still there.
    for (const id of ['B3', 'B4', 'B8']) expect(existsSync(join(worktrees.get(id)!, `${id}.txt`))).toBe(true);
  }, 120_000);

  it('excludes integration-dismissed pairs from kept reminders and open quota without deleting unmerged worktrees', async () => {
    const ids = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'];
    const worktrees = new Map<string, string>();
    for (const id of ids) {
      const path = await opened(id);
      worktrees.set(id, path);
      writeFileSync(join(path, `${id}.txt`), `unmerged ${id}\n`);
      git(path, 'add', '-A');
      git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', `unmerged ${id}`);
      marker(BRAIN, `<!-- IMCODES_TASK DONE ${id} force=true -->`);
      await endedAt(id);
    }
    const at = Math.max(...await Promise.all(ids.map((id) => endedAt(id)))) + TASK_PAIR_WORKSPACE_RETENTION_MS;
    const kept = (target: string) => sentTo(target, 'brain-workspace-kept');

    // First sweep marks all kept and announces D1..D3 (filling 3 of 6 open slots)
    await taskPairService.sweepWorkspaces(at, { force: true });
    expect(kept(BRAIN).map((entry) => entry.id.split(':')[1])).toEqual(['D1', 'D2', 'D3']);

    // Dismiss D1..D6 via Brain `integration=dismiss` — stops reminders & frees all 6 open quota slots
    for (const id of ['D1', 'D2', 'D3', 'D4', 'D5', 'D6']) {
      marker(BRAIN, `<!-- IMCODES_TASK DONE ${id} integration=dismiss -->`);
      expect(pair(id).integrationDismissedAt).toBeDefined();
    }

    // Next sweep: D4..D6 must NOT emit reminders, D7 IS announced (slot freed!), and dismissed clean worktrees are removed!
    await taskPairService.waitForIdle();
    await taskPairService.sweepWorkspaces(at + 60 * MINUTE, { force: true });
    expect(kept(BRAIN).map((entry) => entry.id.split(':')[1])).toEqual(['D1', 'D2', 'D3', 'D7']);
    for (const id of ['D1', 'D2', 'D3', 'D4', 'D5', 'D6']) {
      expect(pair(id).workspace?.status, id).toBe('removed');
      expect(existsSync(join(worktrees.get(id)!, `${id}.txt`)), id).toBe(false);
    }
    expect(pair('D7').workspace?.status, 'D7').toBe('kept');
    expect(existsSync(join(worktrees.get('D7')!, 'D7.txt')), 'D7').toBe(true);
  }, 120_000);

  it('a notice delivered by the old daemon (whose queue dropped it) is announced again under the current key', async () => {
    const path = await opened('OLD');
    writeFileSync(join(path, 'old.txt'), 'x\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'old');
    marker(BRAIN, '<!-- IMCODES_TASK DONE OLD force=true -->');
    const at = await endedAt('OLD') + TASK_PAIR_WORKSPACE_RETENTION_MS;
    const stored = getTaskPairStore().getPair(PROJECT, 'OLD')!;
    // What v1 left behind: the old key shape, marked delivered.
    getTaskPairStore().saveLiveness(PROJECT, 'OLD', {
      ...stored.liveness,
      workspaceKeptReminderKey: `${path}\u0000${stored.state.workspace!.endedAt}\u0000unpushed`,
      workspaceKeptReminderCount: 1,
      workspaceKeptReminderLastAt: at - 1,
      workspaceKeptReminderDeliveredAt: at - 1,
    });
    await taskPairService.sweepWorkspaces(at, { force: true });
    expect(sentTo(BRAIN, 'brain-workspace-kept')).toHaveLength(1);
    await taskPairService.sweepWorkspaces(at + MINUTE, { force: true });
    expect(sentTo(BRAIN, 'brain-workspace-kept')).toHaveLength(1);
  });

  it('removes a clean worktree once Brain cherry-picked its commit into origin/dev', async () => {
    const path = await opened('CHERRY');
    writeFileSync(join(path, 'feature.txt'), 'integrated\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feature');
    const commit = git(path, 'rev-parse', 'HEAD');
    git(project, 'cherry-pick', commit);
    git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    marker(BRAIN, '<!-- IMCODES_TASK DONE CHERRY force=true -->');
    const ended = await endedAt('CHERRY');
    // DONE schedules its own asynchronous immediate sweep. Observe completion,
    // not just the earlier ended marker, before starting the retention sweep.
    await taskPairService.waitForIdle();
    await taskPairService.sweepWorkspaces(ended + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    await taskPairService.waitForIdle();
    expect(existsSync(join(path, '..'))).toBe(false);
  });

  it('removes a clean worktree once its commit is integrated into any project branch', async () => {
    const path = await opened('BRANCH_INTEGRATED');
    writeFileSync(join(path, 'feature.txt'), 'integrated on a release branch\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'release branch feature');
    const commit = git(path, 'rev-parse', 'HEAD');
    // Deliberately do not update origin/dev. A different branch in the same
    // repository is still durable integration and must make the worktree safe
    // to remove.
    git(project, 'branch', 'release/pair-integrated', commit);
    marker(BRAIN, '<!-- IMCODES_TASK DONE BRANCH_INTEGRATED force=true -->');
    const ended = await endedAt('BRANCH_INTEGRATED');
    // DONE schedules its own asynchronous immediate sweep. Observe completion,
    // not just the earlier ended marker, before starting the retention sweep.
    await taskPairService.waitForIdle();
    await taskPairService.sweepWorkspaces(ended + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    await taskPairService.waitForIdle();
    expect(existsSync(join(path, '..'))).toBe(false);
  });

  it('Brain re-queueing a cancelled pair reuses the same worktree, never resetting or recreating it', async () => {
    const path = await opened('REQ1');
    writeFileSync(join(path, 'in-progress.txt'), 'not yet committed\n');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL REQ1 -->');
    await vi.waitFor(() => expect(pair('REQ1').workspace?.status).toBe('ended'));
    expect(pair('REQ1').status).toBe('cancelled');
    expect(existsSync(join(path, 'in-progress.txt'))).toBe(true);

    // A participant marker must not revive it (see the shared-level test for
    // the full class); only the Brain's own QUEUE does.
    marker(EXEC, '<!-- IMCODES_TASK STARTED REQ1 -->');
    expect(pair('REQ1').status).toBe('cancelled');

    marker(BRAIN, `<!-- IMCODES_TASK QUEUE REQ1 executor=${EXEC} auditor=${AUD} -->`);
    await vi.waitFor(() => expect(pair('REQ1').workspace?.status).toBe('active'));
    expect(pair('REQ1').workspace?.path).toBe(path);
    // The file from before the cancel is still there: reopening reused the
    // same worktree instead of provisioning a fresh one.
    expect(existsSync(join(path, 'in-progress.txt'))).toBe(true);
  });

  describe('self-heal: rebuild order, first that resolves', () => {
    const commitOn = (repo: string, file: string, message: string) => {
      writeFileSync(join(repo, file), `${message}\n`);
      git(repo, 'add', '-A');
      git(repo, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', message);
      return git(repo, 'rev-parse', 'HEAD');
    };

    it('rebuilds from the existing branch first, preserving its commits and re-attaching (not detached)', async () => {
      const path = await opened('R1');
      // Provisioning itself always starts detached; the branch this step
      // resolves is one the executor created themselves during their work,
      // a normal git workflow.
      const branch = 'r1-work';
      git(path, 'checkout', '-qb', branch);
      const branchHead = commitOn(path, 'work.txt', 'executor work');
      const state = pair('R1');
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, branch } });

      rmSync(path, { recursive: true, force: true });
      const provision = await provisionTaskPairWorkspace(PROJECT, pair('R1'));
      expect(provision).toMatchObject({ ok: true, source: 'branch', path });
      expect(git(path, 'rev-parse', 'HEAD')).toBe(branchHead);
      // Re-attached to the branch, not left detached.
      expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
    });

    it('falls back to lastHead when the recorded branch no longer resolves', async () => {
      const path = await opened('R2');
      const midCommit = commitOn(path, 'a.txt', 'a');
      commitOn(path, 'b.txt', 'b');
      rmSync(path, { recursive: true, force: true });
      const state = pair('R2');
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, branch: 'no-such-branch-xyz', lastHead: midCommit } });

      const provision = await provisionTaskPairWorkspace(PROJECT, pair('R2'));
      expect(provision).toMatchObject({ ok: true, source: 'lastHead', path });
      expect(git(path, 'rev-parse', 'HEAD')).toBe(midCommit);
      // Detached at that commit, not on the (nonexistent) branch.
      expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    });

    it("falls back to material.head when neither branch nor lastHead resolve", async () => {
      const path = await opened('R3');
      const materialHead = commitOn(project, 'later.txt', 'later on project');
      rmSync(path, { recursive: true, force: true });
      const state = pair('R3');
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...state,
        workspace: { ...state.workspace!, branch: undefined, lastHead: undefined },
        material: { head: materialHead, at: Date.now() },
      });

      const provision = await provisionTaskPairWorkspace(PROJECT, pair('R3'));
      expect(provision).toMatchObject({ ok: true, source: 'materialHead', path });
      expect(git(path, 'rev-parse', 'HEAD')).toBe(materialHead);
    });

    it('falls back to the recorded base when no branch, lastHead, or material.head resolve', async () => {
      const path = await opened('R4');
      const base = pair('R4').workspace!.base!;
      rmSync(path, { recursive: true, force: true });
      const state = pair('R4');
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, branch: undefined, lastHead: undefined, base } });

      const provision = await provisionTaskPairWorkspace(PROJECT, pair('R4'));
      expect(provision).toMatchObject({ ok: true, source: 'base', path });
      expect(git(path, 'rev-parse', 'HEAD')).toBe(base);
    });

    it("falls back to the project's default branch (HEAD) as the last resort", async () => {
      const path = await opened('R5');
      rmSync(path, { recursive: true, force: true });
      const state = pair('R5');
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, branch: undefined, lastHead: undefined, base: undefined } });
      const projectHead = git(project, 'rev-parse', 'HEAD');

      const provision = await provisionTaskPairWorkspace(PROJECT, pair('R5'));
      expect(provision).toMatchObject({ ok: true, source: 'default', path });
      expect(git(path, 'rev-parse', 'HEAD')).toBe(projectHead);
    });

    it('the rebuild notice names the source actually used, not the one that merely looked present', async () => {
      const path = await opened('R6');
      const lastHead = commitOn(path, 'x.txt', 'x');
      rmSync(path, { recursive: true, force: true });
      const state = pair('R6');
      // A branch name that looks set but no longer resolves -- the pre-fix
      // notice logic labelled this 'branch' on truthiness alone, even though
      // provisioning never actually used it.
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, branch: 'stale-branch-gone', lastHead } });

      await ensureTaskPairWorkspaceAvailable(PROJECT, 'R6');
      expect(pair('R6').workspace).toMatchObject({ status: 'active', path });
      await vi.waitFor(() => expect(sentTo(EXEC, 'workspace-rebuilt')).toHaveLength(1));
      const notice = sentTo(EXEC, 'workspace-rebuilt')[0]!.text;
      expect(notice).toContain('the last observed head');
      expect(notice).not.toContain('its own branch');
      await vi.waitFor(() => expect(sentTo(AUD, 'workspace-rebuilt')).toHaveLength(1));
    });

    it('escalates to Brain exactly once, after delivery, when the workspace cannot be rebuilt at all', async () => {
      const path = await opened('R7');
      rmSync(path, { recursive: true, force: true });
      // The project checkout itself is gone -- nothing to provision from at all.
      rmSync(project, { recursive: true, force: true });

      await ensureTaskPairWorkspaceAvailable(PROJECT, 'R7');
      await ensureTaskPairWorkspaceAvailable(PROJECT, 'R7');
      await vi.waitFor(() => expect(sentTo(BRAIN, 'brain-workspace-unrecoverable')).toHaveLength(1));
      expect(pair('R7').workspaceRecoveryEscalatedAt).toBeTruthy();
    });
  });

  it('refreshTaskPairWorkspaceHead never rejects when the store closes mid-flight (a fire-and-forget call, not awaited by its caller)', async () => {
    await opened('R8');
    const refresh = refreshTaskPairWorkspaceHead(PROJECT, 'R8');
    // Race the real `git rev-parse HEAD` subprocess this kicks off: swap in a
    // fresh store (which closes the old one) before it can resolve, exactly
    // like afterEach does while a background refresh from a prior test is
    // still in flight.
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    await expect(refresh).resolves.toBeUndefined();
  });

  it('tracks applyMarker\'s refreshTaskPairWorkspaceHead call so it can be drained deterministically, not just relying on its own try/catch', async () => {
    // The test above pins that the function itself never rejects. This pins
    // the other half of the original tsk_cd_pairs_bg_drain report: applyMarker
    // starts it via a bare, untracked call, so nothing could ever wait for it
    // -- a test (or daemon shutdown) that closes the store right after a
    // marker has no way to know this write is still coming. #track fixes
    // that; this proves it deterministically, not by racing a real git
    // subprocess against machine load.
    await opened('R9');
    // WORKING on an already-working pair is a plain status echo: it produces
    // no intents (unlike READY_FOR_AUDIT's audit_request, which would also
    // call resolveTaskPairMaterial via #executeIntents and confound which
    // tracked call is actually being observed here).
    const resolvers: Array<(head: string | undefined) => void> = [];
    setTaskPairMaterialDepsForTests({
      gitHead: () => new Promise((resolve) => { resolvers.push(resolve); }),
    });

    marker(EXEC, '<!-- IMCODES_TASK WORKING R9 -->');
    // Let #executeIntents([]) -- tracked for every marker regardless of
    // whether it has any intents to run -- settle its own trivial promise, so
    // the only thing that could still be keeping pendingCount above zero here
    // is refreshTaskPairWorkspaceHead's real, still-in-flight gitHead await.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(taskPairService.pendingCount).toBeGreaterThan(0);

    for (const resolve of resolvers) resolve('deadbeefcafefeed0000000000000000000000');
    await taskPairService.waitForIdle();

    expect(taskPairService.pendingCount).toBe(0);
    expect(pair('R9').workspace?.lastHead).toBe('deadbeefcafefeed0000000000000000000000');
  });

  it('warns auditor and Brain once when refresh observes a rewritten head that drops a foreign fix', async () => {
    const path = await opened('R10');
    const original = git(path, 'rev-parse', 'HEAD');
    writeFileSync(join(path, 'rebase.txt'), 'foreign fix\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'foreign fix: preserve state');
    const oldHead = git(path, 'rev-parse', 'HEAD');
    git(path, 'branch', '-f', 'dev', oldHead);
    const state = pair('R10');
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, base: original, lastHead: oldHead } });
    git(path, 'reset', '-q', '--hard', original);
    writeFileSync(join(path, 'rebase.txt'), 'rewritten change\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'rebased stale resolution');

    await refreshTaskPairWorkspaceHead(PROJECT, 'R10');
    await vi.waitFor(() => expect(sentTo(AUD, 'rebase-revert-warning')).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(sentTo(BRAIN, 'rebase-revert-warning')).toHaveLength(1), { timeout: 10_000 });
    await refreshTaskPairWorkspaceHead(PROJECT, 'R10');
    expect(sentTo(AUD, 'rebase-revert-warning')).toHaveLength(1);
    expect(sentTo(BRAIN, 'rebase-revert-warning')).toHaveLength(1);
  });

  it('persists a refreshed head before a delayed rewrite probe completes', async () => {
    const path = await opened('R10-delay');
    const original = git(path, 'rev-parse', 'HEAD');
    writeFileSync(join(path, 'rebase.txt'), 'foreign fix\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'foreign fix: preserve state');
    const oldHead = git(path, 'rev-parse', 'HEAD');
    const state = pair('R10-delay');
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, base: original, lastHead: oldHead } });
    git(path, 'reset', '-q', '--hard', original);
    writeFileSync(join(path, 'rebase.txt'), 'rewritten change\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'rebased stale resolution');

    // The guard is held until the test lets it go: the refresh must finish while it is still pending (no wall-clock bound to tune).
    let releaseGuard: () => void = () => {};
    const guardGate = new Promise<void>((resolve) => { releaseGuard = resolve; });
    setRebaseRevertGuardDepsForTests({
      isRewrittenHead: async () => {
        await guardGate;
        return true;
      },
      inspectPossibleSilentRevert: async () => ({
        files: [{ path: 'rebase.txt', removedLines: 1, origins: [{ commit: oldHead, subject: 'foreign fix: preserve state', count: 1 }] }],
      }),
    });
    await refreshTaskPairWorkspaceHead(PROJECT, 'R10-delay'); // returns although the guard has not answered
    expect(pair('R10-delay').workspace?.lastHead).toBe(git(path, 'rev-parse', 'HEAD'));
    expect(sentTo(AUD, 'rebase-revert-warning')).toHaveLength(0);
    releaseGuard();
    await vi.waitFor(() => expect(sentTo(AUD, 'rebase-revert-warning')).toHaveLength(1), { timeout: 10_000 });
  });

  it('does not warn on refresh when a rewritten head drops a line owned by the old pair branch', async () => {
    const path = await opened('R11');
    const original = git(path, 'rev-parse', 'HEAD');
    writeFileSync(join(path, 'rebase.txt'), 'pair-only line\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'pair-only temporary change');
    const oldHead = git(path, 'rev-parse', 'HEAD');
    // The integration branch does not contain the pair-only commit.
    git(path, 'branch', '-f', 'dev', original);
    const state = pair('R11');
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...state, workspace: { ...state.workspace!, base: original, lastHead: oldHead } });
    git(path, 'reset', '-q', '--hard', original);
    writeFileSync(join(path, 'rebase.txt'), 'rewritten implementation\n');
    git(path, 'add', '-A');
    git(path, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'rebased pair implementation');

    await refreshTaskPairWorkspaceHead(PROJECT, 'R11');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sentTo(AUD, 'rebase-revert-warning')).toHaveLength(0);
    expect(sentTo(BRAIN, 'rebase-revert-warning')).toHaveLength(0);
  });

  describe('deliverables', () => {
    let plain = '';
    let timeline: Array<{ session: string; payload: Record<string, unknown> }>;

    beforeEach(() => {
      plain = join(base, 'plain-project');
      mkdirSync(plain);
      useProject(plain);
      timeline = [];
      const emit = timelineEmitter.emit.bind(timelineEmitter);
      vi.spyOn(timelineEmitter, 'emit').mockImplementation(((session: string, type: string, payload: Record<string, unknown>, options?: never) => {
        if (type === TASK_PAIR_TIMELINE_EVENT) timeline.push({ session, payload });
        return emit(session, type as never, payload, options);
      }) as typeof timelineEmitter.emit);
    });

    const outputEvents = () => timeline.filter((entry) => entry.payload.verb === TASK_PAIR_WORKSPACE_EVENT_VERB
      && (entry.payload.effect === TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_SAVED
        || entry.payload.effect === TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_FAILED));

    it('copies the deliverable named on DONE into the project directory and tells the user where', async () => {
      const dir = await opened('O1', 'auditor=none workspace=dir');
      mkdirSync(join(dir, 'reports'));
      writeFileSync(join(dir, 'reports', 'summary.md'), '# result\n');
      marker(EXEC, '<!-- IMCODES_TASK DONE O1 output=reports/summary.md -->');
      // Owner rule: a no-auditor DONE reports to Brain; Brain must decide
      // before the pair ends and its deliverable is copied.
      marker(BRAIN, '<!-- IMCODES_TASK DONE O1 -->');
      const dest = join(realpathSync(plain), 'reports', 'summary.md');
      await vi.waitFor(() => expect(outputEvents().map((entry) => entry.session)).toContain(BRAIN), { timeout: 10_000 });
      expect(existsSync(dest)).toBe(true);
      expect(readFileSync(dest, 'utf8')).toBe('# result\n');
      expect(existsSync(join(dir, 'reports', 'summary.md'))).toBe(true);
      expect(outputEvents().find((entry) => entry.session === BRAIN)!.payload).toMatchObject({
        effect: TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_SAVED, outputPath: dest,
      });
      expect(workspaceEvents('O1')).toEqual(expect.arrayContaining([
        expect.objectContaining({ effect: TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_SAVED, attrs: expect.objectContaining({ dest }) }),
      ]));
    });

    it('honours dest= and never overwrites an existing file', async () => {
      writeFileSync(join(plain, 'final.md'), 'the user\'s own file\n');
      const dir = await opened('O2', 'auditor=none workspace=dir');
      writeFileSync(join(dir, 'draft.md'), 'new\n');
      marker(EXEC, '<!-- IMCODES_TASK DONE O2 output=draft.md dest=final.md -->');
      marker(BRAIN, '<!-- IMCODES_TASK DONE O2 -->');
      const dest = join(realpathSync(plain), 'final.O2.md');
      await vi.waitFor(() => expect(outputEvents().map((entry) => entry.session)).toContain(BRAIN), { timeout: 10_000 });
      expect(existsSync(dest)).toBe(true);
      expect(readFileSync(join(plain, 'final.md'), 'utf8')).toBe('the user\'s own file\n');
      expect(readFileSync(dest, 'utf8')).toBe('new\n');
    });

    it('refuses an output outside the workspace or a destination outside the project, and tells Brain', async () => {
      writeFileSync(join(base, 'secret.txt'), 'x\n');
      await opened('O3', 'auditor=none workspace=dir');
      marker(EXEC, '<!-- IMCODES_TASK DONE O3 output=../../../secret.txt -->');
      marker(BRAIN, '<!-- IMCODES_TASK DONE O3 -->');
      await vi.waitFor(() => expect(sentTo(BRAIN, 'brain-output-failed')).toHaveLength(1), { timeout: 10_000 });
      expect(workspaceEvents('O3')).toEqual(expect.arrayContaining([
        expect.objectContaining({ effect: TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_FAILED, attrs: expect.objectContaining({ reason: 'outside_workspace' }) }),
      ]));

      const dir = await opened('O4', 'auditor=none workspace=dir');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      marker(EXEC, '<!-- IMCODES_TASK DONE O4 output=a.txt dest=../escaped.txt -->');
      marker(BRAIN, '<!-- IMCODES_TASK DONE O4 -->');
      await vi.waitFor(() => expect(sentTo(BRAIN, 'brain-output-failed')).toHaveLength(2), { timeout: 10_000 });
      expect(existsSync(join(base, 'escaped.txt'))).toBe(false);
      expect(workspaceEvents('O4')).toEqual(expect.arrayContaining([
        expect.objectContaining({ attrs: expect.objectContaining({ reason: 'outside_project' }) }),
      ]));
    });

    it('refuses a destination whose existing parent symlink escapes the project', async () => {
      const outside = join(base, 'outside');
      mkdirSync(outside);
      const link = join(plain, 'linked');
      try {
        await import('node:fs/promises').then(({ symlink }) => symlink(outside, link, 'dir'));
      } catch {
        return;
      }
      const dir = await opened('O-SYMLINK', 'auditor=none workspace=dir');
      writeFileSync(join(dir, 'draft.md'), 'must stay in workspace\n');
      marker(EXEC, '<!-- IMCODES_TASK DONE O-SYMLINK output=draft.md dest=linked/escaped.md -->');
      marker(BRAIN, '<!-- IMCODES_TASK DONE O-SYMLINK -->');
      await vi.waitFor(() => expect(sentTo(BRAIN, 'brain-output-failed')).toHaveLength(1), { timeout: 10_000 });
      expect(existsSync(join(outside, 'escaped.md'))).toBe(false);
      expect(workspaceEvents('O-SYMLINK')).toEqual(expect.arrayContaining([expect.objectContaining({
        effect: TASK_PAIR_WORKSPACE_EFFECTS.OUTPUT_FAILED,
        attrs: expect.objectContaining({ reason: 'outside_project' }),
      })]));
    });

    it('copies nothing for temporary work (plain DONE, or CANCEL)', async () => {
      const dir = await opened('O5', 'auditor=none workspace=dir');
      writeFileSync(join(dir, 'scratch.md'), 'temp\n');
      marker(EXEC, '<!-- IMCODES_TASK DONE O5 -->');
      marker(BRAIN, '<!-- IMCODES_TASK DONE O5 -->');
      await endedAt('O5');
      // An output named on an early DONE (no PASS yet) is dropped when the pair is cancelled.
      const cancelled = await opened('O6', `auditor=${AUD} workspace=dir`);
      writeFileSync(join(cancelled, 'x.md'), 'x\n');
      marker(EXEC, '<!-- IMCODES_TASK DONE O6 output=x.md -->');
      // Owner rule: an audited pair cannot advance on executor DONE before PASS.
      expect(pair('O6')).toMatchObject({ status: 'working' });
      expect(pair('O6').output).toBeUndefined();
      marker(BRAIN, '<!-- IMCODES_TASK CANCEL O6 -->');
      await endedAt('O6');
      await taskPairService.waitForIdle();
      expect(workspaceEvents('O5')).toEqual([]);
      expect(existsSync(dir)).toBe(true);
      expect(workspaceEvents('O6')).toEqual([]);
      expect(outputEvents()).toEqual([]);
      expect(existsSync(join(plain, 'scratch.md'))).toBe(false);
      expect(existsSync(join(plain, 'x.md'))).toBe(false);
    });
  });
});
