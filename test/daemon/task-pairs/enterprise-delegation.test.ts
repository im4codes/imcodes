import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleEnterpriseDelegation } from '../../../src/daemon/enterprise-delegation-handler.js';
import { createMemoryMcpToolHandlers } from '../../../src/daemon/memory-mcp-tools.js';
import { resolveSessionMcpCallerContext } from '../../../src/daemon/memory-mcp-caller-context.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { setPairSessionCreationDepsForTests } from '../../../src/daemon/task-pairs/session-creation.js';
import { taskPairService } from '../../../src/daemon/task-pairs/service.js';
import { setTaskPairWorkspaceDepsForTests } from '../../../src/daemon/task-pairs/workspace.js';
import {
  getTaskPairStore,
  setTaskPairStoreForTests,
  TaskPairStore,
} from '../../../src/daemon/task-pairs/store.js';
import { removeSession, upsertSession, type SessionRecord } from '../../../src/store/session-store.js';
import {
  ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID,
  ENTERPRISE_DELEGATION_ATTR_SOURCE,
  ENTERPRISE_DELEGATION_MSG,
  ENTERPRISE_DELEGATION_TRUSTED_SOURCE,
  buildEnterpriseDelegationIdempotencyKey,
  buildEnterpriseDelegationPairCreateEventId,
} from '../../../shared/enterprise-delegation.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../../shared/memory-mcp-contracts.js';
import { TASK_PAIR_MCP_DELIVERY_EVENT } from '../../../shared/task-pair.js';

