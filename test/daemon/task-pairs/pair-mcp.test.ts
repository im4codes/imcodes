import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../../shared/context-types.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
import { TASK_PAIR_RESOURCE_DEFAULT_TTL_MS, TASK_PAIR_TIMELINE_EVENT, type TaskPairState } from '../../../shared/task-pair.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../../shared/memory-mcp-errors.js';
import type { McpRuntimeCaller } from '../../../src/daemon/memory-mcp-caller.js';
import { createMemoryMcpToolHandlers } from '../../../src/daemon/memory-mcp-tools.js';
import type { SessionRecord } from '../../../src/store/session-store.js';
import { getTaskPairStore, setTaskPairStoreForTests, TaskPairStore } from '../../../src/daemon/task-pairs/store.js';
import { removeSession, upsertSession } from '../../../src/store/session-store.js';
import { noteTaskPairFocus, resetTaskPairFocusForTests, setTaskPairDeliveryDepsForTests, taskPairFocusOf } from '../../../src/daemon/task-pairs/delivery.js';
import { resolveTaskPairTurnCwd } from '../../../src/daemon/task-pairs/turn-cwd.js';
import { taskPairService } from '../../../src/daemon/task-pairs/service.js';
import { TaskPairAutomation, taskPairAutomation } from '../../../src/daemon/task-pairs/scheduler.js';
import { defaultHasActiveSupervisionLease, provisionSupervisionTarget } from '../../../src/daemon/supervision-auto-provision.js';
import { listTaskPairCandidates } from '../../../src/daemon/task-pairs/pool.js';
import { setPairSessionCreationDepsForTests } from '../../../src/daemon/task-pairs/session-creation.js';
import { setTaskPairWorkspaceDepsForTests } from '../../../src/daemon/task-pairs/workspace.js';
import { removeTree, setTaskPairHygieneDepsForTests } from '../../../src/daemon/task-pairs/workspace-hygiene.js';
import { normalizeSessionSupervisionSnapshot, SUPERVISION_MODE } from '../../../shared/supervision-config.js';

const PROJECT = 'pair-mcp-project';
const BRAIN = 'deck_pair_mcp_brain';
const EXEC = 'deck_sub_pair_mcp_exec';
const AUD = 'deck_sub_pair_mcp_aud';

const caller: McpRuntimeCaller = {
  userId: 'u', namespace: { scope: 'user_private', userId: 'u', projectId: PROJECT } as ContextNamespace,
  sessionName: BRAIN, projectName: PROJECT, projectRoot: '/tmp/pair-mcp', serverId: 'srv', transport: 'in_process',
};

function session(name: string, role: SessionRecord['role'], state: SessionRecord['state'] = 'idle'): SessionRecord {
  return { name, projectName: PROJECT, role, agentType: 'codex-sdk', projectDir: '/tmp/pair-mcp', state, restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 2, sessionInstanceId: `instance_${name}`, runtimeEpoch: `epoch_${name}` } as SessionRecord;
}

function pair(taskId: string, status: TaskPairState['status']): TaskPairState {
  return { taskId, brain: BRAIN, executor: EXEC, auditor: AUD, title: taskId, status, flags: [], flagSides: {}, round: 1, blocking: ['P0'], previousAuditors: [], capCounts: {}, capRound: 1, createdAt: 10, updatedAt: 20 };
}

