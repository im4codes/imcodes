import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';
import { TaskPairAutomation } from '../../../src/daemon/task-pairs/scheduler.js';
import { getTaskPairStore, setTaskPairStoreForTests, TaskPairStore } from '../../../src/daemon/task-pairs/store.js';
import { pausePair, resumePair } from '../../../src/daemon/task-pairs/suspension.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { taskPairService } from '../../../src/daemon/task-pairs/service.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
import { createMemoryMcpServer } from '../../../src/daemon/memory-mcp-server.js';
import { removeSession, upsertSession, type SessionRecord } from '../../../src/store/session-store.js';
import {
  isTaskPairSuspended,
  projectPairScheduling,
  readPairScheduling,
  TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS,
  TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT,
  TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
  TASK_PAIR_RESUME_REASON,
} from '../../../shared/task-pair-suspension.js';
import {
  buildTaskPairMarkerContract,
  TASK_PAIR_TIMELINE_EVENT,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import {
  MEMORY_MCP_TOOL_CONTRACTS,
  MEMORY_MCP_TOOL_NAMES,
} from '../../../shared/memory-mcp-contracts.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../../shared/mcp-tool-discovery.js';

const P = 'pair-auto-resume-test';
const B = 'deck_e2e_autoresume_brain';
const E = 'deck_e2e_autoresume_exec';
const A = 'deck_e2e_autoresume_aud';

let busy: Set<string>;
let messages: Array<{ target: string; id: string; text: string }>;
let automation: TaskPairAutomation;

const state = (id: string, status: TaskPairState['status'] = 'working'): TaskPairState => ({
  taskId: id,
  brain: B,
  executor: E,
  auditor: A,
  status,
  title: 'Timed auto-resume test',
  brief: '- [ ][ ] verify auto resume',
  workspaceKind: 'none',
  flags: [],
  flagSides: {},
  round: 1,
  blocking: ['P0'],
  previousAuditors: [],
  capCounts: {},
  capRound: 1,
  material: { kind: 'report' },
  createdAt: Date.now(),
  updatedAt: Date.now(),
} as TaskPairState);

const get = (id: string) => getTaskPairStore().getPair(P, id)!.state;
const save = (id: string, status: TaskPairState['status'] = 'working') => putTaskPairFixture(getTaskPairStore(), P, state(id, status));
const resumeMessages = () => messages.filter((m) => m.id.includes(TASK_PAIR_RESUME_REASON));

function makeAutomation() {
  return new TaskPairAutomation({
    now: () => Date.now(),
    isBusy: (id) => busy.has(id),
    isLimited: () => false,
    importLegacy: () => undefined,
    mainCheckoutRoots: () => [],
    brainMainCheckoutActive: () => false,
  });
}

async function flushAsync() {
  await automation.waitForSuspensionIdle();
  await vi.advanceTimersByTimeAsync(0);
  await automation.waitForSuspensionIdle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(1_700_000_000_000);
  busy = new Set();
  messages = [];
  process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
  setTaskPairStoreForTests(new TaskPairStore(':memory:'));
  const now = Date.now();
  for (const [name, role] of [[B, 'brain'], [E, 'w1'], [A, 'w2']]) {
    upsertSession({
      name,
      role,
      projectName: P,
      projectDir: process.env.HOME!,
      agentType: 'codex-sdk',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: now,
      updatedAt: now,
    } as SessionRecord);
  }
  setTaskPairDeliveryDepsForTests({
    send: async (target, text, id) => {
      messages.push({ target, text, id });
    },
  });
  automation = makeAutomation();
  taskPairService.setScheduler(automation);
});

afterEach(async () => {
  automation.stop();
  await taskPairService.waitForIdle();
  taskPairService.setScheduler(undefined);
  setTaskPairDeliveryDepsForTests(undefined);
  setTaskPairStoreForTests(undefined);
  for (const id of [B, E, A]) removeSession(id);
  delete process.env.IMCODES_SUPERVISION_ENGINE;
  vi.useRealTimers();
});

