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
import { setTaskPairHygieneDepsForTests } from '../../../src/daemon/task-pairs/workspace-hygiene.js';
import { setRebaseRevertGuardDepsForTests } from '../../../src/daemon/task-pairs/rebase-revert-guard.js';
import { setTaskPairWorkspaceDepsForTests } from '../../../src/daemon/task-pairs/workspace.js';
import { resetTaskPairWorktreeProbesForTests } from '../../../src/daemon/task-pairs/worktree-probe-tracker.js';
import { refreshTaskPairWorkspaceHead, taskPairService, type TaskPairScheduler } from '../../../src/daemon/task-pairs/service.js';
import { TASK_PAIR_NO_AUDITOR, type TaskPairState } from '../../../shared/task-pair.js';
import { createTaskPairGitTemplate, type TaskPairGitTemplate } from '../../helpers/task-pair-git-fixture.js';

const PROJECT = 'raceproj';
const BRAIN = 'deck_raceproj_brain';
const EXEC = 'deck_sub_raceexec';
const AUD = 'deck_sub_raceaud';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function session(name: string, role: SessionRecord['role'], projectDir: string): SessionRecord {
  return {
    name, projectName: PROJECT, role, agentType: 'codex-sdk', projectDir, state: 'idle',
    sessionInstanceId: `instance_${name}`, runtimeEpoch: `epoch_${name}`,
    restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
  } as SessionRecord;
}

