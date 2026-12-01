import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleEnterpriseDelegation } from '../../../src/daemon/enterprise-delegation-handler.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { setPairSessionCreationDepsForTests } from '../../../src/daemon/task-pairs/session-creation.js';
import { setTaskPairWorkspaceDepsForTests } from '../../../src/daemon/task-pairs/workspace.js';
import {
  getTaskPairStore,
  setTaskPairStoreForTests,
  TaskPairStore,
} from '../../../src/daemon/task-pairs/store.js';
import { removeSession, upsertSession, type SessionRecord } from '../../../src/store/session-store.js';
import {
  ENTERPRISE_DELEGATION_MSG,
  buildEnterpriseDelegationPairCreateEventId,
} from '../../../shared/enterprise-delegation.js';

const PROJECT = 'ee-delegation-proj';
const BRAIN = 'deck_ee_deleg_brain';
const EXEC = 'deck_sub_ee_deleg_exec';
const AUD = 'deck_sub_ee_deleg_aud';

function session(name: string, role: SessionRecord['role'], state: SessionRecord['state'], projectDir: string): SessionRecord {
  return {
    name,
    projectName: PROJECT,
    role,
    agentType: 'codex-sdk',
    projectDir,
    state,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    sessionInstanceId: `instance_${name}`,
    runtimeEpoch: `epoch_${name}`,
  };
}