describe('pair MCP projections', () => {
  beforeEach(() => setTaskPairStoreForTests(new TaskPairStore(':memory:')));
  afterEach(() => setTaskPairStoreForTests(undefined));

  it('lists running and queued pairs and gets one pair with recent events', async () => {
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair('running-1', 'working'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair('queued-1', 'queued'));
    getTaskPairStore().recordEvent({ id: 'evt-1', project: PROJECT, taskId: 'running-1', writer: BRAIN, role: 'brain', verb: 'DISPATCH', attrs: {}, effect: 'created', unusual: false, source: 'marker', at: 20 });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    const listed = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_LIST]({});
    expect(listed.status).toBe('ok');
    const listedPairs = listed.pairs as Array<Record<string, unknown>>;
    expect(listedPairs.find((item) => item.taskId === 'running-1')).toMatchObject({ executor: { session: EXEC, state: 'idle' }, executorModel: null, auditorModel: null });
    expect(listedPairs.find((item) => item.taskId === 'queued-1')).toMatchObject({ status: 'queued', queuePosition: expect.any(Number) });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]({ taskId: 'running-1' })).resolves.toMatchObject({
      status: 'ok', pair: { taskId: 'running-1', events: [expect.objectContaining({ id: 'evt-1' })] },
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]({ taskId: 'running-1', includeBrief: true })).resolves.toMatchObject({
      status: 'ok', pair: { taskId: 'running-1', brief: null, events: [expect.objectContaining({ id: 'evt-1' })] },
    });
  });

  it('reads pair_history for both roles or one role and reports a missing auditor', async () => {
    const taskId = 'history-1';
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair(taskId, 'working'));
    const sessions = () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')];
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: sessions } });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId })).resolves.toMatchObject({
      status: 'ok', taskId, kind: 'text', requested: 20,
      participants: [
        { role: 'executor', session: EXEC, status: 'ok', count: 0, messages: [] },
        { role: 'auditor', session: AUD, status: 'ok', count: 0, messages: [] },
      ],
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId, role: 'executor', kind: 'tool', limit: 3 })).resolves.toMatchObject({
      status: 'ok', participants: [{ role: 'executor', session: EXEC, kind: 'tool', requested: 3, events: [] }],
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId, kind: 'summary', limit: 2 })).resolves.toMatchObject({
      status: 'ok', participants: [{ role: 'executor', kind: 'summary', requested: 2, items: [] }, { role: 'auditor', kind: 'summary', requested: 2, items: [] }],
    });
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair('history-none', 'done'), auditor: 'none' });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId: 'history-none', role: 'auditor' })).resolves.toMatchObject({
      status: 'ok', participants: [{ role: 'auditor', session: null, status: 'missing', requested: 20, messages: [] }],
    });
  });

  it('keeps pair_history Brain-only and rejects invalid bounds or unknown tasks', async () => {
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair('history-auth', 'working'));
    const sessions = () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')];
    const executorHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC }, { sendDeps: { listSessions: sessions } });
    await expect(executorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId: 'history-auth' })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: sessions } });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId: 'missing' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId: 'history-auth', limit: 201 })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]({ taskId: 'history-auth', kind: 'invalid' })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
  });

  it('orders pair_list queue positions urgent-first, matching what the scheduler will start next', async () => {
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair('normal-1', 'queued'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair('normal-2', 'queued'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair('urgent-1', 'queued'), urgent: true });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });

    const listed = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_LIST]({});
    const listedPairs = listed.pairs as Array<Record<string, unknown>>;
    const queuedOrder = listedPairs.filter((item) => item.status === 'queued').map((item) => item.taskId);
    expect(queuedOrder).toEqual(['urgent-1', 'normal-1', 'normal-2']);
    expect(listedPairs.find((item) => item.taskId === 'urgent-1')).toMatchObject({ queuePosition: 1 });
    expect(listedPairs.find((item) => item.taskId === 'normal-1')).toMatchObject({ queuePosition: 2 });
    expect(listedPairs.find((item) => item.taskId === 'normal-2')).toMatchObject({ queuePosition: 3 });

    const gotUrgent = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]({ taskId: 'urgent-1' });
    expect(gotUrgent).toMatchObject({ status: 'ok', pair: { queuePosition: 1 } });
    const gotNormal2 = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]({ taskId: 'normal-2' });
    expect(gotNormal2).toMatchObject({ status: 'ok', pair: { queuePosition: 3 } });
  });

  it('persists the Brain queue limit through pair MCP tools', async () => {
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain')] } });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]({ maxConcurrency: 7 })).resolves.toEqual({ status: 'ok', requestedMaxConcurrency: 7, maxConcurrency: 7, effectiveMaxConcurrency: 7 });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY]({})).resolves.toEqual({ status: 'ok', maxConcurrency: 7 });
  });

  it('projects requested role models and the explicit no-audit value for queued work', async () => {
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      ...pair('models-1', 'queued'), executor: undefined, auditor: 'none',
      executorModel: 'gpt-6-luna', auditorModel: undefined,
    });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain')] } });
    const listed = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_LIST]({});
    expect((listed.pairs as Array<Record<string, unknown>>)[0]).toMatchObject({ executorModel: 'gpt-6-luna', auditorModel: 'none' });
  });

  it('lets the project Brain set a title without replacing the brief', async () => {
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair('title-1', 'queued'), title: '(untitled task)', brief: 'Fix the retry path.' });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE]({ taskId: 'title-1', title: 'Fix retry backoff' })).resolves.toMatchObject({
      taskId: 'title-1', title: 'Fix retry backoff', markdown: 'Fix the retry path.',
    });
    expect(getTaskPairStore().getPair(PROJECT, 'title-1')?.state.brief).toBe('Fix the retry path.');
  });

  it('lets current executor and auditor read pair_get while rejecting same-project nonparticipants explicitly', async () => {
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair('participant-read', 'working'));
    const sessions = () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session('sibling', 'w3')];
    const executorHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC }, { sendDeps: { listSessions: sessions } });
    await expect(executorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]({ taskId: 'participant-read' })).resolves.toMatchObject({
      status: 'ok', pair: { taskId: 'participant-read' },
    });
    await expect(executorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]({ taskId: 'participant-read' })).resolves.toMatchObject({
      status: 'working', taskId: 'participant-read',
    });
    const siblingHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: 'sibling' }, { sendDeps: { listSessions: sessions } });
    await expect(siblingHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]({ taskId: 'participant-read' })).resolves.toMatchObject({
      status: 'error', reason: 'scope_forbidden', message: expect.stringContaining('current pair participant'),
    });
    await expect(siblingHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]({ taskId: 'participant-read' })).resolves.toMatchObject({
      status: 'error', reason: 'scope_forbidden', message: expect.stringContaining('current pair participant'),
    });
  });

  it('creates a structured pair once and rejects stopped targets before persistence', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const brain = session(BRAIN, 'brain');
    const exec = session(EXEC, 'w1');
    const stopped = session('deck_sub_pair_mcp_stopped', 'w3', 'stopped');
    upsertSession(brain); upsertSession(exec); upsertSession(stopped);
    const sent: string[] = [];
    setTaskPairDeliveryDepsForTests({ send: async (target) => { sent.push(target); } });
    try {
      const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [brain, exec, stopped] } });
      const created = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        brief: '# Structured brief\n- [ ][ ] verify replay', executor: EXEC, auditor: 'none',
        title: '结构化创建', idempotencyKey: 'create-once',
      });
      expect(created).toMatchObject({ status: 'ok', idempotentReplay: false, created: true, taskId: expect.any(String) });
      const taskId = String(created.taskId);
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state.brief).toContain('verify replay');
      const replay = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        brief: '# Structured brief\n- [ ][ ] verify replay', executor: EXEC, auditor: 'none', idempotencyKey: 'create-once',
      });
      expect(replay).toMatchObject({ status: 'ok', taskId, idempotentReplay: true, deliveries: [] });
      const rejected = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: 'bad', executor: 'deck_sub_pair_mcp_stopped', auditor: 'none', idempotencyKey: 'stopped' });
      expect(rejected).toMatchObject({ status: 'error', reason: 'control_plane_unavailable' });
      expect(getTaskPairStore().listActivePairs().some((item) => item.state.executor === 'deck_sub_pair_mcp_stopped')).toBe(false);
      expect(sent).not.toContain('deck_sub_pair_mcp_stopped');
    } finally {
      setTaskPairDeliveryDepsForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession('deck_sub_pair_mcp_stopped');
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('dispatches an existing queued pair with a durable replay event', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const brain = session(BRAIN, 'brain');
    const exec = session(EXEC, 'w1');
    const aud = session(AUD, 'w2');
    upsertSession(brain); upsertSession(exec); upsertSession(aud);
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    const taskId = 'queued-structured-dispatch';
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(taskId, 'queued'), brief: 'queued brief' });
    try {
      const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [brain, exec, aud] } });
      const first = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH]({ taskId, idempotencyKey: 'dispatch-once' });
      expect(first).toMatchObject({ status: 'ok', taskId, idempotentReplay: false });
      const second = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH]({ taskId, idempotencyKey: 'dispatch-once' });
      expect(second).toMatchObject({ status: 'ok', taskId, idempotentReplay: true, deliveries: [] });
      expect(getTaskPairStore().listEvents(PROJECT, taskId).filter((event) => event.verb === 'PAIR_DISPATCH')).toHaveLength(1);
    } finally {
      setTaskPairDeliveryDepsForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('queues a running target without interrupting its active turn', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const brain = session(BRAIN, 'brain');
    const running = session(EXEC, 'w1', 'running');
    upsertSession(brain); upsertSession(running);
    try {
      const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [brain, running] } });
      const result = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: 'do not interrupt', executor: EXEC, auditor: 'none', idempotencyKey: 'busy-queue' });
      expect(result).toMatchObject({ status: 'ok', state: 'queued' });
      expect(getTaskPairStore().listActivePairs()[0]?.state.status).toBe('queued');
    } finally {
      removeSession(BRAIN); removeSession(EXEC);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('closes through the shared marker state machine and replays idempotently', async () => {
    const taskId = 'structured-close';
    upsertSession(session(BRAIN, 'brain')); upsertSession(session(EXEC, 'w1'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(taskId, 'working'), auditor: 'none' });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1')] } });
    const first = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId, action: 'done', idempotencyKey: 'close-once' });
    expect(first).toMatchObject({ status: 'ok', taskId, state: 'done', effect: 'status', idempotentReplay: false });
    const second = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId, action: 'done', idempotencyKey: 'close-once' });
    expect(second).toMatchObject({ status: 'ok', taskId, state: 'done', idempotentReplay: true });
    expect(getTaskPairStore().listEvents(PROJECT, taskId).filter((event) => event.verb === 'DONE')).toHaveLength(1);
    removeSession(BRAIN); removeSession(EXEC);
  });

  it('makes plain pair_close(action=done) idempotent on already-done pairs while preserving cancel, output/dest, and scope guards', async () => {
    const doneByExecId = 'already-done-by-exec';
    const cancelledId = 'already-cancelled';
    upsertSession(session(BRAIN, 'brain')); upsertSession(session(EXEC, 'w1'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(doneByExecId, 'done'), executor: EXEC });
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(cancelledId, 'cancelled'), executor: EXEC });
    const sessions = () => [session(BRAIN, 'brain'), session(EXEC, 'w1')];
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: sessions } });

    // Plain done without idempotencyKey succeeds idempotently (even after executor DONE).
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done' })).resolves.toMatchObject({
      status: 'ok', taskId: doneByExecId, state: 'done', effect: 'noop', idempotentReplay: true,
    });
    // Plain done with a new idempotencyKey also succeeds idempotently.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done', idempotencyKey: 'late-brain-done' })).resolves.toMatchObject({
      status: 'ok', taskId: doneByExecId, state: 'done', effect: 'noop', idempotentReplay: true,
    });
    // output / dest / invalid integration remain rejected on already-done pairs unless replaying exact eventKey.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done', output: 'dist/out.txt' })).resolves.toMatchObject({
      status: 'error', reason: 'validation_failed',
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done', dest: 'out.txt' })).resolves.toMatchObject({
      status: 'error', reason: 'validation_failed',
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done', integration: 'keep' })).resolves.toMatchObject({
      status: 'error', reason: 'validation_failed',
    });
    // action=cancel on done and action=done on cancelled remain rejected.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'cancel' })).resolves.toMatchObject({
      status: 'error', reason: 'validation_failed',
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: cancelledId, action: 'done' })).resolves.toMatchObject({
      status: 'error', reason: 'validation_failed',
    });
    // integration=dismiss on done still works and records dismissal.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done', integration: 'dismiss' })).resolves.toMatchObject({
      status: 'ok', taskId: doneByExecId, state: 'done',
    });
    expect(getTaskPairStore().getPair(PROJECT, doneByExecId)?.state.integrationDismissedAt).toBeDefined();
    // Non-Brain session remains rejected even on already-done pairs.
    const execHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC }, { sendDeps: { listSessions: sessions } });
    await expect(execHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: doneByExecId, action: 'done' })).resolves.toMatchObject({
      status: 'error', reason: 'scope_forbidden',
    });
    removeSession(BRAIN); removeSession(EXEC);
  });

  it('enforces Brain-only reassignment and persists the REASSIGN effect', async () => {
    const taskId = 'structured-reassign';
    const replacement = 'deck_sub_pair_mcp_exec2';
    upsertSession(session(BRAIN, 'brain')); upsertSession(session(EXEC, 'w1')); upsertSession(session(AUD, 'w2')); upsertSession(session(replacement, 'w3'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair(taskId, 'working'));
    const sessions = () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(replacement, 'w3')];
    const executorHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC }, { sendDeps: { listSessions: sessions } });
    await expect(executorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId, executor: replacement })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: sessions } });
    const reassigned = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId, executor: replacement, idempotencyKey: 'reassign-once' }); expect(reassigned).toMatchObject({ status: 'ok', taskId, effect: 'reassigned' });
    expect(getTaskPairStore().getPair(PROJECT, taskId)?.state.executor).toBe(replacement);
    removeSession(BRAIN); removeSession(EXEC); removeSession(AUD); removeSession(replacement);
  });

  it('opens only a passed next round and applies auditor verdicts to material-backed rounds', async () => {
    const nextRoundId = 'structured-next-round';
    upsertSession(session(BRAIN, 'brain')); upsertSession(session(EXEC, 'w1')); upsertSession(session(AUD, 'w2'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(nextRoundId, 'passed'), material: { path: '/tmp/pair-mcp', head: 'abcdef1', at: 30 }, passRound: 1 });
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    const next = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: nextRoundId, base: 'abcdef1', note: 'round two', idempotencyKey: 'next-once' }); expect(next).toMatchObject({ status: 'ok', taskId: nextRoundId, state: 'working', effect: 'next_round' });

    const verdictId = 'structured-verdict';
    putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(verdictId, 'in_audit'), material: { path: '/tmp/pair-mcp', head: 'abcdef1', at: 30 }, round: 1 });
    const auditorHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: AUD }, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId: verdictId, verdict: 'PASS', idempotencyKey: 'verdict-once' })).resolves.toMatchObject({ status: 'ok', taskId: verdictId, state: 'passed', effect: 'verdict', judgement: 'implicit_zero', counts: { P0: 0 } });
    const replay = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId: verdictId, verdict: 'PASS', idempotencyKey: 'verdict-once' });
    expect(replay).toMatchObject({ status: 'ok', idempotentReplay: true, state: 'passed' });
    removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
  });

  it('replays reassignment and next-round requests after a later terminal close', async () => {
    upsertSession(session(BRAIN, 'brain')); upsertSession(session(EXEC, 'w1')); upsertSession(session(AUD, 'w2'));
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    const replacement = 'deck_sub_pair_mcp_exec2';
    upsertSession(session(replacement, 'w3'));
    try {
      const reassignId = 'structured-reassign-terminal-replay';
      putTaskPairFixture(getTaskPairStore(), PROJECT, pair(reassignId, 'working'));
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId: reassignId, executor: replacement, idempotencyKey: 'reassign-terminal-replay' })).resolves.toMatchObject({ status: 'ok', effect: 'reassigned', idempotentReplay: false });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: reassignId, action: 'done', force: true, idempotencyKey: 'close-after-reassign' })).resolves.toMatchObject({ status: 'ok', state: 'done' });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId: reassignId, executor: replacement, idempotencyKey: 'reassign-terminal-replay' })).resolves.toMatchObject({ status: 'ok', state: 'done', idempotentReplay: true });
      expect(getTaskPairStore().listEvents(PROJECT, reassignId).filter((event) => event.verb === 'REASSIGN')).toHaveLength(1);

      const nextRoundId = 'structured-next-round-terminal-replay';
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(nextRoundId, 'passed'), material: { path: '/tmp/pair-mcp', head: 'abcdef1', at: 30 }, passRound: 1 });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: nextRoundId, base: 'abcdef1', note: 'round two', idempotencyKey: 'next-terminal-replay' })).resolves.toMatchObject({ status: 'ok', effect: 'next_round', idempotentReplay: false });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: nextRoundId, action: 'done', force: true, idempotencyKey: 'close-after-next-round' })).resolves.toMatchObject({ status: 'ok', state: 'done' });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: nextRoundId, base: 'abcdef1', note: 'round two', idempotencyKey: 'next-terminal-replay' })).resolves.toMatchObject({ status: 'ok', state: 'done', idempotentReplay: true });
      expect(getTaskPairStore().listEvents(PROJECT, nextRoundId).filter((event) => event.verb === 'NEXT_ROUND')).toHaveLength(1);
    } finally {
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD); removeSession(replacement);
    }
  });

  it('rejects unknown/terminal or wrong-state lifecycle requests and releases claims once on cancel', async () => {
    upsertSession(session(BRAIN, 'brain')); upsertSession(session(EXEC, 'w1')); upsertSession(session(AUD, 'w2'));
    const cancelId = 'structured-cancel';
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair(cancelId, 'working'));
    expect(taskPairService.claimResource({ project: PROJECT, taskId: cancelId, owner: EXEC, resource: 'port:43123', mode: 'exclusive', ttlMs: 60000 }).ok).toBe(true);
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'missing', action: 'cancel' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: cancelId, action: 'cancel', idempotencyKey: 'cancel-once' })).resolves.toMatchObject({ status: 'ok', state: 'cancelled', effect: 'status' });
    expect(getTaskPairStore().getPair(PROJECT, cancelId)?.state.resourceClaims).toEqual([]);
    expect(getTaskPairStore().getPair(PROJECT, cancelId)?.state.resourceCleanup?.resources).toEqual(['port:43123']);
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: cancelId, action: 'cancel', idempotencyKey: 'cancel-again' })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });

    const wrongState = 'structured-wrong-state';
    putTaskPairFixture(getTaskPairStore(), PROJECT, pair(wrongState, 'working'));
    const auditorHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: AUD }, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')] } });
    await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId: wrongState, verdict: 'PASS' })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: wrongState })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
    removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
  });

  it('rejects reusing an executor or auditor already in a concurrent open pair while allowing dependsOn', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const exec2 = 'deck_sub_pair_mcp_exec_free';
    const aud2 = 'deck_sub_pair_mcp_aud_free';
    const brain = session(BRAIN, 'brain');
    const exec = session(EXEC, 'w1', 'idle');
    const aud = session(AUD, 'w2', 'idle');
    const freeExec = session(exec2, 'w3', 'idle');
    const freeAud = session(aud2, 'w4', 'idle');
    upsertSession(brain); upsertSession(exec); upsertSession(aud); upsertSession(freeExec); upsertSession(freeAud);
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    setPairSessionCreationDepsForTests({ maxPerProject: 0 });
    let runQueueSpy = vi.spyOn(taskPairAutomation, 'runQueue').mockResolvedValue(undefined);
    try {
      putTaskPairFixture(getTaskPairStore(), PROJECT, pair('open-in-audit', 'in_audit'));
      const handlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [brain, exec, aud, freeExec, freeAud] },
      });

      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        brief: '- [ ][ ] 1. reuse idle executor from open pair', executor: EXEC, auditor: aud2, idempotencyKey: 'reuse-exec',
      })).resolves.toMatchObject({
        status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: expect.stringContaining('open-in-audit'),
      });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        brief: '- [ ][ ] 1. reuse idle auditor from open pair', executor: exec2, auditor: AUD, idempotencyKey: 'reuse-aud',
      })).resolves.toMatchObject({
        status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: expect.stringContaining('open-in-audit'),
      });
      // Dependency wait referencing the holder pair remains valid.
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        brief: '- [ ][ ] 1. depends on holder', executor: EXEC, auditor: AUD, dependsOn: ['open-in-audit'], idempotencyKey: 'dep-ok',
      })).resolves.toMatchObject({ status: 'ok', state: 'queued' });

      const second = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        brief: '- [ ][ ] 1. dedicated sessions', executor: exec2, auditor: aud2, idempotencyKey: 'second-ok',
      });
      expect(second).toMatchObject({ status: 'ok', state: 'working' });
      const secondId = String(second.taskId);
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: secondId, executor: EXEC, idempotencyKey: 'reassign-reuse-exec',
      })).resolves.toMatchObject({
        status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: expect.stringContaining('open-in-audit'),
      });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: secondId, auditor: AUD, idempotencyKey: 'reassign-reuse-aud',
      })).resolves.toMatchObject({
        status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: expect.stringContaining('open-in-audit'),
      });
      expect(getTaskPairStore().getPair(PROJECT, secondId)?.state).toMatchObject({ executor: exec2, auditor: aud2 });
    } finally {
      setTaskPairDeliveryDepsForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD); removeSession(exec2); removeSession(aud2);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('obeys configured pool entry roles on omitted pair_create roles and when only executor is named, and surfaces inOpenPair/poolRole', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const execCfg = {
      capabilityId: 'supervision-exec-v1:transport:agy-sdk:google:gemini-4-hydrogen-high',
      agentType: 'agy-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'google',
      model: 'gemini-4-hydrogen-high',
      role: 'executor' as const,
    };
    const audCfg = {
      capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6.2-sol',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'openai',
      model: 'gpt-6.2-sol',
      role: 'auditor' as const,
    };
    const snapshot = normalizeSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [execCfg, audCfg], controls: { leaseMs: 1_800_000, maxSpawned: 2, changeBudget: 200, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
        economyTaskPool: { configs: [], controls: { leaseMs: 900_000, maxSpawned: 2, changeBudget: 40, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
      },
    });
    const brain: SessionRecord = {
      ...session(BRAIN, 'brain'),
      transportConfig: { supervision: snapshot },
    };
    const execA: SessionRecord = {
      ...session('deck_sub_pool_exec_a', 'w1'), parentSession: BRAIN, agentType: 'agy-sdk', runtimeType: 'transport', activeModel: 'gemini-4-hydrogen-high', agyNativeSessionState: 'unstarted',
    };
    const execB: SessionRecord = {
      ...session('deck_sub_pool_exec_b', 'w2'), parentSession: BRAIN, agentType: 'agy-sdk', runtimeType: 'transport', activeModel: 'gemini-4-hydrogen-high', agyNativeSessionState: 'unstarted',
    };
    const audPool: SessionRecord = {
      ...session('deck_sub_pool_aud', 'w3'), parentSession: BRAIN, agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-6.2-sol',
    };
    const outside: SessionRecord = {
      ...session('deck_sub_outside_astra', 'w4'), parentSession: BRAIN, agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-6.2-astra',
    };
    const all = [brain, execA, execB, audPool, outside];
    all.forEach(upsertSession);
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    setPairSessionCreationDepsForTests({ maxPerProject: 0 });
    let runQueueSpy = vi.spyOn(taskPairAutomation, 'runQueue').mockResolvedValue(undefined);
    try {
      const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => all } });
      const createdAuto = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Pool auto selection', brief: '# auto\n- [ ][ ] 1. Verify auto selection', idempotencyKey: 'pool-auto-1',
      });
      expect(createdAuto).toMatchObject({ status: 'ok', state: 'working' });
      const autoPair = getTaskPairStore().getPair(PROJECT, String(createdAuto.taskId))?.state;
      expect([execA.name, execB.name]).toContain(autoPair?.executor);
      expect(autoPair?.auditor).toBe(audPool.name);

      const listed = await handlers[MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS]({}) as {
        status: string;
        items: Array<{ sessionName: string; inOpenPair?: boolean; poolRole?: string | null; poolRoles?: Record<string, string> }>;
      };
      expect(listed.status).toBe('ok');
      const byName = new Map(listed.items.map((item) => [item.sessionName, item]));
      expect(byName.get(autoPair!.executor!)).toMatchObject({ inOpenPair: true, poolRole: 'executor', poolRoles: { primary: 'executor' } });
      expect(byName.get(audPool.name)).toMatchObject({ inOpenPair: true, poolRole: 'auditor', poolRoles: { primary: 'auditor' } });
      expect(byName.get(outside.name)).toMatchObject({ inOpenPair: false, poolRole: null });

      // Free the auditor by closing the first pair, then name only executor so pool still supplies the auditor.
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(createdAuto.taskId), action: 'done', force: true, idempotencyKey: 'close-auto-1' });
      const namedExecOmittedAud = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Pool auditor for named executor', brief: '# partial\n- [ ][ ] 1. Verify partial selection', executor: execB.name, idempotencyKey: 'pool-partial-1',
      });
      expect(namedExecOmittedAud).toMatchObject({ status: 'ok', state: 'working' });
      expect(getTaskPairStore().getPair(PROJECT, String(namedExecOmittedAud.taskId))?.state).toMatchObject({
        executor: execB.name,
        auditor: audPool.name,
      });
    } finally {
      runQueueSpy.mockRestore();
      setPairSessionCreationDepsForTests(undefined);
      setTaskPairDeliveryDepsForTests(undefined);
      all.forEach((record) => removeSession(record.name));
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('never steals or reuses idle sessions belonging to a paused/queued pair in pool picking, provisioning, or lease checks', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const execCfg = {
      capabilityId: 'supervision-exec-v1:transport:agy-sdk:google:gemini-4-hydrogen-high',
      agentType: 'agy-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'google',
      model: 'gemini-4-hydrogen-high',
      role: 'executor' as const,
    };
    const audCfg = {
      capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6.2-sol',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'openai',
      model: 'gpt-6.2-sol',
      role: 'auditor' as const,
    };
    const snapshot = normalizeSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [execCfg, audCfg], controls: { leaseMs: 1_800_000, maxSpawned: 4, changeBudget: 200, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
        economyTaskPool: { configs: [], controls: { leaseMs: 900_000, maxSpawned: 2, changeBudget: 40, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
      },
    });
    const brain: SessionRecord = {
      ...session(BRAIN, 'brain'),
      transportConfig: { supervision: snapshot },
    };
    const execHeld: SessionRecord = {
      ...session('deck_sub_q_exec_held', 'w1'), parentSession: BRAIN, agentType: 'agy-sdk', runtimeType: 'transport', activeModel: 'gemini-4-hydrogen-high', agyNativeSessionState: 'unstarted',
    };
    const audHeld: SessionRecord = {
      ...session('deck_sub_q_aud_held', 'w2'), parentSession: BRAIN, agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-6.2-sol',
    };
    const execFree: SessionRecord = {
      ...session('deck_sub_q_exec_free', 'w3'), parentSession: BRAIN, agentType: 'agy-sdk', runtimeType: 'transport', activeModel: 'gemini-4-hydrogen-high', agyNativeSessionState: 'unstarted',
    };
    const all = [brain, execHeld, audHeld, execFree];
    all.forEach(upsertSession);
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    setPairSessionCreationDepsForTests({ maxPerProject: 0 });
    let runQueueSpy = vi.spyOn(taskPairAutomation, 'runQueue').mockResolvedValue(undefined);
    try {
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        taskId: 'tsk_paused_queued_holder',
        brain: BRAIN,
        executor: execHeld.name,
        auditor: audHeld.name,
        title: 'Paused queued holder',
        brief: '# hold',
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        createdAt: 10,
        updatedAt: 20,
        scheduling: { epoch: 1, manual: true, dependsOn: [], since: 20, writer: BRAIN },
        workspaceKind: 'none',
      });

      // Slot predicate stays false for queued pairs, while open-pair lease & candidate checks protect both reserved sessions.
      expect(getTaskPairStore().isParticipantOfOpenPair(execHeld.name)).toBe(false);
      await expect(defaultHasActiveSupervisionLease(execHeld.name)).resolves.toBe(true);
      await expect(defaultHasActiveSupervisionLease(audHeld.name)).resolves.toBe(true);

      const execCandidates = listTaskPairCandidates({
        brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN]), exceptTaskId: 'tsk_other',
      });
      expect(execCandidates.map((s) => s.name)).toEqual([execFree.name]);
      const ownCandidates = listTaskPairCandidates({
        brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN]), exceptTaskId: 'tsk_paused_queued_holder',
      });
      expect(ownCandidates.map((s) => s.name).sort()).toEqual([execFree.name, execHeld.name].sort());

      const reusedProvision = await provisionSupervisionTarget({
        parentSessionName: BRAIN,
        pool: 'primary',
        requestedCapabilityId: execCfg.capabilityId,
        idempotencyKey: 'prov-should-not-reuse-held',
        pairTaskId: 'tsk_other',
      }, {
        listSessions: () => [brain, execHeld, audHeld],
        getSession: (name) => [brain, execHeld, audHeld].find((s) => s.name === name),
        startSubSession: async () => { throw new Error('stop_before_spawn'); },
      });
      expect(reusedProvision).toMatchObject({ ok: false, reason: 'launch_failed' });

      const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => all } });
      // Auto pair_create omitting both roles MUST stay queued (never steal execHeld or audHeld; no free auditor exists yet).
      const autoBoth = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Independent auto pair', brief: '# auto\n- [ ][ ] 1. Verify isolation', workspace: 'none', idempotencyKey: 'q-auto-both',
      });
      expect(autoBoth).toMatchObject({ status: 'ok', state: 'queued' });
      const autoBothState = getTaskPairStore().getPair(PROJECT, String(autoBoth.taskId))?.state;
      expect([autoBothState?.executor, autoBothState?.auditor].filter((name) => name === execHeld.name || name === audHeld.name)).toEqual([]);
      expect(autoBothState?.status).toBe('queued');

      // Partial pair_create naming execFree and omitting auditor stays queued without stealing audHeld.
      const partialNoSteal = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Partial pair must not steal queued auditor', brief: '# partial-2\n- [ ][ ] 1. Verify no steal', executor: execFree.name, workspace: 'none', idempotencyKey: 'q-partial-2',
      });
      expect(partialNoSteal).toMatchObject({ status: 'ok', state: 'queued' });
      const partialState = getTaskPairStore().getPair(PROJECT, String(partialNoSteal.taskId))?.state;
      expect(partialState).toMatchObject({ executor: execFree.name });
      expect(partialState?.auditor).toBeUndefined();

      // With execFree now owned by queued partialNoSteal, a second pair naming execFree is rejected as concurrent open-pair reuse.
      const reuseQueued = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Reuse queued execFree', brief: '# dup\n- [ ][ ] 1. Verify queued reuse rejection', executor: execFree.name, workspace: 'none', idempotencyKey: 'q-reuse-free',
      });
      expect(reuseQueued).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

      // Cancel pending autoBoth/partialNoSteal, add a free auditor audFree, and verify auto pair_create picks ONLY [execFree, audFree].
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(autoBoth.taskId), action: 'cancel', idempotencyKey: 'cancel-both' });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(partialNoSteal.taskId), action: 'cancel', idempotencyKey: 'cancel-partial' });
      const audFree: SessionRecord = {
        ...session('deck_sub_q_aud_free', 'w4'), parentSession: BRAIN, agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-6.2-sol',
      };
      upsertSession(audFree);
      all.push(audFree);
      const autoWithFreeAud = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Auto pair with free pool sessions', brief: '# auto-free\n- [ ][ ] 1. Verify free pool pick', workspace: 'none', idempotencyKey: 'q-auto-free',
      });
      expect(autoWithFreeAud).toMatchObject({ status: 'ok', state: 'working' });
      expect(getTaskPairStore().getPair(PROJECT, String(autoWithFreeAud.taskId))?.state).toMatchObject({
        executor: execFree.name,
        auditor: audFree.name,
      });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(autoWithFreeAud.taskId), action: 'done', force: true, idempotencyKey: 'close-auto-free' });
      removeSession(execFree.name);
      removeSession(audFree.name);

      // Downstream dependsOn pair MAY reference the holder's participants.
      const dependent = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Dependent downstream', brief: '# dep\n- [ ][ ] 1. Verify dependsOn', executor: execHeld.name, auditor: audHeld.name,
        dependsOn: ['tsk_paused_queued_holder'], workspace: 'none', idempotencyKey: 'q-dep',
      });
      expect(dependent).toMatchObject({ status: 'ok', state: 'queued' });

      // Resuming the paused queued holder itself immediately resumes and dispatches with its own reserved participants.
      runQueueSpy.mockRestore();
      const resumed = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESUME]({ taskId: 'tsk_paused_queued_holder' });
      expect(resumed).toMatchObject({ status: 'ok', state: 'working' });
      expect(getTaskPairStore().getPair(PROJECT, 'tsk_paused_queued_holder')?.state).toMatchObject({
        status: 'working',
        executor: execHeld.name,
        auditor: audHeld.name,
      });

      // Closing holder leaves dependent in queued holding execHeld/audHeld, so another auto pair still stays queued without stealing them.
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'tsk_paused_queued_holder', action: 'done', force: true, idempotencyKey: 'close-holder' });
      runQueueSpy = vi.spyOn(taskPairAutomation, 'runQueue').mockResolvedValue(undefined);
      const whileDepQueued = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Fresh pair while dependent queued', brief: '# dep-holds\n- [ ][ ] 1. Verify held by dep', workspace: 'none', idempotencyKey: 'q-while-dep',
      });
      runQueueSpy.mockRestore();
      expect(whileDepQueued).toMatchObject({ status: 'ok', state: 'queued' });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(whileDepQueued.taskId), action: 'cancel', idempotencyKey: 'cancel-while-dep' });

      // Closing dependent frees both participants, so a fresh auto pair_create starts working with [execHeld, audHeld].
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(dependent.taskId), action: 'cancel', idempotencyKey: 'close-dep' });
      const afterClose = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Fresh pair after holder close', brief: '# free\n- [ ][ ] 1. Verify reuse after close', workspace: 'none', idempotencyKey: 'q-after-close',
      });
      expect(afterClose).toMatchObject({ status: 'ok', state: 'working' });
      expect(getTaskPairStore().getPair(PROJECT, String(afterClose.taskId))?.state).toMatchObject({
        executor: execHeld.name,
        auditor: audHeld.name,
      });
    } finally {
      runQueueSpy.mockRestore();
      setPairSessionCreationDepsForTests(undefined);
      setTaskPairDeliveryDepsForTests(undefined);
      all.forEach((record) => removeSession(record.name));
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('allows an upstream pair to auto-pick omitted auditor or executor reserved by its waiting downstream dependsOn pair, without masking unrelated holders', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const execCfg = {
      capabilityId: 'supervision-exec-v1:transport:agy-sdk:google:gemini-4-hydrogen-high',
      agentType: 'agy-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'google',
      model: 'gemini-4-hydrogen-high',
      role: 'executor' as const,
    };
    const audCfg = {
      capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6.2-sol',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'openai',
      model: 'gpt-6.2-sol',
      role: 'auditor' as const,
    };
    const snapshot = normalizeSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [execCfg, audCfg], controls: { leaseMs: 1_800_000, maxSpawned: 2, changeBudget: 200, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
        economyTaskPool: { configs: [], controls: { leaseMs: 900_000, maxSpawned: 2, changeBudget: 40, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
      },
    });
    const brain: SessionRecord = {
      ...session(BRAIN, 'brain'),
      transportConfig: { supervision: snapshot },
    };
    const execS: SessionRecord = {
      ...session('deck_sub_dep_exec', 'w1'), parentSession: BRAIN, agentType: 'agy-sdk', runtimeType: 'transport', activeModel: 'gemini-4-hydrogen-high', agyNativeSessionState: 'unstarted',
    };
    const audS: SessionRecord = {
      ...session('deck_sub_dep_aud', 'w2'), parentSession: BRAIN, agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-6.2-sol',
    };
    const all = [brain, execS, audS];
    all.forEach(upsertSession);
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    const automation = new TaskPairAutomation({
      isBusy: () => false,
      isLimited: () => false,
      pickCandidate: (input) => listTaskPairCandidates(input)[0]?.name,
      provision: async () => undefined,
      poolOf: () => 'primary',
      importLegacy: () => undefined,
    });
    taskPairService.setScheduler(automation);
    try {
      const store = getTaskPairStore();
      // Case 1: upstream U has executor=execS & omitted auditor; downstream D waits on U with executor=execS & auditor=audS.
      putTaskPairFixture(store, PROJECT, {
        taskId: 'tsk_dep_up_1',
        brain: BRAIN,
        executor: execS.name,
        title: 'Upstream omitted auditor',
        brief: '# up 1',
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        createdAt: 10,
        updatedAt: 10,
        workspaceKind: 'none',
      });
      putTaskPairFixture(store, PROJECT, {
        taskId: 'tsk_dep_down_1',
        brain: BRAIN,
        executor: execS.name,
        auditor: audS.name,
        title: 'Downstream reserving auditor',
        brief: '# down 1',
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        createdAt: 20,
        updatedAt: 20,
        scheduling: { epoch: 1, manual: false, dependsOn: ['tsk_dep_up_1'], since: 20, writer: BRAIN },
        workspaceKind: 'none',
      });

      await automation.runQueue(PROJECT, BRAIN);
      await taskPairService.waitForIdle();
      expect(store.getPair(PROJECT, 'tsk_dep_up_1')?.state).toMatchObject({
        status: 'working',
        executor: execS.name,
        auditor: audS.name,
      });
      expect(store.getPair(PROJECT, 'tsk_dep_down_1')?.state.status).toBe('queued');

      // Closing upstream U unlocks downstream D in order with the same dedicated participants.
      const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => all } });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'tsk_dep_up_1', action: 'done', force: true, idempotencyKey: 'close-dep-up-1' });
      await automation.reconcileSuspensions();
      await automation.runQueue(PROJECT, BRAIN);
      await taskPairService.waitForIdle();
      expect(store.getPair(PROJECT, 'tsk_dep_down_1')?.state).toMatchObject({
        status: 'working',
        executor: execS.name,
        auditor: audS.name,
      });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'tsk_dep_down_1', action: 'done', force: true, idempotencyKey: 'close-dep-down-1' });

      // Case 2: upstream U2 has omitted executor & named auditor=audS; downstream D2 waits on U2 reserving execS+audS;
      // while independent paused-queued H_other ALSO holds execS, the exempted D2 must NOT mask H_other.
      putTaskPairFixture(store, PROJECT, {
        taskId: 'tsk_dep_up_2',
        brain: BRAIN,
        auditor: audS.name,
        title: 'Upstream omitted executor',
        brief: '# up 2',
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        createdAt: 30,
        updatedAt: 30,
        workspaceKind: 'none',
      });
      putTaskPairFixture(store, PROJECT, {
        taskId: 'tsk_dep_down_2',
        brain: BRAIN,
        executor: execS.name,
        auditor: audS.name,
        title: 'Downstream 2',
        brief: '# down 2',
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        createdAt: 40,
        updatedAt: 40,
        scheduling: { epoch: 1, manual: false, dependsOn: ['tsk_dep_up_2'], since: 40, writer: BRAIN },
        workspaceKind: 'none',
      });
      putTaskPairFixture(store, PROJECT, {
        taskId: 'tsk_independent_holder',
        brain: BRAIN,
        executor: execS.name,
        title: 'Independent paused holder',
        brief: '# indep',
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        createdAt: 50,
        updatedAt: 50,
        scheduling: { epoch: 1, manual: true, dependsOn: [], since: 50, writer: BRAIN },
        workspaceKind: 'none',
      });

      // Because H_other independently holds execS, U2 must NOT pick execS even though D2 was exempted.
      expect(listTaskPairCandidates({
        brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN, audS.name]), exceptTaskId: 'tsk_dep_up_2',
      })).toEqual([]);
      await automation.runQueue(PROJECT, BRAIN);
      await taskPairService.waitForIdle();
      expect(store.getPair(PROJECT, 'tsk_dep_up_2')?.state.status).toBe('queued');

      // Cancelling the unrelated holder (while D2 STILL waits on U2) immediately lets U2 acquire execS and start!
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'tsk_independent_holder', action: 'cancel', idempotencyKey: 'cancel-indep' });
      await automation.runQueue(PROJECT, BRAIN);
      await taskPairService.waitForIdle();
      expect(store.getPair(PROJECT, 'tsk_dep_up_2')?.state).toMatchObject({
        status: 'working',
        executor: execS.name,
        auditor: audS.name,
      });
      expect(store.getPair(PROJECT, 'tsk_dep_down_2')?.state.status).toBe('queued');
    } finally {
      await taskPairService.waitForIdle();
      taskPairService.setScheduler(undefined);
      setTaskPairDeliveryDepsForTests(undefined);
      all.forEach((record) => removeSession(record.name));
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('requires at least one unchecked non-empty dual-box "- [ ][ ]" line on audited pair_create without side effects, while preserving auditor="none" and legacy replays', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'imcodes-pair-gate-')));
    const gitProject = join(base, 'repo');
    const worktreesRoot = join(base, 'worktrees');
    const worksRoot = join(base, 'works');
    execFileSync('git', ['init', '-q', gitProject]);
    execFileSync('git', ['-C', gitProject, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', gitProject, 'config', 'user.name', 'Test']);
    writeFileSync(join(gitProject, 'README.md'), 'hello\n');
    execFileSync('git', ['-C', gitProject, 'add', '-A']);
    execFileSync('git', ['-C', gitProject, 'commit', '-qm', 'base']);

    const gateCaller: McpRuntimeCaller = {
      ...caller,
      projectRoot: gitProject,
    };
    const brain: SessionRecord = {
      ...session(BRAIN, 'brain'),
      agentType: 'claude-code-sdk',
      activeModel: 'opus[1M]',
      projectDir: gitProject,
    };
    const exec: SessionRecord = { ...session(EXEC, 'w1'), parentSession: BRAIN, agentType: 'claude-code-sdk', activeModel: 'sonnet', projectDir: gitProject };
    const aud: SessionRecord = { ...session(AUD, 'w2'), parentSession: BRAIN, agentType: 'claude-code-sdk', activeModel: 'sonnet', projectDir: gitProject };
    upsertSession(brain); upsertSession(exec); upsertSession(aud);

    let spawnAttempts = 0;
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    setTaskPairWorkspaceDepsForTests({ env: { ...process.env, IMCODES_WORKTREES_ROOT: worktreesRoot, IMCODES_WORKS_ROOT: worksRoot } });
    setPairSessionCreationDepsForTests({
      createSession: async () => {
        spawnAttempts += 1;
        return { ok: true, sessionName: `deck_sub_unexpected_${spawnAttempts}` };
      },
    });
    try {
      const handlers = createMemoryMcpToolHandlers(gateCaller, { sendDeps: { listSessions: () => [brain, exec, aud] } });
      const badBriefs: Array<[string, string]> = [
        ['no checklist', '## Goal\nShort 2-sentence brief without checklist.'],
        ['single box only', '## Acceptance\n- [ ] 1. Single box item'],
        ['fenced backtick only', '## Example\n```md\n- [ ][ ] 1. Example inside fence\n```'],
        ['nested 4-backtick fence with 3-backtick inner', '````markdown\n```\n- [ ][ ] only code example\n```\n````'],
        ['3-backtick fence with ```js info line', '```md\n```js\n- [ ][ ] 1. Inside code fence\n```'],
        ['fenced tilde only', '## Example\n~~~\n- [ ][ ] 1. Example inside tilde fence\n~~~'],
        ['nested 4-tilde fence with 3-tilde inner', '~~~~\r\n~~~\r\n- [ ][ ] 1. Tilde nested example\r\n~~~\r\n~~~~'],
        ['unclosed fence', '```md\n- [ ][ ] 1. Never closed'],
        ['blank dual box', '## Acceptance\n- [ ][ ]   '],
        ['pre-checked both', '## Acceptance\n- [x][x] 1. Already checked'],
        ['pre-checked implemented', '## Acceptance\n- [x][ ] 1. Half checked'],
        ['pre-checked audited', '## Acceptance\n- [ ][x] 1. Half audited'],
      ];

      for (const [label, badBrief] of badBriefs) {
        const resExplicit = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
          title: `Reject ${label}`, brief: badBrief, executor: EXEC, auditor: AUD, workspace: 'worktree', idempotencyKey: `gate-exp-${label}`,
        });
        expect(resExplicit, label).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
      }

      // Omitted auditor (auto-pick / auto-create) and createAuditor are also audited and rejected without side effects.
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Reject omitted auditor', brief: 'No checklist', executor: EXEC, workspace: 'worktree', idempotencyKey: 'gate-omit-aud',
      })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Reject createAuditor', brief: '- [ ] single box', executor: EXEC, createAuditor: { model: 'sonnet' }, workspace: 'worktree', idempotencyKey: 'gate-create-aud',
      })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

      // Explicit non-'none' auditor combined with auditorModel='none' still resolves to an audited pair and MUST fail without checklist.
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Reject explicit auditor + none model without checklist', brief: 'No checklist', executor: EXEC, auditor: AUD, auditorModel: 'none', workspace: 'worktree', idempotencyKey: 'gate-explicit-aud-none-model',
      })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

      expect(spawnAttempts).toBe(0);
      expect(getTaskPairStore().listActivePairs()).toHaveLength(0);
      expect(existsSync(worktreesRoot)).toBe(false);

      // Valid audited pair (including CRLF + nested fence followed by real acceptance item) succeeds cleanly.
      const okAudited = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Accept valid CRLF checklist after nested fence',
        brief: '## Goal\r\nFix gate\r\n\r\n````markdown\r\n```\r\n- [ ][ ] example\r\n```\r\n````\r\n\r\n## Acceptance\r\n- [ ][ ] 1. Verify gate passes\r\n',
        executor: EXEC, auditor: AUD, workspace: 'none', idempotencyKey: 'gate-ok-crlf',
      });
      expect(okAudited).toMatchObject({ status: 'ok', state: 'working' });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(okAudited.taskId), action: 'done', force: true, idempotencyKey: 'close-gate-ok' });

      // Explicit non-'none' auditor + auditorModel='none' WITH valid checklist keeps explicit auditor priority and succeeds.
      const okExplicitAudWithNoneModel = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Keep explicit auditor priority when valid checklist is provided',
        brief: '## Acceptance\n- [ ][ ] 1. Verify explicit auditor preserved',
        executor: EXEC, auditor: AUD, auditorModel: 'none', workspace: 'none', idempotencyKey: 'gate-ok-explicit-aud-none-model',
      });
      expect(okExplicitAudWithNoneModel).toMatchObject({ status: 'ok', state: 'working' });
      expect(getTaskPairStore().getPair(PROJECT, String(okExplicitAudWithNoneModel.taskId))?.state.auditor).toBe(AUD);
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(okExplicitAudWithNoneModel.taskId), action: 'done', force: true, idempotencyKey: 'close-gate-ok-exp-aud' });

      // Unaudited pair_create (auditor='none' and auditorModel='none') succeeds without checklist.
      const okNoneAuditor = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Unaudited none auditor', brief: 'Quick edit without checklist.', executor: EXEC, auditor: 'none', workspace: 'none', idempotencyKey: 'gate-none-aud',
      });
      expect(okNoneAuditor).toMatchObject({ status: 'ok', state: 'working' });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(okNoneAuditor.taskId), action: 'done', force: true, idempotencyKey: 'close-gate-none-aud' });

      const okNoneModel = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Unaudited none auditorModel', brief: 'Quick edit without checklist.', executor: EXEC, auditorModel: 'none', workspace: 'none', idempotencyKey: 'gate-none-model',
      });
      expect(okNoneModel).toMatchObject({ status: 'ok' });
      await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(okNoneModel.taskId), action: 'done', force: true, idempotencyKey: 'close-gate-none-model' });

      // Legacy persisted pair replay without checklist stays idempotent instead of being blocked by the new gate.
      const legacyId = 'tsk_legacy_no_checklist';
      const legacyKey = 'legacy-replay-key';
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(legacyId, 'working'), brief: 'Legacy brief with no checklist' });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-create:${PROJECT}:${legacyKey}`,
        project: PROJECT, taskId: legacyId, writer: BRAIN, role: 'brain', verb: 'PAIR_CREATE', attrs: {}, effect: 'created', unusual: false, source: 'mcp', at: 15,
      });
      const replay = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        taskId: legacyId, title: 'Legacy', brief: 'Legacy brief with no checklist', executor: EXEC, auditor: AUD, idempotencyKey: legacyKey,
      });
      expect(replay).toMatchObject({ status: 'ok', taskId: legacyId, idempotentReplay: true, state: 'working' });
    } finally {
      setPairSessionCreationDepsForTests(undefined);
      setTaskPairWorkspaceDepsForTests(undefined);
      setTaskPairDeliveryDepsForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
      rmSync(base, { recursive: true, force: true });
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('clears pause note on pair_resume and settles resumePending immediately on active-executor pair_task_check', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const execBusy = session(EXEC, 'w1', 'running');
    const brainSess = session(BRAIN, 'brain', 'idle');
    const audSess = session(AUD, 'w2', 'idle');
    for (const s of [brainSess, execBusy, audSess]) upsertSession(s);
    const all = [brainSess, execBusy, audSess];
    try {
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair('tsk_mcp_check_settle', 'working'),
        brief: '## Acceptance\n- [ ][ ] 1. Item one',
      });
      const brainHandlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => all } });
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE]({
        taskId: 'tsk_mcp_check_settle', mode: 'manual', note: '暂停以重写brief',
      });
      expect(getTaskPairStore().getPair(PROJECT, 'tsk_mcp_check_settle')?.state.scheduling?.note).toBe('暂停以重写brief');

      const resumed = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESUME]({ taskId: 'tsk_mcp_check_settle' });
      expect(resumed).toMatchObject({ status: 'ok', state: 'working' });
      expect(getTaskPairStore().getPair(PROJECT, 'tsk_mcp_check_settle')?.state.scheduling).toMatchObject({
        manual: false, resumePending: true,
      });
      expect(getTaskPairStore().getPair(PROJECT, 'tsk_mcp_check_settle')?.state.scheduling?.note).toBeUndefined();

      const execHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC }, { sendDeps: { listSessions: () => all } });
      await execHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK]({
        taskId: 'tsk_mcp_check_settle', items: [1], box: 'implemented', checked: true,
      });
      const afterCheck = getTaskPairStore().getPair(PROJECT, 'tsk_mcp_check_settle')?.state;
      expect(afterCheck?.scheduling?.resumePending).toBe(false);
      expect(afterCheck?.scheduling?.resumedAt).toBeTypeOf('number');
    } finally {
      setTaskPairStoreForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('lets Brain pair_close(action=done) without force on a passed audited pair, returns inline MCP rejection without policy-rejection chat spam, and does not block on workspace hygiene', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'imcodes-pair-close-fast-')));
    const gitProject = join(baseDir, 'repo');
    const worktreeDir = join(baseDir, 'wt-passed');
    execFileSync('git', ['init', '-q', gitProject]);
    execFileSync('git', ['-C', gitProject, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', gitProject, 'config', 'user.name', 'Test']);
    writeFileSync(join(gitProject, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(gitProject, 'README.md'), 'hello\n');
    execFileSync('git', ['-C', gitProject, 'add', '-A']);
    execFileSync('git', ['-C', gitProject, 'commit', '-qm', 'base']);
    execFileSync('git', ['-C', gitProject, 'worktree', 'add', '-q', '--detach', worktreeDir]);
    mkdirSync(join(worktreeDir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(worktreeDir, 'node_modules', 'pkg', 'index.js'), 'x\n');

    const brainSess = session(BRAIN, 'brain', 'idle');
    const execSess = session(EXEC, 'w1', 'idle');
    const audSess = session(AUD, 'w2', 'idle');
    for (const s of [brainSess, execSess, audSess]) upsertSession(s);
    const delivered: Array<{ target: string; id: string; text: string }> = [];
    setTaskPairDeliveryDepsForTests({
      send: async (target, text, id) => {
        delivered.push({ target, id, text });
      },
    });
    let releaseStrip!: () => void;
    const stripGate = new Promise<void>((resolve) => { releaseStrip = resolve; });
    let removeStarted = false;
    setTaskPairHygieneDepsForTests({
      worktreesRoot: baseDir,
      remove: async (target) => {
        removeStarted = true;
        await stripGate;
        await removeTree(target);
      },
    });

    try {
      const handlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [brainSess, execSess, audSess] },
      });

      // 1. Rejected MCP calls return exact state-machine reason inline and never send policy-rejection chat messages to caller.
      putTaskPairFixture(getTaskPairStore(), PROJECT, pair('tsk_unpassed_close', 'in_audit'));
      const unpassedClose = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: 'tsk_unpassed_close',
        action: 'done',
      });
      expect(unpassedClose).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        message: expect.stringContaining('DONE cannot close or advance an audited pair'),
      });
      const unpassedNextRound = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({
        taskId: 'tsk_unpassed_close',
      });
      expect(unpassedNextRound).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        message: expect.stringContaining('NEXT_ROUND applies only to a passed pair'),
      });
      await taskPairService.waitForIdle();
      expect(delivered.filter((entry) => entry.target === BRAIN && entry.id.includes(':policy-rejection:'))).toEqual([]);

      // Executor inline premature DONE marker (source='marker') still sends policy-rejection chat notice.
      const markerTransition = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'DONE', knownVerb: 'DONE', taskId: 'tsk_unpassed_close', attrs: {} },
        source: 'marker',
        eventId: 'exec-inline-premature-done',
      });
      expect(markerTransition).toMatchObject({ effect: 'recorded', unusual: true });
      await taskPairService.waitForIdle();
      expect(delivered.filter((entry) => entry.target === EXEC && entry.id.includes(':policy-rejection:'))).toHaveLength(1);

      // 2. Passed audited pair closes cleanly without force=true/accept=true, without unaudited flag, and returns before slow workspace strip finishes.
      const closePayloads: Array<Record<string, unknown>> = [];
      const offTimeline = timelineEmitter.on((event) => {
        if (event.type === TASK_PAIR_TIMELINE_EVENT && event.payload && typeof event.payload === 'object') {
          closePayloads.push(event.payload as Record<string, unknown>);
        }
      });
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair('tsk_passed_close_fast', 'passed'),
        brief: '- [x][x] done 1\n- [x][ ] missing audit 2',
        material: { path: worktreeDir, head: 'abcdef1', at: 25 },
        passRound: 1,
        workspace: { kind: 'worktree', path: worktreeDir, status: 'active', createdAt: 10 },
      });
      const briefUpdated = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE]({
        taskId: 'tsk_passed_close_fast',
        markdown: '- [x][x] done 1\n- [x][ ] missing audit 2\n- [ ][ ] missing both 3',
      });
      expect(briefUpdated).toMatchObject({
        status: 'passed',
        markdown: '- [x][x] done 1\n- [x][ ] missing audit 2\n- [ ][ ] missing both 3',
      });
      const closed = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: 'tsk_passed_close_fast',
        action: 'done',
      });
      offTimeline();
      expect(closed).toMatchObject({
        status: 'ok',
        taskId: 'tsk_passed_close_fast',
        state: 'done',
        effect: 'status',
      });
      const afterClose = getTaskPairStore().getPair(PROJECT, 'tsk_passed_close_fast')?.state;
      expect(afterClose?.flags).not.toContain('unaudited');
      expect(afterClose?.brief).toBe('- [x][x] done 1\n- [x][x] missing audit 2\n- [x][x] missing both 3');
      const briefPayload = closePayloads.find((p) => p.taskId === 'tsk_passed_close_fast' && p.verb === 'BRIEF_UPDATED');
      expect(briefPayload?.checklist).toEqual({ total: 3, implemented: 2, audited: 1 });
      const closePayload = [...closePayloads].reverse().find((p) => p.taskId === 'tsk_passed_close_fast' && p.verb === 'DONE');
      expect(closePayload?.checklist).toEqual({ total: 3, implemented: 3, audited: 3 });
      expect(afterClose?.workspace?.status).toBe('ended');
      // node_modules strip is still gated in background (did not block pair_close).
      expect(afterClose?.workspace?.strippedAt).toBeUndefined();
      expect(existsSync(join(worktreeDir, 'node_modules'))).toBe(true);

      // Release background strip and confirm waitForIdle() still drains workspace hygiene cleanly.
      releaseStrip();
      await taskPairService.waitForIdle();
      expect(removeStarted).toBe(true);
      const afterDrain = getTaskPairStore().getPair(PROJECT, 'tsk_passed_close_fast')?.state;
      expect(afterDrain?.workspace?.strippedAt).toBeTypeOf('number');
      expect(existsSync(join(worktreeDir, 'node_modules'))).toBe(false);
    } finally {
      releaseStrip?.();
      await taskPairService.waitForIdle();
      setTaskPairHygieneDepsForTests(undefined);
      setTaskPairDeliveryDepsForTests(undefined);
      setTaskPairStoreForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
      rmSync(baseDir, { recursive: true, force: true });
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('auditor-only pair_reassign in_audit delivers brief + material, updates turnCwd focus, respects idempotency, auditor=none, and queued pairs', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const baseDir = mkdtempSync(join(tmpdir(), 'imcodes-pair-mcp-aud-reassign-'));
    const worktreeDir = join(baseDir, 'worktree');
    const staleWorktreeDir = join(baseDir, 'stale-worktree');
    mkdirSync(worktreeDir, { recursive: true });
    mkdirSync(staleWorktreeDir, { recursive: true });
    const newAud = 'deck_sub_pair_mcp_aud2';
    const delivered: Array<{ target: string; text: string; id: string }> = [];
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({
      send: async (target, text, id) => { delivered.push({ target, text, id }); },
    });
    resetTaskPairFocusForTests();
    upsertSession(session(BRAIN, 'brain'));
    upsertSession(session(EXEC, 'w1'));
    upsertSession(session(AUD, 'w2'));
    upsertSession(session(newAud, 'w3'));

    try {
      const head = '1111111111111111111111111111111111111111';
      const base = '2222222222222222222222222222222222222222';
      // Give newAud a stale focus from a prior completed task and register another pair whose worktree differs.
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair('tsk_prev_open', 'done'),
        executor: 'deck_sub_other_exec',
        auditor: newAud,
        workspace: { kind: 'worktree', path: staleWorktreeDir, status: 'ended', createdAt: 5, endedAt: 9 },
      });
      noteTaskPairFocus(newAud, 'tsk_prev_open');
      noteTaskPairFocus(AUD, 'tsk_aud_reassign');

      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair('tsk_aud_reassign', 'in_audit'),
        brief: '- [ ][ ] 1. Audit exact commit in reassigned pair.',
        workspace: { kind: 'worktree', path: worktreeDir, base, status: 'active', createdAt: 10 },
        material: { worktree: worktreeDir, head, base, at: 20 },
      });

      const handlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(newAud, 'w3')] },
      });

      const res = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: 'tsk_aud_reassign',
        auditor: newAud,
        idempotencyKey: 'aud-reassign-1',
      });
      expect(res).toMatchObject({ status: 'ok', taskId: 'tsk_aud_reassign', state: 'in_audit', effect: 'reassigned_auditor', idempotentReplay: false });

      // Focus & turnCwd immediately point to the authoritative worktree, never stale focus.
      expect(taskPairFocusOf(newAud)).toBe('tsk_aud_reassign');
      expect(taskPairFocusOf(AUD)).toBeUndefined();
      expect(resolveTaskPairTurnCwd(newAud)).toEqual({ cwd: worktreeDir, taskId: 'tsk_aud_reassign', role: 'auditor' });

      // New auditor got brief + authoritative in_audit material; unchanged executor was not re-briefed.
      const newAudBrief = delivered.filter((d) => d.target === newAud && d.id.includes(':auditor-assigned:'));
      const newAudReq = delivered.filter((d) => d.target === newAud && d.id.includes(':audit-request:'));
      expect(newAudBrief).toHaveLength(1);
      expect(newAudBrief[0]!.text).toContain('Audit exact commit in reassigned pair.');
      expect(newAudReq).toHaveLength(1);
      expect(newAudReq[0]!.text).toContain(worktreeDir);
      expect(newAudReq[0]!.text).toContain(head);
      expect(newAudReq[0]!.text).toContain(base);
      expect(delivered.filter((d) => d.target === EXEC && d.id.includes(':pair-brief:'))).toHaveLength(0);
      expect(delivered.filter((d) => d.target === AUD && d.id.includes(':task-pair-reassigned:'))).toHaveLength(1);

      // Idempotent replay sends nothing new.
      delivered.length = 0;
      const replay = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: 'tsk_aud_reassign',
        auditor: newAud,
        idempotencyKey: 'aud-reassign-1',
      });
      expect(replay).toMatchObject({ status: 'ok', idempotentReplay: true });
      await taskPairService.waitForIdle();
      expect(delivered).toHaveLength(0);

      // Reassigning auditor="none" clears in_audit back to working and never messages/focuses "none".
      const noAud = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: 'tsk_aud_reassign',
        auditor: 'none',
        idempotencyKey: 'aud-reassign-none',
      });
      expect(noAud).toMatchObject({ status: 'ok', state: 'working', effect: 'reassigned_auditor' });
      expect(taskPairFocusOf('none')).toBeUndefined();
      expect(delivered.some((d) => d.target === 'none')).toBe(false);
      expect(delivered.filter((d) => d.target === newAud && d.id.includes(':task-pair-reassigned:'))).toHaveLength(1);
      expect(taskPairFocusOf(newAud)).toBeUndefined();

      // Queued pair auditor reassignment defers briefing until admission.
      delivered.length = 0;
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair('tsk_queued_aud', 'queued'),
        auditor: AUD,
      });
      const queuedRes = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: 'tsk_queued_aud',
        auditor: newAud,
        idempotencyKey: 'aud-reassign-queued',
      });
      expect(queuedRes).toMatchObject({ status: 'ok', state: 'queued', effect: 'reassigned_auditor' });
      expect(delivered.filter((d) => d.target === newAud)).toHaveLength(0);
      expect(taskPairFocusOf(newAud)).toBeUndefined();
    } finally {
      await taskPairService.waitForIdle();
      resetTaskPairFocusForTests();
      setTaskPairDeliveryDepsForTests(undefined);
      setTaskPairStoreForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD); removeSession(newAud);
      rmSync(baseDir, { recursive: true, force: true });
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('prevents cross-round default idempotency collisions for pair_verdict, pair_next_round, and pair_reassign while preserving same-round and explicit retries', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    const altExec = 'deck_sub_pair_mcp_exec_alt';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => {} });
    upsertSession(session(BRAIN, 'brain'));
    upsertSession(session(EXEC, 'w1'));
    upsertSession(session(AUD, 'w2'));
    upsertSession(session(altExec, 'w3'));
    const sessions = () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(altExec, 'w3')];
    const brainHandlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: sessions } });
    const auditorHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: AUD }, { sendDeps: { listSessions: sessions } });

    try {
      // 1. Worktree pair: same-round REWORK retry is idempotent, then next-round REWORK with identical counts/omitted idempotencyKey advances cleanly.
      const taskId = 'tsk_verdict_cross_round';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(taskId, 'in_audit'),
        round: 1,
        material: { worktree: '/tmp/wt-verdict', head: 'aaaa111', base: '0000111', at: 10 },
      });

      const r1Rework = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId, verdict: 'REWORK', blocking: 'P0', p0: 1, summary: 'round 1 rework',
      });
      expect(r1Rework).toMatchObject({ status: 'ok', state: 'rework', effect: 'verdict', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state.lastVerdict?.round).toBe(1);

      // Immediate retry in same round (status is now 'rework', not 'in_audit') must hit replay cleanly.
      const r1Retry = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId, verdict: 'REWORK', blocking: 'P0', p0: 1, summary: 'round 1 rework',
      });
      expect(r1Retry).toMatchObject({ status: 'ok', state: 'rework', idempotentReplay: true });
      expect(getTaskPairStore().listEvents(PROJECT, taskId).filter((event) => event.verb === 'REWORK')).toHaveLength(1);

      // Executor opens round 2 with new head; identical REWORK p0=1 without idempotencyKey MUST advance round 2 -> round 3 test as well.
      const ready2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId, attrs: { worktree: '/tmp/wt-verdict', head: 'bbbb222', base: '0000111' } },
        source: 'marker',
        eventId: 'evt-ready-2',
      });
      if (ready2.settled) await ready2.settled;
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state).toMatchObject({ status: 'in_audit', round: 2 });

      const r2Rework = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId, verdict: 'REWORK', blocking: 'P0', p0: 1, summary: 'round 2 rework',
      });
      expect(r2Rework).toMatchObject({ status: 'ok', state: 'rework', effect: 'verdict', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state.lastVerdict?.round).toBe(2);

      // Round 3 READY_FOR_AUDIT + identical REWORK p0=1 without idempotencyKey advances to round 3, then PASS + retry + NEXT_ROUND + retry + Delivery Round 2 PASS.
      const ready3 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId, attrs: { worktree: '/tmp/wt-verdict', head: 'cccc333', base: '0000111' } },
        source: 'marker',
        eventId: 'evt-ready-3',
      });
      if (ready3.settled) await ready3.settled;

      const r3Rework = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId, verdict: 'REWORK', blocking: 'P0', p0: 1, summary: 'round 3 rework',
      });
      expect(r3Rework).toMatchObject({ status: 'ok', state: 'rework', effect: 'verdict', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state.lastVerdict?.round).toBe(3);

      const ready4 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId, attrs: { worktree: '/tmp/wt-verdict', head: 'dddd444', base: '0000111' } },
        source: 'marker',
        eventId: 'evt-ready-4',
      });
      if (ready4.settled) await ready4.settled;

      const d1Pass = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId, verdict: 'PASS' });
      expect(d1Pass).toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict', idempotentReplay: false });
      const d1PassRetry = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId, verdict: 'PASS' });
      expect(d1PassRetry).toMatchObject({ status: 'ok', state: 'passed', idempotentReplay: true });

      // pair_next_round without idempotencyKey transitions cleanly AND immediate retry replays idempotently.
      const next1 = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId });
      expect(next1).toMatchObject({ status: 'ok', state: 'working', effect: 'next_round', idempotentReplay: false });
      const next1Retry = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId });
      expect(next1Retry).toMatchObject({ status: 'ok', state: 'working', idempotentReplay: true });

      // Delivery Round 2: READY_FOR_AUDIT -> PASS without idempotencyKey -> pair_next_round without idempotencyKey.
      const d2Ready = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId, attrs: { worktree: '/tmp/wt-verdict', head: 'eeee555' } },
        source: 'marker',
        eventId: 'evt-ready-d2',
      });
      if (d2Ready.settled) await d2Ready.settled;

      const d2Pass = await auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId, verdict: 'PASS' });
      expect(d2Pass).toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state).toMatchObject({ passRound: 5, deliveryRound: 2 });

      const next2 = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId });
      expect(next2).toMatchObject({ status: 'ok', state: 'working', effect: 'next_round', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, taskId)?.state.deliveryRound).toBe(3);
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId, action: 'done', force: true, idempotencyKey: 'close-cross-1' });

      // 2. workspace=none pair (material has report: true, no head/path): cross-round REWORK, PASS, and NEXT_ROUND retries work cleanly.
      const noneId = 'tsk_verdict_workspace_none';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(noneId, 'in_audit'),
        workspaceKind: 'none',
        round: 1,
        material: { report: true, at: 10 },
      });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: noneId, verdict: 'REWORK', blocking: 'P0', p0: 1,
      })).resolves.toMatchObject({ status: 'ok', state: 'rework', idempotentReplay: false });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: noneId, verdict: 'REWORK', blocking: 'P0', p0: 1,
      })).resolves.toMatchObject({ status: 'ok', state: 'rework', idempotentReplay: true });
      const noneReady2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: noneId, attrs: {} },
        source: 'marker',
        eventId: 'evt-none-ready-2',
      });
      if (noneReady2.settled) await noneReady2.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: noneId, verdict: 'REWORK', blocking: 'P0', p0: 1,
      })).resolves.toMatchObject({ status: 'ok', state: 'rework', effect: 'verdict', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, noneId)?.state.lastVerdict?.round).toBe(2);

      const noneReady3 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: noneId, attrs: {} },
        source: 'marker',
        eventId: 'evt-none-ready-3',
      });
      if (noneReady3.settled) await noneReady3.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId: noneId, verdict: 'PASS' })).resolves.toMatchObject({
        status: 'ok', state: 'passed', effect: 'verdict', idempotentReplay: false,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: noneId })).resolves.toMatchObject({
        status: 'ok', state: 'working', effect: 'next_round', idempotentReplay: false,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: noneId })).resolves.toMatchObject({
        status: 'ok', state: 'working', idempotentReplay: true,
      });
      const noneReady4 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: noneId, attrs: {} },
        source: 'marker',
        eventId: 'evt-none-ready-4',
      });
      if (noneReady4.settled) await noneReady4.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({ taskId: noneId, verdict: 'PASS' })).resolves.toMatchObject({
        status: 'ok', state: 'passed', effect: 'verdict', idempotentReplay: false,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({ taskId: noneId })).resolves.toMatchObject({
        status: 'ok', state: 'working', effect: 'next_round', idempotentReplay: false,
      });
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: noneId, action: 'done', force: true, idempotencyKey: 'close-cross-none' });

      // 3. pair_reassign without idempotencyKey replays in the same round, and toggling back across rounds does not collide.
      const reassignId = 'tsk_reassign_cross_round';
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair(reassignId, 'working'), round: 1 });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId: reassignId, executor: altExec })).resolves.toMatchObject({
        status: 'ok', effect: 'reassigned', idempotentReplay: false,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId: reassignId, executor: altExec })).resolves.toMatchObject({
        status: 'ok', idempotentReplay: true,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId: reassignId, executor: EXEC })).resolves.toMatchObject({
        status: 'ok', effect: 'reassigned', idempotentReplay: false,
      });
      const rReady = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: reassignId, attrs: {} },
        source: 'marker',
        eventId: 'evt-reassign-ready',
      });
      if (rReady.settled) await rReady.settled;
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({ taskId: reassignId, executor: altExec })).resolves.toMatchObject({
        status: 'ok', effect: 'reassigned', idempotentReplay: false,
      });
      expect(getTaskPairStore().getPair(PROJECT, reassignId)?.state.executor).toBe(altExec);
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: reassignId, action: 'done', force: true, idempotencyKey: 'close-cross-reassign' });

      // 4. Explicit idempotencyKey retains cross-round explicit replay behavior.
      const explicitId = 'tsk_explicit_key_verdict';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(explicitId, 'in_audit'),
        round: 1,
        material: { worktree: '/tmp/wt-explicit', head: '1111111', at: 10 },
      });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: explicitId, verdict: 'REWORK', blocking: 'P0', p0: 1, idempotencyKey: 'fixed-explicit-key',
      })).resolves.toMatchObject({ status: 'ok', state: 'rework', effect: 'verdict', idempotentReplay: false });
      const expReady2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: explicitId, attrs: { worktree: '/tmp/wt-explicit', head: '2222222' } },
        source: 'marker',
        eventId: 'evt-explicit-ready-2',
      });
      if (expReady2.settled) await expReady2.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: explicitId, verdict: 'REWORK', blocking: 'P0', p0: 1, idempotencyKey: 'fixed-explicit-key',
      })).resolves.toMatchObject({ status: 'ok', idempotentReplay: true });
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: explicitId, action: 'done', force: true, idempotencyKey: 'close-explicit' });

      // 5. Counterexample (P0 #1): rejected NEXT_ROUND after READY_FOR_AUDIT and rejected PAIR_CLOSE before PASS never consume canonical default keys.
      const rejectedPoisonId = 'tsk_rejected_poison_guard';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(rejectedPoisonId, 'in_audit'),
        round: 1,
        material: { worktree: '/tmp/wt-poison', head: '111aaaa', at: 10 },
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: rejectedPoisonId, action: 'done',
      })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: rejectedPoisonId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({
        taskId: rejectedPoisonId,
      })).resolves.toMatchObject({ status: 'ok', state: 'working', effect: 'next_round' });

      // Executor opens Delivery Round 2 READY_FOR_AUDIT; a late pair_next_round retry while in_audit is rejected WITHOUT poisoning Delivery Round 2->3.
      const poisonReady2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: rejectedPoisonId, attrs: { worktree: '/tmp/wt-poison', head: '222bbbb' } },
        source: 'marker',
        eventId: 'evt-poison-ready-2',
      });
      if (poisonReady2.settled) await poisonReady2.settled;
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({
        taskId: rejectedPoisonId,
      })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: rejectedPoisonId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({
        taskId: rejectedPoisonId,
      })).resolves.toMatchObject({ status: 'ok', state: 'working', effect: 'next_round', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, rejectedPoisonId)?.state.deliveryRound).toBe(3);

      // Same-attrs PAIR_CLOSE after Delivery Round 3 PASS closes cleanly instead of replaying the earlier pre-PASS rejection.
      const poisonReady3 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: rejectedPoisonId, attrs: { worktree: '/tmp/wt-poison', head: '333cccc' } },
        source: 'marker',
        eventId: 'evt-poison-ready-3',
      });
      if (poisonReady3.settled) await poisonReady3.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: rejectedPoisonId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: rejectedPoisonId, action: 'done',
      })).resolves.toMatchObject({ status: 'ok', state: 'done', effect: 'status', idempotentReplay: false });

      // 6. Counterexample (P0 #2): pre-upgrade legacy default keys replay within the same round, while never swallowing new rounds or cross-round toggles.
      const legacyPassId = 'tsk_legacy_pass_upgrade';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyPassId, 'passed'),
        round: 1,
        passRound: 1,
        material: { worktree: '/tmp/wt-legacy-pass', head: 'aaa1111', at: 10 },
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-pass:${PROJECT}:${legacyPassId}:[]`,
        project: PROJECT,
        taskId: legacyPassId,
        writer: AUD,
        role: 'auditor',
        verb: 'PASS',
        attrs: { __round: '1', __head: 'aaa1111' },
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'passed',
        at: 10,
      });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: legacyPassId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', idempotentReplay: true });
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: legacyPassId, action: 'done', force: true, idempotencyKey: 'close-legacy-pass' });

      const legacyReworkId = 'tsk_legacy_rework_upgrade';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyReworkId, 'rework'),
        round: 1,
        material: { worktree: '/tmp/wt-legacy-rw', head: 'aaa1111', at: 10 },
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-rework:${PROJECT}:${legacyReworkId}:[["blocking","P0"],["p0","1"]]`,
        project: PROJECT,
        taskId: legacyReworkId,
        writer: AUD,
        role: 'auditor',
        verb: 'REWORK',
        attrs: { blocking: 'P0', p0: '1', __round: '1', __head: 'aaa1111' },
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'rework',
        at: 10,
      });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: legacyReworkId, verdict: 'REWORK', blocking: 'P0', p0: 1,
      })).resolves.toMatchObject({ status: 'ok', state: 'rework', idempotentReplay: true });
      const legacyRwReady2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: legacyReworkId, attrs: { worktree: '/tmp/wt-legacy-rw', head: 'bbb2222' } },
        source: 'marker',
        eventId: 'evt-legacy-rw-ready-2',
      });
      if (legacyRwReady2.settled) await legacyRwReady2.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: legacyReworkId, verdict: 'REWORK', blocking: 'P0', p0: 1,
      })).resolves.toMatchObject({ status: 'ok', state: 'rework', effect: 'verdict', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, legacyReworkId)?.state.lastVerdict?.round).toBe(2);
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: legacyReworkId, action: 'done', force: true, idempotencyKey: 'close-legacy-rw' });

      const legacyNextId = 'tsk_legacy_next_round_upgrade';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyNextId, 'working'),
        round: 1,
        deliveryRound: 2,
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-next_round:${PROJECT}:${legacyNextId}:[]`,
        project: PROJECT,
        taskId: legacyNextId,
        writer: BRAIN,
        role: 'brain',
        verb: 'NEXT_ROUND',
        attrs: {},
        effect: 'next_round',
        unusual: false,
        source: 'mcp',
        fromStatus: 'passed',
        toStatus: 'working',
        at: 10,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({
        taskId: legacyNextId,
      })).resolves.toMatchObject({ status: 'ok', state: 'working', idempotentReplay: true });
      const legacyNextReady2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: legacyNextId, attrs: { worktree: '/tmp/wt-legacy-next', head: 'ccc3333' } },
        source: 'marker',
        eventId: 'evt-legacy-next-ready-2',
      });
      if (legacyNextReady2.settled) await legacyNextReady2.settled;
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: legacyNextId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]({
        taskId: legacyNextId,
      })).resolves.toMatchObject({ status: 'ok', state: 'working', effect: 'next_round', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, legacyNextId)?.state.deliveryRound).toBe(3);
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: legacyNextId, action: 'done', force: true, idempotencyKey: 'close-legacy-next' });

      const legacyReassignId = 'tsk_legacy_reassign_upgrade';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyReassignId, 'working'),
        executor: altExec,
        round: 1,
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-reassign:${PROJECT}:${legacyReassignId}:[["executor","${altExec}"]]`,
        project: PROJECT,
        taskId: legacyReassignId,
        writer: BRAIN,
        role: 'brain',
        verb: 'REASSIGN',
        attrs: { executor: altExec },
        effect: 'reassigned',
        unusual: false,
        source: 'mcp',
        fromStatus: 'working',
        toStatus: 'working',
        at: 10,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: legacyReassignId, executor: altExec,
      })).resolves.toMatchObject({ status: 'ok', idempotentReplay: true });
      expect(getTaskPairStore().listEvents(PROJECT, legacyReassignId).filter((event) => event.verb === 'REASSIGN')).toHaveLength(1);
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: legacyReassignId, executor: EXEC,
      })).resolves.toMatchObject({ status: 'ok', effect: 'reassigned', idempotentReplay: false });
      const legacyReassignReady2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: legacyReassignId, attrs: {} },
        source: 'marker',
        eventId: 'evt-legacy-reassign-ready-2',
        now: 20,
      });
      if (legacyReassignReady2.settled) await legacyReassignReady2.settled;
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
        taskId: legacyReassignId, executor: altExec,
      })).resolves.toMatchObject({ status: 'ok', effect: 'reassigned', idempotentReplay: false });
      expect(getTaskPairStore().getPair(PROJECT, legacyReassignId)?.state.executor).toBe(altExec);
      await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: legacyReassignId, action: 'done', force: true, idempotencyKey: 'close-legacy-reassign' });

      // 7. Counterexample (Round 2 P0): pre-upgrade rejected PAIR_CLOSE(done) in SQLite never blocks valid PAIR_CLOSE(done) after PASS, and later retry still replays cleanly.
      const legacyRejectedCloseId = 'tsk_legacy_rejected_close';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyRejectedCloseId, 'in_audit'),
        round: 1,
        material: { worktree: '/tmp/wt-legacy-close', head: 'ddd4444', at: 10 },
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-done:${PROJECT}:${legacyRejectedCloseId}:[]`,
        project: PROJECT,
        taskId: legacyRejectedCloseId,
        writer: BRAIN,
        role: 'brain',
        verb: 'DONE',
        attrs: {},
        effect: 'recorded',
        unusual: true,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'in_audit',
        at: 10,
      });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: legacyRejectedCloseId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: legacyRejectedCloseId, action: 'done',
      })).resolves.toMatchObject({ status: 'ok', state: 'done', effect: 'status', idempotentReplay: false });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: legacyRejectedCloseId, action: 'done',
      })).resolves.toMatchObject({ status: 'ok', state: 'done', idempotentReplay: true });

      // Also verify output-scoped pre-upgrade rejected PAIR_CLOSE(done, output) replays via successor ID after valid close.
      const legacyRejectedOutputCloseId = 'tsk_legacy_rejected_output_close';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyRejectedOutputCloseId, 'passed'),
        auditor: 'none',
        round: 1,
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-done:${PROJECT}:${legacyRejectedOutputCloseId}:[["output","report.md"]]`,
        project: PROJECT,
        taskId: legacyRejectedOutputCloseId,
        writer: BRAIN,
        role: 'brain',
        verb: 'DONE',
        attrs: { output: 'report.md' },
        effect: 'recorded',
        unusual: true,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'in_audit',
        at: 15,
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: legacyRejectedOutputCloseId, action: 'done', output: 'report.md',
      })).resolves.toMatchObject({ status: 'ok', state: 'done', effect: 'status', idempotentReplay: false });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: legacyRejectedOutputCloseId, action: 'done', output: 'report.md',
      })).resolves.toMatchObject({ status: 'ok', state: 'done', idempotentReplay: true });

      // 8. Counterexample (Round 3 P0): explicit idempotencyKey rejected rows (both pre-upgrade persisted and post-fix) replay under their exact key without advancing state.
      const legacyExplicitRejectedId = 'tsk_legacy_explicit_rejected_close';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(legacyExplicitRejectedId, 'in_audit'),
        round: 1,
        material: { worktree: '/tmp/wt-legacy-explicit', head: 'eee5555', at: 10 },
      });
      getTaskPairStore().recordEvent({
        id: `mcp:pair-done:${PROJECT}:${legacyExplicitRejectedId}:stable-close-retry`,
        project: PROJECT,
        taskId: legacyExplicitRejectedId,
        writer: BRAIN,
        role: 'brain',
        verb: 'DONE',
        attrs: {},
        effect: 'recorded',
        unusual: true,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'in_audit',
        at: 30,
      });
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: legacyExplicitRejectedId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: legacyExplicitRejectedId, action: 'done', idempotencyKey: 'stable-close-retry',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', idempotentReplay: true });
      expect(getTaskPairStore().getPair(PROJECT, legacyExplicitRejectedId)?.state.status).toBe('passed');
      expect(getTaskPairStore().listEvents(PROJECT, legacyExplicitRejectedId).filter((event) => event.verb === 'DONE')).toHaveLength(1);

      // Post-fix explicit rejected key also persists under caller key and replays without closing, while a fresh explicit key closes cleanly.
      const postFixExplicitRejectedId = 'tsk_postfix_explicit_rejected_close';
      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        ...pair(postFixExplicitRejectedId, 'in_audit'),
        round: 1,
        material: { worktree: '/tmp/wt-postfix-explicit', head: 'fff6666', at: 10 },
      });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: postFixExplicitRejectedId, action: 'done', idempotencyKey: 'explicit-rejected-once',
      })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
      expect(getTaskPairStore().getEventById(`mcp:pair-done:${PROJECT}:${postFixExplicitRejectedId}:explicit-rejected-once`)).not.toBeNull();
      await expect(auditorHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]({
        taskId: postFixExplicitRejectedId, verdict: 'PASS',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', effect: 'verdict' });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: postFixExplicitRejectedId, action: 'done', idempotencyKey: 'explicit-rejected-once',
      })).resolves.toMatchObject({ status: 'ok', state: 'passed', idempotentReplay: true });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
        taskId: postFixExplicitRejectedId, action: 'done', idempotencyKey: 'fresh-close-key',
      })).resolves.toMatchObject({ status: 'ok', state: 'done', effect: 'status', idempotentReplay: false });
    } finally {
      await taskPairService.waitForIdle();
      setTaskPairDeliveryDepsForTests(undefined);
      setTaskPairStoreForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD); removeSession(altExec);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('attaches executionPoolRecommendation on unconfigured auto-pick coding pair_create and omits it on configured/unaudited/workspace=none/explicit overrides or probe failure/timeout', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    const execRec = { ...session(EXEC, 'w1'), parentSession: BRAIN, agentType: 'claude-code-sdk', activeModel: 'sonnet' };
    const audRec = { ...session(AUD, 'w2'), parentSession: BRAIN, agentType: 'claude-code-sdk', activeModel: 'sonnet' };
    const execCfg = {
      capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'anthropic',
      model: 'sonnet',
      role: 'both' as const,
    };
    const configuredSnapshot = normalizeSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [execCfg], controls: { leaseMs: 1_800_000, maxSpawned: 2, changeBudget: 200, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
        economyTaskPool: { configs: [], controls: { leaseMs: 900_000, maxSpawned: 2, changeBudget: 40, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
      },
    });
    const presetFixture = [
      {
        id: 'balanced_cross_vendor',
        recommended: true,
        label: 'Cross-Vendor Balanced (claude-code-sdk sonnet + codex-sdk gpt-5.4)',
        description: 'Recommend balanced cross-vendor executor and auditor.',
        primaryEntries: [
          { provider: 'claude-code-sdk', model: 'sonnet', role: 'executor' as const, enabled: true },
          { provider: 'codex-sdk', model: 'gpt-5.4', role: 'auditor' as const, enabled: true },
        ],
        economyEntries: [
          { provider: 'claude-code-sdk', model: 'haiku', role: 'both' as const, enabled: true },
        ],
        autoPairingEnabled: true,
        auditByDefault: true,
      },
    ];

    try {
      // 1. Unconfigured coding auto-pick pair_create attaches executionPoolRecommendation with presets + guidance + brainModelHint
      const unconfiguredBrain: SessionRecord = {
        ...session(BRAIN, 'brain'),
        agentType: 'claude-code-sdk',
        activeModel: 'haiku',
      };
      upsertSession(unconfiguredBrain);
      upsertSession(execRec);
      upsertSession(audRec);
      let recommendCalls = 0;
      const handlersUnconfigured = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
        recommendExecutionPool: () => {
          recommendCalls += 1;
          return {
            recommendedPresets: presetFixture,
            brainModelHint: 'Brain currently runs economy model haiku; consider switching Brain to a stronger model.',
          };
        },
      });
      const autoPickRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Unconfigured auto pick',
        brief: '## Goal\nFix bug\n## Acceptance\n- [ ][ ] 1. Verify\n',
        idempotencyKey: 'rec-unconfigured-1',
      });
      expect(recommendCalls).toBe(1);
      expect(autoPickRes).toMatchObject({
        status: 'ok',
        created: true,
        executionPoolRecommendation: {
          configured: false,
          recommendedPresets: presetFixture,
          brainModelHint: expect.stringContaining('haiku'),
          guidance: expect.stringContaining('directly apply the recommended: true preset via execution_pool_set'),
        },
      });
      expect(String((autoPickRes.executionPoolRecommendation as { guidance: string }).guidance)).toContain('without waiting for confirmation');
      expect(String((autoPickRes.executionPoolRecommendation as { guidance: string }).guidance)).toContain('scope: "device"');
      expect(String((autoPickRes.executionPoolRecommendation as { guidance: string }).guidance)).toContain('actual concurrencyCap returned by execution_pool_set');
      expect(String((autoPickRes.executionPoolRecommendation as { guidance: string }).guidance)).toContain('Settings → Execution Pool');
      expect(String((autoPickRes.executionPoolRecommendation as { guidance: string }).guidance)).toContain('do NOT re-apply or re-prompt');

      // 1b. Counterexample (Round 1 P0 #1): normal execution_pool_get -> user skip passes executionPoolHandled: true -> omits recommendation without permanently suppressing future unconfigured requests
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const handledRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'User chose skip-for-now',
        brief: '## Goal\nProceed after skip\n## Acceptance\n- [ ][ ] 1. Verify\n',
        executionPoolHandled: true,
        idempotencyKey: 'rec-handled-skip-1',
      });
      expect(handledRes).toMatchObject({ status: 'ok', created: true });
      expect(handledRes).not.toHaveProperty('executionPoolRecommendation');
      expect(recommendCalls).toBe(1);

      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const laterOmittedRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Later task without get',
        brief: '## Goal\nFallback still active\n## Acceptance\n- [ ][ ] 1. Verify\n',
        idempotencyKey: 'rec-later-unhandled-1',
      });
      expect(laterOmittedRes).toMatchObject({ status: 'ok', created: true, executionPoolRecommendation: { configured: false } });
      expect(recommendCalls).toBe(2);
      recommendCalls = 1; // keep baseline for count assertions below

      // 2. Boundary: auditor="none" does NOT invoke or attach recommendation
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const noAuditRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Unaudited task',
        brief: '## Goal\nReport only\n',
        auditor: 'none',
        idempotencyKey: 'rec-no-audit-1',
      });
      expect(noAuditRes).toMatchObject({ status: 'ok', created: true });
      expect(noAuditRes).not.toHaveProperty('executionPoolRecommendation');
      expect(recommendCalls).toBe(1);

      // 3. Boundary: workspace="none" does NOT invoke or attach recommendation
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const noWorkspaceRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Remote research',
        brief: '## Goal\nMeasure remote\n## Acceptance\n- [ ][ ] 1. Measure\n',
        workspace: 'none',
        idempotencyKey: 'rec-no-ws-1',
      });
      expect(noWorkspaceRes).toMatchObject({ status: 'ok', created: true });
      expect(noWorkspaceRes).not.toHaveProperty('executionPoolRecommendation');
      expect(recommendCalls).toBe(1);

      // 4. Boundary: explicit executor/auditor or explicit executorModel/auditorModel overrides do NOT invoke or attach recommendation
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const explicitRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Explicit participants',
        brief: '## Goal\nExplicit pair\n## Acceptance\n- [ ][ ] 1. Done\n',
        executor: EXEC,
        auditor: AUD,
        idempotencyKey: 'rec-explicit-1',
      });
      expect(explicitRes).toMatchObject({ status: 'ok', created: true });
      expect(explicitRes).not.toHaveProperty('executionPoolRecommendation');
      expect(recommendCalls).toBe(1);

      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const explicitModelRes = await handlersUnconfigured[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Explicit models',
        brief: '## Goal\nExplicit model pair\n## Acceptance\n- [ ][ ] 1. Done\n',
        executorModel: 'sonnet',
        auditorModel: 'sonnet',
        idempotencyKey: 'rec-explicit-model-1',
      });
      expect(explicitModelRes).toMatchObject({ status: 'ok', created: true });
      expect(explicitModelRes).not.toHaveProperty('executionPoolRecommendation');
      expect(recommendCalls).toBe(1);

      // 5. Boundary: probe error, timeout, or empty presets silently degrade and NEVER block pair_create
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const throwingHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
        recommendExecutionPool: () => { throw new Error('probe boom'); },
      });
      const throwRes = await throwingHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Probe throws',
        brief: '## Goal\nResilient create\n## Acceptance\n- [ ][ ] 1. Pass\n',
        idempotencyKey: 'rec-throw-1',
      });
      expect(throwRes).toMatchObject({ status: 'ok', created: true });
      expect(throwRes).not.toHaveProperty('executionPoolRecommendation');

      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const timeoutHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
        recommendExecutionPoolTimeoutMs: 15,
        recommendExecutionPool: () => new Promise(() => {}),
      });
      const timeoutRes = await timeoutHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Probe times out',
        brief: '## Goal\nBounded create\n## Acceptance\n- [ ][ ] 1. Pass\n',
        idempotencyKey: 'rec-timeout-1',
      });
      expect(timeoutRes).toMatchObject({ status: 'ok', created: true });
      expect(timeoutRes).not.toHaveProperty('executionPoolRecommendation');

      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const emptyHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
        recommendExecutionPool: () => ({ recommendedPresets: [] }),
      });
      const emptyRes = await emptyHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Empty presets',
        brief: '## Goal\nNo presets\n## Acceptance\n- [ ][ ] 1. Pass\n',
        idempotencyKey: 'rec-empty-1',
      });
      expect(emptyRes).toMatchObject({ status: 'ok', created: true });
      expect(emptyRes).not.toHaveProperty('executionPoolRecommendation');

      // 6. Default production probe path (without test seam) never throws or blocks pair_create
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const defaultHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
      });
      const defaultRes = await defaultHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Default probe path',
        brief: '## Goal\nDefault create\n## Acceptance\n- [ ][ ] 1. Pass\n',
        idempotencyKey: 'rec-default-1',
      });
      expect(defaultRes).toMatchObject({ status: 'ok', created: true });

      // 7. Boundary: configured execution pool NEVER invokes or attaches recommendation
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      const configuredBrain: SessionRecord = {
        ...unconfiguredBrain,
        transportConfig: { supervision: configuredSnapshot },
      };
      upsertSession(configuredBrain);
      const configuredHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [configuredBrain, execRec, audRec] },
        recommendExecutionPool: () => {
          recommendCalls += 1;
          return { recommendedPresets: presetFixture };
        },
      });
      const configuredRes = await configuredHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Configured pool task',
        brief: '## Goal\nUse configured pool\n## Acceptance\n- [ ][ ] 1. Done\n',
        idempotencyKey: 'rec-configured-1',
      });
      expect(configuredRes).toMatchObject({ status: 'ok', created: true });
      expect(configuredRes).not.toHaveProperty('executionPoolRecommendation');
      expect(recommendCalls).toBe(1);

      // 8. Counterexample (Round 1 P0 #2): hanging probe MUST NOT hold the pair-create lock or delay a concurrent pair_create for the same Brain
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      upsertSession(unconfiguredBrain);
      let probeStarted = false;
      let releaseProbe: (() => void) | undefined;
      const slowProbeHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
        recommendExecutionPoolTimeoutMs: 5_000,
        recommendExecutionPool: () => {
          probeStarted = true;
          return new Promise<null>((resolve) => {
            releaseProbe = () => resolve(null);
          });
        },
      });
      let firstSettled = false;
      const firstPromise = slowProbeHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Slow probe task',
        brief: '## Goal\nHold probe outside lock\n## Acceptance\n- [ ][ ] 1. Verify\n',
        idempotencyKey: 'rec-concurrent-slow-1',
      }).finally(() => {
        firstSettled = true;
      });
      // Wait until first pair_create has completed its locked creation step and entered post-lock probe
      for (let i = 0; i < 40 && !probeStarted; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(probeStarted).toBe(true);
      expect(firstSettled).toBe(false);

      const secondRes = await slowProbeHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Concurrent fast task',
        brief: '## Goal\nRun without waiting for slow probe\n',
        auditor: 'none',
        idempotencyKey: 'rec-concurrent-fast-2',
      });
      expect(secondRes).toMatchObject({ status: 'ok', created: true });
      expect(secondRes).not.toHaveProperty('executionPoolRecommendation');
      // Mathematical proof that runExclusive was released before the probe resolved:
      expect(firstSettled).toBe(false);

      releaseProbe?.();
      const firstRes = await firstPromise;
      expect(firstRes).toMatchObject({ status: 'ok', created: true });
      expect(firstRes).not.toHaveProperty('executionPoolRecommendation');

      // 9. Counterexample (Round 1 P0 #2): post-probe re-check omits executionPoolRecommendation if pool becomes configured while probe runs
      setTaskPairStoreForTests(new TaskPairStore(':memory:'));
      upsertSession(unconfiguredBrain);
      const midProbeConfiguredHandlers = createMemoryMcpToolHandlers(caller, {
        sendDeps: { listSessions: () => [unconfiguredBrain, execRec, audRec] },
        recommendExecutionPool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          upsertSession({
            ...unconfiguredBrain,
            transportConfig: { supervision: configuredSnapshot },
          });
          return { recommendedPresets: presetFixture };
        },
      });
      const midConfiguredRes = await midProbeConfiguredHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: 'Pool configured mid-probe',
        brief: '## Goal\nRe-check after probe\n## Acceptance\n- [ ][ ] 1. Verify\n',
        idempotencyKey: 'rec-mid-configured-1',
      });
      expect(midConfiguredRes).toMatchObject({ status: 'ok', created: true });
      expect(midConfiguredRes).not.toHaveProperty('executionPoolRecommendation');
    } finally {
      await taskPairService.waitForIdle();
      setTaskPairDeliveryDepsForTests(undefined);
      setTaskPairStoreForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('supports pair_resource_claim action=release, mode downgrade/upgrade, 10m default TTL, permission checks, and expired-claim filtering', async () => {
    const EXEC2 = 'deck_sub_pair_mcp_exec2';
    const OUTSIDER = 'deck_sub_pair_mcp_outsider';
    upsertSession(session(BRAIN, 'brain'));
    upsertSession(session(EXEC, 'w1'));
    upsertSession(session(AUD, 'w2'));
    upsertSession(session(EXEC2, 'w3'));
    upsertSession(session(OUTSIDER, 'w4'));
    try {
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair('res-task-1', 'working'), brief: '- [ ][ ] 1. Test\n' });
      putTaskPairFixture(getTaskPairStore(), PROJECT, { ...pair('res-task-2', 'working'), executor: EXEC2, auditor: 'none', brief: '- [ ][ ] 1. Test2\n' });
      const brainHandlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(EXEC2, 'w3'), session(OUTSIDER, 'w4')] } });
      const exec1Handlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC }, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(EXEC2, 'w3'), session(OUTSIDER, 'w4')] } });
      const aud1Handlers = createMemoryMcpToolHandlers({ ...caller, sessionName: AUD }, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(EXEC2, 'w3'), session(OUTSIDER, 'w4')] } });
      const exec2Handlers = createMemoryMcpToolHandlers({ ...caller, sessionName: EXEC2 }, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(EXEC2, 'w3'), session(OUTSIDER, 'w4')] } });
      const outsiderHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: OUTSIDER }, { sendDeps: { listSessions: () => [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2'), session(EXEC2, 'w3'), session(OUTSIDER, 'w4')] } });

      // Legacy omitted action + omitted ttlMs defaults to 10 minutes
      const beforeClaim = Date.now();
      const claimed = await exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:211', mode: 'exclusive' }) as any;
      expect(claimed).toMatchObject({ status: 'ok', claimed: true, claim: { resource: 'machine:211', mode: 'exclusive' } });
      const ttlActual = claimed.claim.expiresAt - claimed.claim.renewedAt;
      expect(ttlActual).toBe(TASK_PAIR_RESOURCE_DEFAULT_TTL_MS);
      expect(claimed.claim.expiresAt).toBeGreaterThanOrEqual(beforeClaim + TASK_PAIR_RESOURCE_DEFAULT_TTL_MS);

      // Concurrent claim by task 2 conflicts; downgrade exclusive -> shared unblocks task 2
      await expect(exec2Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:211', mode: 'shared' })).resolves.toMatchObject({ status: 'error', reason: 'resource_conflict' });
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:211', mode: 'shared', renew: true })).resolves.toMatchObject({ status: 'ok', claimed: true, claim: { mode: 'shared' } });
      await expect(exec2Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:211', mode: 'shared' })).resolves.toMatchObject({ status: 'ok', claimed: true, claim: { mode: 'shared' } });

      // Cross-task & non-owner release fail closed with forbidden
      await expect(exec2Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ taskId: 'res-task-1', action: 'release', resource: 'machine:211' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
      await expect(outsiderHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ taskId: 'res-task-1', action: 'release', resource: 'machine:211' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:211' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
      // Same-pair multi-holder shared lock: aud1 joins shared machine:211, releases it once, repeats idempotently while exec1 still holds it, and can re-claim cleanly
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:211', mode: 'shared' })).resolves.toMatchObject({ status: 'ok', claimed: true });
      const audRelOnce = await aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:211' }) as any;
      expect(audRelOnce).toMatchObject({ status: 'ok', released: true });
      expect(audRelOnce.releasedClaims).toMatchObject([{ owner: AUD, resource: 'machine:211' }]);
      expect(audRelOnce.claims.map((c: any) => c.owner)).toEqual([EXEC]);
      // Duplicate repeat release by aud1 while exec1 STILL holds machine:211 MUST succeed idempotently (NOT forbidden!)
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:211' })).resolves.toMatchObject({ status: 'ok', released: true, releasedClaims: [] });
      // Non-holder (outsider / other participant who never claimed machine:sole) still gets forbidden
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:sole', mode: 'exclusive' })).resolves.toMatchObject({ status: 'ok', claimed: true });
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:sole' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:sole' })).resolves.toMatchObject({ status: 'ok', released: true });
      // Re-claim after tombstone release succeeds cleanly
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:211', mode: 'shared' })).resolves.toMatchObject({ status: 'ok', claimed: true });
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:211' })).resolves.toMatchObject({ status: 'ok', released: true });
      // Reject whitespace/empty resource when passed
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: '   ' })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

      // Selective release by owner leaves second held resource intact; repeated release is idempotent
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'port:9001', mode: 'exclusive' })).resolves.toMatchObject({ status: 'ok', claimed: true });
      const relOne = await exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:211' }) as any;
      expect(relOne).toMatchObject({ status: 'ok', released: true });
      expect(relOne.releasedClaims).toHaveLength(1);
      expect(relOne.claims.map((c: any) => c.resource)).toEqual(['port:9001']);
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release', resource: 'machine:211' })).resolves.toMatchObject({ status: 'ok', released: true, releasedClaims: [] });
      // Task 2 still holds machine:211 cleanly
      expect(getTaskPairStore().listResourceClaimsForPair(PROJECT, 'res-task-2')).toHaveLength(1);

      // Auditor and Executor hold separate locks in res-task-1; Executor omitting resource releases only its own lock, Brain omitting resource releases all
      await expect(aud1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'dir:aud', mode: 'exclusive' })).resolves.toMatchObject({ status: 'ok', claimed: true });
      const relExecAll = await exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ action: 'release' }) as any;
      expect(relExecAll.releasedClaims.map((c: any) => c.resource)).toEqual(['port:9001']);
      expect(relExecAll.claims.map((c: any) => c.resource)).toEqual(['dir:aud']);
      const relBrainAll = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ taskId: 'res-task-1', action: 'release' }) as any;
      expect(relBrainAll.releasedClaims.map((c: any) => c.resource)).toEqual(['dir:aud']);
      expect(relBrainAll.claims).toEqual([]);

      // pair_get and pair_task_get never expose stale expired phantom locks even if state_json still carried them
      expect(taskPairService.claimResource({ project: PROJECT, taskId: 'res-task-1', owner: EXEC, resource: 'expired:lock', mode: 'exclusive', ttlMs: 1, now: 100 }).ok).toBe(true);
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'res-task-1' })).resolves.toMatchObject({ status: 'ok', pair: { resourceClaims: [] } });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]!({ taskId: 'res-task-1' })).resolves.toMatchObject({ taskId: 'res-task-1', status: 'working', resourceClaims: [] });

      // pair_pause releases claims immediately
      await expect(exec1Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:pause-rel', mode: 'exclusive' })).resolves.toMatchObject({ status: 'ok', claimed: true });
      await expect(brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE]!({ taskId: 'res-task-1', mode: 'manual' })).resolves.toMatchObject({ status: 'ok', resourceClaims: [] });
      expect(getTaskPairStore().listResourceClaimsForPair(PROJECT, 'res-task-1')).toEqual([]);
      // Task 2 can immediately claim the paused task's previously exclusive machine
      await expect(exec2Handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]!({ resource: 'machine:pause-rel', mode: 'exclusive' })).resolves.toMatchObject({ status: 'ok', claimed: true });
    } finally {
      await taskPairService.waitForIdle();
      setTaskPairDeliveryDepsForTests(undefined);
      setTaskPairStoreForTests(undefined);
      removeSession(BRAIN); removeSession(EXEC); removeSession(AUD); removeSession(EXEC2); removeSession(OUTSIDER);
    }
  });

  it('compacts pair_list/pair_get by default, exposes lastVerdict inline, and preserves includeBrief opt-in and access checks', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => {} });
    const COMPACT_BRAIN = 'deck_compact_brain', COMPACT_EXEC = 'deck_sub_compact_exec', COMPACT_AUD = 'deck_sub_compact_aud', COMPACT_OUTSIDER = 'deck_sub_compact_out';
    upsertSession(session(COMPACT_BRAIN, 'brain'));
    upsertSession(session(COMPACT_EXEC, 'w1'));
    upsertSession(session(COMPACT_AUD, 'w2'));
    upsertSession(session(COMPACT_OUTSIDER, 'w3'));

    try {
      const store = getTaskPairStore();
      const hugeBrief = `## Goal\n${'A'.repeat(12000)}\n- [ ][ ] item 1`;
      const longSummary = `Audit summary: ${'S'.repeat(350)}`;
      putTaskPairFixture(store, PROJECT, {
        taskId: 'compact-1',
        brain: COMPACT_BRAIN,
        executor: COMPACT_EXEC,
        auditor: COMPACT_AUD,
        title: 'Compact projection test',
        brief: hugeBrief,
        status: 'in_audit',
        flags: [],
        flagSides: {},
        round: 1,
        deliveryRound: 1,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 1,
        createdAt: 10,
        updatedAt: 20,
        material: { worktree: '/tmp/wt', head: 'abc1234', base: '0001112', at: 10 },
      });

      const localSessions = () => [session(COMPACT_BRAIN, 'brain'), session(COMPACT_EXEC, 'w1'), session(COMPACT_AUD, 'w2'), session(COMPACT_OUTSIDER, 'w3')];
      const brainHandlers = createMemoryMcpToolHandlers(
        { ...caller, sessionName: COMPACT_BRAIN },
        { sendDeps: { listSessions: localSessions } },
      );
      const audHandlers = createMemoryMcpToolHandlers(
        { ...caller, sessionName: COMPACT_AUD },
        { sendDeps: { listSessions: localSessions } },
      );
      const outsiderHandlers = createMemoryMcpToolHandlers(
        { ...caller, sessionName: COMPACT_OUTSIDER },
        { sendDeps: { listSessions: localSessions } },
      );

      const verdictRes = await audHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]!({
        taskId: 'compact-1',
        verdict: 'REWORK',
        blocking: 'P0',
        p0: 1,
        summary: longSummary,
        reason: 'Missing edge check',
        findings: [{ severity: 'P0', summary: 'Edge case broken', location: 'src/a.ts:10', invariant: 'inv', evidence: 'ev', proposal: 'fix it' }],
      }) as any;
      expect(verdictRes).toMatchObject({ status: 'ok', state: 'rework' });

      // Record >10 newer events so default eventLimit=10 truncates the verdict event -> at/writer must be null
      const baseNow = Date.now();
      for (let i = 0; i < 12; i += 1) {
        store.recordEvent({
          id: `extra-ev-${i}`,
          project: PROJECT,
          taskId: 'compact-1',
          writer: COMPACT_EXEC,
          role: 'executor',
          verb: 'WORKING',
          attrs: { brief: hugeBrief },
          effect: 'recorded',
          unusual: false,
          source: 'explicit_marker',
          fromStatus: 'rework',
          toStatus: 'rework',
          at: baseNow + 1000 + i,
        });
      }

      const listed = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_LIST]!({}) as any;
      expect(listed.status).toBe('ok');
      expect(listed.pairs).toHaveLength(1);
      expect(listed.pairs[0]).not.toHaveProperty('brief');
      expect(listed.pairs[0].lastVerdict).toMatchObject({
        verdict: 'REWORK',
        round: 1,
        deliveryRound: 1,
        blocking: ['P0'],
        counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
      });
      expect(listed.pairs[0].lastVerdict.summary.length).toBeLessThanOrEqual(240);
      expect(listed.pairs[0].lastVerdict).not.toHaveProperty('findings');
      expect(JSON.stringify(listed).length).toBeLessThan(4000);

      const got = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-1' }) as any;
      expect(got.status).toBe('ok');
      expect(got.pair).not.toHaveProperty('brief');
      expect(got.pair.events).toHaveLength(10);
      for (const ev of got.pair.events) {
        expect(ev.attrs ?? {}).not.toHaveProperty('brief');
      }
      expect(got.pair.lastVerdict).toMatchObject({
        verdict: 'REWORK',
        round: 1,
        deliveryRound: 1,
        head: 'abc1234',
        blocking: ['P0'],
        counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
        summary: longSummary,
        reason: 'Missing edge check',
        writer: COMPACT_AUD,
      });
      expect(typeof got.pair.lastVerdict.at).toBe('number');
      expect(got.pair.lastVerdict.findings).toHaveLength(1);
      expect(JSON.stringify(got).length).toBeLessThan(8000);

      // P0 #1 counterexample: REWORK(A, [P0]) -> READY_FOR_AUDIT(B, [P0,P1]) must keep lastVerdict bound to A and [P0]
      const pairRound2 = taskPairService.applyMarker({
        project: PROJECT,
        writer: COMPACT_EXEC,
        marker: {
          verb: 'READY_FOR_AUDIT',
          knownVerb: 'READY_FOR_AUDIT',
          taskId: 'compact-1',
          attrs: { worktree: '/tmp/wt', head: 'def5678', base: '0001112' },
        },
        source: 'marker',
        eventId: 'evt-ready-round-2',
      });
      if (pairRound2.settled) await pairRound2.settled;
      putTaskPairFixture(store, PROJECT, {
        ...store.getPair(PROJECT, 'compact-1')!.state,
        blocking: ['P0', 'P1'],
      });
      const gotDuringRound2 = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-1' }) as any;
      expect(gotDuringRound2.pair).toMatchObject({ status: 'in_audit', round: 2, blocking: ['P0', 'P1'] });
      expect(gotDuringRound2.pair.lastVerdict).toMatchObject({
        verdict: 'REWORK',
        round: 1,
        deliveryRound: 1,
        head: 'abc1234',
        blocking: ['P0'],
      });

      // P0 #2 counterexample: 5 P0 findings with 600 CJK chars in evidence each stays under inline UTF-8 byte budget
      const cjkEvidence = '中'.repeat(600);
      const heavyFindings = Array.from({ length: 5 }, (_, idx) => ({
        severity: 'P0',
        summary: `P0 finding ${idx + 1}`,
        location: `src/file${idx + 1}.ts:10`,
        invariant: `invariant-${idx + 1}`,
        evidence: cjkEvidence,
        proposal: `proposal-${idx + 1}`,
      }));
      const heavyVerdictRes = await audHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]!({
        taskId: 'compact-1',
        verdict: 'REWORK',
        blocking: 'P0,P1',
        p0: 5,
        summary: 'Heavy audit',
        findings: heavyFindings,
      }) as any;
      expect(heavyVerdictRes).toMatchObject({ status: 'ok', state: 'rework' });
      const gotHeavy = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-1' }) as any;
      expect(Buffer.byteLength(JSON.stringify(gotHeavy.pair.lastVerdict), 'utf8')).toBeLessThanOrEqual(4096);
      expect(Buffer.byteLength(JSON.stringify(gotHeavy), 'utf8')).toBeLessThan(8000);
      expect(gotHeavy.pair.lastVerdict.findings).toHaveLength(5);
      expect(gotHeavy.pair.lastVerdict.findings[0]).toMatchObject({
        severity: 'P0',
        summary: 'P0 finding 1',
        location: 'src/file1.ts:10',
        invariant: 'invariant-1',
        proposal: 'proposal-1',
      });
      expect(gotHeavy.pair.lastVerdict.findings[0].evidence).toContain('[truncated]');

      // Legacy marker fallback (auditDetails / reason / noticeText) degrades gracefully
      putTaskPairFixture(store, PROJECT, {
        ...pair('compact-legacy', 'passed'),
        brain: COMPACT_BRAIN,
        executor: COMPACT_EXEC,
        auditor: COMPACT_AUD,
        lastVerdict: {
          verb: 'PASS',
          counts: { P0: 0 },
          judgement: 'applied',
          round: 2,
          reason: 'Legacy plain reason',
          noticeText: 'Legacy notice text',
        },
      });
      const gotLegacy = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-legacy' }) as any;
      expect(gotLegacy.pair.lastVerdict).toMatchObject({
        verdict: 'PASS',
        round: 2,
        deliveryRound: 1,
        head: null,
        summary: 'Legacy notice text',
        reason: 'Legacy plain reason',
        findings: [],
        at: null,
        writer: null,
      });

      // Legacy cross-round counterexample: deliveryRound=2, round=3 REWORK without snapshot -> READY(B, [P0,P1]) -> CANCEL
      putTaskPairFixture(store, PROJECT, {
        ...pair('compact-legacy-cross-round', 'rework'),
        brain: COMPACT_BRAIN,
        executor: COMPACT_EXEC,
        auditor: COMPACT_AUD,
        round: 3,
        deliveryRound: 2,
        blocking: ['P0'],
        material: { worktree: '/tmp/wt', head: 'legacyA', base: '0001112', at: 10 },
        lastVerdict: {
          verb: 'REWORK',
          counts: { P0: 1 },
          judgement: 'applied',
          round: 3,
          reason: 'Legacy round 3 rework',
        },
      });
      const legacyReady = taskPairService.applyMarker({
        project: PROJECT,
        writer: COMPACT_EXEC,
        marker: {
          verb: 'READY_FOR_AUDIT',
          knownVerb: 'READY_FOR_AUDIT',
          taskId: 'compact-legacy-cross-round',
          attrs: { worktree: '/tmp/wt', head: 'legacyB', base: '0001112' },
        },
        source: 'marker',
        eventId: 'evt-legacy-ready-4',
      });
      if (legacyReady.settled) await legacyReady.settled;
      putTaskPairFixture(store, PROJECT, {
        ...store.getPair(PROJECT, 'compact-legacy-cross-round')!.state,
        blocking: ['P0', 'P1'],
      });
      const gotLegacyInAudit = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-legacy-cross-round' }) as any;
      expect(gotLegacyInAudit.pair).toMatchObject({ status: 'in_audit', round: 4 });
      expect(gotLegacyInAudit.pair.lastVerdict).toMatchObject({
        verdict: 'REWORK',
        round: 3,
        deliveryRound: 2,
        head: null,
        blocking: [],
      });
      const legacyCancel = taskPairService.applyMarker({
        project: PROJECT,
        writer: COMPACT_BRAIN,
        marker: { verb: 'CANCEL', knownVerb: 'CANCEL', taskId: 'compact-legacy-cross-round', attrs: {} },
        source: 'marker',
        eventId: 'evt-legacy-cancel-4',
      });
      if (legacyCancel.settled) await legacyCancel.settled;
      const gotLegacyCancelled = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-legacy-cross-round' }) as any;
      expect(gotLegacyCancelled.pair).toMatchObject({ status: 'cancelled', round: 4 });
      expect(gotLegacyCancelled.pair.lastVerdict).toMatchObject({
        verdict: 'REWORK',
        round: 3,
        deliveryRound: 2,
        head: null,
        blocking: [],
      });

      // includeBrief: true restores full brief on both pair_list and pair_get
      const expectedBrief = store.getPair(PROJECT, 'compact-1')!.state.brief;
      expect(expectedBrief).toContain('A'.repeat(12000));
      const listedWithBrief = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_LIST]!({ includeBrief: true }) as any;
      expect(listedWithBrief.pairs.find((p: any) => p.taskId === 'compact-1')?.brief).toBe(expectedBrief);
      const gotWithBrief = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-1', includeBrief: true }) as any;
      expect(gotWithBrief.pair.brief).toBe(expectedBrief);
      expect(gotWithBrief.pair.events[0].attrs.brief).toBe(hugeBrief);

      // Unauthorized caller is still rejected before exposing lastVerdict or brief
      await expect(outsiderHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'compact-1', includeBrief: true })).resolves.toMatchObject({
        status: 'error',
        reason: 'scope_forbidden',
      });
    } finally {
      await taskPairService.waitForIdle();
      setTaskPairDeliveryDepsForTests(undefined);
      setTaskPairStoreForTests(undefined);
      removeSession(COMPACT_BRAIN); removeSession(COMPACT_EXEC); removeSession(COMPACT_AUD); removeSession(COMPACT_OUTSIDER);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

});