describe('task-pair worktree probe vs terminal cleanup race', () => {
  let template: TaskPairGitTemplate;
  let base = '';
  let project = '';
  let worktreesRoot = '';
  let worksRoot = '';
  let turn = 0;

  const scheduler: TaskPairScheduler = {
    async onIntent(proj, pairState, intent) {
      if (intent.kind !== 'slot_changed') return;
      if (pairState.status !== 'queued' || !pairState.executor || pairState.auditor === undefined) return;
      taskPairService.applyMarker({
        project: proj,
        writer: 'daemon',
        marker: { verb: 'DISPATCH', knownVerb: 'DISPATCH', taskId: pairState.taskId, attrs: { executor: pairState.executor, auditor: pairState.auditor } },
        source: 'queue',
        now: Date.now(),
        eventId: `race-drain:${pairState.taskId}:${Date.now()}:${Math.random()}`,
      });
      await taskPairService.briefParticipants(proj, pairState.taskId);
    },
  };

  function marker(writer: string, line: string) {
    turn += 1;
    return taskPairService.ingestText(PROJECT, writer, line, `race-turn-${turn}`);
  }

  function pair(taskId: string): TaskPairState {
    return getTaskPairStore().getPair(PROJECT, taskId)!.state;
  }

  async function opened(taskId: string, attrs = `auditor=${AUD}`): Promise<string> {
    marker(BRAIN, `<!-- IMCODES_TASK DISPATCH ${taskId} executor=${EXEC} ${attrs} -->`);
    await vi.waitFor(() => expect(pair(taskId).workspace?.status).toBe('active'), { timeout: 15_000, interval: 25 });
    return pair(taskId).workspace!.path;
  }

  beforeAll(() => {
    template = createTaskPairGitTemplate('imcodes-race-tpl-');
  });

  afterAll(() => {
    template?.cleanup();
  });

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'imcodes-pair-race-')));
    worktreesRoot = join(base, 'worktrees');
    worksRoot = join(base, 'works');
    project = template.materialize(base, 'repo').project;
    mkdirSync(worktreesRoot, { recursive: true });
    mkdirSync(worksRoot, { recursive: true });
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({
      send: async () => 'sent',
      isLiveSession: () => true,
    });
    setTaskPairWorkspaceDepsForTests({
      worktreesRoot,
      worksRoot,
      hasProcessInside: async () => false,
    });
    setTaskPairHygieneDepsForTests({
      hasProcessInside: async () => false,
    });
    setTaskPairMaterialDepsForTests(undefined);
    setRebaseRevertGuardDepsForTests(undefined);
    resetTaskPairFocusForTests();
    resetTaskPairWorktreeProbesForTests();
    taskPairService.setScheduler(scheduler);
    for (const r of [session(BRAIN, 'brain', project), session(EXEC, 'w1', project), session(AUD, 'w2', project)]) {
      upsertSession(r);
    }
  });

  afterEach(async () => {
    await taskPairService.waitForIdle();
    setTaskPairMaterialDepsForTests(undefined);
    setTaskPairHygieneDepsForTests(undefined);
    setTaskPairWorkspaceDepsForTests(undefined);
    setRebaseRevertGuardDepsForTests(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    resetTaskPairWorktreeProbesForTests();
    for (const n of [BRAIN, EXEC, AUD]) removeSession(n);
    setTaskPairStoreForTests(undefined);
    rmSync(base, { recursive: true, force: true });
  });

  it('drains an in-flight gitHead probe before stripping/sweeping so daemon probes never self-trip active_process', async () => {
    const wtPath = await opened('RACE-1');
    const head = git(wtPath, 'rev-parse', 'HEAD');

    let activeProbeCount = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const hasProcessCalls: number[] = [];

    setTaskPairMaterialDepsForTests({
      gitHead: async () => {
        activeProbeCount += 1;
        try {
          await probeGate;
          return head;
        } finally {
          activeProbeCount -= 1;
        }
      },
    });
    // Simulate lsof / /proc detecting our own in-flight `git -C <worktree>` probe.
    setTaskPairHygieneDepsForTests({
      hasProcessInside: async () => {
        hasProcessCalls.push(activeProbeCount);
        return activeProbeCount > 0;
      },
    });

    const probePromise = refreshTaskPairWorkspaceHead(PROJECT, 'RACE-1');
    await vi.waitFor(() => expect(activeProbeCount).toBe(1), { timeout: 5_000, interval: 10 });

    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-1 force=true -->');
    // Let microtasks run while the probe is still held open: cleanup MUST wait for the probe.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pair('RACE-1').workspace?.status).toBe('ended');
    expect(hasProcessCalls).toEqual([]);

    releaseProbe();
    await probePromise;
    await vi.waitFor(() => expect(pair('RACE-1').workspace?.status).toBe('removed'), { timeout: 10_000, interval: 25 });
    expect(existsSync(wtPath)).toBe(false);
    expect(hasProcessCalls.every((count) => count === 0)).toBe(true);
  });

  it('never clobbers terminal updatedAt or skips output= deliverable copy when an earlier head refresh finishes after DONE', async () => {
    const wtPath = await opened('RACE-2');
    await taskPairService.waitForIdle();
    writeFileSync(join(wtPath, 'marker.txt'), 'advance head\n');
    git(wtPath, 'add', 'marker.txt');
    git(wtPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feat: marker');
    const head = git(wtPath, 'rev-parse', 'HEAD');
    git(project, 'merge', '--ff-only', head);
    writeFileSync(join(wtPath, 'report.txt'), 'final deliverable\n');

    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    let probeStarted = false;
    setTaskPairMaterialDepsForTests({
      gitHead: async () => {
        probeStarted = true;
        await probeGate;
        return head;
      },
    });

    const staleProbe = refreshTaskPairWorkspaceHead(PROJECT, 'RACE-2');
    await vi.waitFor(() => expect(probeStarted).toBe(true), { timeout: 5_000, interval: 10 });

    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-2 output=report.txt force=true -->');
    const doneUpdatedAt = pair('RACE-2').updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseProbe();
    await staleProbe;

    await vi.waitFor(() => expect(pair('RACE-2').workspace?.status).toBe('kept'), { timeout: 10_000, interval: 25 });
    expect(pair('RACE-2').updatedAt).toBe(doneUpdatedAt);
    expect(pair('RACE-2').workspace?.lastHead).toBe(head);
    expect(existsSync(join(realpathSync(project), 'report.txt'))).toBe(true);
    expect(readFileSync(join(realpathSync(project), 'report.txt'), 'utf8')).toBe('final deliverable\n');
  });

  it('refreshes final HEAD sequentially before DONE cleanup for auditor=none even when DISPATCH already wrote base into lastHead', async () => {
    const wtPath = await opened('RACE-NO-AUD', `auditor=${TASK_PAIR_NO_AUDITOR}`);
    const baseHead = git(wtPath, 'rev-parse', 'HEAD');
    // Ensure DISPATCH's initial head refresh populated the stale baseHead cache first.
    await refreshTaskPairWorkspaceHead(PROJECT, 'RACE-NO-AUD');
    expect(pair('RACE-NO-AUD').workspace?.lastHead).toBe(baseHead);

    writeFileSync(join(wtPath, 'feature.txt'), 'committed on no-auditor branch\n');
    git(wtPath, 'add', 'feature.txt');
    git(wtPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feat: no-auditor work');
    const finalHead = git(wtPath, 'rev-parse', 'HEAD');
    expect(finalHead).not.toBe(baseHead);

    // Direct DONE with no READY_FOR_AUDIT and no material.head; lastHead is still stale baseHead.
    marker(EXEC, '<!-- IMCODES_TASK DONE RACE-NO-AUD -->');
    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-NO-AUD force=true -->');
    await vi.waitFor(() => expect(pair('RACE-NO-AUD').workspace?.lastHead).toBe(finalHead), { timeout: 10_000, interval: 25 });
    // Unmerged commit stays kept safely by release gate, while lastHead reflects the final commit.
    await vi.waitFor(() => expect(['kept', 'removed']).toContain(pair('RACE-NO-AUD').workspace?.status), { timeout: 10_000, interval: 25 });
    expect(pair('RACE-NO-AUD').workspace?.lastHead).toBe(finalHead);
  });

  it('refuses ordinary refreshTaskPairWorkspaceHead calls on terminal pairs without allowTerminal', async () => {
    const wtPath = await opened('RACE-TERM');
    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-TERM force=true -->');
    await vi.waitFor(() => expect(pair('RACE-TERM').workspace?.status).toBe('removed'), { timeout: 10_000, interval: 25 });

    const gitHeadSpy = vi.fn(async () => 'deadbeef');
    setTaskPairMaterialDepsForTests({ gitHead: gitHeadSpy });
    await refreshTaskPairWorkspaceHead(PROJECT, 'RACE-TERM');
    expect(gitHeadSpy).not.toHaveBeenCalled();
    expect(existsSync(wtPath)).toBe(false);
  });

  it('keeps the worktree untouched when a real user process remains inside the worktree', async () => {
    const wtPath = await opened('RACE-REAL-PROC');
    setTaskPairHygieneDepsForTests({ hasProcessInside: async () => true });
    setTaskPairWorkspaceDepsForTests({
      worktreesRoot,
      worksRoot,
      hasProcessInside: async () => true,
    });

    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-REAL-PROC force=true -->');
    await taskPairService.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pair('RACE-REAL-PROC').workspace?.status).toBe('ended');
    expect(existsSync(wtPath)).toBe(true);
  });
});