const PROJECT = 'ee-delegation-proj';
const BRAIN = 'deck_ee_deleg_brain';
const EXEC = 'deck_sub_ee_deleg_exec';
const EXEC2 = 'deck_sub_ee_deleg_exec2';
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
    for (const s of [BRAIN, EXEC, EXEC2, AUD]) removeSession(s);
    while (dirs.length) {
      const dir = dirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setPairDeps(
    opts: {
      baseDir: string;
      sessions: SessionRecord[];
      send?: (target: string, text: string, messageId: string) => Promise<void>;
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
      send: opts.send ?? (async () => undefined),
    });
  }

  it('verifies creation event by PK even past >250 later events, prevents hijacking by an unrelated PASS pair, does not resend briefs, and survives daemon restart', async () => {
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
    const sentBriefTargets: string[] = [];
    setPairDeps({
      baseDir: base,
      sessions,
      send: async (target) => { sentBriefTargets.push(target); },
    });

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
        { listSessions: () => sessions, hasRuntime: () => true, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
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

      expect(sentBriefTargets).toEqual([EXEC, AUD]);

      // 3. Flood 250 later events on the same pair so listEvents(200) misses BOTH the creation row
      //    and the initial :delivery: rows, while getEventById(pk) still finds both cleanly.
      const baseTs = Date.now() + 1000;
      for (let i = 0; i < 250; i += 1) {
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
      expect(store1.listEvents(PROJECT, firstOutcome.taskId, 200).some((e) => e.id === expectedEventId)).toBe(false);
      expect(store1.listEvents(PROJECT, firstOutcome.taskId, 200).some((e) => e.id.startsWith(`${expectedEventId}:delivery:`))).toBe(false);
      expect(store1.getEventById(expectedEventId)).toMatchObject({
        id: expectedEventId,
        project: PROJECT,
        taskId: firstOutcome.taskId,
        writer: BRAIN,
        effect: 'created',
      });
      expect(store1.getEventById('mcp:pair-create:missing:event')).toBeNull();

      // 4. Simulate receipt drop + Daemon restart (brand new TaskPairStore on same SQLite DB)
      //    Must re-emit device receipt without re-delivering already-sent participant briefs.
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
        { listSessions: () => sessions, hasRuntime: () => true, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );

      expect(replayOutcome).toEqual({
        ok: true,
        taskId: firstOutcome.taskId,
        project: PROJECT,
        eventId: expectedEventId,
      });
      const persistedEvent = store2.getEventById(expectedEventId);
      expect(persistedEvent?.attrs[ENTERPRISE_DELEGATION_ATTR_SOURCE]).toBe(ENTERPRISE_DELEGATION_TRUSTED_SOURCE);
      expect(persistedEvent?.attrs[ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID]).toBe(dispatchId);
      expect(sentFrames).toHaveLength(1);
      expect(sentFrames[0]?.taskId).toBe(firstOutcome.taskId);
      expect(sentBriefTargets).toHaveLength(2);
      // Only two physical pairs in store2 (the seeded unrelated pair + the 1 created pair)
      expect(store2.listPairsForBrain(BRAIN, PROJECT, true, 500)).toHaveLength(2);
      store2.close();
    } finally {
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('retries only failed brief role on replay, updates delivery event state via upsertEvent, and avoids duplicate sends past >250 events', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const base = mkdtempSync(join(tmpdir(), 'imcodes-ee-deleg-retry-'));
    dirs.push(base);
    const dbPath = join(base, 'task-pairs.sqlite');
    const store1 = new TaskPairStore(dbPath);
    setTaskPairStoreForTests(store1);

    const brainSess = session(BRAIN, 'brain', 'idle', base);
    const execSess = session(EXEC, 'w1', 'idle', base);
    const audSess = session(AUD, 'w2', 'idle', base);
    const sessions = [brainSess, execSess, audSess];
    for (const s of sessions) upsertSession(s);

    const sentBriefTargets: string[] = [];
    let failAuditorOnce = true;
    setPairDeps({
      baseDir: base,
      sessions,
      send: async (target) => {
        sentBriefTargets.push(target);
        if (target === AUD && failAuditorOnce) {
          failAuditorOnce = false;
          throw new Error('transient auditor send error');
        }
      },
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sentFrames.push(msg) };
    const dispatchId = 'disp-retry-partial-1';
    const expectedEventId = buildEnterpriseDelegationPairCreateEventId(PROJECT, dispatchId);

    try {
      // 1. Initial dispatch: executor succeeds ('sent'), auditor throws ('failed')
      const res1 = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId,
            title: 'Partial brief failure recovery',
            brief: '- [ ][ ] 1. Verify retry recovery',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        { listSessions: () => sessions, hasRuntime: () => true, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );
      expect(res1.ok).toBe(true);
      if (!res1.ok) throw new Error('expected ok');
      expect(sentBriefTargets).toEqual([EXEC, AUD]);
      expect(store1.getEventById(`${expectedEventId}:delivery:executor`)?.attrs.status).toBe('sent');
      expect(store1.getEventById(`${expectedEventId}:delivery:auditor`)?.attrs.status).toBe('failed');

      // 2. Flood 250 later events and reopen SQLite (past 200-event window)
      const baseTs = Date.now() + 1000;
      for (let i = 0; i < 250; i += 1) {
        store1.recordEvent({
          id: `evt-retry-noise-${i}`,
          project: PROJECT,
          taskId: res1.taskId,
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
      store1.close();

      const store2 = new TaskPairStore(dbPath);
      setTaskPairStoreForTests(store2);
      sentFrames.length = 0;

      // 3. First replay after restart: skips executor (already 'sent'), retries ONLY auditor,
      //    and upserts auditor's delivery row from 'failed' -> 'sent'.
      const res2 = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId,
            title: 'Partial brief failure recovery',
            brief: '- [ ][ ] 1. Verify retry recovery',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        { listSessions: () => sessions, hasRuntime: () => true, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );
      expect(res2).toEqual({
        ok: true,
        taskId: res1.taskId,
        project: PROJECT,
        eventId: expectedEventId,
      });
      expect(sentBriefTargets).toEqual([EXEC, AUD, AUD]);
      expect(store2.getEventById(`${expectedEventId}:delivery:executor`)?.attrs.status).toBe('sent');
      expect(store2.getEventById(`${expectedEventId}:delivery:auditor`)?.attrs.status).toBe('sent');
      expect(sentFrames).toHaveLength(1);
      store2.close();

      // 4. Second replay after another SQLite reopen: both roles are now 'sent',
      //    so NO participant brief is resent (count remains 3), while device receipt is emitted cleanly.
      const store3 = new TaskPairStore(dbPath);
      setTaskPairStoreForTests(store3);
      sentFrames.length = 0;

      const res3 = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId,
            title: 'Partial brief failure recovery',
            brief: '- [ ][ ] 1. Verify retry recovery',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        { listSessions: () => sessions, hasRuntime: () => true, projectBrainSession: () => BRAIN, isTaskPairsAvailable: () => true },
      );
      expect(res3.ok).toBe(true);
      expect(sentBriefTargets).toEqual([EXEC, AUD, AUD]);
      expect(sentFrames).toHaveLength(1);
      store3.close();
    } finally {
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('serializes concurrent retries per requestEventId, blocks stale failed->sent regressions in SQLite, and preserves settled state across reopen', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const base = mkdtempSync(join(tmpdir(), 'imcodes-ee-deleg-conc-'));
    dirs.push(base);
    const dbPath = join(base, 'task-pairs.sqlite');
    const store1 = new TaskPairStore(dbPath);
    setTaskPairStoreForTests(store1);

    const brainSess = session(BRAIN, 'brain', 'idle', base);
    const execSess = session(EXEC, 'w1', 'idle', base);
    const audSess = session(AUD, 'w2', 'idle', base);
    const sessions = [brainSess, execSess, audSess];
    for (const s of sessions) upsertSession(s);

    const sentBriefTargets: string[] = [];
    let failAuditorAttempt = true;
    let blockFirstRetry = false;
    let auditorRetryEntered!: () => void;
    const onAuditorRetryEntered = new Promise<void>((resolve) => {
      auditorRetryEntered = resolve;
    });
    let releaseFirstRetry!: () => void;
    const firstRetryGate = new Promise<void>((resolve) => {
      releaseFirstRetry = resolve;
    });

    setPairDeps({
      baseDir: base,
      sessions,
      send: async (target) => {
        sentBriefTargets.push(target);
        if (target === AUD && failAuditorAttempt) {
          failAuditorAttempt = false;
          throw new Error('initial auditor failure');
        }
        if (target === AUD && blockFirstRetry) {
          blockFirstRetry = false;
          auditorRetryEntered();
          await firstRetryGate;
        }
      },
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sentFrames.push(msg) };
    const dispatchId = 'disp-concurrent-retry-1';
    const expectedEventId = buildEnterpriseDelegationPairCreateEventId(PROJECT, dispatchId);
    const delegationCmd = {
      type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
      sessionName: BRAIN,
      delegation: {
        dispatchId,
        title: 'Concurrent brief retry serialization',
        brief: '- [ ][ ] 1. Serialize concurrent retries',
        executor: EXEC,
        auditor: AUD,
        workspace: 'dir',
      },
    };
    const handlerDeps = {
      listSessions: () => sessions,
      hasRuntime: () => true,
      projectBrainSession: () => BRAIN,
      isTaskPairsAvailable: () => true,
    };

    try {
      // 1. Initial dispatch leaves auditor in failed state
      const initial = await handleEnterpriseDelegation(delegationCmd, serverLink, handlerDeps);
      expect(initial.ok).toBe(true);
      if (!initial.ok) throw new Error('expected ok');
      expect(sentBriefTargets).toEqual([EXEC, AUD]);
      expect(store1.getEventById(`${expectedEventId}:delivery:executor`)?.attrs.status).toBe('sent');
      expect(store1.getEventById(`${expectedEventId}:delivery:auditor`)?.attrs.status).toBe('failed');

      // 2. Interleaved concurrent replays for the same dispatch:
      //    Replay 1 pauses on AUD send while Replay 2 starts concurrently.
      //    Replay 2 MUST block behind runExclusive and skip AUD once Replay 1 marks it sent.
      blockFirstRetry = true;
      sentFrames.length = 0;
      const replay1Promise = handleEnterpriseDelegation(delegationCmd, serverLink, handlerDeps);
      await onAuditorRetryEntered;

      const replay2Promise = handleEnterpriseDelegation(delegationCmd, serverLink, handlerDeps);
      await new Promise((r) => setTimeout(r, 25));
      expect(sentBriefTargets).toEqual([EXEC, AUD, AUD]);

      releaseFirstRetry();
      const [replay1Res, replay2Res] = await Promise.all([replay1Promise, replay2Promise]);
      expect(replay1Res.ok).toBe(true);
      expect(replay2Res.ok).toBe(true);
      expect(sentBriefTargets).toEqual([EXEC, AUD, AUD]);
      expect(sentFrames).toHaveLength(2);
      expect(store1.getEventById(`${expectedEventId}:delivery:auditor`)?.attrs.status).toBe('sent');

      // 3. Stale failed update MUST be rejected by monotonic DB guard once settled
      const regressed = store1.upsertEvent(
        {
          id: `${expectedEventId}:delivery:auditor`,
          project: PROJECT,
          taskId: initial.taskId,
          writer: 'daemon',
          role: 'auditor',
          verb: TASK_PAIR_MCP_DELIVERY_EVENT,
          attrs: { requestEventId: expectedEventId, role: 'auditor', target: AUD, status: 'failed' },
          effect: 'failed',
          unusual: true,
          source: 'mcp',
          at: Date.now() + 50,
        },
        { unlessExistingEffects: ['sent', 'queued', 'skipped_pending'] },
      );
      expect(regressed).toBe(false);
      expect(store1.getEventById(`${expectedEventId}:delivery:auditor`)?.attrs.status).toBe('sent');

      // 4. Reopen SQLite and replay again: receipt emitted cleanly, zero extra brief sends
      store1.close();
      const store2 = new TaskPairStore(dbPath);
      setTaskPairStoreForTests(store2);
      sentFrames.length = 0;

      const afterReopen = await handleEnterpriseDelegation(delegationCmd, serverLink, handlerDeps);
      expect(afterReopen.ok).toBe(true);
      expect(sentBriefTargets).toEqual([EXEC, AUD, AUD]);
      expect(sentFrames).toHaveLength(1);
      expect(store2.getEventById(`${expectedEventId}:delivery:auditor`)?.attrs.status).toBe('sent');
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
      expect(stoppedRes).toEqual({
        ok: false,
        reason: 'target_brain_not_live',
        detail: 'the session is stopped',
      });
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
          hasRuntime: () => true,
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

  it('isolates reserved ee_dispatch: keys from public MCP tools, rejects untrusted creation provenance, and verifies Brain transport runtime liveness', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const base = mkdtempSync(join(tmpdir(), 'imcodes-ee-deleg-r2-'));
    dirs.push(base);
    const store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);

    const transportBrain: SessionRecord = {
      ...session(BRAIN, 'brain', 'idle', base),
      agentType: 'claude-code-sdk',
      // Intentionally omit runtimeType to verify getSessionRuntimeType() normalization
    };
    const execSess = session(EXEC, 'w1', 'idle', base);
    const exec2Sess = session(EXEC2, 'w3', 'idle', base);
    const audSess = session(AUD, 'w2', 'idle', base);
    const sessions = [transportBrain, execSess, exec2Sess, audSess];
    for (const s of sessions) upsertSession(s);
    setPairDeps({ baseDir: base, sessions });

    const sentFrames: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sentFrames.push(msg) };

    try {
      // 1. P0 #3 Counterexample: transport Brain persisted as idle without active runtime
      //    MUST fail with 0 pairs created and 0 receipts sent.
      const missingRuntimeRes = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId: 'disp-r2-runtime',
            title: 'Runtime liveness test',
            brief: '- [ ][ ] 1. Check transport Brain runtime',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        {
          listSessions: () => sessions,
          hasRuntime: () => false,
          projectBrainSession: () => BRAIN,
          isTaskPairsAvailable: () => true,
        },
      );
      expect(missingRuntimeRes).toEqual({
        ok: false,
        reason: 'target_brain_not_live',
        detail: 'the session has no running runtime',
      });
      expect(store.listPairsForBrain(BRAIN, PROJECT, true, 50)).toHaveLength(0);
      expect(sentFrames).toHaveLength(0);

      // 2. P0 #3 Counterexample recovery: exact same Brain record succeeds once runtime is live
      const liveRuntimeRes = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId: 'disp-r2-runtime',
            title: 'Runtime liveness test',
            brief: '- [ ][ ] 1. Check transport Brain runtime',
            executor: EXEC,
            auditor: AUD,
            workspace: 'dir',
          },
        },
        serverLink,
        {
          listSessions: () => sessions,
          hasRuntime: () => true,
          projectBrainSession: () => BRAIN,
          isTaskPairsAvailable: () => true,
        },
      );
      expect(liveRuntimeRes.ok).toBe(true);
      expect(sentFrames).toHaveLength(1);
      sentFrames.length = 0;

      // 3. Process-backed Brain without transport runtime still works normally
      const processBrain: SessionRecord = {
        ...session(BRAIN, 'brain', 'idle', base),
        agentType: 'claude-code',
      };
      upsertSession(processBrain);
      const procSessions = [processBrain, execSess, exec2Sess, audSess];
      setPairDeps({ baseDir: base, sessions: procSessions });
      const processRes = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId: 'disp-r2-process',
            title: 'Process Brain test',
            brief: '- [ ][ ] 1. Check process Brain works',
            executor: EXEC2,
            auditor: 'none',
            workspace: 'dir',
          },
        },
        serverLink,
        {
          listSessions: () => procSessions,
          hasRuntime: () => false,
          projectBrainSession: () => BRAIN,
          isTaskPairsAvailable: () => true,
        },
      );
      expect(processRes.ok).toBe(true);
      expect(sentFrames).toHaveLength(1);
      sentFrames.length = 0;

      // 4. P0 #1 Counterexample: ordinary Brain MCP pair_create / pair_dispatch MUST reject ee_dispatch: keys
      const callerRes = resolveSessionMcpCallerContext({ session: processBrain, transport: 'in_process' });
      if (!callerRes.ok) throw new Error(callerRes.error);
      const mcpHandlers = createMemoryMcpToolHandlers(callerRes.caller, {
        sendDeps: { listSessions: () => procSessions },
      });
      expect(Object.keys(mcpHandlers)).not.toContain('createTrustedEnterpriseDelegationPair');

      const hijackIdempotency = await mcpHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Ordinary hijack attempt',
        brief: '- [ ][ ] 1. Steal dispatch slot',
        idempotencyKey: buildEnterpriseDelegationIdempotencyKey('disp-r2-stolen'),
        executor: EXEC,
        auditor: 'none',
        workspace: 'dir',
      }) as Record<string, unknown>;
      expect(hijackIdempotency.status).toBe('error');
      expect(hijackIdempotency.reason).toBe('validation_failed');
      expect(store.getEventById(buildEnterpriseDelegationPairCreateEventId(PROJECT, 'disp-r2-stolen'))).toBeNull();

      const hijackTaskId = await mcpHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        taskId: buildEnterpriseDelegationIdempotencyKey('disp-r2-stolen'),
        title: 'TaskId hijack attempt',
        brief: '- [ ][ ] 1. Steal dispatch taskId',
        executor: EXEC,
        auditor: 'none',
        workspace: 'dir',
      }) as Record<string, unknown>;
      expect(hijackTaskId.status).toBe('error');
      expect(hijackTaskId.reason).toBe('validation_failed');

      const hijackDispatch = await mcpHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH]({
        taskId: 'tsk_any',
        idempotencyKey: buildEnterpriseDelegationIdempotencyKey('disp-r2-stolen'),
      }) as Record<string, unknown>;
      expect(hijackDispatch.status).toBe('error');
      expect(hijackDispatch.reason).toBe('validation_failed');

      // 5. P0 #1 Counterexample: text markers and untrusted applyMarker CANNOT forge __trustedDelegationSource,
      //    and a normal-looking QUEUE/created DB event row without trusted provenance fails PK verification.
      const markerSpoof = taskPairService.applyMarker({
        project: PROJECT,
        writer: BRAIN,
        marker: {
          verb: 'QUEUE',
          knownVerb: 'QUEUE',
          taskId: 'tsk_spoof_attrs',
          attrs: {
            executor: EXEC,
            auditor: 'none',
            workspace: 'dir',
            [ENTERPRISE_DELEGATION_ATTR_SOURCE]: ENTERPRISE_DELEGATION_TRUSTED_SOURCE,
            [ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID]: 'disp-spoof-provenance',
          },
          brief: '- [ ][ ] 1. Spoof attrs',
        },
        source: 'mcp',
        eventId: buildEnterpriseDelegationPairCreateEventId(PROJECT, 'disp-spoof-provenance'),
      });
      expect(markerSpoof.effect).toBe('created');
      const spoofEventRow = store.getEventById(buildEnterpriseDelegationPairCreateEventId(PROJECT, 'disp-spoof-provenance'));
      expect(spoofEventRow?.attrs[ENTERPRISE_DELEGATION_ATTR_SOURCE]).toBeUndefined();
      expect(spoofEventRow?.attrs[ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID]).toBeUndefined();

      const provenanceRejected = await handleEnterpriseDelegation(
        {
          type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
          sessionName: BRAIN,
          delegation: {
            dispatchId: 'disp-spoof-provenance',
            title: 'Should reject untrusted provenance',
            brief: '- [ ][ ] 1. Check provenance',
            executor: EXEC,
            auditor: 'none',
            workspace: 'dir',
          },
        },
        serverLink,
        {
          listSessions: () => procSessions,
          hasRuntime: () => true,
          projectBrainSession: () => BRAIN,
          isTaskPairsAvailable: () => true,
          getStore: () => store,
        },
      );
      expect(provenanceRejected.ok).toBe(false);
      expect(sentFrames).toHaveLength(0);
    } finally {
      store.close();
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });
});