describe('Enterprise delegation daemon handler & TaskPairStore.getEventById PK lookup', () => {
  const dirs: string[] = [];

  afterEach(() => {
    setPairDeps(undefined);
    setTaskPairStoreForTests(undefined);
    for (const s of [BRAIN, EXEC, AUD]) removeSession(s);
    while (dirs.length) {
      const dir = dirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setPairDeps(
    opts: {
      baseDir: string;
      sessions: SessionRecord[];
    } | undefined,
  ) {
    if (!opts) {
      setPairSessionCreationDepsForTests(undefined);
      setTaskPairWorkspaceDepsForTests(undefined);
      setTaskPairDeliveryDepsForTests(undefined);
      return;
    }
    setPairSessionCreationDepsForTests({
      listSessions: () => opts.sessions,
      createSession: async () => ({ ok: false, reason: 'unexpected_create', error: 'unexpected_create' }),
      stopSession: async () => true,
    });
    setTaskPairWorkspaceDepsForTests({
      createPairWorkspace: () => ({
        kind: 'dir',
        path: join(opts.baseDir, 'works'),
        status: 'active',
        createdAt: Date.now(),
      }),
      ensureNonGitCopyOnWriteWorkspace: () => undefined,
      rebuildPairWorkspace: () => undefined,
    });
    setTaskPairDeliveryDepsForTests({
      sendBrief: async () => 'sent',
    });
  }

  it('verifies creation event by PK even past >100 later events, prevents hijacking by an unrelated PASS pair, and survives daemon restart', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const base = mkdtempSync(join(tmpdir(), 'imcodes-ee-deleg-'));
    dirs.push(base);
    const dbPath = join(base, 'task-pairs.sqlite');
    const store1 = new TaskPairStore(dbPath);
    setTaskPairStoreForTests(store1);

    const brainSess = session(BRAIN, 'brain', 'idle', base);
    const execSess = session(EXEC, 'w1', 'idle', base);
    const audSess = session(AUD, 'w2', 'idle', base);
    const sessions = [brainSess, execSess, audSess];
    for (const s of sessions) upsertSession(s);
    setPairDeps({ baseDir: base, sessions });

    const sentFrames: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sentFrames.push(msg) };

    try {
      // 1. Seed an unrelated PASSED pair on the SAME Brain session (using another executor)
      const unrelatedId = 'tsk_unrelated_pass';
      store1.savePair(PROJECT, {
        taskId: unrelatedId,
        title: 'Unrelated PASS pair',
        brief: 'Unrelated',
        brain: BRAIN,
        executor: 'deck_sub_ee_other_exec',
        auditor: 'none',
        status: 'passed',
        round: 1,
        deliveryRound: 1,
        flags: [],
        flagSides: {},
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 1,
        createdAt: 10,
        updatedAt: 20,
      });

      // 2. First delegation creates real pair via idempotent pair_create and emits exact receipt
      const dispatchId = 'disp-ce5-001';
      const firstOutcome = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId,
            title: 'Kanban acceptance round 1',
            brief: '## Acceptance\n- [ ][ ] 1. Verify item',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        { listSessions: () => sessions, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );

      if (!firstOutcome.ok) throw new Error(`expected ok outcome, got: ${JSON.stringify(firstOutcome)}`);
      expect(firstOutcome.ok).toBe(true);
      expect(firstOutcome.taskId).not.toBe(unrelatedId);
      const expectedEventId = buildEnterpriseDelegationPairCreateEventId(PROJECT, dispatchId);
      expect(firstOutcome.eventId).toBe(expectedEventId);
      expect(sentFrames).toHaveLength(1);
      expect(sentFrames[0]).toMatchObject({
        type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
        dispatchId,
        project: PROJECT,
        taskId: firstOutcome.taskId,
        brainSession: BRAIN,
        executorSession: EXEC,
        auditorSession: AUD,
      });

      // 3. Flood >150 later events on the same pair so listEvents(100) could miss the creation row,
      //    while getEventById(pk) still finds the exact creation event cleanly.
      const baseTs = Date.now() + 1000;
      for (let i = 0; i < 150; i += 1) {
        store1.recordEvent({
          id: `evt-noise-${i}`,
          project: PROJECT,
          taskId: firstOutcome.taskId,
          writer: EXEC,
          role: 'executor',
          verb: 'WORKING',
          attrs: {},
          effect: 'recorded',
          unusual: false,
          source: 'marker',
          at: baseTs + i,
        });
      }
      expect(store1.listEvents(PROJECT, firstOutcome.taskId, 100).some((e) => e.id === expectedEventId)).toBe(false);
      expect(store1.getEventById(expectedEventId)).toMatchObject({
        id: expectedEventId,
        project: PROJECT,
        taskId: firstOutcome.taskId,
        writer: BRAIN,
        effect: 'created',
      });
      expect(store1.getEventById('mcp:pair-create:missing:event')).toBeNull();

      // 4. Simulate receipt drop + Daemon restart (brand new TaskPairStore on same SQLite DB)
      store1.close();
      const store2 = new TaskPairStore(dbPath);
      setTaskPairStoreForTests(store2);
      sentFrames.length = 0;

      const replayOutcome = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId,
            title: 'Kanban acceptance round 1',
            brief: '## Acceptance\n- [ ][ ] 1. Verify item',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        { listSessions: () => sessions, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );

      expect(replayOutcome).toEqual({
        ok: true,
        taskId: firstOutcome.taskId,
        project: PROJECT,
        eventId: expectedEventId,
      });
      expect(sentFrames).toHaveLength(1);
      expect(sentFrames[0]?.taskId).toBe(firstOutcome.taskId);
      // Only two physical pairs in store2 (the seeded unrelated pair + the 1 created pair)
      expect(store2.listPairsForBrain(BRAIN, PROJECT, true, 500)).toHaveLength(2);
      store2.close();
    } finally {
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('rejects non-live or non-Brain targets and blocks forged/invalid creation events without sending a receipt', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const base = mkdtempSync(join(tmpdir(), 'imcodes-ee-deleg-reject-'));
    dirs.push(base);
    const store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);

    const stoppedBrain = session(BRAIN, 'brain', 'stopped', base);
    const sentFrames: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sentFrames.push(msg) };

    try {
      const stoppedRes = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: { dispatchId: 'disp-stopped', title: 'T', brief: '- [ ][ ] 1. check' },
        },
        serverLink,
        { listSessions: () => [stoppedBrain], projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );
      expect(stoppedRes).toEqual({ ok: false, reason: 'target_brain_not_live' });
      expect(sentFrames).toHaveLength(0);

      // Missing/non-Brain writer on event row fails PK verification
      const liveBrain = session(BRAIN, 'brain', 'idle', base);
      const execSess = session(EXEC, 'w1', 'idle', base);
      const sessions = [liveBrain, execSess];
      setPairDeps({ baseDir: base, sessions });
      const badDispatchId = 'disp-forged-writer';
      store.savePair(PROJECT, {
        taskId: 'tsk_wrong_writer',
        title: 'Wrong',
        brief: 'b',
        brain: BRAIN,
        executor: EXEC,
        auditor: 'none',
        status: 'working',
        round: 1,
        deliveryRound: 1,
        flags: [],
        flagSides: {},
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      store.recordEvent({
        id: buildEnterpriseDelegationPairCreateEventId(PROJECT, badDispatchId),
        project: PROJECT,
        taskId: 'tsk_wrong_writer',
        writer: EXEC,
        role: 'executor',
        verb: 'PASS',
        attrs: {},
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        at: 2,
      });

      const forgedRes = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId: badDispatchId,
            title: 'Wrong',
            brief: 'b',
            auditor: 'none',
          },
        },
        serverLink,
        {
          listSessions: () => sessions,
          projectBrainSession: () => BRAIN,
          isTaskPairsAvailable: () => true,
          getStore: () => getTaskPairStore(),
        },
      );
      expect(forgedRes.ok).toBe(false);
      expect(sentFrames).toHaveLength(0);
    } finally {
      store.close();
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });
});
