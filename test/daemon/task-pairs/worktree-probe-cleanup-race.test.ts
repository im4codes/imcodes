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
import {
  resetIntegrationDriftCachesForTests,
  runIntegrationDriftPass,
  setIntegrationDriftDepsForTests,
} from '../../../src/daemon/task-pairs/integration-drift.js';
import { setTaskPairWorkspaceDepsForTests } from '../../../src/daemon/task-pairs/workspace.js';
import {
  beginTaskPairWorkspaceCleanup,
  isTaskPairWorkspaceCleanupActive,
  resetTaskPairWorktreeProbesForTests,
  runWithTaskPairWorkspaceCleanup,
  setTaskPairWorktreeProbeHooksForTests,
} from '../../../src/daemon/task-pairs/worktree-probe-tracker.js';
import { refreshTaskPairWorkspaceHead, taskPairService, type TaskPairScheduler } from '../../../src/daemon/task-pairs/service.js';
import {
  TASK_PAIR_INTEGRATION_REMINDER_GRACE_MS,
  TASK_PAIR_NO_AUDITOR,
  TASK_PAIR_WORKSPACE_RETENTION_MS,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import { createTaskPairGitTemplate, type TaskPairGitTemplate } from '../../helpers/task-pair-git-fixture.js';
import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';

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
  let sent: Array<{ target: string; text: string; id: string }>;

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

  function sentWarnings(target: string) {
    return sent.filter((entry) => entry.target === target && entry.id.includes('rebase-revert-warning'));
  }

  async function opened(taskId: string, attrs = `auditor=${AUD}`): Promise<string> {
    marker(BRAIN, `<!-- IMCODES_TASK DISPATCH ${taskId} executor=${EXEC} ${attrs} -->`);
    await vi.waitFor(() => expect(pair(taskId).workspace?.status).toBe('active'), { timeout: 15_000, interval: 20 });
    return pair(taskId).workspace!.path;
  }

  beforeAll(() => {
    template = createTaskPairGitTemplate('imcodes-race-tpl-');
  });

  afterAll(() => {
    template?.cleanup();
  });

  beforeEach(() => {
    vi.useRealTimers();
    base = realpathSync(mkdtempSync(join(tmpdir(), 'imcodes-pair-race-')));
    worktreesRoot = join(base, 'worktrees');
    worksRoot = join(base, 'works');
    project = template.materialize(base, 'repo').project;
    mkdirSync(worktreesRoot, { recursive: true });
    mkdirSync(worksRoot, { recursive: true });
    sent = [];
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({
      send: async (target, text, id) => {
        sent.push({ target, text, id });
        return 'sent';
      },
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
    setIntegrationDriftDepsForTests(undefined);
    resetIntegrationDriftCachesForTests();
    resetTaskPairFocusForTests();
    resetTaskPairWorktreeProbesForTests();
    taskPairService.setScheduler(scheduler);
    for (const r of [session(BRAIN, 'brain', project), session(EXEC, 'w1', project), session(AUD, 'w2', project)]) {
      upsertSession(r);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await taskPairService.waitForIdle();
    setTaskPairMaterialDepsForTests(undefined);
    setTaskPairHygieneDepsForTests(undefined);
    setTaskPairWorkspaceDepsForTests(undefined);
    setRebaseRevertGuardDepsForTests(undefined);
    setIntegrationDriftDepsForTests(undefined);
    resetIntegrationDriftCachesForTests();
    setTaskPairDeliveryDepsForTests(undefined);
    resetTaskPairWorktreeProbesForTests();
    for (const n of [BRAIN, EXEC, AUD]) removeSession(n);
    setTaskPairStoreForTests(undefined);
    rmSync(base, { recursive: true, force: true });
  });

  it('drains an in-flight gitHead probe before stripping/sweeping so daemon probes never self-trip active_process', async () => {
    const wtPath = await opened('RACE-1');
    await taskPairService.waitForIdle();
    const head = git(wtPath, 'rev-parse', 'HEAD');

    let activeProbeCount = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    let markDrainEntered!: () => void;
    const drainEntered = new Promise<void>((resolve) => { markDrainEntered = resolve; });
    const hasProcessCalls: number[] = [];

    setTaskPairWorktreeProbeHooksForTests({
      onDrainWait: (proj, id) => {
        if (proj === PROJECT && id === 'RACE-1') markDrainEntered();
      },
    });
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
    try {
      await vi.waitFor(() => expect(activeProbeCount).toBe(1), { timeout: 5_000, interval: 10 });
      marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-1 force=true -->');
      await drainEntered;
      expect(pair('RACE-1').workspace?.status).toBe('ended');
      expect(hasProcessCalls).toEqual([]);
    } finally {
      releaseProbe();
      await probePromise;
    }

    await vi.waitFor(() => expect(pair('RACE-1').workspace?.status).toBe('removed'), { timeout: 10_000, interval: 20 });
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

    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    let markProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => { markProbeStarted = resolve; });
    let markDrainEntered!: () => void;
    const drainEntered = new Promise<void>((resolve) => { markDrainEntered = resolve; });

    setTaskPairWorktreeProbeHooksForTests({
      onDrainWait: (proj, id) => {
        if (proj === PROJECT && id === 'RACE-2') markDrainEntered();
      },
    });
    setTaskPairMaterialDepsForTests({
      gitHead: async () => {
        markProbeStarted();
        await probeGate;
        return head;
      },
    });

    const staleProbe = refreshTaskPairWorkspaceHead(PROJECT, 'RACE-2');
    let doneUpdatedAt = 0;
    try {
      await probeStarted;
      marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-2 output=report.txt force=true -->');
      doneUpdatedAt = pair('RACE-2').updatedAt;
      await drainEntered;
      // Advance clock 5ms while cleanup is parked waiting on staleProbe so any
      // accidental updatedAt overwrite in the probe would strictly diverge.
      fakeNow += 5;
    } finally {
      releaseProbe();
      await staleProbe;
    }

    await vi.waitFor(() => expect(pair('RACE-2').workspace?.status).toBe('kept'), { timeout: 10_000, interval: 20 });
    expect(pair('RACE-2').updatedAt).toBe(doneUpdatedAt);
    expect(pair('RACE-2').workspace?.lastHead).toBe(head);
    expect(existsSync(join(realpathSync(project), 'report.txt'))).toBe(true);
    expect(readFileSync(join(realpathSync(project), 'report.txt'), 'utf8')).toBe('final deliverable\n');
  });

  it('does not send rebase-revert warnings when DONE lands while inspectPossibleSilentRevert is in flight', async () => {
    const wtPath = await opened('RACE-WARN');
    await taskPairService.waitForIdle();
    const original = git(wtPath, 'rev-parse', 'HEAD');
    writeFileSync(join(wtPath, 'rebase.txt'), 'foreign fix\n');
    git(wtPath, 'add', '-A');
    git(wtPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'foreign fix: preserve state');
    const oldHead = git(wtPath, 'rev-parse', 'HEAD');
    const state = pair('RACE-WARN');
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      ...state,
      workspace: { ...state.workspace!, base: original, lastHead: oldHead },
    });
    git(wtPath, 'reset', '-q', '--hard', original);
    writeFileSync(join(wtPath, 'rebase.txt'), 'rewritten change\n');
    git(wtPath, 'add', '-A');
    git(wtPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'rebased stale resolution');

    let markInspectEntered!: () => void;
    const inspectEntered = new Promise<void>((resolve) => { markInspectEntered = resolve; });
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((resolve) => { releaseInspect = resolve; });
    setRebaseRevertGuardDepsForTests({
      isRewrittenHead: async () => true,
      inspectPossibleSilentRevert: async () => {
        markInspectEntered();
        await inspectGate;
        return {
          files: [{ path: 'rebase.txt', removedLines: 1, origins: [{ commit: oldHead, subject: 'foreign fix: preserve state', count: 1 }] }],
        };
      },
    });

    await refreshTaskPairWorkspaceHead(PROJECT, 'RACE-WARN');
    try {
      await inspectEntered;
      marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-WARN force=true -->');
      expect(pair('RACE-WARN').status).toBe('done');
    } finally {
      releaseInspect();
    }
    await taskPairService.waitForIdle();
    expect(sentWarnings(AUD)).toHaveLength(0);
    expect(sentWarnings(BRAIN)).toHaveLength(0);
  });

  it('backfills workspace.lastHead before DONE cleanup when material.head is present on a merged worktree', async () => {
    const wtPath = await opened('RACE-MAT-HEAD');
    await taskPairService.waitForIdle();
    writeFileSync(join(wtPath, 'merged.txt'), 'merged commit\n');
    git(wtPath, 'add', 'merged.txt');
    git(wtPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feat: merged');
    const finalHead = git(wtPath, 'rev-parse', 'HEAD');
    git(project, 'merge', '--ff-only', finalHead);

    // Clear lastHead while setting confirmed material.head (no gitHead call required).
    const current = pair('RACE-MAT-HEAD');
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      ...current,
      material: { worktree: wtPath, head: finalHead, source: 'executor' },
      workspace: { ...current.workspace!, lastHead: undefined, lastHeadAt: undefined },
    });
    const gitHeadSpy = vi.fn(async () => 'should-not-be-called');
    setTaskPairMaterialDepsForTests({ gitHead: gitHeadSpy });

    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-MAT-HEAD force=true -->');
    await vi.waitFor(() => expect(pair('RACE-MAT-HEAD').workspace?.status).toBe('removed'), { timeout: 10_000, interval: 20 });
    expect(pair('RACE-MAT-HEAD').workspace?.lastHead).toBe(finalHead);
    expect(existsSync(wtPath)).toBe(false);
    expect(gitHeadSpy).not.toHaveBeenCalled();
  });

  it('refreshes final HEAD sequentially for auditor=none merged and unmerged worktrees even with missing or stale lastHead', async () => {
    // 1) Merged auditor=none with missing lastHead -> records finalHead and removes cleanly.
    const mergedPath = await opened('RACE-NO-AUD-MERGED', `auditor=${TASK_PAIR_NO_AUDITOR}`);
    await taskPairService.waitForIdle();
    writeFileSync(join(mergedPath, 'merged-no-aud.txt'), 'merged\n');
    git(mergedPath, 'add', 'merged-no-aud.txt');
    git(mergedPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feat: merged no-aud');
    const mergedHead = git(mergedPath, 'rev-parse', 'HEAD');
    git(project, 'merge', '--ff-only', mergedHead);
    const mergedState = pair('RACE-NO-AUD-MERGED');
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      ...mergedState,
      material: undefined,
      workspace: { ...mergedState.workspace!, lastHead: undefined, lastHeadAt: undefined },
    });

    marker(EXEC, '<!-- IMCODES_TASK DONE RACE-NO-AUD-MERGED -->');
    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-NO-AUD-MERGED force=true -->');
    await vi.waitFor(() => expect(pair('RACE-NO-AUD-MERGED').workspace?.status).toBe('removed'), { timeout: 10_000, interval: 20 });
    expect(pair('RACE-NO-AUD-MERGED').workspace?.lastHead).toBe(mergedHead);
    expect(existsSync(mergedPath)).toBe(false);

    // 2) Unmerged auditor=none with stale baseHead in lastHead -> refreshes to finalHead and keeps worktree safely.
    const unmergedPath = await opened('RACE-NO-AUD-STALE', `auditor=${TASK_PAIR_NO_AUDITOR}`);
    await taskPairService.waitForIdle();
    const baseHead = git(unmergedPath, 'rev-parse', 'HEAD');
    await refreshTaskPairWorkspaceHead(PROJECT, 'RACE-NO-AUD-STALE');
    expect(pair('RACE-NO-AUD-STALE').workspace?.lastHead).toBe(baseHead);
    writeFileSync(join(unmergedPath, 'feature.txt'), 'committed on no-auditor branch\n');
    git(unmergedPath, 'add', 'feature.txt');
    git(unmergedPath, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-qm', 'feat: no-auditor work');
    const finalHead = git(unmergedPath, 'rev-parse', 'HEAD');
    expect(finalHead).not.toBe(baseHead);

    marker(EXEC, '<!-- IMCODES_TASK DONE RACE-NO-AUD-STALE -->');
    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-NO-AUD-STALE force=true -->');
    await vi.waitFor(() => expect(pair('RACE-NO-AUD-STALE').workspace?.status).toBe('kept'), { timeout: 10_000, interval: 20 });
    expect(pair('RACE-NO-AUD-STALE').workspace?.lastHead).toBe(finalHead);
    expect(existsSync(unmergedPath)).toBe(true);
  });

  it('defers scheduled integration-drift inspection for pair B when dismissed or entering cleanup while pair A is in flight', async () => {
    const execB = 'deck_sub_raceexec_b';
    const audB = 'deck_sub_raceaud_b';
    upsertSession(session(execB, 'w3', project));
    upsertSession(session(audB, 'w4', project));
    try {
      const wtA = await opened('DRIFT-A');
      marker(BRAIN, `<!-- IMCODES_TASK DISPATCH DRIFT-B executor=${execB} auditor=${audB} -->`);
      await vi.waitFor(() => expect(pair('DRIFT-B').workspace?.status).toBe('active'), { timeout: 15_000, interval: 20 });
      const wtB = pair('DRIFT-B').workspace!.path;
      await taskPairService.waitForIdle();
      const headA = git(wtA, 'rev-parse', 'HEAD');
      const headB = git(wtB, 'rev-parse', 'HEAD');
      const endedAt = Date.now() - TASK_PAIR_INTEGRATION_REMINDER_GRACE_MS - 60_000;

      for (const [id, wt, head] of [['DRIFT-A', wtA, headA], ['DRIFT-B', wtB, headB]] as const) {
        const s = pair(id);
        putTaskPairFixture(getTaskPairStore(), PROJECT, {
          ...s,
          status: 'done',
          updatedAt: endedAt,
          material: { worktree: wt, head, source: 'executor' },
          workspace: { ...s.workspace!, status: 'ended', endedAt, lastHead: head, lastHeadAt: endedAt },
        });
      }

      let markAEntered!: () => void;
      const aEntered = new Promise<void>((resolve) => { markAEntered = resolve; });
      let releaseA!: () => void;
      const aGate = new Promise<void>((resolve) => { releaseA = resolve; });
      const inspectedCwds: string[] = [];
      let releaseBCleanup: (() => void) | undefined;

      setIntegrationDriftDepsForTests({
        now: () => Date.now(),
        git: async (cwd) => {
          inspectedCwds.push(cwd);
          if (cwd === wtA) {
            markAEntered();
            await aGate;
          }
          return { ok: false, stdout: '', reason: 'error' };
        },
      });

      const passPromise = runIntegrationDriftPass(Date.now());
      try {
        await aEntered;
        // Enter cleanup admission for DRIFT-B while DRIFT-A is still awaited in runPass.
        releaseBCleanup = beginTaskPairWorkspaceCleanup(PROJECT, 'DRIFT-B');
      } finally {
        releaseA();
        await passPromise;
        releaseBCleanup?.();
      }

      expect(inspectedCwds).toContain(wtA);
      expect(inspectedCwds).not.toContain(wtB);
    } finally {
      removeSession(execB);
      removeSession(audB);
    }
  });

  it('refuses ordinary refreshTaskPairWorkspaceHead calls on terminal pairs without allowTerminal', async () => {
    const wtPath = await opened('RACE-TERM');
    await taskPairService.waitForIdle();
    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-TERM force=true -->');
    await vi.waitFor(() => expect(pair('RACE-TERM').workspace?.status).toBe('removed'), { timeout: 10_000, interval: 20 });

    const gitHeadSpy = vi.fn(async () => 'deadbeef');
    setTaskPairMaterialDepsForTests({ gitHead: gitHeadSpy });
    await refreshTaskPairWorkspaceHead(PROJECT, 'RACE-TERM');
    expect(gitHeadSpy).not.toHaveBeenCalled();
    expect(existsSync(wtPath)).toBe(false);
  });

  it('keeps the worktree untouched when a real user process remains inside the worktree', async () => {
    const wtPath = await opened('RACE-REAL-PROC');
    await taskPairService.waitForIdle();
    setTaskPairHygieneDepsForTests({ hasProcessInside: async () => true });
    setTaskPairWorkspaceDepsForTests({
      worktreesRoot,
      worksRoot,
      hasProcessInside: async () => true,
    });

    marker(BRAIN, '<!-- IMCODES_TASK DONE RACE-REAL-PROC force=true -->');
    await taskPairService.waitForIdle();
    expect(pair('RACE-REAL-PROC').workspace?.status).toBe('ended');
    expect(existsSync(wtPath)).toBe(true);
  });

  it('serializes CANCEL strip cleanup against concurrent sweepWorkspaces so strip git subprocesses never self-trip active_process', async () => {
    git(project, 'remote', 'remove', 'origin');
    const wtPath = await opened('RACE-CANCEL-SWEEP');
    await taskPairService.waitForIdle();

    let activeStrip = 0;
    let markStripEntered!: () => void;
    const stripEntered = new Promise<void>((resolve) => { markStripEntered = resolve; });
    let releaseStrip!: () => void;
    const stripGate = new Promise<void>((resolve) => { releaseStrip = resolve; });
    let queueWaited = false;
    const releaseHasProcessChecks: number[] = [];

    setTaskPairWorktreeProbeHooksForTests({
      onCleanupQueueWait: (proj, id) => {
        if (proj === PROJECT && id === 'RACE-CANCEL-SWEEP') queueWaited = true;
      },
    });
    setTaskPairHygieneDepsForTests({
      hasProcessInside: async () => false,
      listIgnored: async () => {
        activeStrip += 1;
        markStripEntered();
        try {
          await stripGate;
          return [];
        } finally {
          activeStrip -= 1;
        }
      },
    });
    setTaskPairWorkspaceDepsForTests({
      worktreesRoot,
      worksRoot,
      hasProcessInside: async () => {
        releaseHasProcessChecks.push(activeStrip);
        return activeStrip > 0;
      },
    });

    marker(BRAIN, '<!-- IMCODES_TASK CANCEL RACE-CANCEL-SWEEP -->');
    await stripEntered;
    const cleanEnd = pair('RACE-CANCEL-SWEEP').workspace!.endedAt!;
    const sweepPromise = taskPairService.sweepWorkspaces(cleanEnd + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    try {
      await vi.waitFor(() => expect(queueWaited || releaseHasProcessChecks.length > 0).toBe(true), { timeout: 5_000, interval: 10 });
      expect(queueWaited).toBe(true);
      expect(releaseHasProcessChecks).toEqual([]);
      expect(activeStrip).toBe(1);
    } finally {
      releaseStrip();
      await sweepPromise;
      await taskPairService.waitForIdle();
    }

    expect(releaseHasProcessChecks.length).toBeGreaterThan(0);
    expect(releaseHasProcessChecks.every((count) => count === 0)).toBe(true);
    expect(pair('RACE-CANCEL-SWEEP').workspace?.status).toBe('removed');
    expect(existsSync(join(wtPath, '..'))).toBe(false);
  });

  it('serializes CANCEL strip cleanup against concurrent gcWorkspaces so strip git subprocesses never self-trip active_process', async () => {
    git(project, 'remote', 'remove', 'origin');
    const wtPath = await opened('RACE-CANCEL-GC');
    await taskPairService.waitForIdle();

    let activeStrip = 0;
    let markStripEntered!: () => void;
    const stripEntered = new Promise<void>((resolve) => { markStripEntered = resolve; });
    let releaseStrip!: () => void;
    const stripGate = new Promise<void>((resolve) => { releaseStrip = resolve; });
    let queueWaited = false;
    const releaseHasProcessChecks: number[] = [];

    setTaskPairWorktreeProbeHooksForTests({
      onCleanupQueueWait: (proj, id) => {
        if (proj === PROJECT && id === 'RACE-CANCEL-GC') queueWaited = true;
      },
    });
    setTaskPairHygieneDepsForTests({
      hasProcessInside: async () => false,
      listIgnored: async () => {
        activeStrip += 1;
        markStripEntered();
        try {
          await stripGate;
          return [];
        } finally {
          activeStrip -= 1;
        }
      },
    });
    setTaskPairWorkspaceDepsForTests({
      worktreesRoot,
      worksRoot,
      hasProcessInside: async () => {
        releaseHasProcessChecks.push(activeStrip);
        return activeStrip > 0;
      },
    });

    marker(BRAIN, '<!-- IMCODES_TASK CANCEL RACE-CANCEL-GC -->');
    await stripEntered;
    const cleanEnd = pair('RACE-CANCEL-GC').workspace!.endedAt!;
    const gcPromise = taskPairService.gcWorkspaces(PROJECT, BRAIN, {
      dryRun: false,
      minAgeMs: 0,
      now: cleanEnd + TASK_PAIR_WORKSPACE_RETENTION_MS,
    });
    let entries: Awaited<typeof gcPromise> = [];
    try {
      await vi.waitFor(() => expect(queueWaited || releaseHasProcessChecks.length > 0).toBe(true), { timeout: 5_000, interval: 10 });
      expect(queueWaited).toBe(true);
      expect(releaseHasProcessChecks).toEqual([]);
      expect(activeStrip).toBe(1);
    } finally {
      releaseStrip();
      entries = await gcPromise;
      await taskPairService.waitForIdle();
    }

    expect(releaseHasProcessChecks.length).toBeGreaterThan(0);
    expect(releaseHasProcessChecks.every((count) => count === 0)).toBe(true);
    expect(entries.find((e) => e.taskId === 'RACE-CANCEL-GC')?.action).toBe('removed');
    expect(pair('RACE-CANCEL-GC').workspace?.status).toBe('removed');
    expect(existsSync(join(wtPath, '..'))).toBe(false);
  });

  it('does not AB-BA deadlock when DONE cleanup completes while sweepWorkspaces holds #sweepTail', async () => {
    const wtA = await opened('DL-A');
    marker(BRAIN, '<!-- IMCODES_TASK CANCEL DL-A -->');
    await taskPairService.waitForIdle();
    const endedA = pair('DL-A').workspace!.endedAt!;

    const wtB = await opened('DL-B');
    await taskPairService.waitForIdle();

    let markSweepHoldingTail!: () => void;
    const sweepHoldingTail = new Promise<void>((resolve) => { markSweepHoldingTail = resolve; });
    let releaseSweepA!: () => void;
    const sweepAGate = new Promise<void>((resolve) => { releaseSweepA = resolve; });
    let markStripBFinished!: () => void;
    const stripBFinished = new Promise<void>((resolve) => { markStripBFinished = resolve; });
    let releaseBChecks = 0;

    setTaskPairHygieneDepsForTests({
      hasProcessInside: async () => false,
      listIgnored: async (repoPath) => {
        if (repoPath === wtB) markStripBFinished();
        return [];
      },
    });
    setTaskPairWorkspaceDepsForTests({
      worktreesRoot,
      worksRoot,
      hasProcessInside: async (targetPath) => {
        if (targetPath === wtA) {
          markSweepHoldingTail();
          await sweepAGate;
        }
        if (targetPath === wtB) releaseBChecks += 1;
        return false;
      },
    });

    const sweepPromise = taskPairService.sweepWorkspaces(endedA + TASK_PAIR_WORKSPACE_RETENTION_MS, { force: true });
    try {
      await sweepHoldingTail;
      // DONE cleanup for DL-B must strip, release pairLock, and enqueue behind #sweepTail without deadlocking.
      marker(BRAIN, '<!-- IMCODES_TASK DONE DL-B force=true -->');
      await stripBFinished;
      // Wait briefly so DL-B exits its pairLock before releasing DL-A's sweep.
      await vi.waitFor(() => expect(isTaskPairWorkspaceCleanupActive(PROJECT, 'DL-B')).toBe(false), { timeout: 5_000, interval: 10 });
    } finally {
      releaseSweepA();
      await sweepPromise;
      await taskPairService.waitForIdle();
    }

    expect(pair('DL-A').workspace?.status).toBe('removed');
    expect(pair('DL-B').workspace?.status).toBe('removed');
    expect(existsSync(wtA)).toBe(false);
    expect(existsSync(wtB)).toBe(false);
    // Second sweep queued by DL-B short-circuits because DL-B is already removed.
    const checksAfterFirstSweep = releaseBChecks;
    expect(checksAfterFirstSweep).toBeGreaterThan(0);
    // Calling sweep again on already-removed DL-B must not re-probe.
    await taskPairService.sweepWorkspaces(endedA + TASK_PAIR_WORKSPACE_RETENTION_MS + 60_000, { force: true });
    expect(releaseBChecks).toBe(checksAfterFirstSweep);
  });

  it('supports re-entrant nested cleanups, recovers after errors, and invalidates detached tokens on outer exit', async () => {
    const events: string[] = [];

    // 1) Re-entrancy on same (project, taskId) never self-deadlocks.
    const nested = await runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-REENT', async () => {
      events.push('outer-start');
      const inner = await runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-REENT', async () => {
        events.push('inner');
        return 'ok';
      });
      events.push('outer-end');
      return inner;
    });
    expect(nested).toBe('ok');
    expect(events).toEqual(['outer-start', 'inner', 'outer-end']);
    expect(isTaskPairWorkspaceCleanupActive(PROJECT, 'LOCK-REENT')).toBe(false);

    // 2) Error in first caller releases mutex and cleans depth so queued caller succeeds.
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const first = runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-ERR', async () => {
      markFirstEntered();
      await firstGate;
      throw new Error('boom');
    });
    await firstEntered;
    const second = runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-ERR', async () => 'recovered');
    releaseFirst();
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('recovered');
    expect(isTaskPairWorkspaceCleanupActive(PROJECT, 'LOCK-ERR')).toBe(false);

    // 3) Detached async work spawned inside outer cleanup cannot bypass mutex after outer exits.
    let startDetached!: () => void;
    const detachedTrigger = new Promise<void>((resolve) => { startDetached = resolve; });
    let markHolder2Entered!: () => void;
    const holder2Entered = new Promise<void>((resolve) => { markHolder2Entered = resolve; });
    let releaseHolder2!: () => void;
    const holder2Gate = new Promise<void>((resolve) => { releaseHolder2 = resolve; });
    let detachedEntered = false;
    let detachedPromise!: Promise<void>;

    await runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-DETACH', async () => {
      detachedPromise = (async () => {
        await detachedTrigger;
        await runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-DETACH', async () => {
          detachedEntered = true;
        });
      })();
    });

    const holder2 = runWithTaskPairWorkspaceCleanup(PROJECT, 'LOCK-DETACH', async () => {
      markHolder2Entered();
      await holder2Gate;
    });
    await holder2Entered;
    startDetached();
    // Give detached task ticks to attempt acquiring the lock; it must wait behind holder2.
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(detachedEntered).toBe(false);
    releaseHolder2();
    await holder2;
    await detachedPromise;
    expect(detachedEntered).toBe(true);
    expect(isTaskPairWorkspaceCleanupActive(PROJECT, 'LOCK-DETACH')).toBe(false);
  });

  it('keeps cleanups for distinct (project, taskId) keys concurrent', async () => {
    let waited = false;
    setTaskPairWorktreeProbeHooksForTests({
      onCleanupQueueWait: () => { waited = true; },
    });
    let bothEnteredCount = 0;
    let markAllEntered!: () => void;
    const allEntered = new Promise<void>((resolve) => { markAllEntered = resolve; });
    let releaseAll!: () => void;
    const gate = new Promise<void>((resolve) => { releaseAll = resolve; });

    const enter = async (proj: string, id: string) => runWithTaskPairWorkspaceCleanup(proj, id, async () => {
      bothEnteredCount += 1;
      if (bothEnteredCount === 3) markAllEntered();
      await gate;
    });

    const p1 = enter(PROJECT, 'PAR-1');
    const p2 = enter(PROJECT, 'PAR-2');
    const p3 = enter('other-project', 'PAR-1');
    await allEntered;
    releaseAll();
    await Promise.all([p1, p2, p3]);
    expect(waited).toBe(false);
    expect(bothEnteredCount).toBe(3);
  });
});