describe('pair_pause timed auto-resume', () => {
  it('defaults to 0 (disabled) and never auto-resumes when omitted or 0', async () => {
    save('t-omit');
    save('t-zero');
    automation.start(60 * 60_000);
    pausePair(P, 't-omit', B, 'manual', [], 'indefinite');
    pausePair(P, 't-zero', B, 'manual', [], 'explicit zero', TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT);
    await flushAsync();

    expect(get('t-omit').scheduling?.autoResumeAt).toBeUndefined();
    expect(get('t-zero').scheduling?.autoResumeAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flushAsync();
    expect(get('t-omit').scheduling?.manual).toBe(true);
    expect(get('t-zero').scheduling?.manual).toBe(true);
    expect(messages).toEqual([]);
  });

  it('auto-resumes via single-shot timer after autoResumeSeconds and emits RESUME timeline event', async () => {
    const events: Array<{ eventId?: string; verb?: unknown; effect?: unknown }> = [];
    const off = timelineEmitter.on((ev) => {
      if (ev.type !== TASK_PAIR_TIMELINE_EVENT) return;
      const p = ev.payload as Record<string, unknown>;
      if (p.taskId === 't-180') {
        events.push({ eventId: ev.eventId, verb: p.verb, effect: p.effect });
      }
    });
    try {
      save('t-180');
      automation.start(60 * 60_000);
      const startNow = Date.now();
      pausePair(P, 't-180', B, 'manual', [], 'wait 180s', 180);
      await flushAsync();

      expect(get('t-180').scheduling?.autoResumeAt).toBe(startNow + 180_000);

      await vi.advanceTimersByTimeAsync(179_999);
      await flushAsync();
      expect(get('t-180').scheduling?.manual).toBe(true);
      expect(messages).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await flushAsync();
      expect(get('t-180').scheduling?.manual).toBe(false);
      expect(get('t-180').scheduling?.autoResumeAt).toBeUndefined();
      expect(isTaskPairSuspended(get('t-180'))).toBe(false);
      expect(messages).toHaveLength(1);
      expect(messages[0]!.target).toBe(E);
      expect(messages[0]!.id).toContain(TASK_PAIR_RESUME_REASON);
      expect(events.some((e) => e.verb === 'RESUME' && e.effect === 'recorded' && e.eventId?.includes('auto-resume:t-180:'))).toBe(true);
    } finally {
      off();
    }
  });

  it('supports adding, shortening, extending, and cancelling (0) a timer on an already-paused pair', async () => {
    save('t-update');
    automation.start(60 * 60_000);

    // 0 -> 180
    pausePair(P, 't-update', B, 'manual', [], 'hold');
    const e1 = get('t-update').scheduling!.epoch;
    pausePair(P, 't-update', B, 'manual', [], 'hold', 180);
    expect(get('t-update').scheduling!.epoch).toBe(e1 + 1);
    expect(get('t-update').scheduling!.autoResumeAt).toBe(Date.now() + 180_000);

    // 180 -> 300 (extend)
    pausePair(P, 't-update', B, 'manual', [], 'hold', 300);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(180_000);
    await flushAsync();
    expect(get('t-update').scheduling?.manual).toBe(true);
    expect(messages).toEqual([]);

    // 300 -> 60 (shorten)
    pausePair(P, 't-update', B, 'manual', [], 'hold', 60);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(59_000);
    await flushAsync();
    expect(get('t-update').scheduling?.manual).toBe(true);

    // 60 -> 0 (cancel timer)
    pausePair(P, 't-update', B, 'manual', [], 'hold', 0);
    await flushAsync();
    expect(get('t-update').scheduling?.autoResumeAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    await flushAsync();
    expect(get('t-update').scheduling?.manual).toBe(true);
    expect(messages).toEqual([]);

    // Re-arm for 60s and let it fire
    pausePair(P, 't-update', B, 'manual', [], 'hold', 60);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(60_000);
    await flushAsync();
    expect(get('t-update').scheduling?.manual).toBe(false);
    expect(messages).toHaveLength(1);
  });

  it('clears autoResumeAt and cancels timer on early manual resumePair', async () => {
    save('t-early');
    automation.start(60 * 60_000);
    pausePair(P, 't-early', B, 'manual', [], 'hold', 180);
    await flushAsync();

    resumePair(P, 't-early', B);
    await flushAsync();
    expect(get('t-early').scheduling?.manual).toBe(false);
    expect(get('t-early').scheduling?.autoResumeAt).toBeUndefined();
    expect(resumeMessages()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200_000);
    await flushAsync();
    expect(resumeMessages()).toHaveLength(1);
  });

  it('keeps waiting on unfinished dependencies after manual auto-resume expires, then wakes once deps finish', async () => {
    save('dep-up');
    save('dep-child');
    automation.start(60 * 60_000);

    pausePair(P, 'dep-child', B, 'dependencies', ['dep-up'], 'wait dep');
    pausePair(P, 'dep-child', B, 'manual', undefined, 'also manual 180s', 180);
    await flushAsync();

    // Passing mode='dependencies' without autoResumeSeconds (or 0) must preserve active manual timer.
    const preservedAt = get('dep-child').scheduling!.autoResumeAt;
    pausePair(P, 'dep-child', B, 'dependencies', ['dep-up'], 'wait dep', 0);
    expect(get('dep-child').scheduling!.autoResumeAt).toBe(preservedAt);

    await vi.advanceTimersByTimeAsync(180_000);
    await flushAsync();
    expect(get('dep-child').scheduling).toMatchObject({ manual: false, dependsOn: ['dep-up'] });
    expect(get('dep-child').scheduling?.autoResumeAt).toBeUndefined();
    expect(resumeMessages()).toEqual([]);

    putTaskPairFixture(getTaskPairStore(), P, { ...get('dep-up'), status: 'done' });
    await flushAsync();
    expect(isTaskPairSuspended(get('dep-child'))).toBe(false);
    expect(resumeMessages()).toHaveLength(1);
  });

  it('recovers overdue and future autoResumeAt across SQLite reopen on start()', async () => {
    const dbPath = join(process.env.HOME!, 'auto-resume-restart.sqlite');
    setTaskPairStoreForTests(new TaskPairStore(dbPath));
    save('t-overdue');
    save('t-future');
    pausePair(P, 't-overdue', B, 'manual', [], 'short', 60);
    pausePair(P, 't-future', B, 'manual', [], 'long', 300);

    // Simulate daemon down for 120s.
    automation.stop();
    setTaskPairStoreForTests(undefined);
    vi.advanceTimersByTime(120_000);

    setTaskPairStoreForTests(new TaskPairStore(dbPath));
    automation = makeAutomation();
    taskPairService.setScheduler(automation);
    automation.start(60 * 60_000);
    await flushAsync();

    expect(get('t-overdue').scheduling?.manual).toBe(false);
    expect(get('t-future').scheduling?.manual).toBe(true);
    expect(resumeMessages()).toHaveLength(1);
    expect(resumeMessages()[0]!.id).toContain('t-overdue');

    await vi.advanceTimersByTimeAsync(180_000);
    await flushAsync();
    expect(get('t-future').scheduling?.manual).toBe(false);
    expect(resumeMessages()).toHaveLength(2);
    expect(resumeMessages()[1]!.id).toContain('t-future');
  });

  it('clamps delays beyond 32-bit setTimeout ceiling without misfiring early and resumes on day 30', async () => {
    const warnSpy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      save('t-30d');
      automation.start(60 * 60_000);
      pausePair(P, 't-30d', B, 'manual', [], '30 days', TASK_PAIR_MAX_AUTO_RESUME_SECONDS);
      await flushAsync();

      expect(warnSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS);
      await flushAsync();
      expect(get('t-30d').scheduling?.manual).toBe(true);
      expect(messages).toEqual([]);

      const remaining = TASK_PAIR_MAX_AUTO_RESUME_SECONDS * 1000 - TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS;
      await vi.advanceTimersByTimeAsync(remaining);
      await flushAsync();
      expect(get('t-30d').scheduling?.manual).toBe(false);
      expect(messages).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('never resumes a terminal pair after close/cancel', async () => {
    save('t-cancelled');
    automation.start(60 * 60_000);
    pausePair(P, 't-cancelled', B, 'manual', [], 'hold', 120);
    await flushAsync();

    putTaskPairFixture(getTaskPairStore(), P, { ...get('t-cancelled'), status: 'cancelled' });
    await vi.advanceTimersByTimeAsync(120_000);
    await flushAsync();
    expect(get('t-cancelled').status).toBe('cancelled');
    expect(messages).toEqual([]);
  });

  it('validates autoResumeSeconds strictly and preserves autoResumeAt across project/read projection', () => {
    save('t-val');
    save('t-dep');
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, TASK_PAIR_MAX_AUTO_RESUME_SECONDS + 1]) {
      expect(() => pausePair(P, 't-val', B, 'manual', [], 'bad', bad)).toThrow(/autoResumeSeconds/);
    }
    expect(() => pausePair(P, 't-val', B, 'dependencies', ['t-dep'], 'bad', 60)).toThrow(/mode="manual"/);

    const paused = pausePair(P, 't-val', B, 'manual', [], 'wire check', 180).state.scheduling!;
    const projected = projectPairScheduling(paused);
    expect(projected.autoResumeAt).toBe(paused.autoResumeAt);
    expect(readPairScheduling(projected)?.autoResumeAt).toBe(paused.autoResumeAt);
  });

  it('exposes clear autoResumeSeconds docs and validates wire input via real MCP', async () => {
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE];
    expect(contract.description).toContain('autoResumeSeconds');
    expect(contract.description).toContain('0=off');
    expect(contract.description).toContain('180');
    const prop = (contract.inputSchema.properties as Record<string, Record<string, unknown>>).autoResumeSeconds;
    expect(prop).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
      default: 0,
    });
    expect(String(prop.description)).toContain('0=');
    expect(String(prop.description)).toContain('180');

    const markersContract = buildTaskPairMarkerContract();
    expect(markersContract).toContain('autoResumeSeconds=N');
    expect(markersContract).toContain('autoResumeSeconds=180');
    expect(markersContract).toContain('0 default');

    save('t-mcp');
    const caller = { sessionName: B, serverId: 'srv-1', projectName: P };
    const sessions = [
      { name: B, role: 'brain', projectName: P, projectDir: process.env.HOME!, agentType: 'codex-sdk', state: 'idle' },
      { name: E, role: 'w1', projectName: P, projectDir: process.env.HOME!, agentType: 'codex-sdk', state: 'idle' },
      { name: A, role: 'w2', projectName: P, projectDir: process.env.HOME!, agentType: 'codex-sdk', state: 'idle' },
    ] as SessionRecord[];
    const server = createMemoryMcpServer(caller, { sendDeps: { listSessions: () => sessions } });
    const client = new Client({ name: 'auto-resume-mcp-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE } });
      const ok = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE,
        arguments: { taskId: 't-mcp', mode: 'manual', autoResumeSeconds: 180, note: 'wait 3m' },
      });
      const parsedOk = JSON.parse((ok.content as Array<{ text: string }>)[0]!.text);
      expect(parsedOk.status).toBe('ok');
      expect(parsedOk.scheduling?.autoResumeAt).toBe(Date.now() + 180_000);

      for (const badArgs of [
        { taskId: 't-mcp', mode: 'manual', autoResumeSeconds: -1 },
        { taskId: 't-mcp', mode: 'manual', autoResumeSeconds: 1.5 },
        { taskId: 't-mcp', mode: 'manual', autoResumeSeconds: '180' },
        { taskId: 't-mcp', mode: 'dependencies', dependsOn: [], autoResumeSeconds: 60 },
      ]) {
        const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE, arguments: badArgs });
        expect(res.isError || JSON.parse((res.content as Array<{ text: string }>)[0]!.text).status === 'error').toBe(true);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
