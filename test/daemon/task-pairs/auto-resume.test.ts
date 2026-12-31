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
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      save('t-30d');
      // Exercise auto-resume reconciliation directly without starting the 30s
      // both-idle interval, which would fire ~86,400 fake ticks over 30 days.
      pausePair(P, 't-30d', B, 'manual', [], '30 days', TASK_PAIR_MAX_AUTO_RESUME_SECONDS);
      await automation.reconcileSuspensions();
      await flushAsync();

      expect(warnSpy).not.toHaveBeenCalled();
      expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS)).toBe(true);

      await vi.advanceTimersByTimeAsync(TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS);
      await flushAsync();
      expect(get('t-30d').scheduling?.manual).toBe(true);
      expect(messages).toEqual([]);

      const remaining = TASK_PAIR_MAX_AUTO_RESUME_SECONDS * 1000 - TASK_PAIR_AUTO_RESUME_MAX_TIMEOUT_MS;
      expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === remaining)).toBe(true);
      await vi.advanceTimersByTimeAsync(remaining);
      await flushAsync();
      expect(get('t-30d').scheduling?.manual).toBe(false);
      expect(messages).toHaveLength(1);
    } finally {
      setTimeoutSpy.mockRestore();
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

  it('clears expired manual pause and arms next timer even while another pair delivery is in flight', async () => {
    const e2 = 'deck_e2e_autoresume_exec2';
    const a2 = 'deck_e2e_autoresume_aud2';
    const e3 = 'deck_e2e_autoresume_exec3';
    const a3 = 'deck_e2e_autoresume_aud3';
    const ts = Date.now();
    for (const [name, role] of [[e2, 'w3'], [a2, 'w4'], [e3, 'w5'], [a3, 'w6']]) {
      upsertSession({
        name,
        role,
        projectName: P,
        projectDir: process.env.HOME!,
        agentType: 'codex-sdk',
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: ts,
        updatedAt: ts,
      } as SessionRecord);
    }

    let releaseBlockedDelivery!: () => void;
    let deliveryEntered!: () => void;
    const blockedPromise = new Promise<void>((resolve) => {
      releaseBlockedDelivery = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      deliveryEntered = resolve;
    });
    setTaskPairDeliveryDepsForTests({
      send: async (target, text, id) => {
        if (id.includes('t-blocked')) {
          deliveryEntered();
          await blockedPromise;
        }
        messages.push({ target, text, id });
      },
    });

    try {
      save('t-blocked');
      putTaskPairFixture(getTaskPairStore(), P, { ...state('t-1s'), executor: e2, auditor: a2 });
      putTaskPairFixture(getTaskPairStore(), P, { ...state('t-5s'), executor: e3, auditor: a3 });

      automation.start(60 * 60_000);
      // Hang reconciliation inside t-blocked's resume delivery.
      pausePair(P, 't-blocked', B, 'manual', [], 'blocked');
      resumePair(P, 't-blocked', B);
      await enteredPromise;

      // Schedule a 1s and a 5s manual pause while t-blocked's delivery is still pending.
      pausePair(P, 't-1s', B, 'manual', [], 'expires in 1s', 1);
      pausePair(P, 't-5s', B, 'manual', [], 'expires in 5s', 5);

      // At t=1s, t-1s MUST clear manual & autoResumeAt, deliver resume, and exit suspension
      // even though t-blocked's delivery has NOT finished yet!
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(get('t-1s').scheduling?.manual).toBe(false);
      expect(get('t-1s').scheduling?.autoResumeAt).toBeUndefined();
      expect(isTaskPairSuspended(get('t-1s'))).toBe(false);
      expect(resumeMessages().some((m) => m.id.includes('t-1s'))).toBe(true);
      expect(get('t-5s').scheduling?.manual).toBe(true);

      // At t=5s, t-5s MUST also clear, deliver resume, and exit suspension while t-blocked is STILL hung.
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(get('t-5s').scheduling?.manual).toBe(false);
      expect(get('t-5s').scheduling?.autoResumeAt).toBeUndefined();
      expect(isTaskPairSuspended(get('t-5s'))).toBe(false);
      expect(resumeMessages().some((m) => m.id.includes('t-5s'))).toBe(true);

      // Release blocked delivery; t-blocked finishes resuming cleanly without duplicating t-1s/t-5s.
      releaseBlockedDelivery();
      await flushAsync();
      expect(resumeMessages().filter((m) => m.id.includes('t-blocked'))).toHaveLength(1);
      expect(resumeMessages().filter((m) => m.id.includes('t-1s'))).toHaveLength(1);
      expect(resumeMessages().filter((m) => m.id.includes('t-5s'))).toHaveLength(1);
    } finally {
      releaseBlockedDelivery();
      for (const id of [e2, a2, e3, a3]) removeSession(id);
    }
  });

  it('does not block a repeated timed pause on the same task when the prior epoch runQueue is still pending', async () => {
    save('t-repeat');
    let releaseQueue!: () => void;
    const blockedQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    let queueCalls = 0;
    const queueSpy = vi.spyOn(automation, 'runQueue').mockImplementation(async () => {
      queueCalls += 1;
      if (queueCalls === 1) {
        await blockedQueue;
      }
    });
    try {
      automation.start(60 * 60_000);
      pausePair(P, 't-repeat', B, 'manual', [], 'cycle 1', 1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(get('t-repeat').scheduling?.manual).toBe(false);
      expect(isTaskPairSuspended(get('t-repeat'))).toBe(false);
      expect(resumeMessages().filter((m) => m.id.includes('t-repeat'))).toHaveLength(1);
      expect(queueCalls).toBe(1);

      // Pause the SAME task again for 1s while cycle 1's runQueue is STILL hung.
      pausePair(P, 't-repeat', B, 'manual', [], 'cycle 2', 1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(get('t-repeat').scheduling?.manual).toBe(false);
      expect(get('t-repeat').scheduling?.autoResumeAt).toBeUndefined();
      expect(isTaskPairSuspended(get('t-repeat'))).toBe(false);
      expect(resumeMessages().filter((m) => m.id.includes('t-repeat'))).toHaveLength(2);
      expect(queueCalls).toBe(2);

      releaseQueue();
      await flushAsync();
      expect(resumeMessages().filter((m) => m.id.includes('t-repeat'))).toHaveLength(2);
    } finally {
      releaseQueue();
      queueSpy.mockRestore();
    }
  });

  it('exposes clear autoResumeSeconds docs and validates wire input via real MCP', async () => {
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE];
    expect(contract.description).toContain('timed resume');
    const prop = (contract.inputSchema.properties as Record<string, Record<string, unknown>>).autoResumeSeconds;
    expect(prop).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
      default: 0,
    });
    expect(String(prop.description)).toContain('Manual');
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
      // Verify the LIVE registered MCP tools/list schema exposes default: 0, optional, and manual-only docs.
      const toolsList = await client.listTools();
      const livePairPause = toolsList.tools.find((t) => t.name === MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE);
      expect(livePairPause).toBeDefined();
      expect(livePairPause!.description).toContain('timed resume');
      expect(livePairPause!.inputSchema.required ?? []).not.toContain('autoResumeSeconds');
      const liveProp = (livePairPause!.inputSchema.properties as Record<string, Record<string, unknown>>).autoResumeSeconds;
      expect(liveProp).toMatchObject({
        type: 'integer',
        minimum: 0,
        maximum: TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
        default: 0,
      });
      expect(String(liveProp.description)).toMatch(/manual/i);
      expect(String(liveProp.description)).toContain('0=off');
      expect(String(liveProp.description)).toContain('180');

      const omitted = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE,
        arguments: { taskId: 't-mcp', mode: 'manual', note: 'omit timer' },
      });
      const parsedOmitted = JSON.parse((omitted.content as Array<{ text: string }>)[0]!.text);
      expect(parsedOmitted.status).toBe('ok');
      expect(parsedOmitted.scheduling?.autoResumeAt).toBeUndefined();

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
